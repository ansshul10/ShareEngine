# Build unsigned Windows release binary, portable ZIP, and WiX/NSIS staging manifests (Phase 4)
param(
  [string]$OutDir = "dist-packages\windows"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..\..")
Set-Location $RepoRoot

cargo build --release -p turbo
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$StageDir = Join-Path $RepoRoot $OutDir
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

$ExeSrc = Join-Path $RepoRoot "target\release\shareengine-turbo.exe"
$ExeDst = Join-Path $StageDir "shareengine-turbo.exe"
Copy-Item -Force $ExeSrc $ExeDst

$IcoSrc = Join-Path $RepoRoot "apps\turbo\packaging\icons\shareengine-turbo.ico"
$IcoDst = Join-Path $StageDir "shareengine-turbo.ico"
Copy-Item -Force $IcoSrc $IcoDst

# Portable ZIP package (no admin rights required)
$ZipPath = Join-Path $StageDir "shareengine-turbo-windows-x64-unsigned.zip"
Compress-Archive -Path $ExeDst -DestinationPath $ZipPath -Force

# Unsigned NSIS installer script (no elevation needed; installs into LocalAppData)
@"
Unicode True
Name "ShareEngine Turbo"
OutFile "shareengine-turbo-setup-unsigned.exe"
InstallDir "`$LOCALAPPDATA\ShareEngineTurbo"
RequestExecutionLevel user
Icon "shareengine-turbo.ico"
UninstallIcon "shareengine-turbo.ico"

VIProductVersion "1.0.1.0"
VIAddVersionKey "ProductName" "ShareEngine Turbo"
VIAddVersionKey "CompanyName" "ShareEngine"
VIAddVersionKey "FileDescription" "ShareEngine Turbo LAN Installer"
VIAddVersionKey "FileVersion" "1.0.1.0"
VIAddVersionKey "LegalCopyright" "ShareEngine Contributors"

Page directory
Page instfiles

Section "Install"
  SetOutPath "`$INSTDIR"
  File "shareengine-turbo.exe"
  File "shareengine-turbo.ico"
  CreateShortCut "`$SMPROGRAMS\ShareEngine Turbo.lnk" "`$INSTDIR\shareengine-turbo.exe" "" "`$INSTDIR\shareengine-turbo.exe" 0
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ShareEngineTurbo" '"`$INSTDIR\shareengine-turbo.exe"'
  WriteRegStr HKCU "Software\Classes\shareengine" "" "URL:ShareEngine Protocol"
  WriteRegStr HKCU "Software\Classes\shareengine" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\shareengine\DefaultIcon" "" '"`$INSTDIR\shareengine-turbo.exe",0'
  WriteRegStr HKCU "Software\Classes\shareengine\shell\open\command" "" '"`$INSTDIR\shareengine-turbo.exe" "%1"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShareEngineTurbo" "DisplayName" "ShareEngine Turbo"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShareEngineTurbo" "DisplayIcon" '"`$INSTDIR\shareengine-turbo.exe",0'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShareEngineTurbo" "UninstallString" '"`$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShareEngineTurbo" "Publisher" "ShareEngine"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShareEngineTurbo" "DisplayVersion" "1.0.1"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShareEngineTurbo" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShareEngineTurbo" "NoRepair" 1
  WriteUninstaller "`$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  Delete "`$SMPROGRAMS\ShareEngine Turbo.lnk"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ShareEngineTurbo"
  DeleteRegKey HKCU "Software\Classes\shareengine"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ShareEngineTurbo"
  Delete "`$INSTDIR\shareengine-turbo.exe"
  Delete "`$INSTDIR\shareengine-turbo.ico"
  Delete "`$INSTDIR\Uninstall.exe"
  RMDir "`$INSTDIR"
SectionEnd
"@ | Set-Content -Encoding UTF8 (Join-Path $StageDir "installer.nsi")

# Optional WiX v4 MSI definition template (perUser scope, no UAC prompt)
@"
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Package Name="ShareEngine Turbo" Manufacturer="ShareEngine Contributors" Version="1.0.1" UpgradeCode="6F1B4A4D-7C8A-4D29-9A21-2A0E8B45E101" Scope="perUser">
    <Icon Id="TurboIcon.ico" SourceFile="shareengine-turbo.ico" />
    <Property Id="ARPPRODUCTICON" Value="TurboIcon.ico" />
    <StandardDirectory Id="LocalAppDataFolder">
      <Directory Id="INSTALLFOLDER" Name="ShareEngineTurbo">
        <Component Id="TurboExe" Guid="91A4E31D-6C20-41F5-B304-6498B372B9A1">
          <File Source="shareengine-turbo.exe" KeyPath="yes" />
        </Component>
      </Directory>
    </StandardDirectory>
  </Package>
</Wix>
"@ | Set-Content -Encoding UTF8 (Join-Path $StageDir "shareengine-turbo.wxs")

Write-Host "Staged unsigned Windows artifacts in $StageDir"

