import { execFile } from "node:child_process";

const title = "RepoBridge Studio";
const windowsBalloon = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$icon = New-Object System.Windows.Forms.NotifyIcon",
  "try {",
  "  $icon.Icon = [System.Drawing.SystemIcons]::Information",
  "  $icon.Visible = $true",
  "  $icon.ShowBalloonTip(4000, 'RepoBridge Studio', $env:REPOBRIDGE_NOTIFICATION, [System.Windows.Forms.ToolTipIcon]::Info)",
  "  Start-Sleep -Seconds 5",
  "} finally { $icon.Dispose() }"
].join("\n");

// Keep notification text out of executable scripts, even for user-chosen project names.
export function sendOsNotification(body: string, platform = process.platform, run = execFile): void {
  const options = { timeout: 10_000, windowsHide: true, env: { ...process.env, REPOBRIDGE_NOTIFICATION: body } };
  const ignore = () => {};
  try {
    if (platform === "win32") {
      run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsBalloon], options, ignore);
    } else if (platform === "darwin") {
      run("osascript", ["-e", 'display notification (system attribute "REPOBRIDGE_NOTIFICATION") with title "RepoBridge Studio"'], options, ignore);
    } else if (platform === "linux") {
      run("notify-send", ["--", title, body], options, ignore);
    }
  } catch { /* Notifications are best effort, including on headless hosts. */ }
}
