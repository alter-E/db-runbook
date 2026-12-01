' DB-Runbook Lite silent launcher. ASCII-only for Windows Script Host compatibility.
Option Explicit
Dim shell, fso, root, dataDir, logDir, logFile, cmd, code, args, i, arg
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

On Error Resume Next
shell.Run "cmd /c node --version", 0, True
If Err.Number <> 0 Then
  Err.Clear
  MsgBox "Node.js was not found." & vbCrLf & vbCrLf & _
         "DB-Runbook Lite requires Node.js 22.5 or newer." & vbCrLf & _
         "Download it from https://nodejs.org and try again.", vbCritical, "DB-Runbook Lite"
  WScript.Quit 1
End If
shell.Run "cmd /c npm --version", 0, True
If Err.Number <> 0 Then
  Err.Clear
  MsgBox "npm was not found. Reinstall Node.js with npm included.", vbCritical, "DB-Runbook Lite"
  WScript.Quit 1
End If
On Error GoTo 0

root = fso.GetParentFolderName(WScript.ScriptFullName)
dataDir = fso.BuildPath(root, "data")
logDir = fso.BuildPath(dataDir, "logs")
If Not fso.FolderExists(dataDir) Then fso.CreateFolder(dataDir)
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)
logFile = fso.BuildPath(logDir, "launcher.log")
args = ""
For i = 0 To WScript.Arguments.Count - 1
  arg = Replace(WScript.Arguments(i), """", """""")
  args = args & " """ & arg & """"
Next
cmd = "cmd /c cd /d """ & root & """ && node --disable-warning=ExperimentalWarning scripts\start.mjs" & args & " >> """ & logFile & """ 2>&1"
code = shell.Run(cmd, 0, True)
If code <> 0 Then
  MsgBox "DB-Runbook failed to start (exit code " & code & ")." & vbCrLf & vbCrLf & _
         "Run start.bat for details. The first launch may need network access for npm install." & vbCrLf & _
         "Log: " & logFile, vbCritical, "DB-Runbook Lite"
End If
WScript.Quit code
