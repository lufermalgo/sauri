; A one-click per-user install folder is named after the npm package (@sauri/desktop): point a first install at
; %LOCALAPPDATA%\Programs\Sauri instead, where the app and the docs expect it. An existing install keeps its folder.
!macro preInit
  !ifndef BUILD_UNINSTALLER
    ReadRegStr $0 HKCU "Software\${APP_GUID}" InstallLocation
    StrCmp $0 "" 0 +2
      WriteRegExpandStr HKCU "Software\${APP_GUID}" InstallLocation "$LOCALAPPDATA\Programs\Sauri"
  !endif
!macroend
