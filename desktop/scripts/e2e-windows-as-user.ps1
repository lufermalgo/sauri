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
# The component's folder keeps its name ("diar") under $work\diar, as SAURI_E2E_DIAR_COMPONENT expects.
New-Item -ItemType Directory -Force -Path "$work\diar" | Out-Null
Copy-Item -Recurse $DiarComponent "$work\diar\"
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
# The runner's step summary belongs to the administrator; this script's caller writes the report there.
Remove-Item Env:GITHUB_STEP_SUMMARY -ErrorAction SilentlyContinue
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

# Not -Wait: it also waits for every process the account started, so one left running would hang the job silently.
# The output is shown as it comes, and the run is ended (with what the account still runs) past the deadline.
$process = Start-Process -FilePath "powershell.exe" -Credential $credential -LoadUserProfile -PassThru `
  -WorkingDirectory $work -RedirectStandardOutput "$work\out.log" -RedirectStandardError "$work\err.log" `
  -ArgumentList "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "$work\run.ps1"
$null = $process.Handle  # without -Wait, ExitCode stays empty unless the handle is taken while the process runs
$shown = @{}
function Show-New {
  foreach ($log in "$work\out.log", "$work\err.log") {
    $lines = @(Get-Content $log -ErrorAction SilentlyContinue)
    $from = [int]$shown[$log]
    if ($lines.Count -gt $from) { $lines[$from..($lines.Count - 1)] | ForEach-Object { Write-Output $_ } }
    $shown[$log] = $lines.Count
  }
}
function Get-AccountProcesses {
  Get-Process -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.UserName -like "*\$name" } |
    ForEach-Object { "$($_.Id) $($_.ProcessName) $($_.Path)" }
}
$deadline = (Get-Date).AddMinutes([int]($env:SAURI_E2E_MINUTES ?? 120))
while (-not $process.WaitForExit(30000)) {
  Show-New
  if ((Get-Date) -gt $deadline) {
    Write-Output "The run passed its deadline; the account still runs:"
    Get-AccountProcesses
    taskkill.exe /T /F /PID $process.Id | Out-Null
    exit 1
  }
}
Show-New
$left = @(Get-AccountProcesses)
if ($left.Count -gt 0) { Write-Output "Still running for the account after the run ended:"; $left }
if ($env:GITHUB_STEP_SUMMARY) {
  $report = (Get-Content "$work\out.log" -Raw) -replace '(?s)^.*?(\{\s*"stages")', '$1'
  Add-Content $env:GITHUB_STEP_SUMMARY "### Windows end-to-end (standard user)`n`n``````json`n$report`n``````"
}
exit $process.ExitCode
