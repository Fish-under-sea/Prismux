import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { execWslBashScript } from "./wslExec.js";

const execFileAsync = promisify(execFile);

export interface QrCaptureResult {
  readonly ok: boolean;
  readonly imageDataUrl: string | null;
  readonly message: string;
}

/**
 * Captures the target Windows QQ window (typically the QR login dialog) via Win32 PrintWindow
 * without forcing foreground focus, returning a PNG data URL suitable for rendering inside Prismux UI.
 */
export async function captureWindowsQqWindowQr(pid: number): Promise<QrCaptureResult> {
  if (process.platform !== "win32") {
    return { ok: false, imageDataUrl: null, message: "仅支持在 Windows 上捕获本地 QQ 窗口画面。" };
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, imageDataUrl: null, message: "未指定有效的目标 QQ 进程号。" };
  }

  const psScript = `
$targetPid = ${pid}
Add-Type -AssemblyName System.Drawing
$sig = @"
using System;
using System.Runtime.InteropServices;
public static class PmxWinCap {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue
$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
if (-not $proc -or $proc.MainWindowHandle -eq 0) {
  Write-Output "NO_WINDOW"
  exit 0
}
$hwnd = $proc.MainWindowHandle
$rect = New-Object PmxWinCap+RECT
if (-not [PmxWinCap]::GetWindowRect($hwnd, [ref]$rect)) {
  Write-Output "NO_RECT"
  exit 0
}
$w = $rect.Right - $rect.Left
$h = $rect.Bottom - $rect.Top
if ($w -lt 80 -or $h -lt 80) {
  Write-Output "TOO_SMALL"
  exit 0
}
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [PmxWinCap]::PrintWindow($hwnd, $hdc, 2)
$g.ReleaseHdc($hdc)
$g.Dispose()
if (-not $ok) {
  $bmp.Dispose()
  Write-Output "CAPTURE_FAILED"
  exit 0
}
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$b64 = [Convert]::ToBase64String($ms.ToArray())
$ms.Dispose()
Write-Output ("DATA:" + $b64)
`.trim();

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { windowsHide: true, timeout: 10_000, maxBuffer: 12 * 1024 * 1024 }
    );
    const trimmed = stdout.trim();
    if (trimmed.startsWith("DATA:")) {
      const b64 = trimmed.slice(5).trim();
      if (b64.length > 64) {
        return {
          ok: true,
          imageDataUrl: `data:image/png;base64,${b64}`,
          message: "已同步隔离 QQ 登录窗口二维码，请使用手机 QQ 扫描登录。"
        };
      }
    }
    return {
      ok: false,
      imageDataUrl: null,
      message:
        trimmed === "NO_WINDOW"
          ? "目标 QQ 登录窗口尚未就绪或已最小化到托盘。"
          : `未能捕获窗口画面（${trimmed || "empty"}），请确认 QQ 登录窗口已打开。`
    };
  } catch (err) {
    return {
      ok: false,
      imageDataUrl: null,
      message: `捕获登录窗口失败：${err instanceof Error ? err.message : String(err)}`
    };
  }
}

/**
 * Minimizes or hides the isolated Windows QQ window after login succeeds so it stays unobtrusive.
 */
export async function hideWindowsQqWindow(pid: number): Promise<boolean> {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const psScript = `
$sig = @"
using System;
using System.Runtime.InteropServices;
public static class PmxWinHide {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue
$proc = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($proc -and $proc.MainWindowHandle -ne 0) {
  [void][PmxWinHide]::ShowWindow($proc.MainWindowHandle, 6)
  Write-Output "OK"
}
`.trim();
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { windowsHide: true, timeout: 5_000 }
    );
    return stdout.trim() === "OK";
  } catch {
    return false;
  }
}

export function buildWslXvfbQrCaptureScript(display = ":99"): string {
  const safeDisplay = /^:\d{1,3}$/.test(display.trim()) ? display.trim() : ":99";
  return [
    `export DISPLAY=${safeDisplay}`,
    "if command -v import >/dev/null 2>&1; then",
    "  import -window root png:- | base64 -w 0",
    "elif command -v scrot >/dev/null 2>&1; then",
    "  TMP=$(mktemp /tmp/pmx-qq-qr-XXXXXX.png)",
    "  scrot -o \"$TMP\" && base64 -w 0 \"$TMP\" && rm -f \"$TMP\"",
    "else",
    "  echo 'NO_CAPTURE_TOOL'",
    "fi"
  ].join("\n");
}

/**
 * Captures the headless Xvfb virtual screen inside WSL2 so the user can scan the Linux QQ QR code directly in Prismux.
 */
export async function captureWslXvfbQr(
  distro: string,
  display = ":99"
): Promise<QrCaptureResult> {
  if (process.platform !== "win32" || !distro.trim()) {
    return { ok: false, imageDataUrl: null, message: "未指定有效的 WSL 发行版。" };
  }
  const bashScript = buildWslXvfbQrCaptureScript(display);
  try {
    const { stdout } = await execWslBashScript({
      distro: distro.trim(),
      script: bashScript,
      timeoutMs: 12_000,
      maxBufferBytes: 12 * 1024 * 1024
    });
    const trimmed = stdout.trim();
    if (!trimmed || trimmed === "NO_CAPTURE_TOOL") {
      return {
        ok: false,
        imageDataUrl: null,
        message: "WSL 中未检测到 imagemagick (import) 或 scrot，请安装后刷新二维码（sudo apt install -y imagemagick）。"
      };
    }
    return {
      ok: true,
      imageDataUrl: `data:image/png;base64,${trimmed}`,
      message: "已同步 WSL Xvfb 虚拟屏幕，请扫码并在 Linux QQ 窗口中勾选「自动登录」。"
    };
  } catch (err) {
    return {
      ok: false,
      imageDataUrl: null,
      message: `捕获 WSL 虚拟屏幕失败：${err instanceof Error ? err.message : String(err)}`
    };
  }
}
