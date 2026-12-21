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

# Portable ZIP package (no admin rights required)
$ZipPath = Join-Path $StageDir "shareengine-turbo-windows-x64-unsigned.zip"
Compress-Archive -Path $ExeDst -DestinationPath $ZipPath -Force

# Unsigned NSIS installer script (no elevation needed; installs into LocalAppData)
@"
Name "ShareEngine Turbo"
OutFile "shareengine-turbo-setup-unsigned.exe"
InstallDir "`$LOCALAPPDATA\ShareEngineTurbo"
RequestExecutionLevel user

Page directory
Page instfiles

Section "Install"
  SetOutPath "`$INSTDIR"
  File "shareengine-turbo.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ShareEngineTurbo" '"`$INSTDIR\shareengine-turbo.exe"'
  WriteRegStr HKCU "Software\Classes\shareengine" "" "URL:ShareEngine Protocol"
  WriteRegStr HKCU "Software\Classes\shareengine" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\shareengine\DefaultIcon" "" '"`$INSTDIR\shareengine-turbo.exe",0'
  WriteRegStr HKCU "Software\Classes\shareengine\shell\open\command" "" '"`$INSTDIR\shareengine-turbo.exe" "%1"'
  WriteUninstaller "`$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ShareEngineTurbo"
  DeleteRegKey HKCU "Software\Classes\shareengine"
  Delete "`$INSTDIR\shareengine-turbo.exe"
  Delete "`$INSTDIR\Uninstall.exe"
  RMDir "`$INSTDIR"
SectionEnd
"@ | Set-Content -Encoding UTF8 (Join-Path $StageDir "installer.nsi")

# Optional WiX v4 MSI definition template (perUser scope, no UAC prompt)
@"
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Package Name="ShareEngine Turbo" Manufacturer="ShareEngine Contributors" Version="0.1.0" UpgradeCode="6F1B4A4D-7C8A-4D29-9A21-2A0E8B45E101" Scope="perUser">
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

