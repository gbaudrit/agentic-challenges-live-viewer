import { execFile } from 'node:child_process';
import { isAbsolute, join, resolve, sep } from 'node:path';

const title = 'Choisir le dossier du dépôt Git ou du worktree';
const windowsScript = `
$ErrorActionPreference = 'Stop'
if (-not [Environment]::UserInteractive) { throw 'No interactive desktop' }
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '${title}'
$dialog.SelectedPath = $env:AGENTIC_VIEWER_PICKER_START
$dialog.ShowNewFolderButton = $false
try {
    if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        [Console]::WriteLine($dialog.SelectedPath)
    }
} finally {
    $dialog.Dispose()
}
`;

function runPicker(command: string, args: string[], signal: AbortSignal, initialDirectory?: string) {
  return new Promise<string | null>((resolve, reject) => {
    execFile(command, args, {
      signal, encoding: 'utf8', maxBuffer: 128 * 1024,
      env: initialDirectory ? { ...process.env, AGENTIC_VIEWER_PICKER_START: initialDirectory } : process.env
    }, (error, stdout) => {
      if (error) {
        if (error.code === 1 && process.platform === 'linux') resolve(null);
        else reject(error);
        return;
      }
      const path = stdout.replace(/\r?\n$/, '');
      if (path && !isAbsolute(path)) reject(new Error('Le sélecteur doit renvoyer un dossier local.'));
      else resolve(path || null);
    });
  });
}

export async function pickFolder(directory: string, signal: AbortSignal): Promise<string | null> {
  const initialDirectory = resolve(directory);
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = Buffer.from(windowsScript, 'utf16le').toString('base64');
    try {
      return await runPicker(powershell, [
        '-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', script
      ], signal, initialDirectory);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error('Le sélecteur Windows est indisponible. Saisis le chemin du dossier.');
    }
  }
  if (process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    const commands = [
      ['zenity', ['--file-selection', '--directory', `--title=${title}`, `--filename=${join(initialDirectory, sep)}`]],
      ['kdialog', ['--title', title, '--getexistingdirectory', initialDirectory]]
    ] as const;
    for (const [command, args] of commands) {
      try {
        return await runPicker(command, [...args], signal);
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
    throw new Error('Le sélecteur de dossiers est indisponible. Utilise Zenity, KDialog ou saisis le chemin.');
  }
  throw new Error('Le sélecteur de dossiers nécessite une session graphique. Saisis le chemin du dossier.');
}
