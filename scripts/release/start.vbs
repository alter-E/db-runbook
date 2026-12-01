' DB-Runbook silent launcher. ASCII-only for Windows Script Host compatibility.
Option Explicit
Dim shell, fso, root, dataDir, logDir, logFile, cmd, code, args, i, arg
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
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
cmd = "cmd /c cd /d """ & root & """ && """ & fso.BuildPath(root, "runtime\node.exe") & """ --disable-warning=ExperimentalWarning scripts\start.mjs" & args & " >> """ & logFile & """ 2>&1"
code = shell.Run(cmd, 0, True)
If code <> 0 Then
  MsgBox "DB-Runbook failed to start (exit code " & code & ")." & vbCrLf & vbCrLf & _
         "Run start.bat for details. Log: " & logFile, vbCritical, "DB-Runbook"
End If
WScript.Quit code
