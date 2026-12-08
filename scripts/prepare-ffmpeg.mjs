import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const stageBinDir = path.join(rootDir, 'resources_stage', 'bin');

function cleanStageBin() {
  fs.rmSync(stageBinDir, { recursive: true, force: true });
  fs.mkdirSync(stageBinDir, { recursive: true });
}

function hasSubtitlesFilter(exePath) {
  const res = spawnSync(exePath, ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 25000 });
  return res.status === 0 && /^\s*\S+\s+subtitles\s+/m.test(res.stdout || '');
}

function stageMacFFmpeg() {
  const candidates = [
    '/opt/homebrew/opt/ffmpeg-full/bin',
    '/usr/local/opt/ffmpeg-full/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];

  let srcBinDir = null;
  for (const dir of candidates) {
    const ff = path.join(dir, 'ffmpeg');
    const fp = path.join(dir, 'ffprobe');
    if (fs.existsSync(ff) && fs.existsSync(fp) && hasSubtitlesFilter(ff)) {
      srcBinDir = dir;
      break;
    }
  }

  if (!srcBinDir) {
    console.error('[ffmpeg] Could not find subtitle-capable ffmpeg + ffprobe (install `brew install ffmpeg-full`).');
    process.exit(1);
  }

  cleanStageBin();
  const libDir = path.join(stageBinDir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });

  const destFFmpeg = path.join(stageBinDir, 'ffmpeg');
  const destFFprobe = path.join(stageBinDir, 'ffprobe');
  fs.copyFileSync(fs.realpathSync(path.join(srcBinDir, 'ffmpeg')), destFFmpeg);
  fs.copyFileSync(fs.realpathSync(path.join(srcBinDir, 'ffprobe')), destFFprobe);
  fs.chmodSync(destFFmpeg, 0o755);
  fs.chmodSync(destFFprobe, 0o755);

  // Recursively collect non-system Mach-O dylibs & rewrite load paths to @loader_path
  const pyRelocate = `
import os, re, shutil, subprocess, sys
from pathlib import Path

bin_dir = Path(sys.argv[1])
lib_dir = bin_dir / "lib"

def get_deps(macho_path: Path):
    out = subprocess.check_output(["otool", "-L", str(macho_path)], text=True)
    deps = []
    for line in out.splitlines()[1:]:
        line = line.strip()
        m = re.match(r"^(.+?)\\s+\\(", line)
        if m:
            deps.append(m.group(1))
    return deps

def is_system_lib(p: str) -> bool:
    return p.startswith("/System/") or p.startswith("/usr/lib/") or p.startswith("@")

visited = {}
queue = [bin_dir / "ffmpeg", bin_dir / "ffprobe"]

# Map any @rpath/@loader_path encountered back to Homebrew cellar if needed
def resolve_dep(dep: str, parent_real_dir: Path):
    if dep.startswith("@loader_path/"):
        cand = parent_real_dir / dep[len("@loader_path/"):]
        if cand.exists():
            return cand.resolve()
    if dep.startswith("@rpath/"):
        name = dep[len("@rpath/"):]
        for root in [parent_real_dir, Path("/opt/homebrew/lib"), Path("/usr/local/lib")]:
            cand = root / name
            if cand.exists():
                return cand.resolve()
    p = Path(dep)
    if p.exists():
        return p.resolve()
    return None

copied_real = {}
real_parents = {
    bin_dir / "ffmpeg": Path(${JSON.stringify(srcBinDir)}),
    bin_dir / "ffprobe": Path(${JSON.stringify(srcBinDir)}),
}

while queue:
    cur = queue.pop(0)
    if cur in visited:
        continue
    visited[cur] = True
    parent_real_dir = real_parents.get(cur, cur.parent)
    deps = get_deps(cur)
    is_exe = cur.parent == bin_dir
    try:
        os.chmod(cur, 0o755)
    except Exception:
        pass
    for dep in deps:
        if dep.startswith("/System/") or dep.startswith("/usr/lib/"):
            continue
        if Path(dep).name == cur.name and not is_exe:
            continue
        resolved = resolve_dep(dep, parent_real_dir)
        if not resolved or not resolved.exists():
            continue
        lib_name = resolved.name
        dst_lib = lib_dir / lib_name
        if not dst_lib.exists():
            shutil.copy2(resolved, dst_lib)
            os.chmod(dst_lib, 0o755)
            real_parents[dst_lib] = resolved.parent
            queue.append(dst_lib)
        new_ref = f"@loader_path/lib/{lib_name}" if is_exe else f"@loader_path/{lib_name}"
        subprocess.run(["install_name_tool", "-change", dep, new_ref, str(cur)], check=True)
    if not is_exe:
        subprocess.run(["install_name_tool", "-id", f"@loader_path/{cur.name}", str(cur)], check=True)

# Clean any macOS AppleDouble ._ files created on external ExFAT volumes, then ad-hoc codesign
for junk in list(bin_dir.glob("._*")) + list(lib_dir.glob("._*")):
    try:
        junk.unlink()
    except Exception:
        pass

for item in [p for p in lib_dir.glob("*.dylib") if not p.name.startswith("._")] + [bin_dir / "ffmpeg", bin_dir / "ffprobe"]:
    subprocess.run(["codesign", "-f", "-s", "-", str(item)], check=True)

print(f"Relocated {len([p for p in lib_dir.glob('*.dylib') if not p.name.startswith('._')])} dylibs into {lib_dir}")
`;

  const pyRes = spawnSync('python3', ['-c', pyRelocate, stageBinDir], { stdio: 'inherit' });
  if (pyRes.status !== 0) {
    process.exit(pyRes.status || 1);
  }

  // Self-test staged ffmpeg cleanly with stripped env to verify zero Homebrew linkage
  const testRes = spawnSync(destFFmpeg, ['-hide_banner', '-filters'], {
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME || '/tmp' },
    encoding: 'utf8',
    timeout: 25000,
  });
  if (testRes.status !== 0 || !/^\s*\S+\s+subtitles\s+/m.test(testRes.stdout || '')) {
    console.error('[ffmpeg] Self-check failed for staged portable FFmpeg:', testRes.stderr);
    process.exit(1);
  }
  console.log('[ffmpeg] Staged portable macOS FFmpeg + FFprobe with subtitles support verified OK.');
}

function stageWinFFmpeg() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const userProfile = process.env.USERPROFILE || '';
  const isShimDir = (dirPath) => /[\\/](chocolatey[\\/]bin|scoop[\\/]shims|winget[\\/]links)$/i.test(dirPath.replace(/[\\/]+$/, ''));
  const verifyStagedWinFFmpeg = (dirPath) => {
    const ff = path.join(dirPath, 'ffmpeg.exe');
    const fp = path.join(dirPath, 'ffprobe.exe');
    if (!fs.existsSync(ff) || !fs.existsSync(fp)) return false;
    // Skip tiny wrapper/shim executables (< 1 MB) such as Chocolatey or Scoop shims
    if (fs.statSync(ff).size < 1024 * 1024 || fs.statSync(fp).size < 1024 * 1024) return false;
    const probeRes = spawnSync(fp, ['-version'], {
      env: { PATH: dirPath, SystemRoot: process.env.SystemRoot || 'C:\\Windows' },
      encoding: 'utf8',
      timeout: 15000,
    });
    if (probeRes.status !== 0) return false;
    const filterRes = spawnSync(ff, ['-hide_banner', '-filters'], {
      env: { PATH: dirPath, SystemRoot: process.env.SystemRoot || 'C:\\Windows' },
      encoding: 'utf8',
      timeout: 25000,
    });
    return filterRes.status === 0 && /^\s*\S+\s+subtitles\s+/m.test(filterRes.stdout || '');
  };

  const candidates = [
    path.join(rootDir, 'resources_stage', 'bin'),
    'C:\\ffmpeg\\bin',
    'C:\\Program Files\\ffmpeg\\bin',
    userProfile ? path.join(userProfile, 'scoop', 'apps', 'ffmpeg', 'current', 'bin') : '',
    localAppData ? path.join(localAppData, 'Programs', 'ffmpeg', 'bin') : '',
  ].filter(Boolean);

  // Also check PATH (excluding shim directories like Chocolatey\bin / Scoop\shims)
  const pathDirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  for (const d of [...candidates, ...pathDirs]) {
    if (isShimDir(d)) {
      console.log(`[ffmpeg] Skipping Windows shim directory: ${d}`);
      continue;
    }
    const ff = path.join(d, 'ffmpeg.exe');
    const fp = path.join(d, 'ffprobe.exe');
    if (fs.existsSync(ff) && fs.existsSync(fp) && fs.statSync(ff).size >= 1024 * 1024 && hasSubtitlesFilter(ff)) {
      if (path.resolve(d) !== path.resolve(stageBinDir)) {
        cleanStageBin();
        for (const f of fs.readdirSync(d)) {
          if (/\.(exe|dll)$/i.test(f)) {
            fs.copyFileSync(path.join(d, f), path.join(stageBinDir, f));
          }
        }
      }
      if (verifyStagedWinFFmpeg(stageBinDir)) {
        const mb = (fs.statSync(path.join(stageBinDir, 'ffmpeg.exe')).size / (1024 * 1024)).toFixed(1);
        console.log(`[ffmpeg] Staged and verified Windows FFmpeg from ${d} (${mb} MB, subtitles=OK)`);
        return;
      }
      console.warn(`[ffmpeg] Candidate ${d} failed standalone verification after copy; trying next source...`);
    }
  }

  console.log('[ffmpeg] Downloading portable Windows FFmpeg build (BtbN gpl)...');
  cleanStageBin();
  const dlZip = path.join(rootDir, 'resources_stage', 'ffmpeg-win64.zip');
  const tmpExtract = path.join(rootDir, 'resources_stage', '_ffmpeg_tmp');
  const psScript = `
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -Uri 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip' -OutFile '${dlZip}'
    Expand-Archive -Path '${dlZip}' -DestinationPath '${tmpExtract}' -Force
  `;
  const psRes = spawnSync('powershell', ['-NoProfile', '-Command', psScript], { stdio: 'inherit' });
  if (psRes.status !== 0) process.exit(psRes.status || 1);

  const subDirs = fs.readdirSync(tmpExtract);
  for (const sub of subDirs) {
    const binSub = path.join(tmpExtract, sub, 'bin');
    if (fs.existsSync(path.join(binSub, 'ffmpeg.exe'))) {
      for (const f of fs.readdirSync(binSub)) {
        if (/\.(exe|dll)$/i.test(f)) {
          fs.copyFileSync(path.join(binSub, f), path.join(stageBinDir, f));
        }
      }
      break;
    }
  }
  fs.rmSync(dlZip, { force: true });
  fs.rmSync(tmpExtract, { recursive: true, force: true });

  if (!verifyStagedWinFFmpeg(stageBinDir)) {
    console.error('[ffmpeg] Downloaded Windows FFmpeg failed standalone verification in resources_stage/bin.');
    process.exit(1);
  }
  const mb = (fs.statSync(path.join(stageBinDir, 'ffmpeg.exe')).size / (1024 * 1024)).toFixed(1);
  console.log(`[ffmpeg] Staged and verified portable Windows FFmpeg (${mb} MB, subtitles=OK).`);
}

if (process.platform === 'darwin') {
  stageMacFFmpeg();
} else if (process.platform === 'win32') {
  stageWinFFmpeg();
} else {
  console.log('[ffmpeg] Unsupported platform for desktop binary staging.');
}
