' ===========================================================================
'  Nuke File Manager - launcher sem consola (janela nativa Electron)
'
'  Equivalente a "Iniciar Nuke File Manager.bat", mas lanca o processo sem
'  abrir nenhuma janela de consola (wscript.exe em vez de cmd.exe).
'
'  WHY: os .exe em release\ sao binarios NAO assinados (o electron-builder
'  reescreve o PE header e invalida a assinatura original). Smart App Control /
'  WDAC bloqueia-os. O electron.exe de node_modules continua assinado, por isso
'  executa-lo contra o app.asar empacotado produz exactamente a mesma app.
'
'  WHY (app-fixed.asar): uma instancia antiga presa no kernel (por exemplo a
'  bloquear numa letra de drive sem media) mantem app.asar bloqueado ate morrer,
'  e o Windows so garante isso num reboot. Quando o electron-builder nao
'  consegue substituir app.asar, o build novo e escrito em app-fixed.asar.
'  Escolher o ficheiro mais recente faz a app arrancar imediatamente e volta a
'  preferir app.asar assim que este for reconstruido.
' ===========================================================================
Option Explicit

Dim fso, shell, scriptDir, electronExe, canonicalAsar, fixedAsar, appAsar, commandLine

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = fso.BuildPath(scriptDir, "node_modules\electron\dist\electron.exe")
canonicalAsar = fso.BuildPath(scriptDir, "release\win-unpacked\resources\app.asar")
fixedAsar = fso.BuildPath(scriptDir, "release\win-unpacked\resources\app-fixed.asar")

If Not fso.FileExists(electronExe) Then
  MsgBox "Runtime Electron nao encontrado:" & vbCrLf & vbCrLf & electronExe & _
         vbCrLf & vbCrLf & "Execute: npm install", vbCritical, "Nuke File Manager"
  WScript.Quit 1
End If

' Use o pacote mais recente: app-fixed.asar (fallback de build) ou app.asar.
appAsar = canonicalAsar
If fso.FileExists(fixedAsar) Then
  If Not fso.FileExists(canonicalAsar) Then
    appAsar = fixedAsar
  ElseIf fso.GetFile(fixedAsar).DateLastModified > fso.GetFile(canonicalAsar).DateLastModified Then
    appAsar = fixedAsar
  End If
End If

If Not fso.FileExists(appAsar) Then
  MsgBox "Pacote da aplicacao nao encontrado:" & vbCrLf & vbCrLf & canonicalAsar & _
         vbCrLf & vbCrLf & "Execute: npm run build:electron", vbCritical, "Nuke File Manager"
  WScript.Quit 1
End If

' Electron trata ELECTRON_RUN_AS_NODE como PRESENCA: uma string vazia ainda
' arranca em modo Node e a app termina em silencio. Remover a variavel do
' ambiente do processo garante que o filho herda o ambiente correcto.
On Error Resume Next
shell.Environment("PROCESS").Remove "ELECTRON_RUN_AS_NODE"
On Error GoTo 0

shell.CurrentDirectory = scriptDir

commandLine = """" & electronExe & """ """ & appAsar & """"
shell.Run commandLine, 1, False
