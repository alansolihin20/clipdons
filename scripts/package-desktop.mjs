import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const targetArg = process.argv[2] || (process.platform === 'darwin' ? 'mac' : 'win');
const isMacTarget = targetArg === 'mac';

function stripAppleDouble(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('._') || entry.name === '.DS_Store') {
      try {
        fs.rmSync(full, { recursive: true, force: true });
      } catch {}
    } else if (entry.isDirectory()) {
      stripAppleDouble(full);
    }
  }
}

if (process.platform === 'darwin') {
  spawnSync('dot_clean', ['-m', 'dist', 'resources_stage', 'build', 'electron'], { cwd: rootDir, stdio: 'ignore' });
  for (const d of ['dist', 'resources_stage', 'build', 'electron']) {
    stripAppleDouble(path.join(rootDir, d));
  }
}

const finalOutDir = path.join(rootDir, 'dist_installer');
fs.mkdirSync(finalOutDir, { recursive: true });

// Build macOS .app/.dmg on native APFS temp directory if workspace sits on ExFAT volume
const stageOutDir = process.platform === 'darwin'
  ? path.join(os.tmpdir(), 'clipdons-installer-out')
  : finalOutDir;

if (stageOutDir !== finalOutDir) {
  fs.rmSync(stageOutDir, { recursive: true, force: true });
  fs.mkdirSync(stageOutDir, { recursive: true });
}

const ebCli = path.join(rootDir, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
if (!fs.existsSync(ebCli)) {
  console.error(`[package-desktop] electron-builder CLI not found at ${ebCli}`);
  process.exit(1);
}

const args = isMacTarget ? ['--mac', 'dmg'] : ['--win', 'nsis', 'portable'];
args.push('--publish', 'never', `-c.directories.output=${stageOutDir}`);

console.log(`[package-desktop] Running electron-builder (${targetArg}) -> ${stageOutDir}`);
console.log(`[package-desktop] Args: ${args.join(' ')}`);
const res = spawnSync(process.execPath, [ebCli, ...args], {
  cwd: rootDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    EP_PRE_RELEASE: '',
    EP_DRAFT: '',
  },
});

if (res.status !== 0) {
  process.exit(res.status || 1);
}

if (stageOutDir !== finalOutDir) {
  for (const file of fs.readdirSync(stageOutDir)) {
    if (/\.(dmg|zip|blockmap|yml|exe)$/i.test(file)) {
      const src = path.join(stageOutDir, file);
      const dst = path.join(finalOutDir, file);
      fs.copyFileSync(src, dst);
      console.log(`[package-desktop] Copied installer -> ${dst}`);
    }
  }
  fs.rmSync(stageOutDir, { recursive: true, force: true });
}

console.log('[package-desktop] Done! Check dist_installer/ for installers.');
