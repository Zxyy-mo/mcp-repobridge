import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWindowsOpenFileDialogScript,
  isNativeFolderPickerSupported,
  isNativePickerCancelError,
  normalizePickedPath,
  startStudioServer,
  type RunningStudioServer
} from "../src/studio/studioServer.js";
import { privateFixture } from "./helpers.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
let studio: RunningStudioServer | undefined;

afterEach(async () => {
  if (studio) {
    await studio.close().catch(() => undefined);
    studio = undefined;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Studio native file and directory pickers", () => {
  it("reports native folder picker support on Windows and macOS and normalizes picked paths", () => {
    expect(isNativeFolderPickerSupported("win32")).toBe(true);
    expect(isNativeFolderPickerSupported("darwin")).toBe(true);

    expect(normalizePickedPath("C:\\Users\\demo\\project\\\r\n", "win32")).toBe("C:\\Users\\demo\\project");
    expect(normalizePickedPath("D:\\项目\\测试目录\\", "win32")).toBe("D:\\项目\\测试目录");
    expect(normalizePickedPath("C:\\", "win32")).toBe("C:\\");
    expect(normalizePickedPath("/Users/demo/project/\n", "darwin")).toBe("/Users/demo/project");
    expect(normalizePickedPath("/", "darwin")).toBe("/");

    // Linux zenity/kdialog cancellation sets numeric exit code 1 on error.code without "code 1" in error.message.
    expect(isNativePickerCancelError(Object.assign(new Error("Command failed: zenity --file-selection"), { code: 1 }), "linux")).toBe(true);
    expect(isNativePickerCancelError(Object.assign(new Error("Command failed: kdialog --getopenfilename"), { code: 1 }), "linux")).toBe(true);
    expect(isNativePickerCancelError(Object.assign(new Error("Command failed: zenity"), { code: 255 }), "linux")).toBe(false);
    expect(isNativePickerCancelError(Object.assign(new Error("spawn zenity ENOENT"), { code: "ENOENT" }), "linux")).toBe(false);
    expect(isNativePickerCancelError(new Error("execution error: User canceled. (-128)"), "darwin")).toBe(true);
  });

  it("exposes platform and nativeFolderPickerSupported and gates /api/fs/pick-* behind Studio auth", async () => {
    const projectDir = await privateFixture("repobridge-picker-");
    tempDirs.push(projectDir);

    studio = await startStudioServer({
      port: 0,
      defaultProjectRoot: projectDir,
      bootstrapToken: "picker-test-token"
    });

    const unauthDir = await fetch(`${studio.url}/api/fs/pick-directory`, {
      method: "POST",
      headers: { "X-Studio-Request": "1" }
    });
    expect(unauthDir.status).toBe(401);

    const unauthFile = await fetch(`${studio.url}/api/fs/pick-file`, {
      method: "POST",
      headers: { "X-Studio-Request": "1" }
    });
    expect(unauthFile.status).toBe(401);

    const headers = { Authorization: `Bearer ${studio.bootstrapToken}` };
    const session = (await (await fetch(`${studio.url}/api/session`, { headers })).json()) as {
      platform?: string;
    };
    expect(session.platform).toBe(process.platform);

    const listed = (await (await fetch(`${studio.url}/api/projects`, { headers })).json()) as {
      nativeFolderPickerSupported: boolean;
    };
    expect(listed.nativeFolderPickerSupported).toBe(isNativeFolderPickerSupported(process.platform));
  });

  it("builds valid foreground-promoted Windows PowerShell dialog scripts for directory and file picking", async () => {
    const dirScript = buildWindowsOpenFileDialogScript("directory");
    const fileScript = buildWindowsOpenFileDialogScript("file");

    for (const script of [dirScript, fileScript]) {
      expect(script).toContain("$owner.Opacity = 0");
      expect(script).toContain("$owner.TopMost = $true");
      expect(script).toContain("$owner.Add_Shown({");
      expect(script).toContain("SetWindowPos");
      expect(script).toContain("SetForegroundWindow");
      expect(script).toContain("Screen]::FromPoint");
      expect(script).toContain("[void]$owner.ShowDialog()");
    }
    expect(dirScript).toContain("$dlg.ValidateNames = $false");
    expect(fileScript).toContain("$dlg.CheckFileExists = $true");

    if (process.platform === "win32") {
      const checkDir = await privateFixture("repobridge-ps-parse-");
      tempDirs.push(checkDir);
      for (const [name, script] of [
        ["dir.ps1", dirScript],
        ["file.ps1", fileScript]
      ] as const) {
        const scriptPath = path.join(checkDir, name);
        await fs.writeFile(scriptPath, `\uFEFF${script}`, "utf8");
        const { stdout } = await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$t = $null; $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${scriptPath.replace(/'/g, "''")}', [ref]$t, [ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }; [Console]::Out.Write('OK')`
          ],
          { windowsHide: true, encoding: "utf8", timeout: 10000 }
        );
        expect(stdout.trim()).toBe("OK");
      }
    }
  });
});
