// Windows 저장 창·폴더 선택 창 (PowerShell + Windows Forms). 고른 경로를 돌려주고, 취소하면 undefined.
// 창 제목·처음 폴더·파일 이름 등은 명령줄이 아니라 환경 변수(VK_*)로 넘긴다 (따옴표·특수 문자 처리 문제를 피함)
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PICK_PS = `
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0
$owner.StartPosition = 'CenterScreen'; $owner.Size = New-Object System.Drawing.Size(1,1)
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.SaveFileDialog
$d.Title = $env:VK_TITLE
if ($env:VK_DIR -and (Test-Path -LiteralPath $env:VK_DIR)) { $d.InitialDirectory = $env:VK_DIR }
$d.FileName = $env:VK_NAME
$d.Filter = $env:VK_FILTER
$d.DefaultExt = $env:VK_EXT
$d.AddExtension = $true
$d.OverwritePrompt = $true
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ('VKPATH ' + $d.FileName) }
$owner.Close()
`;
const FOLDER_PS = `
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0
$owner.StartPosition = 'CenterScreen'; $owner.Size = New-Object System.Drawing.Size(1,1)
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = $env:VK_TITLE
try { $d.UseDescriptionForTitle = $true } catch {}
if ($env:VK_DIR -and (Test-Path -LiteralPath $env:VK_DIR)) { $d.SelectedPath = $env:VK_DIR; try { $d.InitialDirectory = $env:VK_DIR } catch {} }
$d.ShowNewFolderButton = $true
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ('VKPATH ' + $d.SelectedPath) }
$owner.Close()
`;
// PowerShell 7(.NET 8)이 있으면 새 모양의 폴더 선택 창이 뜬다. 없으면 Windows PowerShell 5.1
const PWSH = (() => {
  const la = process.env.LOCALAPPDATA || "";
  for (const p of [path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"), path.join(la, "Microsoft", "WindowsApps", "pwsh.exe")]) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return "powershell.exe";
})();
function runDialog(exe, script, env, log) {
  return new Promise((resolve, reject) => {
    const ps = spawn(exe, ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...process.env, ...env },
      windowsHide: false,
    });
    let s = "";
    let err = "";
    ps.stdout.on("data", (d) => (s += d.toString("utf8")));
    ps.stderr.on("data", (d) => (err += d.toString("utf8")));
    ps.on("error", reject);
    ps.on("close", (code) => {
      if (code !== 0) {
        log?.("dialog failed", exe, code, err.slice(0, 500));
        reject(new Error(`대화 상자 실행 실패 (${code})`));
      } else resolve(s);
    });
  });
}

const pickedPath = (out) => out.match(/VKPATH (.+)/)?.[1].trim();

/** 파일 저장 창. env: VK_TITLE, VK_DIR, VK_NAME, VK_FILTER, VK_EXT */
export async function saveDialog(env, log) {
  return pickedPath(await runDialog("powershell.exe", PICK_PS, env, log));
}

/** 폴더 선택 창. PowerShell 7이 있으면 새 모양, 실패하면 Windows PowerShell 5.1. env: VK_TITLE, VK_DIR */
export async function folderDialog(env, log) {
  let out;
  try {
    out = await runDialog(PWSH, FOLDER_PS, env, log);
  } catch {
    out = await runDialog("powershell.exe", FOLDER_PS, env, log);
  }
  return pickedPath(out);
}
