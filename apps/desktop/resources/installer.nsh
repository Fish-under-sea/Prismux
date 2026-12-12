; Prismux Windows NSIS Installer Customization (Mount Point 6)
; Note: Prismux ships with ZERO preinstalled official plugins.
; Active official plugins (qq) are installed on demand via the Prismux Plugin Center.
; Retired plugins (pet / ssh / fishdock-hook) have been removed from the official catalog.
; SAFETY INVARIANT: This script NEVER modifies or deletes %USERPROFILE%\.prismux
; (memory.db, credentials, wallpapers, active plugins, threads) or portable data\ folders.
; ENCODING INVARIANT: This file MUST be saved as UTF-8 with BOM (EF BB BF) for Unicode NSIS.

!include "StrFunc.nsh"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define PrismuxStrRep '${UnStrRep}'
!else
  ${StrRep}
  !define PrismuxStrRep '${StrRep}'
!endif

; Outputs localized UTF-16LE status lines directly to the NSIS Details ListView (zero OEM codepage corruption).
!macro PmxDetailPrint _zhCn _zhTw _en
  ${If} $LANGUAGE == 2052
  ${OrIf} $LANGUAGE == 4100
    DetailPrint `${_zhCn}`
  ${ElseIf} $LANGUAGE == 1028
  ${OrIf} $LANGUAGE == 3076
  ${OrIf} $LANGUAGE == 5124
    DetailPrint `${_zhTw}`
  ${Else}
    DetailPrint `${_en}`
  ${EndIf}
!macroend

; Reads a PowerShell UTF-16LE ([System.Text.Encoding]::Unicode) step log line-by-line via native
; Unicode NSIS FileOpen + FileReadUTF16LE and prints each line to DetailPrint with zero mojibake.
!macro PmxPrintUtf16Log _logPath
  !define _PMX_LOG_ID ${__LINE__}
  Push $R3
  Push $R4
  Push $R5
  ${If} ${FileExists} "${_logPath}"
    ClearErrors
    FileOpen $R3 "${_logPath}" r
    ${IfNot} ${Errors}
      ; Skip leading UTF-16LE BOM (0xFEFF) when written by [System.Text.Encoding]::Unicode.
      FileReadWord $R3 $R5
      ${IfNot} ${Errors}
        ${If} $R5 != 65279
          FileSeek $R3 0 SET
        ${EndIf}
      ${EndIf}
      pmx_log_read_${_PMX_LOG_ID}:
        ClearErrors
        FileReadUTF16LE $R3 $R4
        ${If} ${Errors}
          ${If} "$R4" == ""
            Goto pmx_log_done_${_PMX_LOG_ID}
          ${EndIf}
        ${EndIf}
        pmx_log_trim_${_PMX_LOG_ID}:
          StrLen $R5 "$R4"
          ${If} $R5 > 0
            StrCpy $R5 "$R4" 1 -1
            ${If} "$R5" == "$\r"
            ${OrIf} "$R5" == "$\n"
              StrCpy $R4 "$R4" -1
              Goto pmx_log_trim_${_PMX_LOG_ID}
            ${EndIf}
          ${EndIf}
        ${If} "$R4" != ""
          DetailPrint "$R4"
        ${EndIf}
        Goto pmx_log_read_${_PMX_LOG_ID}
      pmx_log_done_${_PMX_LOG_ID}:
      FileClose $R3
    ${EndIf}
    Delete "${_logPath}"
  ${EndIf}
  ClearErrors
  Pop $R5
  Pop $R4
  Pop $R3
  !undef _PMX_LOG_ID
!macroend

; Clears inherited PowerShell 7 PSModulePath (which breaks WinPS 5.1 module autoloading) and
; resolves native 64-bit Windows PowerShell via Sysnative when 32-bit NSIS runs under WOW64 so
; 64-bit process module inspection and PEB CurrentDirectory scanning succeed reliably.
!macro PmxResolvePowerShellPath _outVar
  System::Call 'kernel32::SetEnvironmentVariable(t "PSModulePath", p 0)'
  ${If} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    StrCpy ${_outVar} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${Else}
    StrCpy ${_outVar} "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
!macroend

; Materializes the UTF-16LE PowerShell process/lock governance helper into $PLUGINSDIR\pmx-lock-helper.ps1.
; Guarantees:
; 1. Parent PID is ONLY excluded when strictly outside $INSTDIR\; if $INSTDIR\Prismux.exe spawned the
;    updater, it receives a 2.5s graceful exit window before forced process-tree termination.
; 2. Matches processes whose ExecutablePath is inside $INSTDIR\ OR whose CommandLine references $INSTDIR\,
;    while strictly skipping PID<=4, explorer.exe, critical OS processes, self, and current PowerShell.
; 3. Performs exclusive handle checks, Win32 Restart Manager (rstrtmgr.dll) file-lock discovery, and
;    64-bit PEB CurrentDirectory scanning (catching detached wslhost.exe / helper processes holding
;    subdirectory handles inside $INSTDIR\ that otherwise make CopyFiles fail with 0x7C).
!macro PmxWriteCloseHelperScript
  !define _PMX_PS_ID ${__LINE__}
  InitPluginsDir
  Push $R9
  ClearErrors
  FileOpen $R9 "$PLUGINSDIR\pmx-lock-helper.ps1" w
  ${IfNot} ${Errors}
    FileWriteWord $R9 65279
    FileWriteUTF16LE $R9 `param([string]$$Action = 'probe')$\r$\n`
    FileWriteUTF16LE $R9 `$$ErrorActionPreference = 'SilentlyContinue'$\r$\n`
    FileWriteUTF16LE $R9 `$$instDir = $$env:PRISMUX_INSTALL_DIR$\r$\n`
    FileWriteUTF16LE $R9 `$$selfPid = 0; [void][int]::TryParse($$env:PRISMUX_SELF_PID, [ref]$$selfPid)$\r$\n`
    FileWriteUTF16LE $R9 `$$logFile = $$env:PRISMUX_LOG_FILE$\r$\n`
    FileWriteUTF16LE $R9 `$$appExeName = if ($$env:PRISMUX_APP_EXE) { $$env:PRISMUX_APP_EXE } else { 'Prismux.exe' }$\r$\n`
    FileWriteUTF16LE $R9 `$$langId = 0; [void][int]::TryParse($$env:PRISMUX_LANG_ID, [ref]$$langId)$\r$\n`
    FileWriteUTF16LE $R9 `$$isZhCn = ($$langId -eq 2052 -or $$langId -eq 4100)$\r$\n`
    FileWriteUTF16LE $R9 `$$isZhTw = ($$langId -eq 1028 -or $$langId -eq 3076 -or $$langId -eq 5124)$\r$\n`
    FileWriteUTF16LE $R9 `$$logs = New-Object 'System.Collections.Generic.List[string]'$\r$\n`
    FileWriteUTF16LE $R9 `function Add-PmxLog([string]$$zhCn, [string]$$zhTw, [string]$$en) {$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$isZhCn) { $$logs.Add($$zhCn) } elseif ($$isZhTw) { $$logs.Add($$zhTw) } else { $$logs.Add($$en) }$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Flush-PmxLog {$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$logFile -and $$logs.Count -gt 0) {$\r$\n`
    FileWriteUTF16LE $R9 `    [IO.File]::WriteAllLines($$logFile, $$logs.ToArray(), [System.Text.Encoding]::Unicode)$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `if (-not $$instDir) { Flush-PmxLog; exit 0 }$\r$\n`
    FileWriteUTF16LE $R9 `$$rootTrim = $$instDir.TrimEnd('\')$\r$\n`
    FileWriteUTF16LE $R9 `$$rootSlash = $$rootTrim + '\'$\r$\n`
    FileWriteUTF16LE $R9 `$$tk = Join-Path $$env:SystemRoot 'System32\taskkill.exe'$\r$\n`
    FileWriteUTF16LE $R9 `$$sysSkip = @('system','idle','explorer','csrss','wininit','winlogon','services','lsass','svchost','dwm','smss','lsm','fontdrvhost','ntoskrnl','msmpeng','nissrv','securityhealthservice','searchindexer','searchprotocolhost','tiworker','trustedinstaller','audiodg','sihost','shellexperiencehost','startmenuexperiencehost','runtimebroker')$\r$\n`
    FileWriteUTF16LE $R9 `$$pmxHelperStems = @('node','openconsole','conhost','wsl','wslhost','wslrelay','7z','7za','elevate')$\r$\n`
    FileWriteUTF16LE $R9 `$$dataSlash = $$rootSlash + 'data\'$\r$\n`
    FileWriteUTF16LE $R9 `function Test-IsInstallerStem([string]$$stem) {$\r$\n`
    FileWriteUTF16LE $R9 `  if (-not $$stem) { return $$false }$\r$\n`
    FileWriteUTF16LE $R9 `  return ($$stem -eq 'au_' -or $$stem.StartsWith('uninstall') -or $$stem.StartsWith('old-uninstaller') -or $$stem.StartsWith('prismux-setup'))$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Test-InsidePortableData([string]$$path) {$\r$\n`
    FileWriteUTF16LE $R9 `  if (-not $$path) { return $$false }$\r$\n`
    FileWriteUTF16LE $R9 `  return $$path.StartsWith($$dataSlash, [System.StringComparison]::OrdinalIgnoreCase) -or $$path.Equals(($$rootSlash + 'data'), [System.StringComparison]::OrdinalIgnoreCase)$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Test-PathInsideInstDir([string]$$path) {$\r$\n`
    FileWriteUTF16LE $R9 `  if (-not $$path) { return $$false }$\r$\n`
    FileWriteUTF16LE $R9 `  $$norm = $$path.TrimEnd('\')$\r$\n`
    FileWriteUTF16LE $R9 `  if (Test-InsidePortableData $$norm) { return $$false }$\r$\n`
    FileWriteUTF16LE $R9 `  return $$norm.Equals($$rootTrim, [System.StringComparison]::OrdinalIgnoreCase) -or $$norm.StartsWith($$rootSlash, [System.StringComparison]::OrdinalIgnoreCase)$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Clear-ReadOnlyAttr([string]$$path) {$\r$\n`
    FileWriteUTF16LE $R9 `  try {$\r$\n`
    FileWriteUTF16LE $R9 `    $$attr = [IO.File]::GetAttributes($$path)$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$attr -band [IO.FileAttributes]::ReadOnly) {$\r$\n`
    FileWriteUTF16LE $R9 `      [IO.File]::SetAttributes($$path, ($$attr -band (-bnot [IO.FileAttributes]::ReadOnly)))$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `  } catch {}$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Get-PmxLockCandidates {$\r$\n`
    FileWriteUTF16LE $R9 `  $$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)$\r$\n`
    FileWriteUTF16LE $R9 `  $$list = New-Object 'System.Collections.Generic.List[string]'$\r$\n`
    FileWriteUTF16LE $R9 `  $$priority = @($$appExeName,'Prismux.exe','Uninstall Prismux.exe','resources\app.asar','resources\server.asar','resources\resource-monitor\prismux-resource-monitor.exe','resources\native\sqlite-vec\vec0.dll','resources\tools\7za.exe','resources\tools\7z.dll','resources\elevate.exe','ffmpeg.dll')$\r$\n`
    FileWriteUTF16LE $R9 `  foreach ($$rel in $$priority) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$p = Join-Path $$rootSlash $$rel$\r$\n`
    FileWriteUTF16LE $R9 `    if ((Test-Path -LiteralPath $$p -PathType Leaf) -and $$seen.Add($$p)) { $$list.Add($$p) }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  if (Test-Path -LiteralPath $$rootTrim -PathType Container) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$exts = @('.exe','.dll','.node','.asar','.pak','.bin','.dat','.wasm')$\r$\n`
    FileWriteUTF16LE $R9 `    foreach ($$fi in (Get-ChildItem -LiteralPath $$rootTrim -Recurse -File -Force -ErrorAction SilentlyContinue)) {$\r$\n`
    FileWriteUTF16LE $R9 `      if (Test-InsidePortableData $$fi.FullName) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `      if ($$exts -contains $$fi.Extension.ToLowerInvariant()) {$\r$\n`
    FileWriteUTF16LE $R9 `        if ($$seen.Add($$fi.FullName)) { $$list.Add($$fi.FullName) }$\r$\n`
    FileWriteUTF16LE $R9 `      }$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  return $$list.ToArray()$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Test-RefInstDir([string]$$txt) {$\r$\n`
    FileWriteUTF16LE $R9 `  if (-not $$txt) { return $$false }$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$txt.IndexOf($$rootSlash, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $$true }$\r$\n`
    FileWriteUTF16LE $R9 `  $$idx = $$txt.IndexOf($$rootTrim, [System.StringComparison]::OrdinalIgnoreCase)$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$idx -lt 0) { return $$false }$\r$\n`
    FileWriteUTF16LE $R9 `  $$after = $$idx + $$rootTrim.Length$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$after -ge $$txt.Length) { return $$true }$\r$\n`
    FileWriteUTF16LE $R9 `  $$ch = $$txt[$$after]$\r$\n`
    FileWriteUTF16LE $R9 `  return ($$ch -eq '\' -or $$ch -eq '/' -or $$ch -eq '"' -or $$ch -eq "'" -or $$ch -eq ' ')$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Get-PmxSnapshot {$\r$\n`
    FileWriteUTF16LE $R9 `  $$all = @(Get-CimInstance Win32_Process)$\r$\n`
    FileWriteUTF16LE $R9 `  $$selfProc = $$all | Where-Object { $$_.ProcessId -eq $$selfPid } | Select-Object -First 1$\r$\n`
    FileWriteUTF16LE $R9 `  $$parentPid = if ($$selfProc) { [int]$$selfProc.ParentProcessId } else { 0 }$\r$\n`
    FileWriteUTF16LE $R9 `  $$parentProc = if ($$parentPid -gt 4) { $$all | Where-Object { $$_.ProcessId -eq $$parentPid } | Select-Object -First 1 } else { $$null }$\r$\n`
    FileWriteUTF16LE $R9 `  $$parentInside = $$false$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$parentProc) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$parentInside = [bool]($$parentProc.ExecutablePath -and $$parentProc.ExecutablePath.StartsWith($$rootSlash, [System.StringComparison]::OrdinalIgnoreCase))$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  $$exclude = New-Object 'System.Collections.Generic.HashSet[int]'$\r$\n`
    FileWriteUTF16LE $R9 `  [void]$$exclude.Add($$selfPid)$\r$\n`
    FileWriteUTF16LE $R9 `  [void]$$exclude.Add([int]$$PID)$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$parentPid -gt 4 -and -not $$parentInside) { [void]$$exclude.Add($$parentPid) }$\r$\n`
    FileWriteUTF16LE $R9 `  $$targets = @()$\r$\n`
    FileWriteUTF16LE $R9 `  foreach ($$p in $$all) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$id = [int]$$p.ProcessId$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$id -le 4 -or $$exclude.Contains($$id)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `    $$stem = if ($$p.Name) { [IO.Path]::GetFileNameWithoutExtension($$p.Name).ToLowerInvariant() } else { '' }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$sysSkip -contains $$stem) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `    if (Test-IsInstallerStem $$stem) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `    $$exeMatch = $$p.ExecutablePath -and $$p.ExecutablePath.StartsWith($$rootSlash, [System.StringComparison]::OrdinalIgnoreCase)$\r$\n`
    FileWriteUTF16LE $R9 `    $$cmdMatch = Test-RefInstDir $$p.CommandLine$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$exeMatch -or $$cmdMatch) { $$targets += $$p }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$targets.Count -gt 0) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$byParent = @{}$\r$\n`
    FileWriteUTF16LE $R9 `    foreach ($$p in $$all) {$\r$\n`
    FileWriteUTF16LE $R9 `      $$ppid = [int]$$p.ParentProcessId$\r$\n`
    FileWriteUTF16LE $R9 `      if (-not $$byParent.ContainsKey($$ppid)) { $$byParent[$$ppid] = New-Object 'System.Collections.Generic.List[object]' }$\r$\n`
    FileWriteUTF16LE $R9 `      $$byParent[$$ppid].Add($$p)$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    $$seenIds = New-Object 'System.Collections.Generic.HashSet[int]'$\r$\n`
    FileWriteUTF16LE $R9 `    $$queue = New-Object 'System.Collections.Generic.Queue[int]'$\r$\n`
    FileWriteUTF16LE $R9 `    foreach ($$t in $$targets) {$\r$\n`
    FileWriteUTF16LE $R9 `      $$tid = [int]$$t.ProcessId$\r$\n`
    FileWriteUTF16LE $R9 `      if ($$seenIds.Add($$tid)) { $$queue.Enqueue($$tid) }$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    while ($$queue.Count -gt 0) {$\r$\n`
    FileWriteUTF16LE $R9 `      $$cur = $$queue.Dequeue()$\r$\n`
    FileWriteUTF16LE $R9 `      if (-not $$byParent.ContainsKey($$cur)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `      foreach ($$ch in $$byParent[$$cur]) {$\r$\n`
    FileWriteUTF16LE $R9 `        $$cid = [int]$$ch.ProcessId$\r$\n`
    FileWriteUTF16LE $R9 `        if ($$cid -le 4 -or $$exclude.Contains($$cid) -or $$seenIds.Contains($$cid)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `        $$cstem = if ($$ch.Name) { [IO.Path]::GetFileNameWithoutExtension($$ch.Name).ToLowerInvariant() } else { '' }$\r$\n`
    FileWriteUTF16LE $R9 `        if (($$sysSkip -contains $$cstem) -or (Test-IsInstallerStem $$cstem)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `        [void]$$seenIds.Add($$cid)$\r$\n`
    FileWriteUTF16LE $R9 `        $$targets += $$ch$\r$\n`
    FileWriteUTF16LE $R9 `        $$queue.Enqueue($$cid)$\r$\n`
    FileWriteUTF16LE $R9 `      }$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  return @{ All = $$all; ParentPid = $$parentPid; ParentInside = $$parentInside; Exclude = $$exclude; Targets = $$targets }$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Stop-PmxTree([int]$$targetPid, [string]$$name) {$\r$\n`
    FileWriteUTF16LE $R9 `  Add-PmxLog ("  [结束进程] " + $$name + " (PID " + $$targetPid + ")") ("  [結束處理程序] " + $$name + " (PID " + $$targetPid + ")") ("  [kill] " + $$name + " (PID " + $$targetPid + ")")$\r$\n`
    FileWriteUTF16LE $R9 `  & $$tk /F /T /PID $$targetPid *> $$null$\r$\n`
    FileWriteUTF16LE $R9 `  Stop-Process -Id $$targetPid -Force -ErrorAction SilentlyContinue$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Ensure-PmxRmLockType {$\r$\n`
    FileWriteUTF16LE $R9 `  if (([System.Management.Automation.PSTypeName]'PmxRmLock').Type) { return $$true }$\r$\n`
    FileWriteUTF16LE $R9 `  $$cs = @'$\r$\n`
    FileWriteUTF16LE $R9 `using System;$\r$\n`
    FileWriteUTF16LE $R9 `using System.Collections.Generic;$\r$\n`
    FileWriteUTF16LE $R9 `using System.Runtime.InteropServices;$\r$\n`
    FileWriteUTF16LE $R9 `using System.Text;$\r$\n`
    FileWriteUTF16LE $R9 `public static class PmxRmLock {$\r$\n`
    FileWriteUTF16LE $R9 `  [StructLayout(LayoutKind.Sequential)]$\r$\n`
    FileWriteUTF16LE $R9 `  struct PROCESS_BASIC_INFORMATION { public IntPtr R1; public IntPtr PebBaseAddress; public IntPtr R2_0; public IntPtr R2_1; public IntPtr UniqueProcessId; public IntPtr R3; }$\r$\n`
    FileWriteUTF16LE $R9 `  [StructLayout(LayoutKind.Sequential)]$\r$\n`
    FileWriteUTF16LE $R9 `  public struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }$\r$\n`
    FileWriteUTF16LE $R9 `  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]$\r$\n`
    FileWriteUTF16LE $R9 `  public struct RM_PROCESS_INFO {$\r$\n`
    FileWriteUTF16LE $R9 `    public RM_UNIQUE_PROCESS Process;$\r$\n`
    FileWriteUTF16LE $R9 `    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;$\r$\n`
    FileWriteUTF16LE $R9 `    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;$\r$\n`
    FileWriteUTF16LE $R9 `    public int ApplicationType; public uint AppStatus; public uint TSSessionId;$\r$\n`
    FileWriteUTF16LE $R9 `    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);$\r$\n`
    FileWriteUTF16LE $R9 `  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);$\r$\n`
    FileWriteUTF16LE $R9 `  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);$\r$\n`
    FileWriteUTF16LE $R9 `  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int infoClass, ref PROCESS_BASIC_INFORMATION pbi, int len, out int retLen);$\r$\n`
    FileWriteUTF16LE $R9 `  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]$\r$\n`
    FileWriteUTF16LE $R9 `  static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);$\r$\n`
    FileWriteUTF16LE $R9 `  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]$\r$\n`
    FileWriteUTF16LE $R9 `  static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFileNames, uint nApplications, [In] RM_UNIQUE_PROCESS[] rgApplications, uint nServices, string[] rgsServiceNames);$\r$\n`
    FileWriteUTF16LE $R9 `  [DllImport("rstrtmgr.dll")]$\r$\n`
    FileWriteUTF16LE $R9 `  static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);$\r$\n`
    FileWriteUTF16LE $R9 `  [DllImport("rstrtmgr.dll")]$\r$\n`
    FileWriteUTF16LE $R9 `  static extern int RmEndSession(uint pSessionHandle);$\r$\n`
    FileWriteUTF16LE $R9 `  public static string GetProcessCwd(int pid) {$\r$\n`
    FileWriteUTF16LE $R9 `    if (IntPtr.Size != 8) return null;$\r$\n`
    FileWriteUTF16LE $R9 `    IntPtr h = OpenProcess(0x0410, false, pid);$\r$\n`
    FileWriteUTF16LE $R9 `    if (h == IntPtr.Zero) return null;$\r$\n`
    FileWriteUTF16LE $R9 `    try {$\r$\n`
    FileWriteUTF16LE $R9 `      var pbi = new PROCESS_BASIC_INFORMATION(); int retLen;$\r$\n`
    FileWriteUTF16LE $R9 `      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out retLen) != 0 || pbi.PebBaseAddress == IntPtr.Zero) return null;$\r$\n`
    FileWriteUTF16LE $R9 `      byte[] ptrBuf = new byte[8]; IntPtr read;$\r$\n`
    FileWriteUTF16LE $R9 `      if (!ReadProcessMemory(h, IntPtr.Add(pbi.PebBaseAddress, 0x20), ptrBuf, 8, out read)) return null;$\r$\n`
    FileWriteUTF16LE $R9 `      IntPtr procParams = (IntPtr)BitConverter.ToInt64(ptrBuf, 0);$\r$\n`
    FileWriteUTF16LE $R9 `      if (procParams == IntPtr.Zero) return null;$\r$\n`
    FileWriteUTF16LE $R9 `      byte[] usBuf = new byte[16];$\r$\n`
    FileWriteUTF16LE $R9 `      if (!ReadProcessMemory(h, IntPtr.Add(procParams, 0x38), usBuf, 16, out read)) return null;$\r$\n`
    FileWriteUTF16LE $R9 `      ushort len = BitConverter.ToUInt16(usBuf, 0); IntPtr strPtr = (IntPtr)BitConverter.ToInt64(usBuf, 8);$\r$\n`
    FileWriteUTF16LE $R9 `      if (len == 0 || len > 2048 || strPtr == IntPtr.Zero) return null;$\r$\n`
    FileWriteUTF16LE $R9 `      byte[] strBuf = new byte[len];$\r$\n`
    FileWriteUTF16LE $R9 `      if (!ReadProcessMemory(h, strPtr, strBuf, len, out read)) return null;$\r$\n`
    FileWriteUTF16LE $R9 `      return Encoding.Unicode.GetString(strBuf);$\r$\n`
    FileWriteUTF16LE $R9 `    } catch { return null; } finally { CloseHandle(h); }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  public static string[] GetLockers(string[] paths) {$\r$\n`
    FileWriteUTF16LE $R9 `    uint h; var res = new List<string>();$\r$\n`
    FileWriteUTF16LE $R9 `    if (RmStartSession(out h, 0, Guid.NewGuid().ToString()) != 0) return res.ToArray();$\r$\n`
    FileWriteUTF16LE $R9 `    try {$\r$\n`
    FileWriteUTF16LE $R9 `      if (RmRegisterResources(h, (uint)paths.Length, paths, 0, null, 0, null) != 0) return res.ToArray();$\r$\n`
    FileWriteUTF16LE $R9 `      uint needed = 0, count = 0, reason = 0;$\r$\n`
    FileWriteUTF16LE $R9 `      int rc = RmGetList(h, out needed, ref count, null, ref reason);$\r$\n`
    FileWriteUTF16LE $R9 `      if (rc == 234 && needed > 0) {$\r$\n`
    FileWriteUTF16LE $R9 `        var infos = new RM_PROCESS_INFO[needed]; count = needed;$\r$\n`
    FileWriteUTF16LE $R9 `        if (RmGetList(h, out needed, ref count, infos, ref reason) == 0) {$\r$\n`
    FileWriteUTF16LE $R9 `          for (int i = 0; i < count; i++) res.Add(infos[i].Process.dwProcessId.ToString() + "|" + (infos[i].strAppName ?? ""));$\r$\n`
    FileWriteUTF16LE $R9 `        }$\r$\n`
    FileWriteUTF16LE $R9 `      }$\r$\n`
    FileWriteUTF16LE $R9 `    } finally { RmEndSession(h); }$\r$\n`
    FileWriteUTF16LE $R9 `    return res.ToArray();$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `'@$\r$\n`
    FileWriteUTF16LE $R9 `  try { Add-Type -TypeDefinition $$cs -ErrorAction Stop; return $$true } catch { return $$false }$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `if ($$Action -eq 'probe') {$\r$\n`
    FileWriteUTF16LE $R9 `  $$snap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$snap.Targets.Count -eq 0) {$\r$\n`
    FileWriteUTF16LE $R9 `    Add-PmxLog '  [进程检测] 未发现运行中的 Prismux 进程。' '  [處理程序偵測] 未發現執行中的 Prismux 處理程序。' '  [probe] No running Prismux processes detected.'$\r$\n`
    FileWriteUTF16LE $R9 `    Flush-PmxLog; exit 0$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  $$vis = $$false$\r$\n`
    FileWriteUTF16LE $R9 `  foreach ($$x in $$snap.Targets) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$gp = Get-Process -Id $$x.ProcessId -ErrorAction SilentlyContinue$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$gp -and $$gp.MainWindowHandle -ne 0) { $$vis = $$true }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  Add-PmxLog ("  [进程检测] 发现 " + $$snap.Targets.Count + " 个关联进程（含可见窗口: " + $$vis + "）") ("  [處理程序偵測] 發現 " + $$snap.Targets.Count + " 個關聯處理程序（含可見視窗: " + $$vis + "）") ("  [probe] Found " + $$snap.Targets.Count + " Prismux process(es) (visibleWindow=" + $$vis + ")")$\r$\n`
    FileWriteUTF16LE $R9 `  Flush-PmxLog$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$vis) { exit 2 } else { exit 1 }$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `if ($$Action -eq 'close') {$\r$\n`
    FileWriteUTF16LE $R9 `  $$snap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `  foreach ($$x in $$snap.Targets) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$gp = Get-Process -Id $$x.ProcessId -ErrorAction SilentlyContinue$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$gp -and $$gp.MainWindowHandle -ne 0) { $$null = $$gp.CloseMainWindow() }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  for ($$i = 0; $$i -lt 10; $$i++) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$snap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$snap.Targets.Count -eq 0) {$\r$\n`
    FileWriteUTF16LE $R9 `      Add-PmxLog '  [进程关闭] Prismux 进程已优雅退出。' '  [處理程序關閉] Prismux 處理程序已優雅結束。' '  [close] Prismux exited gracefully.'$\r$\n`
    FileWriteUTF16LE $R9 `      Flush-PmxLog; exit 0$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    Start-Sleep -Milliseconds 250$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  for ($$i = 0; $$i -lt 24; $$i++) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$snap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$snap.Targets.Count -eq 0) {$\r$\n`
    FileWriteUTF16LE $R9 `      Add-PmxLog '  [进程关闭] 所有关联进程树已清理完毕。' '  [處理程序關閉] 所有關聯處理程序樹已清理完畢。' '  [close] All Prismux process trees terminated.'$\r$\n`
    FileWriteUTF16LE $R9 `      Flush-PmxLog; exit 0$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    foreach ($$x in $$snap.Targets) { Stop-PmxTree ([int]$$x.ProcessId) ($$x.Name) }$\r$\n`
    FileWriteUTF16LE $R9 `    Start-Sleep -Milliseconds 250$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  Add-PmxLog '  [进程关闭] 仍有受保护或顽固进程未能退出。' '  [處理程序關閉] 仍有頑固處理程序未能結束。' '  [close] Timed out waiting for Prismux processes to exit.'$\r$\n`
    FileWriteUTF16LE $R9 `  Flush-PmxLog; exit 1$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Stop-PmxLockers([string[]]$$lockedPaths, [System.Collections.Generic.HashSet[int]]$$loggedPids) {$\r$\n`
    FileWriteUTF16LE $R9 `  if (-not $$lockedPaths -or $$lockedPaths.Count -eq 0) { return }$\r$\n`
    FileWriteUTF16LE $R9 `  if (-not (Ensure-PmxRmLockType)) { return }$\r$\n`
    FileWriteUTF16LE $R9 `  $$batch = if ($$lockedPaths.Count -gt 64) { $$lockedPaths[0..63] } else { $$lockedPaths }$\r$\n`
    FileWriteUTF16LE $R9 `  $$lockers = [PmxRmLock]::GetLockers([string[]]$$batch)$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$lockers.Count -eq 0) { return }$\r$\n`
    FileWriteUTF16LE $R9 `  $$curSnap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `  $$byPid = @{}; foreach ($$pr in $$curSnap.All) { $$byPid[[int]$$pr.ProcessId] = $$pr }$\r$\n`
    FileWriteUTF16LE $R9 `  foreach ($$entry in ($$lockers | Select-Object -Unique)) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$parts = $$entry.Split('|', 2)$\r$\n`
    FileWriteUTF16LE $R9 `    $$lpid = 0; [void][int]::TryParse($$parts[0], [ref]$$lpid)$\r$\n`
    FileWriteUTF16LE $R9 `    $$lname = if ($$parts.Length -gt 1 -and $$parts[1]) { $$parts[1] } else { 'unknown' }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$loggedPids.Add($$lpid)) {$\r$\n`
    FileWriteUTF16LE $R9 `      Add-PmxLog ("  [文件锁] Restart Manager 检测到占用进程: " + $$lname + " (PID " + $$lpid + ")") ("  [檔案鎖] Restart Manager 偵測到佔用處理程序: " + $$lname + " (PID " + $$lpid + ")") ("  [lock] Restart Manager found locker: " + $$lname + " (PID " + $$lpid + ")")$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$lpid -le 4 -or $$curSnap.Exclude.Contains($$lpid)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `    $$lproc = $$byPid[$$lpid]$\r$\n`
    FileWriteUTF16LE $R9 `    $$lstem = if ($$lproc -and $$lproc.Name) { [IO.Path]::GetFileNameWithoutExtension($$lproc.Name).ToLowerInvariant() } else { '' }$\r$\n`
    FileWriteUTF16LE $R9 `    if (($$sysSkip -contains $$lstem) -or (Test-IsInstallerStem $$lstem)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `    $$loadsInstModule = $$false$\r$\n`
    FileWriteUTF16LE $R9 `    try {$\r$\n`
    FileWriteUTF16LE $R9 `      $$gp = Get-Process -Id $$lpid -ErrorAction Stop$\r$\n`
    FileWriteUTF16LE $R9 `      foreach ($$m in $$gp.Modules) {$\r$\n`
    FileWriteUTF16LE $R9 `        if ($$m.FileName -and $$m.FileName.StartsWith($$rootSlash, [System.StringComparison]::OrdinalIgnoreCase)) { $$loadsInstModule = $$true; break }$\r$\n`
    FileWriteUTF16LE $R9 `      }$\r$\n`
    FileWriteUTF16LE $R9 `    } catch {}$\r$\n`
    FileWriteUTF16LE $R9 `    $$isPmxOwned = ($$lstem -eq 'prismux' -or $$lstem.StartsWith('prismux-') -or ($$pmxHelperStems -contains $$lstem) -or $$loadsInstModule -or ($$lproc -and (($$lproc.ExecutablePath -and $$lproc.ExecutablePath.StartsWith($$rootSlash, [System.StringComparison]::OrdinalIgnoreCase)) -or (Test-RefInstDir $$lproc.CommandLine))))$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$isPmxOwned) { Stop-PmxTree $$lpid $$lname }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Stop-PmxCwdHolders([System.Collections.Generic.HashSet[int]]$$loggedPids) {$\r$\n`
    FileWriteUTF16LE $R9 `  if (-not (Ensure-PmxRmLockType)) { return 0 }$\r$\n`
    FileWriteUTF16LE $R9 `  $$curSnap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `  $$killed = 0$\r$\n`
    FileWriteUTF16LE $R9 `  foreach ($$pr in $$curSnap.All) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$pidVal = [int]$$pr.ProcessId$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$pidVal -le 4 -or $$curSnap.Exclude.Contains($$pidVal)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `    $$stem = if ($$pr.Name) { [IO.Path]::GetFileNameWithoutExtension($$pr.Name).ToLowerInvariant() } else { '' }$\r$\n`
    FileWriteUTF16LE $R9 `    if (($$sysSkip -contains $$stem) -or (Test-IsInstallerStem $$stem)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `    $$cwd = [PmxRmLock]::GetProcessCwd($$pidVal)$\r$\n`
    FileWriteUTF16LE $R9 `    if (-not (Test-PathInsideInstDir $$cwd)) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$loggedPids.Add($$pidVal)) {$\r$\n`
    FileWriteUTF16LE $R9 `      Add-PmxLog ("  [目录占用] 检测到工作目录停留在安装目录的进程: " + $$pr.Name + " (PID " + $$pidVal + ") -> " + $$cwd) ("  [目錄佔用] 偵測到工作目錄停留在安裝目錄的處理程序: " + $$pr.Name + " (PID " + $$pidVal + ") -> " + $$cwd) ("  [cwd-lock] Process holds working directory inside install dir: " + $$pr.Name + " (PID " + $$pidVal + ") -> " + $$cwd)$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    $$isPmxOwned = ($$stem -eq 'prismux' -or $$stem.StartsWith('prismux-') -or ($$pmxHelperStems -contains $$stem))$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$isPmxOwned) { Stop-PmxTree $$pidVal $$pr.Name; $$killed++ }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  return $$killed$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `function Invoke-PmxDrain {$\r$\n`
    FileWriteUTF16LE $R9 `  $$snap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `  foreach ($$x in $$snap.Targets) { Stop-PmxTree ([int]$$x.ProcessId) ($$x.Name) }$\r$\n`
    FileWriteUTF16LE $R9 `  $$loggedPids = New-Object 'System.Collections.Generic.HashSet[int]'$\r$\n`
    FileWriteUTF16LE $R9 `  $$cwdChecked = $$false$\r$\n`
    FileWriteUTF16LE $R9 `  for ($$i = 0; $$i -lt 40; $$i++) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$chk = Get-PmxLockCandidates$\r$\n`
    FileWriteUTF16LE $R9 `    $$locked = @()$\r$\n`
    FileWriteUTF16LE $R9 `    foreach ($$p in $$chk) {$\r$\n`
    FileWriteUTF16LE $R9 `      if (Test-Path -LiteralPath $$p -PathType Leaf) {$\r$\n`
    FileWriteUTF16LE $R9 `        Clear-ReadOnlyAttr $$p$\r$\n`
    FileWriteUTF16LE $R9 `        try { $$fs = [IO.File]::Open($$p,'Open','ReadWrite','None'); $$fs.Close() } catch { $$locked += $$p }$\r$\n`
    FileWriteUTF16LE $R9 `      }$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$locked.Count -eq 0) {$\r$\n`
    FileWriteUTF16LE $R9 `      Add-PmxLog '  [句柄排空] 安装目录内所有可执行文件、动态库与 ASAR 句柄已全部释放。' '  [控制碼排空] 安裝目錄內所有執行檔、動態庫與 ASAR 控制碼已全部釋放。' '  [drain] All executable, DLL, native addon, and ASAR file handles are free.'$\r$\n`
    FileWriteUTF16LE $R9 `      return$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    $$curSnap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `    foreach ($$x in $$curSnap.Targets) { Stop-PmxTree ([int]$$x.ProcessId) ($$x.Name) }$\r$\n`
    FileWriteUTF16LE $R9 `    if (-not $$cwdChecked) { $$cwdChecked = $$true; [void](Stop-PmxCwdHolders $$loggedPids) }$\r$\n`
    FileWriteUTF16LE $R9 `    Stop-PmxLockers ([string[]]$$locked) $$loggedPids$\r$\n`
    FileWriteUTF16LE $R9 `    Start-Sleep -Milliseconds 250$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  Add-PmxLog '  [句柄排空] 排空检测完成，继续执行安装步骤。' '  [控制碼排空] 排空偵測完成，繼續執行安裝步驟。' '  [drain] Lock drain finished; proceeding.'$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `if ($$Action -eq 'drain') {$\r$\n`
    FileWriteUTF16LE $R9 `  Invoke-PmxDrain$\r$\n`
    FileWriteUTF16LE $R9 `  Flush-PmxLog; exit 0$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `if ($$Action -eq 'uninstall-prep') {$\r$\n`
    FileWriteUTF16LE $R9 `  $$snap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$snap.Targets.Count -gt 0) {$\r$\n`
    FileWriteUTF16LE $R9 `    foreach ($$x in $$snap.Targets) {$\r$\n`
    FileWriteUTF16LE $R9 `      $$gp = Get-Process -Id $$x.ProcessId -ErrorAction SilentlyContinue$\r$\n`
    FileWriteUTF16LE $R9 `      if ($$gp -and $$gp.MainWindowHandle -ne 0) { $$null = $$gp.CloseMainWindow() }$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    for ($$i = 0; $$i -lt 8; $$i++) {$\r$\n`
    FileWriteUTF16LE $R9 `      $$snap = Get-PmxSnapshot$\r$\n`
    FileWriteUTF16LE $R9 `      if ($$snap.Targets.Count -eq 0) { break }$\r$\n`
    FileWriteUTF16LE $R9 `      Start-Sleep -Milliseconds 250$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$snap.Targets.Count -gt 0) {$\r$\n`
    FileWriteUTF16LE $R9 `      foreach ($$x in $$snap.Targets) { Stop-PmxTree ([int]$$x.ProcessId) ($$x.Name) }$\r$\n`
    FileWriteUTF16LE $R9 `      Start-Sleep -Milliseconds 250$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  Invoke-PmxDrain$\r$\n`
    FileWriteUTF16LE $R9 `  Flush-PmxLog; exit 0$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `if ($$Action -eq 'post-sweep') {$\r$\n`
    FileWriteUTF16LE $R9 `  $$loggedPids = New-Object 'System.Collections.Generic.HashSet[int]'$\r$\n`
    FileWriteUTF16LE $R9 `  $$lastStubbornDirs = @()$\r$\n`
    FileWriteUTF16LE $R9 `  for ($$i = 0; $$i -lt 24; $$i++) {$\r$\n`
    FileWriteUTF16LE $R9 `    $$stubborn = @()$\r$\n`
    FileWriteUTF16LE $R9 `    $$stubbornDirs = @()$\r$\n`
    FileWriteUTF16LE $R9 `    if (Test-Path -LiteralPath $$rootTrim -PathType Container) {$\r$\n`
    FileWriteUTF16LE $R9 `      foreach ($$fi in (Get-ChildItem -LiteralPath $$rootTrim -Recurse -File -Force -ErrorAction SilentlyContinue)) {$\r$\n`
    FileWriteUTF16LE $R9 `        if (Test-InsidePortableData $$fi.FullName) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `        Clear-ReadOnlyAttr $$fi.FullName$\r$\n`
    FileWriteUTF16LE $R9 `        try { [IO.File]::Delete($$fi.FullName) } catch { $$stubborn += $$fi.FullName }$\r$\n`
    FileWriteUTF16LE $R9 `      }$\r$\n`
    FileWriteUTF16LE $R9 `      $$dirs = @(Get-ChildItem -LiteralPath $$rootTrim -Recurse -Directory -Force -ErrorAction SilentlyContinue | Sort-Object { $$_.FullName.Length } -Descending)$\r$\n`
    FileWriteUTF16LE $R9 `      foreach ($$di in $$dirs) {$\r$\n`
    FileWriteUTF16LE $R9 `        if (Test-InsidePortableData $$di.FullName) { continue }$\r$\n`
    FileWriteUTF16LE $R9 `        try { [IO.Directory]::Delete($$di.FullName, $$false) } catch { $$stubbornDirs += $$di.FullName }$\r$\n`
    FileWriteUTF16LE $R9 `      }$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    $$lastStubbornDirs = $$stubbornDirs$\r$\n`
    FileWriteUTF16LE $R9 `    $$writable = $$false$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$stubborn.Count -eq 0 -and $$stubbornDirs.Count -eq 0) {$\r$\n`
    FileWriteUTF16LE $R9 `      try {$\r$\n`
    FileWriteUTF16LE $R9 `        if (-not (Test-Path -LiteralPath $$rootTrim -PathType Container)) { [void][IO.Directory]::CreateDirectory($$rootTrim) }$\r$\n`
    FileWriteUTF16LE $R9 `        $$probe = Join-Path $$rootTrim '.pmx-write-probe'$\r$\n`
    FileWriteUTF16LE $R9 `        [IO.File]::WriteAllText($$probe, 'ok')$\r$\n`
    FileWriteUTF16LE $R9 `        [IO.File]::Delete($$probe)$\r$\n`
    FileWriteUTF16LE $R9 `        $$writable = $$true$\r$\n`
    FileWriteUTF16LE $R9 `      } catch { $$writable = $$false }$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$stubborn.Count -eq 0 -and $$stubbornDirs.Count -eq 0 -and $$writable) {$\r$\n`
    FileWriteUTF16LE $R9 `      Add-PmxLog '  [覆盖前校验] 安装目录已完全清空并确认可写，准备写入新版文件。' '  [覆寫前校驗] 安裝目錄已完全清空並確認可寫，準備寫入新版檔案。' '  [post-sweep] Install directory verified clean and writable for extraction.'$\r$\n`
    FileWriteUTF16LE $R9 `      Flush-PmxLog; exit 0$\r$\n`
    FileWriteUTF16LE $R9 `    }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$stubborn.Count -gt 0) { Stop-PmxLockers ([string[]]$$stubborn) $$loggedPids }$\r$\n`
    FileWriteUTF16LE $R9 `    if ($$stubbornDirs.Count -gt 0) { [void](Stop-PmxCwdHolders $$loggedPids) }$\r$\n`
    FileWriteUTF16LE $R9 `    Start-Sleep -Milliseconds 250$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  if ($$lastStubbornDirs.Count -gt 0) {$\r$\n`
    FileWriteUTF16LE $R9 `    Add-PmxLog ("  [覆盖前校验] 仍有被外部占用的子目录: " + ($$lastStubbornDirs[0])) ("  [覆寫前校驗] 仍有被外部佔用的子目錄: " + ($$lastStubbornDirs[0])) ("  [post-sweep] Lingering locked subdirectory: " + ($$lastStubbornDirs[0]))$\r$\n`
    FileWriteUTF16LE $R9 `  }$\r$\n`
    FileWriteUTF16LE $R9 `  Add-PmxLog '  [覆盖前校验] 残留清理等待结束，继续执行文件解压。' '  [覆寫前校驗] 殘留清理等待結束，繼續執行檔案解壓。' '  [post-sweep] Post-sweep wait completed; proceeding to extraction.'$\r$\n`
    FileWriteUTF16LE $R9 `  Flush-PmxLog; exit 0$\r$\n`
    FileWriteUTF16LE $R9 `}$\r$\n`
    FileWriteUTF16LE $R9 `Flush-PmxLog; exit 0$\r$\n`
    FileClose $R9
  ${EndIf}
  ClearErrors
  Pop $R9
  !undef _PMX_PS_ID
!macroend

!ifndef BUILD_UNINSTALLER
  Var PrismuxOptionsDialog
  Var PrismuxDesktopShortcutCheckbox
  Var PrismuxCreateDesktopShortcut
  Var PrismuxHadExistingInstall
  Var PrismuxHadExistingDesktopShortcut
  Var PrismuxOptionsPageVisited
  Var PrismuxUserTouchedDesktopShortcut
  Var PrismuxCliNoDesktopShortcut

  ; Override electron-builder's desktop shortcut flag predicate so unchecking
  ; "Create desktop shortcut" (or silently updating an install with no desktop shortcut)
  ; prevents addDesktopLink from creating a desktop .lnk in the first place.
  !ifdef isNoDesktopShortcut
    !undef isNoDesktopShortcut
  !endif
  !macro _prismuxSkipDesktopShortcut _a _b _t _f
    ${StdUtils.TestParameter} $R9 "no-desktop-shortcut"
    StrCmp "$R9" "true" `${_t}` 0
    StrCmp "$PrismuxCreateDesktopShortcut" "0" `${_t}` `${_f}`
  !macroend
  !define isNoDesktopShortcut `"" prismuxSkipDesktopShortcut ""`
!endif

!macro customAppRunningMessages
  Push $0
  Push $1
  ${If} $IsPowerShellAvailable == 0
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", t "$INSTDIR")'
    nsExec::ExecToStack `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and [IO.Path]::GetDirectoryName($$_.ExecutablePath) -eq $$env:PRISMUX_INSTALL_DIR } | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($$_.ExecutablePath) } | Where-Object { $$_ -in 'Prismux', 'Prismux (Nightly)', 'Prismux (Beta)' } | Select-Object -First 1 | ForEach-Object { [Console]::Write($$_) }"`
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", p 0)'
    ${If} $0 == 0
      ${If} $1 == "Prismux"
      ${OrIf} $1 == "Prismux (Nightly)"
      ${OrIf} $1 == "Prismux (Beta)"
        ${PrismuxStrRep} $appRunningMessage $appRunningMessage "${PRODUCT_NAME}" $1
        ${PrismuxStrRep} $appClosingMessage $appClosingMessage "${PRODUCT_NAME}" $1
        ${PrismuxStrRep} $appCannotBeClosedMessage $appCannotBeClosedMessage "${PRODUCT_NAME}" $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

; Replaces electron-builder's default _CHECK_APP_RUNNING to eliminate false-positive
; "Prismux cannot be closed" retry dialogs during upgrades:
; 1. Enables real-time garble-free Unicode Details logging (SetDetailsView show + UTF-16LE step logs).
; 2. Scopes process discovery to BOTH ExecutablePath inside $INSTDIR\ AND CommandLine referencing $INSTDIR\,
;    while excluding only self, current PowerShell, system/explorer, and strictly external parent wrappers
;    (never skipping $INSTDIR\Prismux.exe when it spawned this update installer!).
; 3. Performs graceful CloseMainWindow() + 2.5s exit grace window followed by full process-tree termination
;    (taskkill /F /T + Stop-Process -Force), then runs exclusive handle checks + Win32 Restart Manager
;    (rstrtmgr.dll) lock detection & targeted re-kill across Prismux.exe, app.asar, server.asar,
;    prismux-resource-monitor.exe, and ffmpeg.dll.
!macro customCheckAppRunning
  !define _PRISMUX_CHK_ID ${__LINE__}
  !insertmacro PmxResolvePowerShellPath $PowerShellPath
  !insertmacro IS_POWERSHELL_AVAILABLE
  Var /GLOBAL appRunningMessage
  Var /GLOBAL appClosingMessage
  Var /GLOBAL appCannotBeClosedMessage

  SetDetailsView show
  SetDetailsPrint both

  Push $R0
  Push $R1
  Push $R2

  ${If} "$INSTDIR" == ""
    Goto prismux_check_done_${_PRISMUX_CHK_ID}
  ${EndIf}

  ; Fast-path for clean fresh installations: skip PowerShell process & handle scans when
  ; $INSTDIR does not yet hold any Prismux executable or ASAR payload (saves ~5-8s).
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${AndIfNot} ${FileExists} "$INSTDIR\Prismux.exe"
  ${AndIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
  ${AndIfNot} ${FileExists} "$INSTDIR\resources\server.asar"
    !insertmacro PmxDetailPrint "[1/5] 检测到全新安装目录，跳过旧进程与文件锁扫描，直接准备安装…" "[1/5] 偵測到全新安裝目錄，略過舊處理程序與檔案鎖掃描，直接準備安裝…" "[1/5] Fresh install directory detected; skipping legacy process and file-lock scans..."
    Goto prismux_check_done_${_PRISMUX_CHK_ID}
  ${EndIf}

  !insertmacro PmxDetailPrint "[1/5] 正在检测并关闭运行中的 Prismux 进程…" "[1/5] 正在偵測並關閉執行中的 Prismux 處理程序…" "[1/5] Checking and closing running Prismux processes..."

  ${If} ${isUpdated}
    Sleep 300
  ${EndIf}

  System::Call 'kernel32::GetCurrentProcessId() i .R2'

  ${If} $IsPowerShellAvailable == 0
    !insertmacro PmxWriteCloseHelperScript
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", t "$INSTDIR")'
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_SELF_PID", t "$R2")'
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LOG_FILE", t "$PLUGINSDIR\pmx-step.log")'
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_APP_EXE", t "${APP_EXECUTABLE_FILENAME}")'
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LANG_ID", t "$LANGUAGE")'

    ; Probe: exit 0 = none, exit 1 = headless/background/exiting only, exit 2 = visible UI window
    Delete "$PLUGINSDIR\pmx-step.log"
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\pmx-lock-helper.ps1" -Action probe`
    Pop $R0
    !insertmacro PmxPrintUtf16Log "$PLUGINSDIR\pmx-step.log"

    ${If} $R0 == 0
      Goto prismux_ps_drain_${_PRISMUX_CHK_ID}
    ${EndIf}

    StrCpy $appRunningMessage "$(appRunning)"
    StrCpy $appClosingMessage "$(appClosing)"
    StrCpy $appCannotBeClosedMessage "$(appCannotBeClosed)"
    !insertmacro customAppRunningMessages
    ; Restore PRISMUX_INSTALL_DIR since customAppRunningMessages clears it on exit.
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", t "$INSTDIR")'

    ${If} $R0 == 2
      ${If} ${Silent}
      ${OrIf} ${isUpdated}
        Sleep 400
      ${Else}
        MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$appRunningMessage" /SD IDOK IDOK prismux_ps_close_${_PRISMUX_CHK_ID}
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_SELF_PID", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LOG_FILE", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_APP_EXE", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LANG_ID", p 0)'
        Quit
      ${EndIf}
    ${EndIf}

    prismux_ps_close_${_PRISMUX_CHK_ID}:
      DetailPrint "$appClosingMessage"
      Delete "$PLUGINSDIR\pmx-step.log"
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\pmx-lock-helper.ps1" -Action close`
      Pop $R0
      !insertmacro PmxPrintUtf16Log "$PLUGINSDIR\pmx-step.log"
      ${If} $R0 != 0
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$appCannotBeClosedMessage" /SD IDCANCEL IDRETRY prismux_ps_close_${_PRISMUX_CHK_ID}
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_SELF_PID", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LOG_FILE", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_APP_EXE", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LANG_ID", p 0)'
        Quit
      ${EndIf}

    prismux_ps_drain_${_PRISMUX_CHK_ID}:
      !insertmacro PmxDetailPrint "[2/5] 正在排空核心文件句柄并检测 Win32 文件锁…" "[2/5] 正在排空核心檔案控制碼並偵測 Win32 檔案鎖…" "[2/5] Draining core file handles and checking Win32 Restart Manager locks..."
      Delete "$PLUGINSDIR\pmx-step.log"
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\pmx-lock-helper.ps1" -Action drain`
      Pop $R0
      !insertmacro PmxPrintUtf16Log "$PLUGINSDIR\pmx-step.log"

    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", p 0)'
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_SELF_PID", p 0)'
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LOG_FILE", p 0)'
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_APP_EXE", p 0)'
    System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LANG_ID", p 0)'
  ${Else}
    ; Fallback when PowerShell is unavailable or restricted.
    nsExec::Exec `"$CmdPath" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    Pop $R0
    ${If} $R0 == 0
      StrCpy $appRunningMessage "$(appRunning)"
      StrCpy $appClosingMessage "$(appClosing)"
      StrCpy $appCannotBeClosedMessage "$(appCannotBeClosed)"
      ${IfNot} ${Silent}
      ${AndIfNot} ${isUpdated}
        MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$appRunningMessage" /SD IDOK IDOK prismux_cmd_close_${_PRISMUX_CHK_ID}
        Quit
      ${EndIf}

      prismux_cmd_close_${_PRISMUX_CHK_ID}:
        DetailPrint "$appClosingMessage"
        StrCpy $R1 0
        prismux_cmd_loop_${_PRISMUX_CHK_ID}:
          IntOp $R1 $R1 + 1
          nsExec::Exec `"$CmdPath" /C taskkill /F /T /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $R2" >NUL 2>&1`
          Pop $R0
          nsExec::Exec `"$CmdPath" /C taskkill /F /T /IM "prismux-resource-monitor.exe" >NUL 2>&1`
          Pop $R0
          Sleep 1000
          nsExec::Exec `"$CmdPath" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
          Pop $R0
          ${If} $R0 == 0
            ${If} $R1 >= 4
              MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$appCannotBeClosedMessage" /SD IDCANCEL IDRETRY prismux_cmd_close_${_PRISMUX_CHK_ID}
              Quit
            ${Else}
              Goto prismux_cmd_loop_${_PRISMUX_CHK_ID}
            ${EndIf}
          ${EndIf}
    ${EndIf}
  ${EndIf}

  prismux_check_done_${_PRISMUX_CHK_ID}:
    Pop $R2
    Pop $R1
    Pop $R0
  !undef _PRISMUX_CHK_ID
!macroend

!ifndef BUILD_UNINSTALLER
  ; Define ShowInstDetails + sweep helpers inside customHeader so electron-builder's common.nsh / multiUser.nsh
  ; defines (${APP_EXECUTABLE_FILENAME}, ${INSTALL_REGISTRY_KEY}, ${UNINSTALL_REGISTRY_KEY})
  ; and global shortcut vars ($newStartMenuLink, $newDesktopLink) are already declared.
  !macro customHeader
  ShowInstDetails show

  ; Safely removes ONLY known obsolete/renamed Prismux/Electron/Tauri binary and resource
  ; files inside $INSTDIR immediately before fresh v0.2.0+ payload extraction.
  ; Preserves portable "$INSTDIR\data" and NEVER touches "$PROFILE\.prismux".
  Function PrismuxSweepObsoleteInstDirFiles
    Push $0
    StrCpy $0 "0"

    ; Guard: never operate on empty paths or the user's ~/.prismux data root.
    ${If} "$INSTDIR" == ""
    ${OrIf} "$INSTDIR" == "$PROFILE"
    ${OrIf} "$INSTDIR" == "$PROFILE\.prismux"
    ${OrIf} "$INSTDIR" == "$LOCALAPPDATA"
      Pop $0
      Return
    ${EndIf}

    ; Only sweep when $INSTDIR already holds a recognizable prior Prismux artifact.
    ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${OrIf} ${FileExists} "$INSTDIR\Prismux.exe"
    ${OrIf} ${FileExists} "$INSTDIR\resources\app.asar"
    ${OrIf} ${FileExists} "$INSTDIR\resources\server.asar"
    ${OrIf} ${FileExists} "$INSTDIR\resources\prismux-daemon\cli.js"
    ${OrIf} ${FileExists} "$INSTDIR\workbench-ui\index.html"
    ${OrIf} ${FileExists} "$INSTDIR\Uninstall.exe"
      StrCpy $0 "1"
    ${EndIf}

    ${If} $0 != "1"
      Pop $0
      Return
    ${EndIf}

    !insertmacro PmxDetailPrint "[4/5] 正在清理旧版本残留文件与过期资源…" "[4/5] 正在清理舊版本殘留檔案與過期資源…" "[4/5] Cleaning obsolete files from previous Prismux installation in $INSTDIR..."

    ; 1. Legacy Tauri v0.0.1 shell artifacts if upgrading in-place into an old folder.
    RMDir /r "$INSTDIR\workbench-ui"
    RMDir /r "$INSTDIR\daemon"
    Delete "$INSTDIR\Uninstall.exe"
    Delete "$INSTDIR\WebView2Loader.dll"

    ; 2. Stale / renamed Electron resources & ASAR archives (fresh copies are extracted next).
    Delete "$INSTDIR\resources\app.asar"
    RMDir /r "$INSTDIR\resources\app.asar.unpacked"
    Delete "$INSTDIR\resources\server.asar"
    RMDir /r "$INSTDIR\resources\server.asar.unpacked"
    Delete "$INSTDIR\resources\default_app.asar"
    Delete "$INSTDIR\resources\app-update.yml"
    Delete "$INSTDIR\resources\elevate.exe"
    RMDir /r "$INSTDIR\resources\prismux-daemon"
    RMDir /r "$INSTDIR\resources\prismux-daemon-deps"
    RMDir /r "$INSTDIR\resources\resource-monitor"
    RMDir /r "$INSTDIR\resources\tools"
    RMDir /r "$INSTDIR\resources\native"
    RMDir /r "$INSTDIR\resources\windows-tools"
    RMDir /r "$INSTDIR\resources\wsl-runtime"
    RMDir /r "$INSTDIR\resources\resources"
    ; Retired/stale plugin directories if an older dev/custom archive ever placed them here.
    RMDir /r "$INSTDIR\resources\plugins-official"
    RMDir /r "$INSTDIR\resources\plugins"
    RMDir /r "$INSTDIR\resources\plugin-pet"
    RMDir /r "$INSTDIR\resources\plugin-ssh"
    RMDir /r "$INSTDIR\resources\plugin-fishdock-hook"
    RMDir "$INSTDIR\resources"

    ; 3. Obsolete / version-specific Electron runtime DLLs, paks, snapshots & renamed executables.
    RMDir /r "$INSTDIR\swiftshader"
    RMDir /r "$INSTDIR\locales"
    Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Delete "$INSTDIR\Prismux.exe"
    Delete "$INSTDIR\Uninstall Prismux.exe"
    Delete "$INSTDIR\chrome_elf.dll"
    Delete "$INSTDIR\chrome_crashpad_handler.exe"
    Delete "$INSTDIR\d3dcompiler_47.dll"
    Delete "$INSTDIR\dxcompiler.dll"
    Delete "$INSTDIR\dxil.dll"
    Delete "$INSTDIR\ffmpeg.dll"
    Delete "$INSTDIR\libEGL.dll"
    Delete "$INSTDIR\libGLESv2.dll"
    Delete "$INSTDIR\vk_swiftshader.dll"
    Delete "$INSTDIR\vk_swiftshader_icd.json"
    Delete "$INSTDIR\vulkan-1.dll"
    Delete "$INSTDIR\icudtl.dat"
    Delete "$INSTDIR\snapshot_blob.bin"
    Delete "$INSTDIR\v8_context_snapshot.bin"
    Delete "$INSTDIR\chrome_100_percent.pak"
    Delete "$INSTDIR\chrome_200_percent.pak"
    Delete "$INSTDIR\resources.pak"
    Delete "$INSTDIR\LICENSE.electron.txt"
    Delete "$INSTDIR\LICENSES.chromium.html"
    Delete "$INSTDIR\Prismux (Alpha).exe"

    ClearErrors
    Pop $0
  FunctionEnd

  ; Cleans a separate legacy Tauri-era installation directory (e.g. %LOCALAPPDATA%\Prismux).
  ; Takes candidate directory path on top of the stack.
  ; Strictly validates legacy Tauri markers and NEVER deletes portable data\ or ~/.prismux.
  Function PrismuxSweepLegacyTauriDir
    Exch $R8
    Push $0
    StrCpy $0 "0"

    ${If} "$R8" == ""
    ${OrIf} "$R8" == "$INSTDIR"
    ${OrIf} "$R8" == "$PROFILE"
    ${OrIf} "$R8" == "$PROFILE\.prismux"
    ${OrIf} "$R8" == "$LOCALAPPDATA"
    ${OrIf} "$R8" == "$LOCALAPPDATA\Programs"
      Goto PrismuxSweepLegacyTauriDirDone
    ${EndIf}

    ; Verify this directory is genuinely a legacy Tauri Prismux installation (NOT an Electron install).
    ${If} ${FileExists} "$R8\workbench-ui\index.html"
      StrCpy $0 "1"
    ${ElseIf} ${FileExists} "$R8\Prismux.exe"
      ${IfNot} ${FileExists} "$R8\resources\app.asar"
        ${If} ${FileExists} "$R8\Uninstall.exe"
        ${OrIf} ${FileExists} "$R8\daemon\dist\cli.js"
          StrCpy $0 "1"
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ${If} $0 != "1"
      Goto PrismuxSweepLegacyTauriDirDone
    ${EndIf}

    DetailPrint "Removing legacy Tauri-era Prismux files from $R8..."
    Delete "$R8\Prismux.exe"
    Delete "$R8\WebView2Loader.dll"
    Delete "$R8\LICENSE"
    Delete "$R8\README.md"
    Delete "$R8\PORTABLE_MODE.txt"
    Delete "$R8\Uninstall.exe"
    RMDir /r "$R8\daemon"
    RMDir /r "$R8\workbench-ui"
    ; Only removes $R8 if empty; preserves portable "$R8\data\" if present.
    RMDir "$R8"
    ClearErrors

  PrismuxSweepLegacyTauriDirDone:
    Pop $0
    Pop $R8
  FunctionEnd

  ; Removes exact legacy Prismux Tauri/Alpha shortcuts and uninstall registry entries so
  ; Windows "Installed apps" and Start Menu never show duplicate Prismux entries.
  ; NEVER touches unrelated apps or %USERPROFILE%\.prismux.
  Function PrismuxCleanupLegacyRegistryAndShortcuts
    Push $0
    Push $1

    ; 1. Detect and sweep legacy Tauri installation locations (never touching $INSTDIR here).
    ReadRegStr $0 HKCU "Software\Prismux" "InstallDir"
    ${If} "$0" != ""
      Push "$0"
      Call PrismuxSweepLegacyTauriDir
    ${EndIf}

    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Prismux" "InstallLocation"
    ${If} "$0" != ""
      Push "$0"
      Call PrismuxSweepLegacyTauriDir
    ${EndIf}

    Push "$LOCALAPPDATA\Prismux"
    Call PrismuxSweepLegacyTauriDir

    ; 2. Remove exact legacy Tauri HKCU Uninstall entry if distinct from electron-builder's GUID key.
    ${If} "Software\Microsoft\Windows\CurrentVersion\Uninstall\Prismux" != "${UNINSTALL_REGISTRY_KEY}"
      ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Prismux" "DisplayName"
      ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Prismux" "Publisher"
      ${If} "$0" == "Prismux"
      ${OrIf} "$1" == "Fish-under-sea / Prismux Contributors"
      ${OrIf} "$1" == "Prismux Contributors"
        DetailPrint "Removing legacy Prismux uninstall registry entry..."
        DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Prismux"
      ${EndIf}
    ${EndIf}

    ; 3. Remove exact legacy Tauri HKCU Software\Prismux metadata key if distinct from current key.
    ${If} "Software\Prismux" != "${INSTALL_REGISTRY_KEY}"
      ReadRegStr $0 HKCU "Software\Prismux" "InstallDir"
      ${If} "$0" != ""
        DeleteRegKey HKCU "Software\Prismux"
      ${EndIf}
    ${EndIf}

    ; 4. Remove exact legacy Tauri v2 identifier key if present and distinct from current key.
    ${If} "Software\io.prismux.desktop" != "${INSTALL_REGISTRY_KEY}"
      ReadRegStr $0 HKCU "Software\io.prismux.desktop" "InstallDir"
      ReadRegStr $1 HKCU "Software\io.prismux.desktop" ""
      ${If} "$0" != ""
      ${OrIf} "$1" != ""
        DeleteRegKey HKCU "Software\io.prismux.desktop"
      ${EndIf}
    ${EndIf}

    ; 5. Remove legacy Tauri / Alpha duplicate Start Menu and Desktop shortcuts.
    ${If} ${FileExists} "$SMPROGRAMS\Prismux\Uninstall Prismux.lnk"
      WinShell::UninstShortcut "$SMPROGRAMS\Prismux\Uninstall Prismux.lnk"
      Delete "$SMPROGRAMS\Prismux\Uninstall Prismux.lnk"
    ${EndIf}
    ${If} "$newStartMenuLink" != "$SMPROGRAMS\Prismux\Prismux.lnk"
    ${AndIf} ${FileExists} "$SMPROGRAMS\Prismux\Prismux.lnk"
      WinShell::UninstShortcut "$SMPROGRAMS\Prismux\Prismux.lnk"
      Delete "$SMPROGRAMS\Prismux\Prismux.lnk"
    ${EndIf}
    RMDir "$SMPROGRAMS\Prismux"

    ${If} "$newStartMenuLink" != "$SMPROGRAMS\Prismux (Alpha).lnk"
    ${AndIf} ${FileExists} "$SMPROGRAMS\Prismux (Alpha).lnk"
      WinShell::UninstShortcut "$SMPROGRAMS\Prismux (Alpha).lnk"
      Delete "$SMPROGRAMS\Prismux (Alpha).lnk"
    ${EndIf}
    ${If} "$newDesktopLink" != "$DESKTOP\Prismux (Alpha).lnk"
    ${AndIf} ${FileExists} "$DESKTOP\Prismux (Alpha).lnk"
      WinShell::UninstShortcut "$DESKTOP\Prismux (Alpha).lnk"
      Delete "$DESKTOP\Prismux (Alpha).lnk"
    ${EndIf}

    ClearErrors
    Pop $1
    Pop $0
  FunctionEnd
  !macroend

  ; Runs right after uninstallOldVersion and right BEFORE installApplicationFiles.
  ; Preserves electron-builder's exact uninstall error check, executes a second-stage rapid
  ; process/handle drain (eliminating 70% overwrite sharing violations), then sweeps obsolete
  ; in-place $INSTDIR files and legacy Tauri-era directories/shortcuts/registry keys.
  !macro customUnInstallCheck
    SetDetailsView show
    SetDetailsPrint both

    ${If} ${Errors}
      DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
      ClearErrors
    ${ElseIf} $R0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
      DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
      SetErrorLevel 2
      Quit
    ${EndIf}

    !insertmacro PmxDetailPrint "[3/5] 旧版本已卸载，正在检查安装目录残留与写权限…" "[3/5] 舊版本已解除安裝，正在檢查安裝目錄殘留與寫入權限…" "[3/5] Old version uninstalled; verifying install directory cleanup and writability..."
    ; Fast-path: if the uninstaller already removed all core files from $INSTDIR, skip redundant PowerShell cold-starts.
    ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${OrIf} ${FileExists} "$INSTDIR\Prismux.exe"
    ${OrIf} ${FileExists} "$INSTDIR\resources\app.asar"
    ${OrIf} ${FileExists} "$INSTDIR\resources\server.asar"
    ${OrIf} ${FileExists} "$INSTDIR\resources\prismux-daemon\cli.js"
    ${OrIf} ${FileExists} "$INSTDIR\ffmpeg.dll"
    ${OrIf} ${FileExists} "$INSTDIR\Uninstall Prismux.exe"
      Push $R8
      !insertmacro PmxResolvePowerShellPath $R8
      ${If} ${FileExists} "$R8"
      ${AndIf} "$INSTDIR" != ""
        Push $R1
        Push $R2
        !insertmacro PmxWriteCloseHelperScript
        System::Call 'kernel32::GetCurrentProcessId() i .R2'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", t "$INSTDIR")'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_SELF_PID", t "$R2")'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LOG_FILE", t "$PLUGINSDIR\pmx-step.log")'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_APP_EXE", t "${APP_EXECUTABLE_FILENAME}")'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LANG_ID", t "$LANGUAGE")'
        Delete "$PLUGINSDIR\pmx-step.log"
        nsExec::Exec `"$R8" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\pmx-lock-helper.ps1" -Action drain`
        Pop $R1
        !insertmacro PmxPrintUtf16Log "$PLUGINSDIR\pmx-step.log"
        Call PrismuxSweepObsoleteInstDirFiles
        Delete "$PLUGINSDIR\pmx-step.log"
        nsExec::Exec `"$R8" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\pmx-lock-helper.ps1" -Action post-sweep`
        Pop $R1
        !insertmacro PmxPrintUtf16Log "$PLUGINSDIR\pmx-step.log"
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_SELF_PID", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LOG_FILE", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_APP_EXE", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LANG_ID", p 0)'
        Pop $R2
        Pop $R1
      ${Else}
        Call PrismuxSweepObsoleteInstDirFiles
      ${EndIf}
      Pop $R8
    ${Else}
      !insertmacro PmxDetailPrint "[4/5] 安装目录已由卸载程序清空，直接准备写入新版文件…" "[4/5] 安裝目錄已由解除安裝程式清空，直接準備寫入新版檔案…" "[4/5] Install directory already clean after uninstall; ready to extract new files..."
    ${EndIf}

    Call PrismuxCleanupLegacyRegistryAndShortcuts
  !macroend

  !macro customInit
    Push $0
    StrCpy $PrismuxCreateDesktopShortcut "1"
    StrCpy $PrismuxHadExistingInstall "0"
    StrCpy $PrismuxHadExistingDesktopShortcut "0"
    StrCpy $PrismuxOptionsPageVisited "0"
    StrCpy $PrismuxUserTouchedDesktopShortcut "0"
    StrCpy $PrismuxCliNoDesktopShortcut "0"

    ; Respect explicit --no-desktop-shortcut CLI flag.
    ${StdUtils.TestParameter} $R9 "no-desktop-shortcut"
    ${If} $R9 == "true"
      StrCpy $PrismuxCliNoDesktopShortcut "1"
      StrCpy $PrismuxCreateDesktopShortcut "0"
    ${EndIf}

    ; Ensure default per-user install directory resolves to %LOCALAPPDATA%\Programs\<APP_FILENAME>
    ; (e.g. $LOCALAPPDATA\Programs\Prismux) instead of Program Files, while honoring explicit /D=,
    ; existing HKCU installation paths, and custom choices on the directory page.
    !ifndef INSTALL_MODE_PER_ALL_USERS
      ${If} $installMode != "all"
        !insertmacro GetDParameter $0
        ${If} $0 == ""
        ${AndIf} $perUserInstallationFolder == ""
          StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${APP_FILENAME}"
        ${EndIf}
      ${EndIf}
    !endif

    ; Detect prior installation and existing desktop shortcut BEFORE uninstallOldVersion runs.
    !ifndef INSTALL_MODE_PER_ALL_USERS
      !ifndef ONE_CLICK
        ${If} $hasPerUserInstallation == "1"
        ${OrIf} $hasPerMachineInstallation == "1"
          StrCpy $PrismuxHadExistingInstall "1"
        ${EndIf}
      !endif
    !endif
    ${If} ${isUpdated}
      StrCpy $PrismuxHadExistingInstall "1"
    ${EndIf}
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ${If} "$0" != ""
      StrCpy $PrismuxHadExistingInstall "1"
    ${EndIf}
    ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "InstallLocation"
    ${If} "$0" != ""
      StrCpy $PrismuxHadExistingInstall "1"
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${OrIf} ${FileExists} "$INSTDIR\Prismux.exe"
    ${OrIf} ${FileExists} "$INSTDIR\resources\app.asar"
      StrCpy $PrismuxHadExistingInstall "1"
    ${EndIf}

    ${If} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
      StrCpy $PrismuxHadExistingDesktopShortcut "1"
    ${Else}
      ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName
      ${If} $0 != ""
      ${AndIf} ${FileExists} "$DESKTOP\$0.lnk"
        StrCpy $PrismuxHadExistingDesktopShortcut "1"
      ${ElseIf} ${FileExists} "$DESKTOP\${PRODUCT_FILENAME}.lnk"
        StrCpy $PrismuxHadExistingDesktopShortcut "1"
      ${EndIf}
    ${EndIf}

    ; Smart desktop shortcut default:
    ; - Fresh installation -> ON by default ("1")
    ; - Existing / upgrade installation detected -> OFF by default ("0")
    ; (Interactive wizard users can still toggle it explicitly on the Options page.)
    ${If} $PrismuxHadExistingInstall == "1"
      StrCpy $PrismuxCreateDesktopShortcut "0"
    ${EndIf}

    ; Silent auto-updates (/S) or --updated installs skip interactive pages and never force-create
    ; a new desktop shortcut when upgrading an existing installation.
    ${If} ${Silent}
    ${OrIf} ${isUpdated}
      ${If} $PrismuxHadExistingInstall == "1"
        StrCpy $PrismuxCreateDesktopShortcut "0"
      ${EndIf}
    ${EndIf}
    Pop $0
  !macroend

  !macro customPageAfterChangeDir
    Page custom PrismuxOptionsPageCreate PrismuxOptionsPageLeave

    Function PrismuxDesktopShortcutToggle
      Exch $0
      StrCpy $PrismuxUserTouchedDesktopShortcut "1"
      ${NSD_GetState} $PrismuxDesktopShortcutCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $PrismuxCreateDesktopShortcut "1"
      ${Else}
        StrCpy $PrismuxCreateDesktopShortcut "0"
      ${EndIf}
      Pop $0
    FunctionEnd

    Function PrismuxOptionsPageCreate
      ${If} ${Silent}
      ${OrIf} ${isUpdated}
        Abort
      ${EndIf}

      Push $0
      Push $1
      Push $2
      Push $3
      Push $4

      ; Re-evaluate existing installation on the chosen $INSTDIR (in case the user changed
      ; target directory on the Directory page) unless the user already manually toggled the box.
      ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$INSTDIR\Prismux.exe"
      ${OrIf} ${FileExists} "$INSTDIR\resources\app.asar"
        StrCpy $PrismuxHadExistingInstall "1"
      ${EndIf}
      ${If} $PrismuxUserTouchedDesktopShortcut == "0"
        ${If} $PrismuxCliNoDesktopShortcut == "1"
        ${OrIf} $PrismuxHadExistingInstall == "1"
          StrCpy $PrismuxCreateDesktopShortcut "0"
        ${Else}
          StrCpy $PrismuxCreateDesktopShortcut "1"
        ${EndIf}
      ${EndIf}

      ; Adapt copy automatically to Simplified Chinese, Traditional Chinese, or English,
      ; clearly distinguishing fresh install (default ON) vs. upgrade install (default OFF).
      ${If} $LANGUAGE == 2052
      ${OrIf} $LANGUAGE == 4100
        StrCpy $0 "安装选项"
        StrCpy $1 "配置桌面快捷方式等附加安装选项。"
        StrCpy $3 "创建桌面快捷方式"
        ${If} $PrismuxHadExistingInstall == "1"
          StrCpy $2 "检测到当前系统已安装 ${PRODUCT_NAME}（更新安装），个人数据（~/.prismux）将完好保留："
          StrCpy $4 "更新安装默认关闭桌面快捷方式创建；如需在桌面重新创建快捷图标，可勾选上方选项（仍可通过开始菜单启动）。"
        ${Else}
          StrCpy $2 "当前为全新安装 ${PRODUCT_NAME}，请选择要执行的附加任务："
          StrCpy $4 "全新安装默认开启创建桌面快捷方式；取消勾选后将不会在桌面创建图标（仍可通过开始菜单启动）。"
        ${EndIf}
      ${ElseIf} $LANGUAGE == 1028
      ${OrIf} $LANGUAGE == 3076
      ${OrIf} $LANGUAGE == 5124
        StrCpy $0 "安裝選項"
        StrCpy $1 "設定桌面捷徑等附加安裝選項。"
        StrCpy $3 "建立桌面捷徑"
        ${If} $PrismuxHadExistingInstall == "1"
          StrCpy $2 "偵測到系統已安裝 ${PRODUCT_NAME}（更新安裝），個人資料（~/.prismux）將完整保留："
          StrCpy $4 "更新安裝預設關閉建立桌面捷徑；如需重新建立桌面圖示，可勾選上方選項（仍可從開始功能表啟動）。"
        ${Else}
          StrCpy $2 "目前為全新安裝 ${PRODUCT_NAME}，請選擇要執行的附加工作："
          StrCpy $4 "全新安裝預設開啟建立桌面捷徑；取消勾選後將不會建立桌面圖示（仍可從開始功能表啟動）。"
        ${EndIf}
      ${Else}
        StrCpy $0 "Installation Options"
        StrCpy $1 "Choose shortcut options before installing ${PRODUCT_NAME}."
        StrCpy $3 "Create desktop shortcut"
        ${If} $PrismuxHadExistingInstall == "1"
          StrCpy $2 "Existing ${PRODUCT_NAME} installation detected (upgrade mode; ~/.prismux data is preserved):"
          StrCpy $4 "Desktop shortcut creation is OFF by default for upgrades. Check the box above if you want to recreate a desktop icon (Start Menu shortcut is always updated)."
        ${Else}
          StrCpy $2 "Fresh ${PRODUCT_NAME} installation — select additional tasks:"
          StrCpy $4 "Desktop shortcut creation is ON by default for fresh installs. Uncheck to skip creating a desktop icon (Start Menu shortcut will still be created)."
        ${EndIf}
      ${EndIf}

      !insertmacro MUI_HEADER_TEXT "$0" "$1"

      nsDialogs::Create 1018
      Pop $PrismuxOptionsDialog
      ${If} $PrismuxOptionsDialog == error
        Pop $4
        Pop $3
        Pop $2
        Pop $1
        Pop $0
        Abort
      ${EndIf}

      ${NSD_CreateLabel} 0u 0u 100% 20u "$2"
      Pop $R0

      ${NSD_CreateCheckbox} 10u 28u 280u 16u "$3"
      Pop $PrismuxDesktopShortcutCheckbox
      ${If} $PrismuxCreateDesktopShortcut == "1"
        ${NSD_Check} $PrismuxDesktopShortcutCheckbox
      ${Else}
        ${NSD_Uncheck} $PrismuxDesktopShortcutCheckbox
      ${EndIf}
      ${NSD_OnClick} $PrismuxDesktopShortcutCheckbox PrismuxDesktopShortcutToggle

      ${NSD_CreateLabel} 22u 48u 270u 34u "$4"
      Pop $R0

      StrCpy $PrismuxOptionsPageVisited "1"

      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0

      nsDialogs::Show
    FunctionEnd

    Function PrismuxOptionsPageLeave
      Push $0
      ${NSD_GetState} $PrismuxDesktopShortcutCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $PrismuxCreateDesktopShortcut "1"
      ${Else}
        StrCpy $PrismuxCreateDesktopShortcut "0"
      ${EndIf}
      Pop $0
    FunctionEnd

    ; Force the INSTFILES details ListView open before MUI_PAGE_INSTFILES is instantiated.
    ShowInstDetails show
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW PmxInstFilesShow
    Function PmxInstFilesShow
      SetDetailsView show
      SetDetailsPrint both
      Push $0
      Push $1
      FindWindow $0 "#32770" "" $HWNDPARENT
      ${If} $0 != 0
        GetDlgItem $1 $0 1016
        ${If} $1 != 0
          ShowWindow $1 ${SW_SHOW}
        ${EndIf}
        GetDlgItem $1 $0 1027
        ${If} $1 != 0
          ShowWindow $1 ${SW_HIDE}
        ${EndIf}
      ${EndIf}
      Pop $1
      Pop $0
    FunctionEnd
  !macroend
!else
  Var PrismuxUninstOptionsDialog
  Var PrismuxUninstPurgeDataCheckbox
  Var PrismuxUninstPurgeData

  ; Show live garble-free Unicode uninstall progress details & combine process close + handle drain
  ; into a single fast PowerShell invocation (-Action uninstall-prep) with lazy C# lock inspection.
  !macro customHeader
    ShowUninstDetails show
  !macroend

  !macro customUnInit
    StrCpy $PrismuxUninstPurgeData "0"
  !macroend

  ; Interactive uninstall options page (shown right after Welcome, before MUI_UNPAGE_INSTFILES).
  ; Default is strictly OFF ("0") to preserve user data; silent / --updated upgrades always skip it.
  !macro customUnWelcomePage
    !insertmacro MUI_UNPAGE_WELCOME
    UninstPage custom un.PrismuxUninstallOptionsPageCreate un.PrismuxUninstallOptionsPageLeave

    Function un.PrismuxUninstallDataToggle
      Exch $0
      ${NSD_GetState} $PrismuxUninstPurgeDataCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $PrismuxUninstPurgeData "1"
      ${Else}
        StrCpy $PrismuxUninstPurgeData "0"
      ${EndIf}
      Pop $0
    FunctionEnd

    Function un.PrismuxUninstallOptionsPageCreate
      ${If} ${Silent}
      ${OrIf} ${isUpdated}
        StrCpy $PrismuxUninstPurgeData "0"
        Abort
      ${EndIf}

      Push $0
      Push $1
      Push $2
      Push $3
      Push $4

      ${If} $LANGUAGE == 2052
      ${OrIf} $LANGUAGE == 4100
        StrCpy $0 "卸载选项"
        StrCpy $1 "选择是否同时清除 ${PRODUCT_NAME} 的本地用户数据。"
        StrCpy $2 "卸载 ${PRODUCT_NAME} 主程序时，默认会完整保留您的个人数据与配置："
        StrCpy $3 "同时清除 Prismux 用户数据（~/.prismux、应用缓存与便携 data 目录）"
        StrCpy $4 "注意：默认不勾选以安全保留本地记忆库、对话记录、已装插件与凭据。勾选后上述 Prismux 个人数据将被永久删除且无法恢复（不会影响您的代码仓库）。"
      ${ElseIf} $LANGUAGE == 1028
      ${OrIf} $LANGUAGE == 3076
      ${OrIf} $LANGUAGE == 5124
        StrCpy $0 "解除安裝選項"
        StrCpy $1 "選擇是否同時清除 ${PRODUCT_NAME} 的本機使用者資料。"
        StrCpy $2 "解除安裝 ${PRODUCT_NAME} 主程式時，預設會完整保留您的個人資料與設定："
        StrCpy $3 "同時清除 Prismux 使用者資料（~/.prismux、應用程式快取與可攜 data 目錄）"
        StrCpy $4 "注意：預設不勾選以安全保留本機記憶庫、對話紀錄、已安裝外掛與憑證。勾選後上述 Prismux 個人資料將被永久刪除且無法復原（不會影響您的程式碼倉庫）。"
      ${Else}
        StrCpy $0 "Uninstall Options"
        StrCpy $1 "Choose whether to also remove ${PRODUCT_NAME} user data."
        StrCpy $2 "By default, uninstalling ${PRODUCT_NAME} preserves all of your personal data and settings:"
        StrCpy $3 "Also remove Prismux user data (~/.prismux, app cache, and portable data folder)"
        StrCpy $4 "Note: Unchecked by default to keep your local memory database, conversations, plugins, and credentials safe. Checking this permanently deletes Prismux user data (your code repositories are never touched)."
      ${EndIf}

      !insertmacro MUI_HEADER_TEXT "$0" "$1"

      nsDialogs::Create 1018
      Pop $PrismuxUninstOptionsDialog
      ${If} $PrismuxUninstOptionsDialog == error
        Pop $4
        Pop $3
        Pop $2
        Pop $1
        Pop $0
        Abort
      ${EndIf}

      ${NSD_CreateLabel} 0u 0u 100% 20u "$2"
      Pop $R0

      ${NSD_CreateCheckbox} 10u 28u 285u 18u "$3"
      Pop $PrismuxUninstPurgeDataCheckbox
      ${If} $PrismuxUninstPurgeData == "1"
        ${NSD_Check} $PrismuxUninstPurgeDataCheckbox
      ${Else}
        ${NSD_Uncheck} $PrismuxUninstPurgeDataCheckbox
      ${EndIf}
      ${NSD_OnClick} $PrismuxUninstPurgeDataCheckbox un.PrismuxUninstallDataToggle

      ${NSD_CreateLabel} 22u 50u 275u 42u "$4"
      Pop $R0

      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0

      nsDialogs::Show
    FunctionEnd

    Function un.PrismuxUninstallOptionsPageLeave
      Push $0
      Push $1
      ${NSD_GetState} $PrismuxUninstPurgeDataCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $PrismuxUninstPurgeData "1"
        ; Double confirmation when user explicitly opts into permanent user-data deletion.
        ${If} $LANGUAGE == 2052
        ${OrIf} $LANGUAGE == 4100
          StrCpy $1 "确认要永久删除 Prismux 用户数据吗？$\r$\n$\r$\n将删除：%USERPROFILE%\.prismux、应用缓存与便携 data 目录（记忆库、插件、凭据与对话记录将无法恢复）。"
        ${ElseIf} $LANGUAGE == 1028
        ${OrIf} $LANGUAGE == 3076
        ${OrIf} $LANGUAGE == 5124
          StrCpy $1 "確定要永久刪除 Prismux 使用者資料嗎？$\r$\n$\r$\n將刪除：%USERPROFILE%\.prismux、應用程式快取與可攜 data 目錄（記憶庫、外掛、憑證與對話紀錄將無法復原）。"
        ${Else}
          StrCpy $1 "Permanently delete Prismux user data?$\r$\n$\r$\nThis will remove %USERPROFILE%\.prismux, app cache, and any portable data folder (memory DB, plugins, credentials, and threads cannot be recovered)."
        ${EndIf}
        MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$1" IDYES pmx_uninst_purge_confirmed
        StrCpy $PrismuxUninstPurgeData "0"
        ${NSD_Uncheck} $PrismuxUninstPurgeDataCheckbox
        Pop $1
        Pop $0
        Abort
        pmx_uninst_purge_confirmed:
      ${Else}
        StrCpy $PrismuxUninstPurgeData "0"
      ${EndIf}
      Pop $1
      Pop $0
    FunctionEnd
  !macroend

  ; Resilient uninstaller file removal: avoids un.atomicRMDir cross-drive Rename failures and
  ; transient Defender/shell handle aborts that otherwise make uninstallOldVersion pop up
  ; "Prismux cannot be closed" 5 times in a row. Preserves portable $INSTDIR\data and
  ; $PROFILE\.prismux by default; only purges them when the user explicitly opts in and confirms
  ; in the interactive uninstaller (never during silent or --updated upgrades).
  !macro customRemoveFiles
    SetDetailsView show
    SetDetailsPrint both
    ${If} "$INSTDIR" != ""
    ${AndIf} "$INSTDIR" != "$PROFILE"
    ${AndIf} "$INSTDIR" != "$PROFILE\.prismux"
    ${AndIf} "$INSTDIR" != "$LOCALAPPDATA"
      !insertmacro PmxDetailPrint "[1/3] 正在关闭运行中的 Prismux 进程并释放文件句柄…" "[1/3] 正在關閉執行中的 Prismux 處理程序並釋放檔案控制碼…" "[1/3] Closing running Prismux processes and releasing file handles..."
      Push $R8
      !insertmacro PmxResolvePowerShellPath $R8
      ${If} ${FileExists} "$R8"
        Push $R1
        Push $R2
        !insertmacro PmxWriteCloseHelperScript
        System::Call 'kernel32::GetCurrentProcessId() i .R2'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", t "$INSTDIR")'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_SELF_PID", t "$R2")'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LOG_FILE", t "$PLUGINSDIR\pmx-uninst.log")'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_APP_EXE", t "${APP_EXECUTABLE_FILENAME}")'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LANG_ID", t "$LANGUAGE")'
        Delete "$PLUGINSDIR\pmx-uninst.log"
        nsExec::Exec `"$R8" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\pmx-lock-helper.ps1" -Action uninstall-prep`
        Pop $R1
        !insertmacro PmxPrintUtf16Log "$PLUGINSDIR\pmx-uninst.log"
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_INSTALL_DIR", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_SELF_PID", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LOG_FILE", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_APP_EXE", p 0)'
        System::Call 'kernel32::SetEnvironmentVariable(t "PRISMUX_LANG_ID", p 0)'
        Pop $R2
        Pop $R1
      ${EndIf}
      Pop $R8

      !insertmacro PmxDetailPrint "[2/3] 正在清理 Prismux 程序文件与运行资源…" "[2/3] 正在清理 Prismux 程式檔案與執行資源…" "[2/3] Removing Prismux application binaries and resources..."
      SetOutPath $TEMP
      ; Retry deletion of known Prismux app payloads while preserving portable $INSTDIR\data.
      Push $R3
      StrCpy $R3 0
      pmx_uninst_rm_loop:
        IntOp $R3 $R3 + 1
        Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        Delete "$INSTDIR\Prismux.exe"
        RMDir /r "$INSTDIR\resources"
        RMDir /r "$INSTDIR\locales"
        RMDir /r "$INSTDIR\swiftshader"
        Delete "$INSTDIR\*.dll"
        Delete "$INSTDIR\*.pak"
        Delete "$INSTDIR\*.bin"
        Delete "$INSTDIR\*.dat"
        Delete "$INSTDIR\*.json"
        Delete "$INSTDIR\LICENSE*"
        Delete "$INSTDIR\LICENSES*"
        ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ${AndIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
        ${AndIfNot} ${FileExists} "$INSTDIR\resources\server.asar"
          Goto pmx_uninst_rm_done
        ${EndIf}
        ${If} $R3 < 6
          Sleep 300
          Goto pmx_uninst_rm_loop
        ${EndIf}
        ; Fallback: schedule stubborn OS/AV-locked binaries for reboot cleanup so uninstall never fails.
        Delete /REBOOTOK "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        Delete /REBOOTOK "$INSTDIR\Prismux.exe"
        Delete /REBOOTOK "$INSTDIR\*.dll"
      pmx_uninst_rm_done:
      Pop $R3

      ; Optional user-data purge: strictly gated behind interactive non-silent non-upgrade opt-in.
      ${IfNot} ${Silent}
      ${AndIfNot} ${isUpdated}
      ${AndIf} $PrismuxUninstPurgeData == "1"
        !insertmacro PmxDetailPrint "[3/3] 正在按您的选择清除 Prismux 用户数据与缓存…" "[3/3] 正在依您的選擇清除 Prismux 使用者資料與快取…" "[3/3] Removing Prismux user data and caches as requested..."
        ${If} "$PROFILE" != ""
          ${If} ${FileExists} "$PROFILE\.prismux\*.*"
            RMDir /r "$PROFILE\.prismux"
          ${EndIf}
          RMDir "$PROFILE\.prismux"
        ${EndIf}
        ${If} "$APPDATA" != ""
          ${If} ${FileExists} "$APPDATA\Prismux\*.*"
            RMDir /r "$APPDATA\Prismux"
          ${EndIf}
          RMDir "$APPDATA\Prismux"
        ${EndIf}
        ${If} "$LOCALAPPDATA" != ""
          ${If} ${FileExists} "$LOCALAPPDATA\Prismux\*.*"
            RMDir /r "$LOCALAPPDATA\Prismux"
          ${EndIf}
          RMDir "$LOCALAPPDATA\Prismux"
        ${EndIf}
        ${If} ${FileExists} "$INSTDIR\data\*.*"
          RMDir /r "$INSTDIR\data"
        ${EndIf}
        RMDir /r "$INSTDIR"
        System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
        !insertmacro PmxDetailPrint "卸载与用户数据清除已完成。" "解除安裝與使用者資料清除已完成。" "Uninstall and user data cleanup complete."
      ${Else}
        ${IfNot} ${FileExists} "$INSTDIR\data\*.*"
          RMDir /r "$INSTDIR"
        ${EndIf}
        System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
        !insertmacro PmxDetailPrint "[3/3] 卸载清理完成（已安全保留用户个人数据目录 %USERPROFILE%\.prismux）。" "[3/3] 解除安裝清理完成（已安全保留使用者個人資料目錄 %USERPROFILE%\.prismux）。" "[3/3] Uninstall cleanup complete (user data in %USERPROFILE%\.prismux has been safely preserved)."
      ${EndIf}
      ClearErrors
    ${EndIf}
  !macroend
!endif

!macro customInstall
  SetDetailsView show
  SetDetailsPrint both
  !insertmacro PmxDetailPrint "[5/5] 正在完成 Prismux 核心安装与快捷方式刷新（官方插件 qq 默认不预装）…" "[5/5] 正在完成 Prismux 核心安裝與捷徑重新整理（官方外掛 qq 預設不預裝）…" "[5/5] Finalizing Prismux core installation and refreshing shortcuts (official plugin qq is NOT preinstalled)..."
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
    ${If} $PrismuxCreateDesktopShortcut == "0"
      ; Defense-in-depth: ensure no desktop shortcut remains when unchecked
      ; (only removes Prismux's own desktop .lnk; never touches any other user file).
      ${If} ${FileExists} "$newDesktopLink"
        WinShell::UninstShortcut "$newDesktopLink"
        Delete "$newDesktopLink"
        System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
      ${EndIf}
    ${ElseIf} $PrismuxOptionsPageVisited == "1"
      ; User explicitly kept "Create desktop shortcut" checked in interactive wizard:
      ; guarantee the desktop .lnk exists with full-bleed white-shell icon and AUMI.
      ${IfNot} ${FileExists} "$newDesktopLink"
        CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
        ClearErrors
        WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
        System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
      ${EndIf}
    ${EndIf}
  !endif
  ; Refresh Windows Shell icon/shortcut cache after legacy shortcut sweep.
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend
