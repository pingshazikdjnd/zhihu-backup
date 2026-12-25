' Windows Scheduled Task Silent Launcher for Zhihu Sync
' Runs node scripts/local-sync.mjs --type=all --fast silently and appends logs to logs/auto-sync.log
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
rootDir = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
logDir = rootDir & "\logs"
If Not fso.FolderExists(logDir) Then
  fso.CreateFolder(logDir)
End If
logFile = logDir & "\auto-sync.log"
oldLogFile = logDir & "\auto-sync.log.1"
On Error Resume Next
If fso.FileExists(logFile) Then
  If fso.GetFile(logFile).Size > 20971520 Then
    If fso.FileExists(oldLogFile) Then
      fso.DeleteFile oldLogFile, True
    End If
    fso.MoveFile logFile, oldLogFile
  End If
End If
On Error GoTo 0
shell.CurrentDirectory = rootDir
cmd = "cmd.exe /d /s /c ""chcp 65001 >nul && node scripts\local-sync.mjs --type=all --fast >> """ & logDir & "\auto-sync.log"" 2>&1"""
shell.Run cmd, 0, True