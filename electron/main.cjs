const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const { spawn, execSync } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');
const fs = require('fs');

const isDev = !app.isPackaged;
let mainWindow = null;
let splashWindow = null;
let backendProcess = null;
let backendPort = 8000;
let isQuitting = false;
let backendExitError = null;
let backendOutputTail = [];

function findFreePort(preferredPort = 8000) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => {
      const fallback = net.createServer();
      fallback.listen(0, '127.0.0.1', () => {
        const port = fallback.address().port;
        fallback.close(() => resolve(port));
      });
    });
    tester.once('listening', () => {
      tester.close(() => resolve(preferredPort));
    });
    tester.listen(preferredPort, '127.0.0.1');
  });
}

function getResourceBase() {
  return isDev ? path.resolve(__dirname, '..') : process.resourcesPath;
}

function getBackendCommand() {
  const resBase = getResourceBase();
  const exeName = process.platform === 'win32' ? 'clipdons-backend.exe' : 'clipdons-backend';

  if (isDev) {
    const staged = path.join(resBase, 'resources_stage', 'backend', exeName);
    if (fs.existsSync(staged)) {
      return { cmd: staged, args: [], cwd: path.dirname(staged), useNodeScript: false };
    }
    return {
      cmd: process.execPath,
      args: [path.join(resBase, 'scripts', 'start-backend.js')],
      cwd: resBase,
      useNodeScript: true,
    };
  }

  const packagedExe = path.join(resBase, 'backend', exeName);
  return { cmd: packagedExe, args: [], cwd: path.dirname(packagedExe), useNodeScript: false };
}

function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 440,
    height: 300,
    frame: false,
    resizable: false,
    center: true,
    backgroundColor: '#0b0d13',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const splashHtml = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0; height: 100%; background: radial-gradient(circle at 50% 25%, #172033, #0b0d13);
    color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px;
    border: 1px solid rgba(255,255,255,0.09); box-sizing: border-box; user-select: none;
  }
  .logo { font-size: 28px; font-weight: 800; letter-spacing: -0.5px; }
  .logo span { color: #facc15; }
  .sub { font-size: 13px; color: #94a3b8; }
  .bar { width: 220px; height: 4px; border-radius: 999px; background: rgba(255,255,255,0.08); overflow: hidden; margin-top: 6px; }
  .fill { width: 45%; height: 100%; background: linear-gradient(90deg, #38bdf8, #facc15); border-radius: 999px; animation: slide 1.1s infinite ease-in-out; }
  @keyframes slide { 0% { transform: translateX(-100%); } 100% { transform: translateX(250%); } }
</style>
</head>
<body>
  <div class="logo">Clip<span>Dons</span></div>
  <div class="sub">Menyiapkan AI Video Studio...</div>
  <div class="bar"><div class="fill"></div></div>
</body>
</html>`;

  splashWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(splashHtml)}`);
  splashWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.show();
  });
}

function waitForHealth(port, timeoutMs = 45000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (isQuitting) return reject(new Error('App quitting'));
      if (backendExitError) return reject(backendExitError);
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 400) {
          resolve();
        } else if (backendExitError) {
          reject(backendExitError);
        } else if (Date.now() - started > timeoutMs) {
          reject(new Error(`Backend returned status ${res.statusCode}`));
        } else {
          setTimeout(check, 350);
        }
      });
      req.on('error', () => {
        if (backendExitError) {
          reject(backendExitError);
        } else if (Date.now() - started > timeoutMs) {
          reject(new Error('Timed out waiting for ClipDons backend to start'));
        } else {
          setTimeout(check, 350);
        }
      });
      req.setTimeout(1500, () => req.destroy());
    };
    check();
  });
}

function startBackendSidecar(port) {
  const userDataDir = app.getPath('userData');
  const logsDir = path.join(userDataDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const logStream = fs.createWriteStream(path.join(logsDir, 'backend.log'), { flags: 'a' });

  const resBase = getResourceBase();
  const distDir = isDev ? path.join(resBase, 'dist') : path.join(resBase, 'dist');
  const ffmpegBinDir = isDev
    ? path.join(resBase, 'resources_stage', 'bin')
    : path.join(resBase, 'bin');

  const spec = getBackendCommand();
  if (!fs.existsSync(spec.cmd)) {
    throw new Error(`Backend executable not found at: ${spec.cmd}`);
  }

  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    CLIPDONS_DATA_DIR: userDataDir,
    CLIPDONS_DIST_DIR: distDir,
    PYTHONUNBUFFERED: '1',
  };

  const pathPrefixDirs = [];
  if (fs.existsSync(ffmpegBinDir)) {
    env.FFMPEG_BIN_DIR = ffmpegBinDir;
    pathPrefixDirs.push(ffmpegBinDir);
  }

  // Provide a portable Node.js shim backed by Electron's own runtime for yt-dlp EJS challenges
  try {
    const runtimeBinDir = path.join(userDataDir, 'runtime_bin');
    fs.mkdirSync(runtimeBinDir, { recursive: true });
    if (process.platform === 'win32') {
      const nodeShim = path.join(runtimeBinDir, 'node.cmd');
      fs.writeFileSync(nodeShim, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`, 'utf8');
      env.CLIPDONS_NODE_SHIM = nodeShim;
    } else {
      const nodeShim = path.join(runtimeBinDir, 'node');
      fs.writeFileSync(nodeShim, `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "${process.execPath}" "$@"\n`, 'utf8');
      fs.chmodSync(nodeShim, 0o755);
      env.CLIPDONS_NODE_SHIM = nodeShim;
    }
    pathPrefixDirs.push(runtimeBinDir);
  } catch (shimErr) {
    logStream.write(`[ClipDons] Warning: could not create Node shim: ${shimErr.message}\n`);
  }

  // Unify PATH/Path keys (critical on Windows where case-duplicate PATH/Path keys break spawn lookup)
  let existingPath = '';
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') {
      if (env[key]) existingPath = existingPath ? `${existingPath}${path.delimiter}${env[key]}` : env[key];
      delete env[key];
    }
  }
  const combinedPath = [...pathPrefixDirs, ...(existingPath ? [existingPath] : [])].join(path.delimiter);
  env.PATH = combinedPath;

  // If falling back to scripts/start-backend.js in dev, run with system node
  const cmd = spec.useNodeScript ? 'node' : spec.cmd;
  const proc = spawn(cmd, spec.args, {
    cwd: spec.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  backendExitError = null;
  backendOutputTail = [];

  const appendTail = (chunk) => {
    const text = chunk.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      backendOutputTail.push(trimmed);
      if (backendOutputTail.length > 10) backendOutputTail.shift();
    }
  };

  proc.stdout?.on('data', (chunk) => {
    logStream.write(chunk);
    appendTail(chunk);
  });
  proc.stderr?.on('data', (chunk) => {
    logStream.write(chunk);
    appendTail(chunk);
  });
  proc.on('error', (err) => {
    logStream.write(`\n[ClipDons] Backend spawn error: ${err.message}\n`);
    if (!isQuitting && !backendExitError) {
      backendExitError = new Error(`Gagal menjalankan proses backend: ${err.message}`);
    }
  });
  proc.on('exit', (code, signal) => {
    logStream.write(`\n[ClipDons] Backend exited (code=${code}, signal=${signal})\n`);
    if (!isQuitting) {
      const detail = backendOutputTail.length > 0 ? `\n\nDetail:\n${backendOutputTail.slice(-4).join('\n')}` : '';
      if (!backendExitError) {
        backendExitError = new Error(`Backend berhenti sebelum siap (kode=${code}, signal=${signal}).${detail}`);
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        dialog.showErrorBox(
          'ClipDons Backend Stopped',
          `Mesin pemroses video berhenti mendadak (kode ${code}). Cek log di:\n${path.join(logsDir, 'backend.log')}${detail}`
        );
      }
    }
  });

  backendProcess = proc;
}

function stopBackendSidecar() {
  if (!backendProcess || backendProcess.killed) return;
  try {
    if (process.platform === 'win32' && backendProcess.pid) {
      execSync(`taskkill /pid ${backendProcess.pid} /T /F`, { stdio: 'ignore' });
    } else {
      backendProcess.kill('SIGTERM');
      setTimeout(() => {
        if (backendProcess && !backendProcess.killed) {
          try {
            backendProcess.kill('SIGKILL');
          } catch {}
        }
      }, 2000);
    }
  } catch {}
  backendProcess = null;
}

function buildAppMenu() {
  const userDataDir = app.getPath('userData');
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'ClipDons',
      submenu: [
        {
          label: 'Buka Folder Data & Export',
          click: () => shell.openPath(userDataDir),
        },
        {
          label: 'Buka Log Backend',
          click: () => shell.openPath(path.join(userDataDir, 'logs')),
        },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow(urlToLoad) {
  mainWindow = new BrowserWindow({
    width: 1420,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0b0d13',
    show: false,
    title: 'ClipDons — AI Viral Video Studio',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(`http://127.0.0.1:${backendPort}`)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.close();
      splashWindow = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  mainWindow.loadURL(urlToLoad);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  buildAppMenu();
  createSplashWindow();

  try {
    backendPort = await findFreePort(8000);
    startBackendSidecar(backendPort);
    await waitForHealth(backendPort, 45000);
    createMainWindow(`http://127.0.0.1:${backendPort}/`);
  } catch (err) {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    dialog.showErrorBox(
      'Gagal Membuka ClipDons',
      `Tidak dapat menjalankan backend lokal:\n${err.message}\n\nLog: ${path.join(app.getPath('userData'), 'logs', 'backend.log')}`
    );
    stopBackendSidecar();
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && mainWindow === null && backendProcess) {
    createMainWindow(`http://127.0.0.1:${backendPort}/`);
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  stopBackendSidecar();
});

app.on('window-all-closed', () => {
  isQuitting = true;
  stopBackendSidecar();
  app.quit();
});
