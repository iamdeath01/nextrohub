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

[Code]
const
  WM_CLOSE = $0010;
  HostCloseTimeoutMs = 25000;
  HostClosePollIntervalMs = 250;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  HostWindow: HWND;
  ElapsedMs: Cardinal;
begin
  Result := '';
  NeedsRestart := False;

  { This runs before CloseApplications/Restart Manager. Ask only our known GUI
    window to close; its normal WM_CLOSE path signals and waits for its exact
    supervised serve child through the private stdin pipe. }
  HostWindow := FindWindowByClassName('P2PlayrHostWindow');
  if HostWindow = 0 then
    Exit;

  Log('Requesting a graceful close of the P2Playr Host window before upgrade.');
  if not PostMessage(HostWindow, WM_CLOSE, 0, 0) then
  begin
    { The user may have closed it between the lookup and the post. }
    if FindWindowByClassName('P2PlayrHostWindow') = 0 then
      Exit;
    Result := 'P2Playr Host could not be asked to close. Stop hosting and close the P2Playr Host window, then run setup again.';
    Log(Result);
    Exit;
  end;

  ElapsedMs := 0;
  while ElapsedMs < HostCloseTimeoutMs do
  begin
    Sleep(HostClosePollIntervalMs);
    ElapsedMs := ElapsedMs + HostClosePollIntervalMs;
    if FindWindowByClassName('P2PlayrHostWindow') = 0 then
    begin
      Log(Format('P2Playr Host closed cleanly before upgrade after %d ms.', [ElapsedMs]));
      Exit;
    end;
  end;

  Result := 'P2Playr Host is still shutting down. Stop hosting and close the P2Playr Host window, then run setup again.';
  Log(Result);
end;
