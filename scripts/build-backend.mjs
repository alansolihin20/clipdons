import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';

function findPython() {
  const candidates = isWin
    ? [
        path.join(rootDir, '.venv', 'Scripts', 'python.exe'),
        path.join(rootDir, 'venv', 'Scripts', 'python.exe'),
        'python',
      ]
    : [
        path.join(rootDir, '.venv_mac', 'bin', 'python'),
        path.join(rootDir, '.venv', 'bin', 'python'),
        'python3',
      ];
  for (const c of candidates) {
    if (c === 'python' || c === 'python3' || fs.existsSync(c)) return c;
  }
  return 'python3';
}

const py = findPython();
console.log(`[build-backend] Using Python: ${py}`);

const checkPyInstaller = spawnSync(py, ['-m', 'PyInstaller', '--version'], { encoding: 'utf8' });
if (checkPyInstaller.status !== 0) {
  console.log('[build-backend] PyInstaller not found, installing...');
  const pipRes = spawnSync(py, ['-m', 'pip', 'install', 'pyinstaller'], { cwd: rootDir, stdio: 'inherit' });
  if (pipRes.status !== 0) process.exit(pipRes.status || 1);
}

const pyiTempBase = process.platform === 'darwin'
  ? path.join(os.tmpdir(), 'clipdons-pyinstaller')
  : path.join(rootDir, 'build_pyinstaller');

const workPath = path.join(pyiTempBase, 'work');
const distOut = path.join(pyiTempBase, 'dist');
const specPath = pyiTempBase;
const pyCacheDir = path.join(pyiTempBase, 'cache');
const stageBackendDir = path.join(rootDir, 'resources_stage', 'backend');

fs.rmSync(workPath, { recursive: true, force: true });
fs.rmSync(distOut, { recursive: true, force: true });
fs.mkdirSync(workPath, { recursive: true });
fs.mkdirSync(distOut, { recursive: true });
fs.mkdirSync(pyCacheDir, { recursive: true });

const sep = isWin ? ';' : ':';
const args = [
  '-m',
  'PyInstaller',
  '--noconfirm',
  '--clean',
  '--onedir',
  '--name',
  'clipdons-backend',
  '--workpath',
  workPath,
  '--distpath',
  distOut,
  '--specpath',
  specPath,
  '--paths',
  rootDir,
  '--add-data',
  `${path.join(rootDir, 'backend', 'fonts')}${sep}backend/fonts`,
  '--add-data',
  `${path.join(rootDir, 'backend', 'assets')}${sep}backend/assets`,
  '--add-data',
  `${path.join(rootDir, 'backend', 'cascades')}${sep}backend/cascades`,
  '--add-data',
  `${path.join(rootDir, 'backend', 'haarcascade_frontalface_default.xml')}${sep}backend`,
  '--collect-all',
  'whisper',
  '--collect-all',
  'tiktoken',
  '--collect-all',
  'tiktoken_ext',
  '--collect-all',
  'yt_dlp',
  '--collect-all',
  'youtube_transcript_api',
  '--collect-data',
  'cv2',
  '--hidden-import',
  'yt_dlp.__main__',
  '--hidden-import',
  'youtube_transcript_api.__main__',
  '--hidden-import',
  'uvicorn.logging',
  '--hidden-import',
  'uvicorn.loops',
  '--hidden-import',
  'uvicorn.loops.auto',
  '--hidden-import',
  'uvicorn.protocols',
  '--hidden-import',
  'uvicorn.protocols.http',
  '--hidden-import',
  'uvicorn.protocols.http.auto',
  '--hidden-import',
  'uvicorn.protocols.websockets',
  '--hidden-import',
  'uvicorn.protocols.websockets.auto',
  '--hidden-import',
  'uvicorn.lifespan',
  '--hidden-import',
  'uvicorn.lifespan.on',
  '--hidden-import',
  'multipart',
  '--hidden-import',
  'python_multipart',
  '--hidden-import',
  'backend.main',
  '--exclude-module',
  'tkinter',
  '--exclude-module',
  'matplotlib',
  '--exclude-module',
  'IPython',
  '--exclude-module',
  'pytest',
];

if (isWin) {
  args.push('--noconsole');
}

args.push(path.join(rootDir, 'backend', 'main.py'));

console.log('[build-backend] Running PyInstaller...');
const res = spawnSync(py, args, {
  cwd: rootDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    PYINSTALLER_CONFIG_DIR: pyCacheDir,
  },
});
if (res.status !== 0) {
  process.exit(res.status || 1);
}

const builtDir = path.join(distOut, 'clipdons-backend');
if (!fs.existsSync(builtDir)) {
  console.error(`[build-backend] Expected output missing at ${builtDir}`);
  process.exit(1);
}

fs.rmSync(stageBackendDir, { recursive: true, force: true });
fs.mkdirSync(path.dirname(stageBackendDir), { recursive: true });

// Use Python shutil.copytree(symlinks=False) so every symlink (including framework
// and .dylib symlinks) becomes a self-contained regular file/directory, which avoids
// broken external symlinks on macOS ExFAT and inside .app/.dmg bundles.
const stageScript = `
import os, shutil, sys
src, dst = sys.argv[1], sys.argv[2]
shutil.copytree(src, dst, symlinks=False, dirs_exist_ok=False)

remaining_links = []
for root, dirs, files in os.walk(dst, followlinks=False):
    for name in dirs + files:
        full = os.path.join(root, name)
        if os.path.islink(full):
            remaining_links.append(full)

if remaining_links:
    sys.stderr.write("Unresolved symlinks remain in staged backend:" + chr(10) + chr(10).join(remaining_links[:20]) + chr(10))
    sys.exit(1)
`;

const stageRes = spawnSync(py, ['-c', stageScript, builtDir, stageBackendDir], {
  cwd: rootDir,
  stdio: 'inherit',
});
if (stageRes.status !== 0) {
  console.error('[build-backend] Failed to dereference and stage backend bundle.');
  process.exit(stageRes.status || 1);
}

// Clean temporary PyInstaller build artifacts so the staged bundle cannot rely on temp paths.
fs.rmSync(pyiTempBase, { recursive: true, force: true });

if (process.platform === 'darwin') {
  spawnSync('dot_clean', ['-m', stageBackendDir], { stdio: 'ignore' });
}

console.log(`[build-backend] Staged self-contained backend binary bundle at ${stageBackendDir}`);
