# Runs the Windows end-to-end test as a standard (non-administrator) account, as most people use Windows: a throwaway
# local user with a random password installs Sauri for itself, runs desktop/scripts/e2e-windows.mjs and uninstalls.
# CI only (GitHub's Windows runners run elevated); everything it needs is copied to a folder that account can read.
param(
  [Parameter(Mandatory)] [string] $Installer,
  [Parameter(Mandatory)] [string] $DiarComponent,
  [Parameter(Mandatory)] [string] $Fixture,
  [Parameter(Mandatory)] [string] $E2EScript
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$work = "C:\sauri-e2e-user"
New-Item -ItemType Directory -Force -Path $work | Out-Null
Copy-Item $Installer "$work\Sauri-setup.exe"
Copy-Item -Recurse $DiarComponent "$work\diar"
Copy-Item $Fixture "$work\two-voices-es.opus"
Copy-Item $E2EScript "$work\e2e-windows.mjs"
$node = (Get-Command node).Source
# The account reads the copies and writes only inside its own folders and $work\home.
icacls $work /grant "*S-1-5-32-545:(OI)(CI)M" /T /Q | Out-Null

$name = "sauri-e2e"
$password = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(24)) + "aA1!"
$secure = ConvertTo-SecureString $password -AsPlainText -Force
New-LocalUser -Name $name -Password $secure -PasswordNeverExpires -AccountNeverExpires | Out-Null
Add-LocalGroupMember -Group (Get-LocalGroup -SID "S-1-5-32-545") -Member $name
$credential = New-Object System.Management.Automation.PSCredential(".\$name", $secure)

# What the account runs: install for itself, then the e2e (which quits Sauri and uninstalls it at the end).
@"
`$ErrorActionPreference = "Stop"
`$ProgressPreference = "SilentlyContinue"
if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "the test account is an administrator"
}
# Start-Process -Credential passes on the administrator's environment: take this account's own folders (a new
# profile may not have them yet, hence Create).
`$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
`$profileDir = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\`$sid").ProfileImagePath
`$env:USERPROFILE = `$profileDir
`$env:LOCALAPPDATA = [Environment]::GetFolderPath("LocalApplicationData", "Create")
if (-not `$env:LOCALAPPDATA) { `$env:LOCALAPPDATA = "`$profileDir\AppData\Local" }
`$env:APPDATA = "`$profileDir\AppData\Roaming"
`$env:TEMP = "`$env:LOCALAPPDATA\Temp"
`$env:TMP = `$env:TEMP
`$env:USERNAME = "$name"
if (-not `$env:LOCALAPPDATA) { throw "no local application data folder for this account" }
Start-Process -FilePath "$work\Sauri-setup.exe" -ArgumentList '/S' -Wait
`$app = "`$env:LOCALAPPDATA\Programs\Sauri\Sauri.exe"
if (-not (Test-Path `$app)) { throw "Sauri.exe is not at `$app; Programs holds: " + ((Get-ChildItem "`$env:LOCALAPPDATA\Programs" -ErrorAction SilentlyContinue).Name -join ", ") }
New-Item -ItemType Directory -Force -Path "$work\home" | Out-Null
`$env:SAURI_E2E_FIXTURE = "$work\two-voices-es.opus"
`$env:SAURI_E2E_DIAR_COMPONENT = "$work\diar\diar"
`$env:SAURI_E2E_HOME = "$work\home"
`$env:SAURI_E2E_LABEL = "windows-2025, standard user"
& "$node" "$work\e2e-windows.mjs"
exit `$LASTEXITCODE
"@ | Set-Content -Encoding UTF8 "$work\run.ps1"

$process = Start-Process -FilePath "powershell.exe" -Credential $credential -LoadUserProfile -Wait -PassThru `
  -WorkingDirectory $work -RedirectStandardOutput "$work\out.log" -RedirectStandardError "$work\err.log" `
  -ArgumentList "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "$work\run.ps1"
Get-Content "$work\out.log", "$work\err.log" -ErrorAction SilentlyContinue
if ($env:GITHUB_STEP_SUMMARY) {
  $report = (Get-Content "$work\out.log" -Raw) -replace '(?s)^.*?(\{\s*"stages")', '$1'
  Add-Content $env:GITHUB_STEP_SUMMARY "### Windows end-to-end (standard user)`n`n``````json`n$report`n``````"
}
exit $process.ExitCode
