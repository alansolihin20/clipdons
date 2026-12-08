import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const buildDir = path.join(rootDir, 'build');
fs.mkdirSync(buildDir, { recursive: true });

function findPython() {
  const isWin = process.platform === 'win32';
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
const srcLogo = path.join(rootDir, 'public', 'donsclips-logo.png');
const outPng = path.join(buildDir, 'icon.png');
const outIco = path.join(buildDir, 'icon.ico');
const outIcns = path.join(buildDir, 'icon.icns');

const pyScript = `
import sys
from pathlib import Path
from PIL import Image, ImageDraw

src = Path(sys.argv[1])
out_png = Path(sys.argv[2])
out_ico = Path(sys.argv[3])
out_icns = Path(sys.argv[4])

size = 1024
canvas = Image.new("RGBA", (size, size), (11, 13, 19, 0))
bg = Image.new("RGBA", (size, size), (0, 0, 0, 0))
draw = ImageDraw.Draw(bg)
draw.rounded_rectangle([(24, 24), (size - 24, size - 24)], radius=220, fill=(14, 18, 28, 255), outline=(250, 204, 21, 180), width=14)
canvas = Image.alpha_composite(canvas, bg)

if src.exists():
    fg = Image.open(src).convert("RGBA")
    fg.thumbnail((720, 720), Image.Resampling.LANCZOS)
    ox = (size - fg.width) // 2
    oy = (size - fg.height) // 2
    canvas.paste(fg, (ox, oy), fg)

canvas.save(out_png, "PNG")
canvas.save(out_ico, format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
canvas.save(out_icns, format="ICNS", sizes=[(16, 16), (32, 32), (64, 64), (128, 128), (256, 256), (512, 512), (1024, 1024)])
print("Generated icon.png, icon.ico, and icon.icns cleanly.")
`;

const res = spawnSync(py, ['-c', pyScript, srcLogo, outPng, outIco, outIcns], {
  cwd: rootDir,
  stdio: 'inherit',
});
if (res.status !== 0) {
  process.exit(res.status || 1);
}
fs.rmSync(path.join(buildDir, 'icon.iconset'), { recursive: true, force: true });
