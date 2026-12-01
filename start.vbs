' ============================================================
'  DB-Runbook one-click launcher (silent mode)
'
'  Same job as start.bat, but runs without a console window.
'  Handy for a desktop shortcut: double-click -> service starts
'  in the background -> browser opens automatically.
'
'  Use start.bat instead when you need to see the startup output
'  or read error messages (it is fully localized in Chinese).
'
'  NOTE: this file is intentionally ASCII-only. Windows Script Host
'  reads .vbs using the system ANSI code page, so non-ASCII text here
'  would be garbled (we hit exactly that: "unterminated string constant").
' ============================================================
Option Explicit

Dim shell, fso, projectRoot, dataDir, logDir, logFile, url, cmd, exitCode
Dim probe, i, ready

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

projectRoot = fso.GetParentFolderName(WScript.ScriptFullName)
url = "http://127.0.0.1:8787"

' 1. Node.js must be available
On Error Resume Next
shell.Run "cmd /c node --version", 0, True
If Err.Number <> 0 Then
  Err.Clear
  MsgBox "Node.js was not found." & vbCrLf & vbCrLf & _
         "DB-Runbook requires Node.js 22.5 or newer." & vbCrLf & _
         "Download the LTS build from https://nodejs.org and try again.", _
         vbCritical, "DB-Runbook"
  WScript.Quit 1
End If
On Error GoTo 0

' 2. Make sure the data directory (and its logs folder) exists.
'    Default matches server/config.js: <project>\data
dataDir = fso.BuildPath(projectRoot, "data")
logDir = fso.BuildPath(dataDir, "logs")
If Not fso.FolderExists(dataDir) Then fso.CreateFolder(dataDir)
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)
logFile = fso.BuildPath(logDir, "launcher.log")

' 3. Start in daemon mode; append output to the launcher log for troubleshooting
cmd = "cmd /c cd /d """ & projectRoot & """ && " & _
      "node --disable-warning=ExperimentalWarning server\cli.js start -d " & _
      ">> """ & logFile & """ 2>&1"

exitCode = shell.Run(cmd, 0, True)

If exitCode <> 0 Then
  MsgBox "Startup failed (exit code " & exitCode & ")." & vbCrLf & vbCrLf & _
         "Run start.bat instead - it shows the full error output." & vbCrLf & _
         "Launcher log: " & logFile, _
         vbCritical, "DB-Runbook"
  WScript.Quit exitCode
End If

' 4. Wait until the health endpoint answers (max 20s), then open the browser
ready = False
For i = 1 To 20
  If Ping(url & "/api/health") Then
    ready = True
    Exit For
  End If
  WScript.Sleep 1000
Next

If ready Then
  shell.Run url, 1, False
Else
  MsgBox "The service command finished, but the health check did not pass within 20s." & vbCrLf & vbCrLf & _
         "Run start.bat to see the detailed output, or open manually:" & vbCrLf & url & vbCrLf & _
         "Launcher log: " & logFile, _
         vbExclamation, "DB-Runbook"
End If

WScript.Quit 0

' One HTTP request to check whether the service is ready
Function Ping(targetUrl)
  Dim http
  Ping = False

  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Then
    Err.Clear
    Set http = CreateObject("MSXML2.XMLHTTP")
  End If
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If

  http.Open "GET", targetUrl, False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then Ping = True
  End If
  Err.Clear
End Function
