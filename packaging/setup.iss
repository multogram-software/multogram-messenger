; The installer for Windows, compiled by pack.py:
;
;   ISCC /DVersion=1.0.0 packaging\setup.iss
;
; It installs for the current user, without administrator rights, and puts a new
; version over the old one. Accounts live in another folder
; (%LOCALAPPDATA%\Multogram Messenger) and are not touched by an update.

#ifndef Version
  #error Pass the version: /DVersion=1.0.0
#endif
#define Name "Multogram Messenger"
#define Program "Multogram Messenger.exe"
#define Site "https://github.com/multogram-software/multogram-messenger"

[Setup]
; Never change the AppId: Windows knows by it that a version replaces another.
AppId={{6E1C2B4A-93D7-4C55-9B0E-3F2A8D517C60}
AppName={#Name}
AppVersion={#Version}
AppVerName={#Name} {#Version}
AppPublisher=Multogram
AppPublisherURL={#Site}
AppSupportURL={#Site}/issues
AppUpdatesURL={#Site}/releases/latest
VersionInfoVersion={#Version}
DefaultDirName={autopf}\{#Name}
PrivilegesRequired=lowest
DisableProgramGroupPage=yes
DisableDirPage=auto
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
SourceDir=..
OutputDir=dist\packed
OutputBaseFilename=Multogram-Messenger-{#Version}-windows-x64-setup
SetupIconFile=packaging\icon.ico
UninstallDisplayIcon={app}\{#Program}
UninstallDisplayName={#Name}
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "ru"; MessagesFile: "compiler:Languages\Russian.isl"

[CustomMessages]
en.DeleteData=Delete your accounts from this computer too?%n%nThis removes the session files and settings that the messenger keeps in%n%1%n%nChoose No if you are going to install it again.
ru.DeleteData=Удалить с этого компьютера и ваши аккаунты?%n%nБудут удалены файлы сессий и настройки, которые мессенджер хранит в папке%n%1%n%nВыберите «Нет», если собираетесь установить его снова.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[InstallDelete]
; A module the new version no longer has must not stay beside it.
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "dist\{#Name}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#Name}"; Filename: "{app}\{#Program}"
Name: "{autodesktop}\{#Name}"; Filename: "{app}\{#Program}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#Program}"; Description: "{cm:LaunchProgram,{#Name}}"; Flags: nowait postinstall skipifsilent

[Code]
var
  Closed: Boolean;

{ Ask the running messenger to close: its files cannot be replaced meanwhile.
  Returns whether none is left running. }
function CloseMessenger: Boolean;
var
  Code: Integer;
  Installed: String;
begin
  Installed := ExpandConstant('{app}\{#Program}');
  Result := not FileExists(Installed)
    or not Exec(Installed, '--quit', '', SW_HIDE, ewWaitUntilTerminated, Code)
    or (Code = 0);
end;

{ Whether the messenger itself started this installer, at the press of its
  button (multogram_messenger\updates\handover.py). }
function Updating: Boolean;
begin
  Result := GetEnv('MULTOGRAM_MESSENGER_RESUME') <> '';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Closed := CloseMessenger;
  Result := '';
  { Nobody is asked anything here, so nothing is changed under a running one. }
  if Updating and not Closed then
    Result := 'The messenger did not close';
end;

{ However the installation ended, the messenger opens again. It finds out by
  itself whether it is the new one. }
procedure DeinitializeSetup;
var
  Code: Integer;
  Installed: String;
begin
  if not (Updating and Closed) then
    Exit;
  Installed := ExpandConstant('{app}\{#Program}');
  if FileExists(Installed) then
    Exec(Installed, '', '', SW_SHOWNORMAL, ewNoWait, Code);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Data: String;
begin
  if CurUninstallStep = usUninstall then
    CloseMessenger;
  if CurUninstallStep = usPostUninstall then
  begin
    Data := ExpandConstant('{localappdata}\{#Name}');
    { A silent uninstall answers No: accounts are never deleted unasked. }
    if DirExists(Data) and (SuppressibleMsgBox(FmtMessage(CustomMessage('DeleteData'), [Data]),
        mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) = IDYES) then
      DelTree(Data, True, True, True);
  end;
end;
