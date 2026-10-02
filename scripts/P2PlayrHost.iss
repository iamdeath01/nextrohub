#ifndef ProductVersion
  #define ProductVersion "0.2.0"
#endif
#ifndef HostExe
  #define HostExe "apps\host\target\release\p2play-host.exe"
#endif
#ifndef HostReadme
  #define HostReadme "apps\host\README.md"
#endif
#ifndef OutputFolder
  #define OutputFolder "dist"
#endif
#ifndef SetupFilename
  #define SetupFilename "P2PlayrHost-Setup"
#endif

[Setup]
AppId={{3FA588A2-4BFE-4B7D-9B43-A23DA71C5C01}
AppName=P2Playr Host
AppVersion={#ProductVersion}
AppPublisher=P2Playr
DefaultDirName={localappdata}\Programs\P2Playr Host
MinVersion=10.0.22000
DefaultGroupName=P2Playr Host
PrivilegesRequired=lowest
OutputDir={#OutputFolder}
OutputBaseFilename={#SetupFilename}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\P2PlayrHost.exe
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
CloseApplications=yes
RestartApplications=no

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"; Flags: unchecked

[Files]
Source: "{#HostExe}"; DestDir: "{app}"; DestName: "P2PlayrHost.exe"; Flags: ignoreversion
Source: "{#HostReadme}"; DestDir: "{app}"; DestName: "README.txt"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\P2Playr Host"; Filename: "{app}\P2PlayrHost.exe"
Name: "{autodesktop}\P2Playr Host"; Filename: "{app}\P2PlayrHost.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Classes\p2playr"; ValueType: string; ValueName: ""; ValueData: "URL:P2Playr Host Pairing"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\p2playr"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\p2playr\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\P2PlayrHost.exe"" ""%1"""; Flags: uninsdeletekey

[Run]
Filename: "{app}\P2PlayrHost.exe"; Description: "Open P2Playr Host"; Flags: postinstall nowait skipifsilent
