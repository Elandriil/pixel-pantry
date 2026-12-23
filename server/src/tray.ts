import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Logger } from "./log";
import { dataDir as defaultDataDir } from "./paths";
import { TRAY_ICO_GZ_BASE64 } from "./tray-icon";

/** The tray icon as an .ico file: the shelf mark in amber, one frame per tray size. */
export function trayIconBytes(): Uint8Array {
  return new Uint8Array(gunzipSync(Buffer.from(TRAY_ICO_GZ_BASE64, "base64")));
}

/** Windows tray icon. Runs as a hidden PowerShell child and talks back to the server over HTTP. */
export const TRAY_SCRIPT = String.raw`param(
  [Parameter(Mandatory = $true)][int]$Port,
  [Parameter(Mandatory = $true)][string]$DataDir
)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

# powershell.exe is DPI-virtualised: it would report a 16 px tray icon on every display and Windows would
# stretch that. Once DPI-aware it gets the real size (24 px at 150 %). Must run before any window exists.
try {
  Add-Type -Namespace PixelPantry -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
  [PixelPantry.Dpi]::SetProcessDPIAware() | Out-Null
} catch {}

$base = "http://localhost:$Port"
$icon = New-Object System.Windows.Forms.NotifyIcon
# tray.ico is written next to this script; the frame that matches the tray's size is used unscaled.
try { $icon.Icon = New-Object System.Drawing.Icon((Join-Path $DataDir "tray.ico"), [System.Windows.Forms.SystemInformation]::SmallIconSize) }
catch { $icon.Icon = [System.Drawing.SystemIcons]::Application }
# Em dash from its code point: Windows PowerShell reads a BOM-less .ps1 as ANSI.
$icon.Text = "Pixel Pantry $([char]0x2014) running on port $Port"

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$open = $menu.Items.Add("Open admin page")
$open.add_Click({ Start-Process "$base/admin" })

$rescan = $menu.Items.Add("Rescan now")
$rescan.add_Click({ try { Invoke-RestMethod -Method Post "$base/admin/api/scan" | Out-Null } catch {} })

$logs = $menu.Items.Add("Open log folder")
$logs.add_Click({ Start-Process (Join-Path $DataDir "logs") })

$quit = $menu.Items.Add("Quit")
$quit.add_Click({
  try { Invoke-RestMethod -Method Post "$base/admin/api/quit" | Out-Null } catch {}
  $icon.Visible = $false
  $icon.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$icon.ContextMenuStrip = $menu
$icon.Visible = $true

# Liveness poll: remove the icon once the server has stopped or crashed.
$script:failures = 0
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({
  try {
    Invoke-RestMethod -TimeoutSec 3 "$base/admin/api/status" | Out-Null
    $script:failures = 0
  } catch {
    $script:failures++
    if ($script:failures -ge 3) {
      $timer.Stop()
      $icon.Visible = $false
      $icon.Dispose()
      [System.Windows.Forms.Application]::Exit()
    }
  }
})
$timer.Start()
[System.Windows.Forms.Application]::Run()
`;

export interface TrayOptions {
  platform?: string;
  dataDir?: string;
  spawn?: typeof Bun.spawn;
  /** How long `stop()` waits for the script to notice the server is gone before killing it. */
  stopGraceMs?: number;
}

/** Starts the tray icon on Windows; returns null elsewhere or if it cannot start. */
export function startTray(port: number, log: Logger, opts: TrayOptions = {}): { stop(): void } | null {
  if ((opts.platform ?? process.platform) !== "win32") return null;
  const dir = opts.dataDir ?? defaultDataDir();
  const spawn = opts.spawn ?? Bun.spawn;
  try {
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "tray.ps1");
    writeFileSync(script, TRAY_SCRIPT);
    writeFileSync(join(dir, "tray.ico"), trayIconBytes());
    const child = spawn(
      ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script, "-Port", String(port), "-DataDir", dir],
      { stdout: "ignore", stderr: "ignore" },
    );
    log.info("tray started");
    return {
      // The script's liveness poll removes the icon cleanly once the server is down; kill only as a fallback.
      stop() {
        setTimeout(() => {
          try {
            child.kill();
          } catch {}
        }, opts.stopGraceMs ?? 10_000).unref();
      },
    };
  } catch (err) {
    log.error("tray failed to start", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}
