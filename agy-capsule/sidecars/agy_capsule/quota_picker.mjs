import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const pathFile = join(homedir(), '.gemini', 'config', 'agy-capsule', 'cli-path.txt');

function valid(file) {
  return isAbsolute(file) && (process.platform === 'win32'
    ? basename(file).toLowerCase() === 'agy.exe' : basename(file) === 'agy')
    && statSync(file, { throwIfNoEntry: false })?.isFile();
}

export function savedCliPath(store = pathFile) {
  try {
    const file = readFileSync(store, 'utf8').trim();
    return valid(file) ? file : '';
  } catch { return ''; }
}

// The renderer requests a dialog only. Never accept an executable path from a webview.
async function openDialog() {
  if (process.platform === 'win32') {
    const script = `
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
      Add-Type -AssemblyName System.Windows.Forms
      $dialog = New-Object System.Windows.Forms.OpenFileDialog
      $dialog.Title = 'Antigravity CLI - agy.exe'
      $dialog.Filter = 'Antigravity CLI (agy.exe)|agy.exe'
      $dialog.FileName = 'agy.exe'
      $dialog.RestoreDirectory = $true
      try {
        if ($dialog.ShowDialog() -eq 'OK') { [Console]::Write($dialog.FileName) }
      } finally { $dialog.Dispose() }`;
    return run('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true });
  }
  if (process.platform === 'darwin') {
    return run('/usr/bin/osascript', ['-e', 'try', '-e', 'return POSIX path of (choose file with prompt "Antigravity CLI — agy")',
      '-e', 'on error number -128', '-e', 'return ""', '-e', 'end try']);
  }
  try {
    return await run('zenity', ['--file-selection', '--title=Antigravity CLI', '--file-filter=agy']);
  } catch (error) {
    if (error.code === 'ENOENT') return run('kdialog', ['--getopenfilename', homedir(), 'agy']);
    throw error;
  }
}

export async function pickCliPath({ store = pathFile, dialog = openDialog } = {}) {
  let result;
  try { result = await dialog(); }
  catch (error) {
    if (process.platform === 'linux' && error.code === 1 && !error.stderr) return false;
    throw error;
  }
  const file = result.stdout.trim();
  if (!file) return false;
  if (!valid(file)) throw new Error('Select agy or agy.exe');
  mkdirSync(dirname(store), { recursive: true });
  writeFileSync(store, file, 'utf8');
  return true;
}
