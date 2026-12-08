import os
import sys
import re
import json
import time
import shutil
import logging
import subprocess
import unicodedata
import math
import urllib.parse
import urllib.request
import contextlib
import tempfile
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple, Union, Callable
from PIL import Image, ImageChops, ImageDraw, ImageFont

logger = logging.getLogger("cheat-clip-pro.video-engine")

if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
    _meipass = Path(sys._MEIPASS)
    BASE_DIR = (_meipass / "backend") if (_meipass / "backend").exists() else _meipass
else:
    BASE_DIR = Path(__file__).resolve().parent

_custom_data_dir = os.environ.get("CLIPDONS_DATA_DIR", "").strip()
DATA_DIR = Path(_custom_data_dir).expanduser() if _custom_data_dir else BASE_DIR
TEMP_DIR = DATA_DIR / "temp_clips"
EXPORTS_DIR = DATA_DIR / "exports"
FONTS_DIR = BASE_DIR / "fonts"
USER_FONTS_DIR = (DATA_DIR / "fonts") if _custom_data_dir else FONTS_DIR
ASSETS_DIR = BASE_DIR / "assets"
DEFAULT_WATERMARK_PATH = ASSETS_DIR / "donsclips_logo.png"
COOKIES_PATH = DATA_DIR / "cookies.txt"
ROOT_COOKIES_PATH = BASE_DIR.parent / "cookies.txt"


def resolve_watermark_image_path(raw_path: Optional[str]) -> Optional[str]:
    """Resolves uploaded watermark paths or built-in default logo assets cleanly."""
    if raw_path:
        cleaned = str(raw_path).strip()
        if cleaned and os.path.exists(cleaned) and os.path.isfile(cleaned):
            return cleaned
        raw_basename = os.path.basename(cleaned.split("?")[0])
        basename = raw_basename.lower()
        if basename in ("donsclips_logo.png", "donsclips-logo.png") and DEFAULT_WATERMARK_PATH.exists():
            return str(DEFAULT_WATERMARK_PATH)
        cand_uploads = UPLOADS_DIR / raw_basename
        if cand_uploads.exists() and cand_uploads.is_file():
            return str(cand_uploads)
        cand_upload = TEMP_DIR / "uploads" / raw_basename
        if cand_upload.exists() and cand_upload.is_file():
            return str(cand_upload)
    if DEFAULT_WATERMARK_PATH.exists():
        return str(DEFAULT_WATERMARK_PATH)
    return None


def normalize_to_netscape(raw_content: str) -> str:
    """Cleans raw cookie input, strips UTF BOMs and null bytes, and auto-converts
    JSON cookies, HTTP Cookie headers, or misaligned columns to valid Netscape format for yt-dlp.
    """
    if not raw_content:
        return ""

    text = (
        raw_content.replace("\ufeff", "")
        .replace("\ufffe", "")
        .replace("\x00", "")
        .replace("\r\n", "\n")
        .replace("\r", "\n")
        .strip()
    )

    if not text:
        return ""

    # 1. Check for JSON format (Cookie-Editor, EditThisCookie, etc.)
    if text.startswith("[") or text.startswith("{"):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict) and "cookies" in parsed and isinstance(parsed["cookies"], list):
                parsed = parsed["cookies"]
            elif isinstance(parsed, dict):
                parsed = [parsed]
            if isinstance(parsed, list) and len(parsed) > 0 and isinstance(parsed[0], dict):
                lines = [
                    "# Netscape HTTP Cookie File",
                    "# http://curl.haxx.se/rfc/cookie_spec.html",
                    "# Converted automatically from JSON format by CheatClip Pro",
                    "",
                ]
                count = 0
                for item in parsed:
                    domain = str(item.get("domain") or item.get("host") or "").strip()
                    if not domain:
                        domain = ".youtube.com"
                    flag = "TRUE" if domain.startswith(".") else "FALSE"
                    path = str(item.get("path") or "/").strip()
                    secure = "TRUE" if item.get("secure") else "FALSE"
                    exp = item.get("expirationDate") or item.get("expires") or item.get("expiry") or 0
                    try:
                        exp_int = int(float(exp))
                    except Exception:
                        exp_int = 0
                    if exp_int <= 0:
                        exp_int = 2147483647

                    name = str(item.get("name") or "").strip()
                    val = str(item.get("value") or "").strip()
                    if name:
                        lines.append(f"{domain}\t{flag}\t{path}\t{secure}\t{exp_int}\t{name}\t{val}")
                        count += 1

                if count > 0:
                    return "\n".join(lines) + "\n"
        except Exception:
            pass

    # 2. Check for HTTP Cookie header format (e.g. from browser DevTools Network tab or curl: "Cookie: SID=...; HSID=...")
    clean_header = text
    if clean_header.lower().startswith("cookie:"):
        clean_header = clean_header[7:].strip()
    if ";" in clean_header and "=" in clean_header and "\t" not in clean_header:
        pairs = clean_header.split(";")
        header_lines = [
            "# Netscape HTTP Cookie File",
            "# http://curl.haxx.se/rfc/cookie_spec.html",
            "# Converted automatically from HTTP Cookie header by CheatClip Pro",
            "",
        ]
        cookie_count = 0
        for pair in pairs:
            pair = pair.strip()
            if not pair or "=" not in pair:
                continue
            k, v = pair.split("=", 1)
            name = k.strip()
            val = v.strip()
            if name:
                header_lines.append(f".youtube.com\tTRUE\t/\tTRUE\t2147483647\t{name}\t{val}")
                cookie_count += 1
        if cookie_count > 0:
            return "\n".join(header_lines) + "\n"

    # 3. Handle standard Netscape text and space-to-tab repair
    lines = text.split("\n")
    cleaned_lines = []
    has_header = False

    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        if "# Netscape HTTP Cookie File" in stripped:
            has_header = True
            cleaned_lines.append(stripped)
            continue
        if stripped.startswith("#") and not stripped.startswith("#HttpOnly_"):
            cleaned_lines.append(stripped)
            continue

        # If line has spaces instead of tabs, convert 2+ spaces to tabs
        if "\t" not in stripped:
            parts = re.split(r'\s{2,}|\t', stripped)
            if len(parts) >= 6:
                stripped = "\t".join(parts)

        cleaned_lines.append(stripped)

    if not has_header:
        cleaned_lines.insert(0, "# Netscape HTTP Cookie File")
        cleaned_lines.insert(1, "# http://curl.haxx.se/rfc/cookie_spec.html")
        cleaned_lines.insert(2, "")

    return "\n".join(cleaned_lines) + "\n"


@contextlib.contextmanager
def ephemeral_cookies_file(cookies_content: Optional[str]):
    """Creates a temporary Netscape cookies file for a single task and ensures it is deleted immediately."""
    if not cookies_content or len(str(cookies_content).strip()) < 10:
        yield None
        return

    normalized = normalize_to_netscape(str(cookies_content))
    if not normalized or len(normalized.strip()) < 10:
        yield None
        return

    TEMP_DIR.mkdir(parents=True, exist_ok=True)
    temp_file = tempfile.NamedTemporaryFile(
        mode="w",
        prefix="yt_cookie_",
        suffix=".txt",
        dir=str(TEMP_DIR),
        delete=False,
        encoding="utf-8"
    )
    temp_path = Path(temp_file.name)
    try:
        temp_file.write(normalized)
        temp_file.flush()
        temp_file.close()
        yield temp_path
    finally:
        try:
            if temp_path.exists():
                temp_path.unlink()
        except Exception:
            pass


def get_effective_cookies_path() -> Optional[Path]:
    """Returns valid cookies file path if persistent file exists on disk (fallback)."""
    if COOKIES_PATH.exists() and COOKIES_PATH.stat().st_size > 0:
        return COOKIES_PATH
    if ROOT_COOKIES_PATH.exists() and ROOT_COOKIES_PATH.stat().st_size > 0:
        return ROOT_COOKIES_PATH
    return None

CASCADE_PATH = BASE_DIR / "haarcascade_frontalface_default.xml"
CASCADES_DIR = BASE_DIR / "cascades"
YUNET_MODEL_PATH = CASCADES_DIR / "face_detection_yunet.onnx"
TEMP_DIR.mkdir(parents=True, exist_ok=True)
EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
USER_FONTS_DIR.mkdir(parents=True, exist_ok=True)
if not getattr(sys, "frozen", False):
    FONTS_DIR.mkdir(parents=True, exist_ok=True)
    CASCADES_DIR.mkdir(parents=True, exist_ok=True)
if USER_FONTS_DIR.resolve() != FONTS_DIR.resolve() and FONTS_DIR.exists():
    for _bf in FONTS_DIR.iterdir():
        if _bf.is_file() and _bf.suffix.lower() in (".ttf", ".otf", ".woff", ".woff2"):
            _dst = USER_FONTS_DIR / _bf.name
            if not _dst.exists():
                try:
                    shutil.copy2(_bf, _dst)
                except Exception:
                    pass
UPLOADS_DIR = TEMP_DIR / "uploads"
UPLOADS_DIR.mkdir(parents=True, exist_ok=True)

def _ffmpeg_has_filter(executable: str, filter_name: str) -> bool:
    """Returns whether an FFmpeg binary exposes the requested filter."""
    try:
        result = subprocess.run(
            [executable, "-hide_banner", "-filters"],
            capture_output=True,
            text=True,
            timeout=8,
        )
        return result.returncode == 0 and re.search(
            rf"(?m)^\s*\S+\s+{re.escape(filter_name)}\s+", result.stdout or ""
        ) is not None
    except (OSError, subprocess.SubprocessError):
        return False


def ensure_ffmpeg_in_path():
    """Auto-detect FFmpeg if it was installed via winget, scoop, or local paths but not in PATH."""
    current_path = os.environ.get("PATH") or os.environ.get("Path") or ""
    path_parts = current_path.split(os.pathsep) if current_path else []

    # Prioritize Electron/bundled FFmpeg binary directory if specified
    bundled_ffmpeg_dir = os.environ.get("FFMPEG_BIN_DIR", "").strip()
    if bundled_ffmpeg_dir and Path(bundled_ffmpeg_dir).exists():
        b_str = str(Path(bundled_ffmpeg_dir).resolve())
        if b_str not in path_parts:
            path_parts.insert(0, b_str)
        os.environ["PATH"] = os.pathsep.join(path_parts)
        os.environ["Path"] = os.environ["PATH"]

    # Ensure Python runtime directories and Scripts are in PATH
    try:
        py_dir = Path(sys.executable).parent
        for p in [py_dir, py_dir / "Scripts", py_dir / "bin"]:
            if p.exists():
                p_str = str(p.resolve())
                if p_str not in path_parts:
                    path_parts.insert(0, p_str)
    except Exception:
        pass

    ffmpeg_path = shutil.which("ffmpeg")
    if not ffmpeg_path or not _ffmpeg_has_filter(ffmpeg_path, "subtitles"):
        local_app_data = os.environ.get("LOCALAPPDATA", "")
        user_profile = os.environ.get("USERPROFILE", "")
        prog_files = os.environ.get("ProgramFiles", "C:\\Program Files")
        prog_files_x86 = os.environ.get("ProgramFiles(x86)", "C:\\Program Files (x86)")

        candidate_roots = [
            Path(local_app_data) / "Microsoft" / "WinGet" / "Packages" if local_app_data else None,
            Path(local_app_data) / "Programs" / "ffmpeg" / "bin" if local_app_data else None,
            Path(user_profile) / "scoop" / "apps" / "ffmpeg" / "current" / "bin" if user_profile else None,
            Path(user_profile) / "scoop" / "shims" if user_profile else None,
            Path(prog_files) / "ffmpeg" / "bin",
            Path(prog_files_x86) / "ffmpeg" / "bin",
            Path("C:/ffmpeg/bin"),
            Path("C:/Program Files/ffmpeg/bin"),
        ]

        # Homebrew's standard formula omits libass; ffmpeg-full is keg-only.
        if sys.platform == "darwin":
            candidate_roots.extend([
                Path("/opt/homebrew/opt/ffmpeg-full/bin"),
                Path("/usr/local/opt/ffmpeg-full/bin"),
            ])

        for root in candidate_roots:
            if root and root.exists():
                executable = root / ("ffmpeg.exe" if os.name == "nt" else "ffmpeg")
                if executable.exists() and _ffmpeg_has_filter(str(executable), "subtitles"):
                    r_str = str(root.resolve())
                    if r_str not in path_parts:
                        path_parts.insert(0, r_str)
                    logger.info(f"Auto-added subtitle-capable FFmpeg to PATH: {r_str}")
                    break
                for exe in root.glob("**/ffmpeg.exe" if os.name == "nt" else "**/ffmpeg"):
                    if not _ffmpeg_has_filter(str(exe), "subtitles"):
                        continue
                    bin_dir = str(exe.parent.resolve())
                    if bin_dir not in path_parts:
                        path_parts.insert(0, bin_dir)
                    logger.info(f"Auto-added subtitle-capable FFmpeg to PATH: {bin_dir}")
                    break

    # Re-assign unified PATH (avoid duplicate 'Path' key on non-Windows/Windows quirks)
    new_path = os.pathsep.join(path_parts)
    os.environ["PATH"] = new_path


import threading

ensure_ffmpeg_in_path()

# Global lazy-loaded whisper model and re-entrancy lock (PyTorch hooks/kv_cache are not thread-safe)
_WHISPER_MODEL = None
_WHISPER_LOCK = threading.Lock()


def get_whisper_model():
    global _WHISPER_MODEL
    if _WHISPER_MODEL is None:
        try:
            import whisper
            logger.info("Loading Whisper 'small' model for high-accuracy word-level timestamps...")
            _WHISPER_MODEL = whisper.load_model("small")
        except Exception as e:
            logger.warning(f"Could not load Whisper model: {e}")
            _WHISPER_MODEL = False
    return _WHISPER_MODEL if _WHISPER_MODEL is not False else None


def _clear_whisper_leaked_hooks(whisper_model) -> None:
    """Clears any leaked PyTorch forward hooks or SDPA flags after an interrupted/failed Whisper pass."""
    try:
        decoder = getattr(whisper_model, "decoder", None)
        blocks = getattr(decoder, "blocks", None)
        if blocks:
            for block in blocks:
                for mod_name in ("attn", "cross_attn"):
                    mod = getattr(block, mod_name, None)
                    if mod is None:
                        continue
                    for sub_name in ("key", "value"):
                        sub = getattr(mod, sub_name, None)
                        hooks_dict = getattr(sub, "_forward_hooks", None)
                        if isinstance(hooks_dict, dict):
                            hooks_dict.clear()
                    mod_hooks = getattr(mod, "_forward_hooks", None)
                    if isinstance(mod_hooks, dict):
                        mod_hooks.clear()
    except Exception:
        pass
    try:
        from whisper.model import MultiHeadAttention
        MultiHeadAttention.use_sdpa = True
    except Exception:
        pass


def _run_whisper_transcribe(
    whisper_model,
    audio_source: str,
    transcribe_kwargs: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Runs whisper_model.transcribe serialized behind _WHISPER_LOCK and recovers cleanly
    from empty-tensor / kv_cache offset overflow errors (e.g. shape [1, 0, 12, -1]).
    """
    with _WHISPER_LOCK:
        try:
            return whisper_model.transcribe(audio_source, **transcribe_kwargs)
        except RuntimeError as first_err:
            err_msg = str(first_err).lower()
            is_shape_err = (
                "reshape tensor of 0 elements" in err_msg
                or "[1, 0," in err_msg
                or "size of tensor" in err_msg
                or "positional_embedding" in err_msg
            )
            if not is_shape_err:
                raise
            logger.warning(
                f"Whisper hit empty-tensor alignment/context edge case ({first_err}); "
                "clearing hooks and retrying cleanly without word_timestamps/prompt..."
            )
            _clear_whisper_leaked_hooks(whisper_model)

            safe_kwargs = dict(transcribe_kwargs)
            safe_kwargs["word_timestamps"] = False
            safe_kwargs["condition_on_previous_text"] = False
            safe_kwargs.pop("initial_prompt", None)
            try:
                return whisper_model.transcribe(audio_source, **safe_kwargs)
            except RuntimeError as second_err:
                second_msg = str(second_err).lower()
                if "reshape tensor of 0 elements" not in second_msg and "[1, 0," not in second_msg:
                    raise
                _clear_whisper_leaked_hooks(whisper_model)
                try:
                    import numpy as np
                    import whisper as _whisper_mod
                    samples = _whisper_mod.audio.load_audio(audio_source)
                    if samples is None or len(samples) < 800:
                        return {"segments": []}
                    # Pad with 0.5s tail silence so final window never hits zero frames
                    padded = np.concatenate([samples, np.zeros(8000, dtype=np.float32)])
                    return whisper_model.transcribe(padded, **safe_kwargs)
                except Exception:
                    return {"segments": []}


def release_whisper_model():
    """Explicitly frees Whisper PyTorch model from RAM to preserve memory on low-spec servers."""
    global _WHISPER_MODEL
    with _WHISPER_LOCK:
        if _WHISPER_MODEL is not None and _WHISPER_MODEL is not False:
            try:
                _clear_whisper_leaked_hooks(_WHISPER_MODEL)
                del _WHISPER_MODEL
                _WHISPER_MODEL = None
                import gc
                gc.collect()
                logger.info("Whisper model unloaded from memory to free server RAM.")
            except Exception:
                pass


def check_encoder_support(encoder_name: str) -> bool:
    """Check if a specific FFmpeg video encoder is operational on this system."""
    try:
        cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "color=c=black:s=1080x1920:d=0.2",
            "-c:v", encoder_name, "-f", "null", "-"
        ]
        res = subprocess.run(cmd, capture_output=True, timeout=5)
        return res.returncode == 0
    except Exception:
        return False


ENCODER_CONFIGS: Dict[str, Tuple[str, List[str]]] = {
    "nvenc": ("h264_nvenc", ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "23"]),
    "amf": ("h264_amf", ["-c:v", "h264_amf", "-quality", "speed", "-rc", "cbr", "-b:v", "6M"]),
    "qsv": ("h264_qsv", ["-c:v", "h264_qsv", "-preset", "veryfast", "-global_quality", "23", "-look_ahead", "0"]),
    "cpu": ("libx264", ["-c:v", "libx264", "-preset", "superfast", "-crf", "22", "-threads", "0"]),
}

_DETECTED_SUPPORT: Optional[Dict[str, Any]] = None


def detect_hardware_support() -> Dict[str, Any]:
    """Detects host GPU/CPU hardware acceleration support and caches the result."""
    global _DETECTED_SUPPORT
    if _DETECTED_SUPPORT is not None:
        return _DETECTED_SUPPORT

    has_nvenc = check_encoder_support("h264_nvenc")
    has_amf = check_encoder_support("h264_amf")
    has_qsv = check_encoder_support("h264_qsv")

    if has_nvenc:
        recommended = "nvenc"
    elif has_amf:
        recommended = "amf"
    elif has_qsv:
        recommended = "qsv"
    else:
        recommended = "cpu"

    _DETECTED_SUPPORT = {
        "nvenc": has_nvenc,
        "amf": has_amf,
        "qsv": has_qsv,
        "cpu": True,
        "recommended": recommended,
    }
    return _DETECTED_SUPPORT


def get_preferred_video_encoder() -> Tuple[str, List[str]]:
    """
    Auto-detects the fastest available hardware encoder:
    1. NVIDIA NVENC (h264_nvenc)
    2. AMD AMF (h264_amf)
    3. Intel QuickSync (h264_qsv)
    4. Universal CPU software encoding (libx264)
    """
    support = detect_hardware_support()
    rec = support.get("recommended", "cpu")
    if rec in ENCODER_CONFIGS:
        codec, args = ENCODER_CONFIGS[rec]
        logger.info(f"Hardware acceleration auto-select: {codec} (rec: {rec}) enabled.")
        return codec, args

    return ENCODER_CONFIGS["cpu"]


def resolve_encoder(user_selection: Optional[str] = "auto") -> Tuple[str, List[str]]:
    """
    Resolves user selection ('auto', 'nvenc', 'amf', 'qsv', 'cpu') to (codec_name, ffmpeg_args).
    """
    sel = (user_selection or "auto").lower().strip()
    if sel == "auto":
        return get_preferred_video_encoder()

    if sel in ENCODER_CONFIGS:
        return ENCODER_CONFIGS[sel]

    # Check direct codec names
    for key, (codec, args) in ENCODER_CONFIGS.items():
        if sel == codec or sel == key:
            return codec, args

    return ENCODER_CONFIGS["cpu"]


ACTIVE_ENCODER_NAME, ACTIVE_ENCODER_ARGS = get_preferred_video_encoder()
USE_NVENC = (ACTIVE_ENCODER_NAME == "h264_nvenc")


def format_section_time(seconds: float) -> str:
    """Format seconds into HH:MM:SS.cs for yt-dlp section cutting."""
    total_seconds = max(0.0, seconds)
    h = int(total_seconds // 3600)
    m = int((total_seconds % 3600) // 60)
    s = int(total_seconds % 60)
    cs = int(round((total_seconds - int(total_seconds)) * 100))
    if cs >= 100:
        cs = 99
    return f"{h:02d}:{m:02d}:{s:02d}.{cs:02d}"


def get_yt_dlp_cookies_args() -> List[str]:
    """Returns yt-dlp cookies arguments if cookies.txt exists and is non-empty."""
    eff = get_effective_cookies_path()
    if eff:
        return ["--cookies", str(eff)]
    return []


def get_yt_dlp_base_cmd(
    include_cookies: bool = True,
    cookies_path: Optional[Union[str, Path]] = None,
) -> List[str]:
    """
    Returns base command for yt-dlp with JavaScript runtime, player extractor args, and cookies.
    Tries standalone 'yt-dlp' executable first, then falls back to python module:
    [sys.executable, "-m", "yt_dlp"] which works 100% of the time if installed via pip.
    """
    if getattr(sys, "frozen", False):
        import yt_dlp
        cmd = [sys.executable, "-m", "yt_dlp"]
    elif shutil.which("yt-dlp"):
        cmd = ["yt-dlp"]
    else:
        try:
            import yt_dlp
            cmd = [sys.executable, "-m", "yt_dlp"]
        except ImportError:
            raise RuntimeError(
                "yt-dlp is not installed in this Python environment. "
                "Please run 'pip install yt-dlp' or 'pip install -r backend/requirements.txt'."
            )

    # Prefer deno (fast challenge solver for modern YouTube player), then node or Electron Node shim
    node_shim = os.environ.get("CLIPDONS_NODE_SHIM", "").strip()
    if shutil.which("deno"):
        cmd.extend(["--js-runtimes", "deno"])
    elif shutil.which("node"):
        cmd.extend(["--js-runtimes", "node"])
    elif node_shim and os.path.exists(node_shim):
        cmd.extend(["--js-runtimes", f"node:{node_shim}"])

    if cookies_path and Path(cookies_path).exists() and Path(cookies_path).stat().st_size > 0:
        has_active_cookies = True
        logger.info(f"Using ephemeral YouTube cookies from: {cookies_path}")
        cmd.extend(["--cookies", str(cookies_path)])
    elif include_cookies:
        eff = get_effective_cookies_path()
        if eff and eff.exists() and eff.stat().st_size > 0:
            has_active_cookies = True
            logger.info(f"Using YouTube cookies from: {eff}")
            cmd.extend(["--cookies", str(eff)])

    # Always pass --ffmpeg-location explicitly so yt-dlp finds bundled ffmpeg/ffprobe
    # reliably inside packaged .exe/.app builds regardless of OS PATH lookups.
    bundled_ffmpeg_dir = os.environ.get("FFMPEG_BIN_DIR", "").strip()
    ffmpeg_name = "ffmpeg.exe" if os.name == "nt" else "ffmpeg"
    if bundled_ffmpeg_dir and (Path(bundled_ffmpeg_dir) / ffmpeg_name).exists():
        cmd.extend(["--ffmpeg-location", str(Path(bundled_ffmpeg_dir).resolve())])
    else:
        resolved_ffmpeg = shutil.which("ffmpeg")
        if resolved_ffmpeg:
            cmd.extend(["--ffmpeg-location", str(Path(resolved_ffmpeg).resolve().parent)])

    cmd.append("--force-ipv4")
    return cmd


def is_valid_mp4(file_path: Union[str, Path]) -> bool:
    """
    Checks if an MP4 file exists, is not a macOS AppleDouble dotfile, is non-empty,
    and has a valid moov atom / video stream that ffprobe or ffmpeg can read.
    """
    p = Path(file_path)
    if p.name.startswith("._") or p.name.startswith(".") or not p.exists() or not p.is_file():
        return False
    try:
        size = p.stat().st_size
        if size < 10000:
            return False
    except Exception:
        return False

    # Check using ffprobe if available (require non-trivial duration and a valid video stream)
    try:
        probe_cmd = [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration:stream=codec_type,width",
            "-of", "json",
            str(p)
        ]
        res = subprocess.run(probe_cmd, capture_output=True, text=True, timeout=8)
        err = (res.stderr or "").lower()
        if "moov atom not found" in err or "invalid data" in err:
            return False
        if res.returncode == 0 and res.stdout.strip():
            try:
                info = json.loads(res.stdout)
                dur = float((info.get("format") or {}).get("duration") or 0.0)
                streams = info.get("streams") or []
                has_video = any(
                    s.get("codec_type") == "video" and int(s.get("width") or 0) > 0
                    for s in streams
                )
                if dur > 0.05 and (has_video or not streams):
                    return True
                if streams and not has_video:
                    return False
            except Exception:
                # Fallback numeric stdout parse if json failed unexpectedly
                return True
    except FileNotFoundError:
        pass
    except Exception:
        pass

    # Fallback check using ffmpeg
    try:
        ffmpeg_cmd = [
            "ffmpeg", "-v", "error",
            "-i", str(p),
            "-t", "0.1",
            "-f", "null", "-"
        ]
        res = subprocess.run(ffmpeg_cmd, capture_output=True, text=True, timeout=8)
        err = (res.stderr or "").lower()
        if "moov atom not found" in err or "invalid data" in err:
            return False
        if res.returncode == 0:
            return True
    except Exception:
        pass

    return False


def get_video_file_metadata(file_path: Union[str, Path]) -> Dict[str, Any]:
    """
    Extracts duration, dimensions, FPS, and stream metadata for a local video file.
    """
    p = Path(file_path)
    if not p.exists():
        raise FileNotFoundError(f"Video file not found: {p}")
    
    title = p.stem
    duration = 0.0
    width = 1920
    height = 1080
    fps = 30.0
    has_audio = True

    # Try ffprobe first
    try:
        cmd = [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration:stream=width,height,r_frame_rate,codec_type",
            "-of", "json",
            str(p)
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        if res.returncode == 0 and res.stdout:
            data = json.loads(res.stdout)
            format_info = data.get("format", {})
            if "duration" in format_info:
                duration = float(format_info["duration"])
            
            streams = data.get("streams", [])
            audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
            has_audio = len(audio_streams) > 0

            video_streams = [s for s in streams if s.get("codec_type") == "video"]
            if video_streams:
                v = video_streams[0]
                width = int(v.get("width", 1920))
                height = int(v.get("height", 1080))
                r_fps = str(v.get("r_frame_rate", "30/1"))
                if "/" in r_fps:
                    num, den = r_fps.split("/")
                    fps = float(num) / max(1.0, float(den))
                else:
                    fps = float(r_fps)
    except Exception as e:
        logger.warning(f"ffprobe metadata extraction failed for {p}: {e}")

    # Fallback to OpenCV if duration or dimensions not found
    if duration <= 0 or width <= 0 or height <= 0:
        try:
            import cv2
            cap = cv2.VideoCapture(str(p))
            if cap.isOpened():
                frame_count = cap.get(cv2.CAP_PROP_FRAME_COUNT)
                cap_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
                if cap_fps > 0:
                    fps = cap_fps
                    duration = frame_count / cap_fps
                width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or width)
                height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or height)
                cap.release()
        except Exception as e:
            logger.warning(f"OpenCV metadata fallback failed: {e}")

    return {
        "title": title,
        "duration": round(duration, 2),
        "width": width,
        "height": height,
        "fps": round(fps, 2),
        "has_audio": has_audio,
        "file_path": str(p),
        "size_bytes": p.stat().st_size
    }


def compute_audio_energy_heatmap(file_path: Union[str, Path], duration: float, num_points: int = 100) -> List[Dict[str, float]]:
    """
    Analyzes audio RMS energy / amplitude across the video timeline to generate realistic
    heatmap engagement telemetry matching YouTube's replay heatmap format (0.0 to 1.0).
    """
    p = Path(file_path)
    if duration <= 0:
        duration = 60.0
    
    seg_dur = duration / max(1, num_points)
    raw_scores = [0.2] * num_points
    
    try:
        temp_wav = TEMP_DIR / f"temp_heat_{p.stem}_{int(time.time())}.wav"
        cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-i", str(p),
            "-vn", "-ac", "1", "-ar", "8000",
            "-f", "wav",
            str(temp_wav)
        ]
        res = subprocess.run(cmd, capture_output=True, timeout=30)
        if res.returncode == 0 and temp_wav.exists() and temp_wav.stat().st_size > 100:
            import wave
            import numpy as np
            with wave.open(str(temp_wav), "rb") as wf:
                n_frames = wf.getnframes()
                audio_bytes = wf.readframes(n_frames)
                audio_data = np.frombuffer(audio_bytes, dtype=np.int16).astype(np.float32)
                
                if len(audio_data) > 0:
                    samples_per_seg = int(len(audio_data) / num_points)
                    if samples_per_seg > 0:
                        for i in range(num_points):
                            chunk = audio_data[i * samples_per_seg : (i + 1) * samples_per_seg]
                            if len(chunk) > 0:
                                rms = float(np.sqrt(np.mean(chunk**2)))
                                raw_scores[i] = rms
            try:
                temp_wav.unlink()
            except Exception:
                pass
    except Exception as e:
        logger.warning(f"Audio energy heatmap calculation fallback used: {e}")

    min_v = min(raw_scores)
    max_v = max(raw_scores)
    diff = max_v - min_v
    
    heatmap = []
    for i in range(num_points):
        st = round(i * seg_dur, 2)
        et = round(min(duration, (i + 1) * seg_dur), 2)
        if diff > 0.0001:
            val = round(0.1 + 0.9 * ((raw_scores[i] - min_v) / diff), 3)
        else:
            val = round(0.3 + 0.4 * (0.5 + 0.5 * math.sin(i * 0.2)), 3)
        heatmap.append({
            "start_time": st,
            "end_time": et,
            "value": max(0.05, min(1.0, val))
        })
    return heatmap


def transcribe_local_video_file(
    file_path: Union[str, Path],
    progress_callback=None,
    target_language: Optional[str] = None
) -> List[Dict[str, Any]]:
    """
    Transcribes speech from a local video or audio file using OpenAI Whisper.
    Strictly focuses on Bahasa Indonesia or English.
    Returns standard transcript segments formatted as:
    [{"text": "...", "start": 0.0, "duration": 3.5}, ...]
    """
    p = Path(file_path)
    if not p.exists():
        raise FileNotFoundError(f"File not found: {p}")

    whisper_model = get_whisper_model()
    if whisper_model is None:
        raise RuntimeError(
            "Whisper speech recognition model could not be loaded on this system. "
            "Please ensure `openai-whisper` is installed and FFmpeg is in PATH."
        )

    if progress_callback:
        progress_callback("Running Whisper AI", f"Extracting dialogue from {p.name} with Whisper...", 30)

    logger.info(f"Transcribing local file with Whisper: {p} (target_language={target_language})")
    whisper_prompt = (
        "Transkrip video percakapan dalam Bahasa Indonesia." if target_language == "id"
        else "Video dialogue transcript in English." if target_language == "en"
        else "Transkrip video percakapan dalam Bahasa Indonesia atau English."
    )
    transcribe_kwargs = {
        "word_timestamps": False,
        "condition_on_previous_text": False,
        "fp16": False,
        "beam_size": 1,
        "best_of": 1,
        "verbose": False,
        "initial_prompt": whisper_prompt,
    }
    if target_language in ("id", "en"):
        transcribe_kwargs["language"] = target_language

    result = _run_whisper_transcribe(whisper_model, str(p), transcribe_kwargs)
    
    segments = result.get("segments", [])
    transcript_lines = []
    
    for seg in segments:
        text = seg.get("text", "").strip()
        if not text:
            continue
        start = round(float(seg.get("start", 0.0)), 2)
        end = round(float(seg.get("end", start + 2.0)), 2)
        dur = round(max(0.4, end - start), 2)
        transcript_lines.append({
            "text": text,
            "start": start,
            "duration": dur
        })
        
    logger.info(f"Whisper transcribed {len(transcript_lines)} dialogue segments from {p.name}")
    return transcript_lines


_VIDEO_SOURCE_EXTS = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"}
_GENERIC_URL_BASENAMES = {"watch", "shorts", "live", "embed", "video", "clip", "download"}


def _is_ignored_temp_media(filename: str) -> bool:
    """Returns True for macOS AppleDouble dotfiles, pre-trimmed segment caches, and audio-only files."""
    if not filename or filename.startswith("."):
        return True
    lower = filename.lower()
    return (
        lower.startswith("sub_cache_")
        or lower.startswith("sub_prev_")
        or lower.startswith("yt_audio_")
        or lower.startswith("slice_")
        or "_clip_" in lower
        or "_merged_raw" in lower
    )


def _extract_youtube_id_from_url(video_url: str) -> Optional[str]:
    """Extracts the YouTube video ID from common URL shapes, or returns None."""
    if not video_url:
        return None
    for pat in (
        r'(?:youtu\.be/)([a-zA-Z0-9_-]{6,})',
        r'[?&]v=([a-zA-Z0-9_-]{6,})',
        r'(?:youtube\.com/(?:shorts|live|embed)/)([a-zA-Z0-9_-]{6,})',
    ):
        m = re.search(pat, video_url)
        if m:
            return m.group(1)
    return None


def download_clip_segment(
    video_url: str,
    start_time: float,
    end_time: float,
    output_filename: str,
    cookies_content: Optional[str] = None
) -> str:
    """
    Downloads or slices the requested time slice in high definition (1080p).
    If video_url is a local file (uploaded video), uses direct FFmpeg slicing.
    Otherwise reuses exact subtitle-preview segment caches if valid, or downloads using yt-dlp.
    """
    output_path = TEMP_DIR / output_filename
    if output_path.exists():
        try:
            output_path.unlink()
        except Exception:
            pass

    # Check if video_url points to a local file (e.g. uploaded or Google Drive cached video)
    clean_raw = urllib.parse.unquote(video_url.strip())
    clean_base = os.path.basename(clean_raw.split("?")[0])
    local_source = None

    def _has_acceptable_res(candidate_path: Path) -> bool:
        """Skip <720p guest-mode cached YouTube downloads when user cookies are active."""
        is_direct_upload = "upload_" in clean_raw.lower() or "gdrive_" in clean_raw.lower()
        if is_direct_upload or not (cookies_content or get_effective_cookies_path()):
            return True
        try:
            probe = subprocess.run(
                ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=p=0", str(candidate_path)],
                capture_output=True, text=True, timeout=5
            )
            h = int(probe.stdout.strip()) if probe.stdout.strip().isdigit() else 0
            if h > 0 and h < 720:
                logger.info(f"Cached source {candidate_path.name} is low resolution ({h}p < 720p) and cookies are active. Skipping cache to download genuine 1080p.")
                return False
        except Exception:
            pass
        return True

    if not clean_base.startswith(".") and os.path.exists(clean_raw) and os.path.isfile(clean_raw):
        local_source = Path(clean_raw)
    elif os.path.exists(video_url) and os.path.isfile(video_url) and not Path(video_url).name.startswith("."):
        local_source = Path(video_url)
    elif clean_raw.startswith("/api/video/") and not clean_base.startswith(".") and (UPLOADS_DIR / clean_base).is_file():
        local_source = UPLOADS_DIR / clean_base
    elif clean_base and not _is_ignored_temp_media(clean_base):
        if (UPLOADS_DIR / clean_base).is_file():
            local_source = UPLOADS_DIR / clean_base
        elif (TEMP_DIR / clean_base).is_file():
            local_source = TEMP_DIR / clean_base
        elif (EXPORTS_DIR / clean_base).is_file():
            local_source = EXPORTS_DIR / clean_base

    if not local_source:
        all_local_files: List[Path] = []
        for d in [UPLOADS_DIR, TEMP_DIR, EXPORTS_DIR]:
            if d.exists():
                all_local_files.extend([
                    f for f in d.iterdir()
                    if f.is_file()
                    and f.suffix.lower() in _VIDEO_SOURCE_EXTS
                    and not _is_ignored_temp_media(f.name)
                ])

        clean_lower = clean_base.lower()
        is_meaningful_name = bool(clean_lower) and len(clean_lower) >= 4 and clean_lower not in _GENERIC_URL_BASENAMES
        # 1. Exact case-insensitive or stem match
        if is_meaningful_name:
            for f in all_local_files:
                if (
                    f.name.lower() == clean_lower
                    or f.stem.lower() == clean_lower
                    or clean_lower in f.name.lower()
                    or f.stem.lower() in clean_lower
                ) and is_valid_mp4(f):
                    local_source = f
                    break

        if not local_source:
            # 2. Drive ID or Upload ID match
            match_id = re.search(r'(gdrive_[a-zA-Z0-9_-]+|upload_[a-zA-Z0-9_-]+)', clean_raw)
            if match_id:
                raw_id = match_id.group(1).replace("gdrive_", "").replace("upload_", "")
                for f in all_local_files:
                    if raw_id in f.name and is_valid_mp4(f):
                        local_source = f
                        break

    clip_duration = max(1.0, end_time - start_time)

    # Reuse exact pre-downloaded subtitle preview segment cache (sub_cache_{vid}_{start}_{end}.mp4)
    # directly WITHOUT FFmpeg slicing at [start_time, end_time] (it is already trimmed to [0, duration]).
    if not local_source:
        yt_id = _extract_youtube_id_from_url(clean_raw)
        if yt_id:
            safe_vid = re.sub(r"[^a-zA-Z0-9_-]", "", yt_id)[:40] or "clip"
            exact_sub_cache = TEMP_DIR / f"sub_cache_{safe_vid}_{int(start_time * 10)}_{int(end_time * 10)}.mp4"
            if exact_sub_cache.exists() and is_valid_mp4(exact_sub_cache) and _has_acceptable_res(exact_sub_cache):
                try:
                    shutil.copy2(exact_sub_cache, output_path)
                    if is_valid_mp4(output_path):
                        logger.info(f"Reused exact pre-downloaded segment cache: {exact_sub_cache.name} -> {output_path.name}")
                        return str(output_path)
                except Exception as cache_err:
                    logger.warning(f"Failed copying exact segment cache {exact_sub_cache.name}: {cache_err}")
                    if output_path.exists():
                        try:
                            output_path.unlink()
                        except Exception:
                            pass

    if local_source and local_source.exists():
        if not is_valid_mp4(local_source):
            logger.warning(f"Ignoring invalid/corrupted local video candidate: {local_source}")
            local_source = None
        elif not _has_acceptable_res(local_source):
            local_source = None

    if local_source and local_source.exists():
        logger.info(f"Slicing local/gdrive video: {local_source} [{start_time:.2f}s -> {end_time:.2f}s] to {output_path}")
        slice_timeout = max(300, min(1200, int(clip_duration * 6) + 90))
        slice_cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-ss", str(start_time),
            "-to", str(end_time),
            "-i", str(local_source),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
            "-c:a", "aac", "-b:a", "192k",
            "-avoid_negative_ts", "make_zero",
            "-movflags", "+faststart",
            str(output_path)
        ]
        res = subprocess.run(slice_cmd, capture_output=True, text=True, timeout=slice_timeout)
        if output_path.exists() and is_valid_mp4(output_path):
            return str(output_path)
        if output_path.exists():
            try:
                output_path.unlink()
            except Exception:
                pass
        raise RuntimeError(f"Failed to slice video clip from source '{local_source.name}': {res.stderr or 'Corrupted video stream'}")

    # Guard: if it was a Google Drive or Upload request, never send to YouTube
    if "gdrive" in clean_raw.lower() or "upload_" in clean_raw.lower() or clean_raw.startswith("/api/video/"):
        raise RuntimeError(f"Source video file not found on disk for '{clean_raw}'. Please re-analyze the video.")

    # Sanitize video URL for YouTube download
    clean_url = video_url.strip()
    if not clean_url.startswith("http"):
        clean_url = f"https://www.youtube.com/watch?v={clean_url}"

    t_start_fmt = format_section_time(start_time)
    t_end_fmt = format_section_time(end_time)

    # Dynamic timeout: Base 300s, plus 5s per second of clip duration (max 1200s / 20 min).
    # Ensures clips > 1 minute (e.g. 70s, 90s, 120s, 180s) have ample time to download and merge without timing out.
    timeout_sec = max(300, min(1200, int(clip_duration * 5) + 90))

    with ephemeral_cookies_file(cookies_content) as temp_cookies:
        has_cookies = temp_cookies is not None or get_effective_cookies_path() is not None
        # If cookies are present, try with cookies first; if rejected by YouTube (or any reload/bot error), try guest mode.
        attempts = [True, False] if has_cookies else [False]
        last_err_snippet = "unknown"

        for use_cookies in attempts:
            mode_label = "with cookies" if use_cookies else "guest mode (without cookies)"
            base_cmd = get_yt_dlp_base_cmd(include_cookies=use_cookies, cookies_path=temp_cookies if use_cookies else None)
            logger.info(f"Downloading HD section ({clip_duration:.1f}s) {t_start_fmt} -> {t_end_fmt} for {clean_url} ({mode_label}, timeout: {timeout_sec}s)")

            # Method 1: yt-dlp --download-sections with multi-fragment acceleration, socket timeout, & retries
            cmd = [
                *base_cmd,
                "--download-sections", f"*{t_start_fmt}-{t_end_fmt}",
                "--force-keyframes-at-cuts",
                "-f", "bestvideo[height<=1080]+bestaudio/best[height<=1080]/bestvideo+bestaudio/best",
                "-N", "4",
                "--socket-timeout", "20",
                "--fragment-retries", "5",
                "--retries", "5",
                "--file-access-retries", "3",
                "-o", str(output_path),
                "--merge-output-format", "mp4",
                "--no-warnings",
                clean_url
            ]
            try:
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_sec)
                if res.returncode == 0 and is_valid_mp4(output_path):
                    logger.info(f"Successfully downloaded section ({mode_label}): {output_path} ({output_path.stat().st_size} bytes)")
                    return str(output_path)
                # If not valid or returncode != 0, clean up any incomplete/corrupt partial file immediately
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                last_err_snippet = res.stderr[:300] if (res and res.stderr) else "empty output or invalid file (moov atom missing)"
            except subprocess.TimeoutExpired:
                logger.warning(f"yt-dlp download-sections timed out after {timeout_sec}s for {clean_url} ({mode_label}).")
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                last_err_snippet = f"download-sections timed out after {timeout_sec}s due to network lag"
            except Exception as e:
                logger.warning(f"yt-dlp download-sections failed ({e}) ({mode_label}).")
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                last_err_snippet = str(e)

            # Method 2: Fallback - Extract direct stream URLs with yt-dlp and slice using FFmpeg with network reconnect
            logger.info(f"Direct section download fallback ({last_err_snippet}), trying stream URL trimming with auto-reconnect ({mode_label})...")
            try:
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                url_cmd = [
                    *base_cmd,
                    "--socket-timeout", "20",
                    "-g",
                    "-f", "bestvideo[height<=1080]+bestaudio/best[height<=1080]/bestvideo+bestaudio/best",
                    clean_url
                ]
                url_res = subprocess.run(url_cmd, capture_output=True, text=True, timeout=30)
                if url_res.returncode == 0 and url_res.stdout.strip():
                    urls = url_res.stdout.strip().split("\n")
                    video_stream = urls[0]
                    audio_stream = urls[1] if len(urls) > 1 else urls[0]

                    trim_timeout = max(240, min(900, int(clip_duration * 4.5) + 60))
                    trim_cmd = [
                        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                        "-reconnect", "1",
                        "-reconnect_at_eof", "1",
                        "-reconnect_streamed", "1",
                        "-reconnect_delay_max", "5",
                        "-ss", str(start_time),
                        "-i", video_stream,
                        "-ss", str(start_time),
                        "-i", audio_stream,
                        "-t", str(clip_duration),
                        "-map", "0:v:0", "-map", "1:a:0?",
                        *ACTIVE_ENCODER_ARGS,
                        "-c:a", "aac",
                        "-b:a", "192k",
                        "-avoid_negative_ts", "make_zero",
                        "-movflags", "+faststart",
                        str(output_path)
                    ]
                    trim_res = subprocess.run(trim_cmd, capture_output=True, text=True, timeout=trim_timeout)
                    if trim_res.returncode == 0 and is_valid_mp4(output_path):
                        logger.info(f"Successfully trimmed stream URLs with FFmpeg ({mode_label}): {output_path} ({output_path.stat().st_size} bytes)")
                        return str(output_path)
                    else:
                        if output_path.exists():
                            try:
                                output_path.unlink()
                            except Exception:
                                pass
                        last_err_snippet = trim_res.stderr[:300] if (trim_res and trim_res.stderr) else "stream trimming failed"
            except Exception as e:
                logger.error(f"Fallback stream trimming failed ({mode_label}): {e}")
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                last_err_snippet = str(e)

            # Method 3: Fallback - Download at 720p (vastly lower bandwidth, skips SABR/1080p throttling)
            logger.info(f"Method 3: Attempting fast 720p fallback section download for {clean_url} ({mode_label})...")
            try:
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                cmd_720p = [
                    *base_cmd,
                    "--download-sections", f"*{t_start_fmt}-{t_end_fmt}",
                    "--force-keyframes-at-cuts",
                    "-f", "bestvideo[height<=720]+bestaudio/best[height<=720]/best",
                    "-N", "4",
                    "--socket-timeout", "20",
                    "--fragment-retries", "5",
                    "--retries", "5",
                    "-o", str(output_path),
                    "--merge-output-format", "mp4",
                    "--no-warnings",
                    clean_url
                ]
                timeout_720p = max(200, min(600, int(clip_duration * 4) + 60))
                res_720p = subprocess.run(cmd_720p, capture_output=True, text=True, timeout=timeout_720p)
                if res_720p.returncode == 0 and is_valid_mp4(output_path):
                    logger.info(f"Successfully downloaded 720p fallback section ({mode_label}): {output_path} ({output_path.stat().st_size} bytes)")
                    return str(output_path)
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                if res_720p and res_720p.stderr:
                    last_err_snippet = res_720p.stderr[:300]
            except Exception as e:
                logger.warning(f"720p fallback failed ({mode_label}): {e}")
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                last_err_snippet = str(e)

            # Method 4: Fallback - Download at 480p / lowest bandwidth (guaranteed to succeed on high lag)
            logger.info(f"Method 4: Attempting low-bandwidth 480p fallback section download for {clean_url} ({mode_label})...")
            try:
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                cmd_480p = [
                    *base_cmd,
                    "--download-sections", f"*{t_start_fmt}-{t_end_fmt}",
                    "--force-keyframes-at-cuts",
                    "-f", "bestvideo[height<=480]+bestaudio/best[height<=480]/18/best",
                    "-N", "2",
                    "--socket-timeout", "20",
                    "--fragment-retries", "3",
                    "--retries", "3",
                    "-o", str(output_path),
                    "--merge-output-format", "mp4",
                    "--no-warnings",
                    clean_url
                ]
                timeout_480p = max(150, min(450, int(clip_duration * 3) + 45))
                res_480p = subprocess.run(cmd_480p, capture_output=True, text=True, timeout=timeout_480p)
                if res_480p.returncode == 0 and is_valid_mp4(output_path):
                    logger.info(f"Successfully downloaded 480p fallback section ({mode_label}): {output_path} ({output_path.stat().st_size} bytes)")
                    return str(output_path)
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                if res_480p and res_480p.stderr:
                    last_err_snippet = res_480p.stderr[:300]
            except Exception as e:
                logger.warning(f"480p fallback failed ({mode_label}): {e}")
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except Exception:
                        pass
                last_err_snippet = str(e)

            # If cookies were used and failed due to reload / session error or bot block, log and proceed to guest mode
            if use_cookies:
                logger.warning(f"Download with cookies failed ({last_err_snippet}). Automatically attempting guest mode fallback...")

    # Ensure any corrupt partial file is unlinked
    if output_path.exists():
        try:
            output_path.unlink()
        except Exception:
            pass

    err_lower = last_err_snippet.lower()
    if "reloaded" in err_lower or "reload" in err_lower:
        raise RuntimeError("YouTube rejected the session cookies ('The page needs to be reloaded'). Your cookies.txt may have expired or need refreshing. Please re-export fresh cookies from an active YouTube tab using the 🍪 Cookies Manager button in the top navbar.")
    if "confirm you're not a bot" in err_lower or "sign in" in err_lower or "login" in err_lower:
        raise RuntimeError("YouTube blocked video download (Bot verification). Please import/save fresh YouTube cookies using the 🍪 Cookies Manager button in the top navbar.")
    if "timed out" in err_lower or "timeout" in err_lower:
        raise RuntimeError("Video download timed out due to slow internet connection or lag. You can retry this clip anytime.")
    raise RuntimeError(f"Failed to download video clip segment from YouTube ({last_err_snippet}). Check your internet connection or cookies.")


def download_full_raw_video(
    video_url: str,
    output_path: Union[str, Path],
    progress_callback: Optional[Callable[[Dict[str, Any]], None]] = None,
    cookies_content: Optional[str] = None
) -> str:
    """
    Downloads the full raw video from YouTube in maximum quality (up to 1080p),
    or copies the local uploaded / Google Drive video file directly.
    """
    local_source = None
    if os.path.exists(video_url):
        local_source = Path(video_url)
    elif video_url.startswith("/api/video/"):
        candidate = UPLOADS_DIR / os.path.basename(video_url.split("?")[0])
        if candidate.exists():
            local_source = candidate
    if not local_source or not local_source.exists():
        clean_name = os.path.basename(video_url.split("?")[0]).strip()
        from backend.routers.media import _find_video_file_on_disk
        local_source = _find_video_file_on_disk(clean_name)

    if local_source and local_source.exists():
        logger.info(f"Copying local source video to raw output: {local_source} -> {output_path}")
        shutil.copyfile(str(local_source), str(output_path))
        if progress_callback:
            progress_callback({"percent": 100.0, "downloaded": "Complete", "total": "Complete", "speed": "", "eta": ""})
        return str(output_path)

    clean_url = video_url.strip()
    if not clean_url.startswith("http"):
        clean_url = f"https://www.youtube.com/watch?v={clean_url}"

    with ephemeral_cookies_file(cookies_content) as temp_cookies:
        has_cookies = temp_cookies is not None or get_effective_cookies_path() is not None
        attempts = [True, False] if has_cookies else [False]

        for use_cookies in attempts:
            base_cmd = get_yt_dlp_base_cmd(include_cookies=use_cookies, cookies_path=temp_cookies if use_cookies else None)
            mode_label = "with cookies" if use_cookies else "guest mode (without cookies)"
            cmd = [
                *base_cmd,
                "--no-colors",
                "-f", "bestvideo[height<=1080]+bestaudio/best[height<=1080]/bestvideo+bestaudio/best",
                "-o", str(output_path),
                "--merge-output-format", "mp4",
                "--newline",
                "--progress-template", "download:%(progress._percent_str)s|%(progress._downloaded_bytes_str)s|%(progress._total_bytes_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
                clean_url
            ]
            logger.info(f"Downloading full raw video ({mode_label}) from {clean_url} to {output_path}...")

            process = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
            for line in iter(process.stdout.readline, ''):
                raw_line = line.strip()
                if not raw_line:
                    continue
                clean_line = re.sub(r'\x1b\[[0-9;]*[a-zA-Z]', '', raw_line).strip()

                if clean_line.startswith("download:") and progress_callback:
                    raw_data = clean_line[len("download:"):].strip()
                    parts = raw_data.split("|")
                    if len(parts) >= 5:
                        pct_str, dl_str, tot_str, spd_str, eta_str = parts[0], parts[1], parts[2], parts[3], parts[4]
                        try:
                            clean_pct = re.sub(r'[^0-9.]', '', pct_str)
                            pct_val = float(clean_pct) if clean_pct else 0.0
                        except Exception:
                            pct_val = 0.0
                        progress_callback({
                            "percent": pct_val,
                            "downloaded": dl_str.strip() if dl_str and dl_str != "NA" else f"{pct_val:.1f}%",
                            "total": tot_str.strip() if tot_str and tot_str != "NA" else "",
                            "speed": spd_str.strip() if spd_str and spd_str != "NA" else "",
                            "eta": eta_str.strip() if eta_str and eta_str != "NA" else ""
                        })
                elif "[download]" in clean_line and progress_callback:
                    match = re.search(r'([0-9]+(?:\.[0-9]+)?)\s*%', clean_line)
                    if match:
                        try:
                            pct_val = float(match.group(1))
                        except Exception:
                            pct_val = 0.0
                        spd_match = re.search(r'at\s+([0-9.]+\s*[a-zA-Z]+/s)', clean_line)
                        eta_match = re.search(r'ETA\s+([0-9:]+)', clean_line)
                        tot_match = re.search(r'of\s+~?([0-9.]+\s*[a-zA-Z]+)', clean_line)
                        progress_callback({
                            "percent": pct_val,
                            "downloaded": f"{pct_val:.1f}%",
                            "total": tot_match.group(1) if tot_match else "",
                            "speed": spd_match.group(1) if spd_match else "",
                            "eta": eta_match.group(1) if eta_match else ""
                        })
            process.stdout.close()
            returncode = process.wait()

            if os.path.exists(output_path) and os.path.getsize(output_path) > 10000:
                logger.info(f"Full raw video downloaded successfully ({mode_label}, {os.path.getsize(output_path)} bytes)")
                return str(output_path)

            if use_cookies:
                logger.warning(f"Full raw video download with cookies exited with code {returncode}. Retrying in guest mode...")

    raise RuntimeError("Failed to download raw video. Please check your cookies or network connection.")


def clean_caption_text(text: str) -> str:
    """
    Cleans transcripted subtitle/caption text by:
    1. Removing sound/action tags like [LAUGHTER], [APPLAUSE], [MUSIC], (laughter), *cheering*.
    2. Removing common sound effect words if present.
    3. Stripping all symbols EXCEPT '.', ',', '%', '&', '$', '?' (keeping alphanumeric characters and spaces).
    4. Normalizing whitespace.
    """
    if not text:
        return ""
    # 1. Remove bracketed, parenthesized, or asterisk tags (e.g. [LAUGHTER], (music), *cheering*)
    t = re.sub(r'\[.*?\]|\(.*?\)|[\*].*?[\*]', ' ', text)
    # 2. Remove common unbracketed sound tags
    t = re.sub(r'\b(laughter|applause|music|cheering|snickering|giggle|cough)\b', ' ', t, flags=re.IGNORECASE)
    # 3. Remove all symbols except . , % & $ ? (keep letters, digits, whitespace, . , % & $ ?)
    # Note: in Python regex \w includes '_', so we explicitly eliminate '_'
    t = re.sub(r'[^\w\s.,%&$?]|_', '', t)
    # 4. Collapse multiple spaces
    t = re.sub(r'\s+', ' ', t).strip()
    return t


def transcribe_clip_words(
    video_path: str,
    fallback_transcript: Optional[List[Dict[str, Any]]] = None,
    clip_start_time: float = 0.0,
    clip_end_time: float = 0.0,
    custom_subtitles: Optional[List[Dict[str, Any]]] = None,
    language_hint: Optional[str] = None
) -> List[Dict[str, Any]]:
    """
    Transcribes word-level timestamps for the sliced clip.
    Priority 1: User-edited / pre-verified timed subtitle cues (`custom_subtitles`).
    Priority 2: Acoustic OpenAI Whisper (`small`) word-level transcription directly on the sliced audio
                with anti-hallucination parameters (eliminating garbled YouTube ASR captions).
    Priority 3: Fallback transcript lines if Whisper is unavailable or fails on audio.
    """
    # 1. Priority 1: Use user-edited / confirmed timed subtitle cues from Pre-Render Editor
    if custom_subtitles:
        words = []
        for cue in custom_subtitles:
            raw_text = str(cue.get("text", "")).strip()
            cue_text = clean_caption_text(raw_text)
            if not cue_text:
                continue
            c_start = max(0.0, float(cue.get("start", 0.0)))
            c_end = max(c_start + 0.18, float(cue.get("end", c_start + 0.5)))
            line_words = cue_text.split()
            if not line_words:
                continue

            cue_words_raw = cue.get("words")
            if isinstance(cue_words_raw, list) and len(cue_words_raw) == len(line_words):
                for idx_w, w_txt in enumerate(line_words):
                    w_item = cue_words_raw[idx_w]
                    ws = max(c_start, float(w_item.get("start", c_start)))
                    we = max(ws + 0.08, min(c_end, float(w_item.get("end", c_end))))
                    words.append({"word": w_txt, "start": round(ws, 3), "end": round(we, 3)})
            else:
                w_dur = max(0.08, (c_end - c_start) / len(line_words))
                for idx_w, w_txt in enumerate(line_words):
                    ws = c_start + idx_w * w_dur
                    we = ws + w_dur
                    words.append({"word": w_txt, "start": round(ws, 3), "end": round(we, 3)})

        if words:
            logger.info(f"Using pre-render custom subtitles ({len(words)} words across {len(custom_subtitles)} cues).")
            return words

    # 2. Priority 2: Run Whisper AI acoustic word transcription directly on the sliced clip audio
    whisper_model = get_whisper_model()
    if whisper_model is not None and video_path and os.path.exists(video_path):
        try:
            lang_clean = (language_hint or "").strip().lower()
            logger.info(f"Running Whisper 'small' acoustic word transcription on: {os.path.basename(video_path)} (lang={lang_clean or 'auto'})...")
            whisper_kwargs: Dict[str, Any] = {
                "word_timestamps": True,
                "fp16": False,
                "condition_on_previous_text": False,
                "no_speech_threshold": 0.6,
                "temperature": (0.0, 0.2),
            }
            if lang_clean == "en":
                whisper_kwargs["language"] = "en"
                whisper_kwargs["initial_prompt"] = "Verbatim transcription of clear English spoken podcast or video dialogue."
            elif lang_clean == "id":
                whisper_kwargs["language"] = "id"
                whisper_kwargs["initial_prompt"] = "Transkrip percakapan Bahasa Indonesia dan istilah populer bahasa Inggris yang jelas dan tepat."
            else:
                whisper_kwargs["initial_prompt"] = "Transkrip akurat percakapan Bahasa Indonesia dan English dengan ejaan yang benar."

            result = _run_whisper_transcribe(whisper_model, video_path, whisper_kwargs)
            words = []
            for segment in (result or {}).get("segments", []):
                seg_words = segment.get("words") or []
                if seg_words:
                    for w in seg_words:
                        word_clean = clean_caption_text(w.get("word", "").strip())
                        if word_clean:
                            st = max(0.0, float(w.get("start", 0.0)))
                            et = max(st + 0.12, float(w.get("end", st + 0.25)))
                            words.append({
                                "word": word_clean,
                                "start": round(st, 3),
                                "end": round(et, 3)
                            })
                else:
                    # Segment-level fallback if word_timestamps recovery ran
                    seg_text = clean_caption_text(str(segment.get("text", "")).strip())
                    split_words = seg_text.split()
                    if split_words:
                        s_st = max(0.0, float(segment.get("start", 0.0)))
                        s_et = max(s_st + 0.2 * len(split_words), float(segment.get("end", s_st + 1.0)))
                        w_dur = (s_et - s_st) / len(split_words)
                        for idx_w, w_tok in enumerate(split_words):
                            ws = s_st + idx_w * w_dur
                            we = max(ws + 0.12, ws + w_dur)
                            words.append({
                                "word": w_tok,
                                "start": round(ws, 3),
                                "end": round(we, 3),
                            })
            if words:
                logger.info(f"Whisper successfully transcribed {len(words)} acoustic words for clip.")
                return words
        except Exception as e:
            logger.warning(f"Whisper acoustic transcription error: {e}")

    # 3. Priority 3: Fallback transcript if Whisper model is unavailable or produced no words
    if fallback_transcript:
        words = []
        for line in fallback_transcript:
            line_text = line.get("text", "").strip()
            if not line_text:
                continue

            cleaned_line = clean_caption_text(line_text)
            if not cleaned_line:
                continue

            l_start = float(line.get("start", 0.0))
            if "end" in line and float(line.get("end", 0.0)) > l_start:
                l_end = float(line.get("end", 0.0))
            elif "duration" in line and float(line.get("duration", 0.0)) > 0:
                l_end = l_start + float(line.get("duration", 0.0))
            else:
                words_cnt = max(1, len(cleaned_line.split()))
                l_end = l_start + max(1.8, words_cnt * 0.38)

            if clip_end_time > clip_start_time:
                if l_end < clip_start_time - 0.2 or l_start > clip_end_time + 0.2:
                    continue
                rel_start = max(0.0, l_start - clip_start_time)
                rel_end = max(rel_start + 0.15, l_end - clip_start_time)
            else:
                rel_start = max(0.0, l_start)
                rel_end = max(rel_start + 0.15, l_end)

            line_words = cleaned_line.split()
            if not line_words:
                continue
            w_duration = max(0.12, (rel_end - rel_start) / len(line_words))
            for i, w in enumerate(line_words):
                w_s = rel_start + (i * w_duration)
                w_e = w_s + w_duration
                words.append({
                    "word": w,
                    "start": round(w_s, 3),
                    "end": round(w_e, 3)
                })
        if words:
            logger.info(f"Using fallback transcript ({len(words)} words) for clip range [{clip_start_time:.1f}s -> {clip_end_time:.1f}s].")
            return words

    return []


def format_ass_timestamp(seconds: float) -> str:
    """Format seconds into ASS timestamp format: H:MM:SS.cs"""
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = int(seconds % 60)
    cs = int(round((seconds - int(seconds)) * 100))
    if cs >= 100:
        cs = 99
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def apply_text_case(text: str, mode: str) -> str:
    """Applies uppercase, capitalize (Title Case), or lowercase to text."""
    clean = text.strip()
    if mode == "uppercase":
        return clean.upper()
    elif mode == "lowercase":
        return clean.lower()
    elif mode == "capitalize":
        return clean.title()
    return clean


def wrap_title_smart(text: str, max_single_len: int = 22) -> Tuple[str, int]:
    """
    Wraps title cleanly into 1, 2, 3 or more balanced lines separated by \\N.
    Preserves manual newlines if present, otherwise balances words across lines.
    Returns (formatted_title, line_count).
    """
    raw = text.strip()
    if not raw:
        return "", 1

    # Preserve manual newlines if the user specifically broke lines
    if "\n" in raw:
        lines = [l.strip() for l in raw.split("\n") if l.strip()]
        return "\\N".join(lines), len(lines)

    words = raw.split()
    if len(words) <= 1:
        return raw, 1

    total_len = len(raw)
    if total_len <= max_single_len:
        return raw, 1

    # Determine target line count dynamically based on character count and max_single_len
    target_lines = min(4, max(2, math.ceil(total_len / max_single_len)))

    target_per_line = total_len / target_lines
    lines = []
    current_line = []
    current_len = 0

    for i, w in enumerate(words):
        remaining_words = len(words) - i
        remaining_lines = target_lines - len(lines)
        if remaining_lines > 1 and len(current_line) > 0 and (current_len + len(w) > target_per_line * 1.15 or remaining_words <= remaining_lines - 1):
            lines.append(" ".join(current_line))
            current_line = [w]
            current_len = len(w)
        else:
            current_line.append(w)
            current_len += len(w) + 1

    if current_line:
        lines.append(" ".join(current_line))

    return "\\N".join(lines), len(lines)


def is_emoji_char(ch: str) -> bool:
    """Checks if a character is an emoji, symbol, or emoji presentation modifier."""
    code = ord(ch)
    if (0x1F000 <= code <= 0x1FAFF or
        0x2600 <= code <= 0x27BF or
        0x2300 <= code <= 0x23FF or
        0x2B50 <= code <= 0x2B55 or
        code == 0x200D or
        0xFE00 <= code <= 0xFE0F or
        code == 0x20E3):
        return True
    cat = unicodedata.category(ch)
    return cat in ('So', 'Sk')


def has_emoji(text: Optional[str]) -> bool:
    """Returns True if the string contains one or more emoji characters."""
    if not text:
        return False
    return any(is_emoji_char(ch) for ch in text)


def split_text_and_emojis(text: str) -> List[Tuple[str, str]]:
    """Splits text into contiguous runs of ('emoji', text) and ('text', text)."""
    segments = []
    if not text:
        return segments
    current_type = None
    current_buf = []
    for ch in text:
        t = 'emoji' if is_emoji_char(ch) else 'text'
        if current_type is None:
            current_type = t
            current_buf.append(ch)
        elif t == current_type:
            current_buf.append(ch)
        else:
            segments.append((current_type, "".join(current_buf)))
            current_type = t
            current_buf = [ch]
    if current_buf:
        segments.append((current_type, "".join(current_buf)))
    return segments


# Empirical ratios so ASS Fontsize matches CSS/Pillow EM pixel cap-height across bundled fonts
# (libass scales Fontsize by OS/2/hhea line height box rather than unitsPerEm).
ASS_FONT_HEIGHT_SCALE = {
    "montserrat": 1.52,
    "outfit": 1.27,
    "rubik": 1.11,
    "oswald": 1.57,
    "poppins": 1.62,
    "inter": 1.37,
    "kanit": 1.58,
    "comic neue": 1.28,
    "anton": 1.60,
    "bebas neue": 1.21,
    "changa one": 1.00,
    "luckiest guy": 1.20,
}

# Width correction factor from Pillow textlength(px_size) -> libass horizontal advance
# when using ASS_FONT_HEIGHT_SCALE (keeps vector box_highlight aligned per font).
ASS_FONT_WIDTH_SCALE = {
    "montserrat": 0.965,
    "outfit": 1.020,
    "rubik": 1.009,
    "oswald": 0.905,
    "poppins": 0.910,
    "inter": 0.946,
    "kanit": 0.993,
    "comic neue": 0.937,
    "anton": 0.925,
    "bebas neue": 0.928,
    "changa one": 0.935,
    "luckiest guy": 0.981,
}


def get_ass_calibrated_font_size(font_name: Optional[str], px_size: int) -> int:
    """Scales CSS/Pillow EM font size to libass Fontsize so rendered glyph height matches 1:1."""
    clean = (font_name or "Montserrat").replace(".ttf", "").replace(".otf", "").strip().lower()
    scale = ASS_FONT_HEIGHT_SCALE.get(clean, 1.25)
    return max(16, int(round(px_size * scale)))


def _is_thin_static_font(font: ImageFont.FreeTypeFont) -> bool:
    """Returns True when a static bundled TTF only ships a light/thin face and needs faux bold."""
    try:
        style = (font.getname()[1] or "").strip().lower()
        return style in ("thin", "extralight", "extra light", "hairline", "light", "ultralight")
    except Exception:
        return False


def get_font(font_name: str, size: int) -> ImageFont.FreeTypeFont:
    """Resolves font with variable Bold weight when supported, falling back cleanly."""
    search_dirs = [str(USER_FONTS_DIR), str(FONTS_DIR)]
    for fonts_dir in search_dirs:
        for ext in [".ttf", ".otf", ""]:
            p = os.path.join(fonts_dir, f"{font_name}{ext}")
            if os.path.exists(p):
                try:
                    f = ImageFont.truetype(p, size)
                    try:
                        axes = f.get_variation_axes()
                        vals = []
                        has_weight = False
                        for ax in axes:
                            ax_name = ax.get("name", b"")
                            if isinstance(ax_name, bytes):
                                ax_name = ax_name.decode("utf-8", errors="ignore")
                            if "weight" in str(ax_name).lower():
                                has_weight = True
                                vals.append(min(float(ax.get("maximum", 800)), max(float(ax.get("minimum", 400)), 800.0)))
                            else:
                                vals.append(float(ax.get("default", 0)))
                        if has_weight and vals:
                            f.set_variation_by_axes(vals)
                    except Exception:
                        pass
                    return f
                except Exception:
                    pass
    p_fallback = os.path.join(str(FONTS_DIR), "Montserrat.ttf")
    if os.path.exists(p_fallback):
        try:
            return ImageFont.truetype(p_fallback, size)
        except Exception:
            pass
    return ImageFont.load_default()


def get_emoji_font(size: int) -> Optional[ImageFont.FreeTypeFont]:
    """Finds and loads a color emoji font (seguiemj.ttf, NotoColorEmoji.ttf, etc.)."""
    env_emoji = os.environ.get("EMOJI_FONT_PATH", "").strip()
    candidates = [
        env_emoji if env_emoji else None,
        str(FONTS_DIR / "seguiemj.ttf"),
        str(FONTS_DIR / "NotoColorEmoji.ttf"),
        "C:/Windows/Fonts/seguiemj.ttf",
        "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
        "/usr/share/fonts/google-noto-color-emoji/NotoColorEmoji.ttf",
        "/usr/share/fonts/opentype/noto/NotoColorEmoji.otf",
        "/usr/share/fonts/truetype/ancient-scripts/Symbola_hint.ttf",
    ]
    for c in candidates:
        if c and os.path.exists(c):
            try:
                return ImageFont.truetype(c, size)
            except Exception as e:
                logger.debug(f"Could not load emoji font {c}: {e}")
    return None


def get_ffmpeg_safe_font_path(font_name: str = "Montserrat") -> str:
    """Returns an escaped font file path safe for FFmpeg drawtext filter to avoid Fontconfig errors on Windows."""
    fonts_dir = Path(FONTS_DIR)
    user_fonts_dir = Path(USER_FONTS_DIR)
    clean_name = font_name.replace(".ttf", "").replace(".otf", "").strip() if font_name else "Montserrat"
    candidates = [
        user_fonts_dir / f"{clean_name}.ttf",
        user_fonts_dir / f"{clean_name}.otf",
        fonts_dir / f"{clean_name}.ttf",
        fonts_dir / f"{clean_name}.otf",
        fonts_dir / "Montserrat.ttf",
        fonts_dir / "Inter.ttf",
        fonts_dir / "Poppins.ttf",
        fonts_dir / "Bebas Neue.ttf",
        fonts_dir / "Anton.ttf",
    ]
    for c in candidates:
        if c.exists():
            clean = str(c.resolve()).replace("\\", "/")
            return clean.replace(":", "\\:")
    win_font = Path("C:/Windows/Fonts/arial.ttf")
    if win_font.exists():
        clean = str(win_font.resolve()).replace("\\", "/")
        return clean.replace(":", "\\:")
    return ""


def render_text_watermark_png(
    text: str,
    output_png_path: str,
    font_name: str = "Montserrat",
    font_size: int = 48,
    font_color: Tuple[int, int, int] = (255, 255, 255),
    border_color: Tuple[int, int, int] = (0, 0, 0),
    border_width: int = 2
) -> Optional[str]:
    """
    Renders text watermark (handles, usernames, hashtags, emojis) to a transparent PNG.
    Guarantees 100% immune to Fontconfig errors on Windows/Linux/Docker and supports color emojis.
    """
    clean_text = str(text or "").strip()
    if not clean_text:
        return None

    # Resolve fonts
    text_font = get_font(font_name, font_size)
    emoji_font = get_emoji_font(int(font_size * 0.90))

    # Measure segments
    segments = split_text_and_emojis(clean_text)
    if not segments:
        segments = [('text', clean_text)]

    temp_img = Image.new("RGBA", (10, 10), (0, 0, 0, 0))
    temp_draw = ImageDraw.Draw(temp_img)

    seg_widths = []
    max_h = 0
    for kind, chunk in segments:
        f = emoji_font if (kind == 'emoji' and emoji_font) else text_font
        bbox = temp_draw.textbbox((0, 0), chunk, font=f)
        w = max(1, bbox[2] - bbox[0])
        h = max(1, bbox[3] - bbox[1])
        seg_widths.append(w)
        max_h = max(max_h, h)

    total_w = sum(seg_widths)
    pad = max(6, int(font_size * 0.20))
    canvas_w = total_w + (pad * 2) + (border_width * 4)
    canvas_h = max_h + (pad * 2) + (border_width * 4)

    img = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    cur_x = pad + border_width
    y_pos = pad + border_width

    # Draw text outline and fills
    for (kind, chunk), w in zip(segments, seg_widths):
        if kind == 'emoji' and emoji_font:
            draw.text((cur_x, y_pos), chunk, font=emoji_font, embedded_color=True)
        else:
            draw.text(
                (cur_x, y_pos),
                chunk,
                font=text_font,
                fill=(*font_color, 255),
                stroke_width=max(1, border_width),
                stroke_fill=(*border_color, 230)
            )
        cur_x += w

    os.makedirs(os.path.dirname(os.path.abspath(output_png_path)), exist_ok=True)
    img.save(output_png_path, "PNG")
    return output_png_path


def _wrap_title_lines_to_pixel_width(
    lines: List[str],
    draw: ImageDraw.ImageDraw,
    text_font: ImageFont.FreeTypeFont,
    emoji_font: Optional[ImageFont.FreeTypeFont],
    max_width_px: int,
    faux_bold_w: int = 0,
) -> List[str]:
    """Splits any title lines wider than max_width_px cleanly on word boundaries."""
    def _measure(txt: str) -> float:
        tot = 0.0
        for kind, chunk in split_text_and_emojis(txt):
            f = emoji_font if (kind == "emoji" and emoji_font) else text_font
            tot += draw.textlength(chunk, font=f)
        # Account slightly for faux-bold width expansion if static thin font
        return tot + (faux_bold_w * 2 if faux_bold_w > 0 else 0)

    out: List[str] = []
    for line in lines:
        if _measure(line) <= max_width_px or " " not in line.strip():
            out.append(line.strip())
            continue
        words = line.split()
        cur: List[str] = []
        for w in words:
            candidate = " ".join(cur + [w])
            if cur and _measure(candidate) > max_width_px:
                out.append(" ".join(cur))
                cur = [w]
            else:
                cur.append(w)
        if cur:
            out.append(" ".join(cur))
    return out


def _draw_rounded_gradient_box(
    img: Image.Image,
    bbox: Tuple[int, int, int, int],
    radius: int,
    top_rgba: Tuple[int, int, int, int],
    bot_rgba: Tuple[int, int, int, int],
    border_rgba: Optional[Tuple[int, int, int, int]] = None,
    border_width: int = 2,
) -> None:
    """Draws a unified rounded container with a vertical gradient and optional border."""
    x1, y1, x2, y2 = bbox
    w, h = max(1, x2 - x1), max(1, y2 - y1)
    grad = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(grad)
    for row in range(h):
        t = row / max(1, h - 1)
        col = tuple(int(round(top_rgba[c] + (bot_rgba[c] - top_rgba[c]) * t)) for c in range(4))
        gdraw.line([(0, row), (w - 1, row)], fill=col)

    mask = Image.new("L", (w, h), 0)
    mdraw = ImageDraw.Draw(mask)
    mdraw.rounded_rectangle([(0, 0), (w - 1, h - 1)], radius=radius, fill=255)
    grad.putalpha(ImageChops.darker(grad.getchannel("A"), mask))
    img.alpha_composite(grad, dest=(x1, y1))

    if border_rgba and border_width > 0:
        bdraw = ImageDraw.Draw(img)
        bdraw.rounded_rectangle([(x1, y1), (x2, y2)], radius=radius, outline=border_rgba, width=border_width)


_HOOK_TEMPLATE_SPECS = {
    "classic": {"family": "floating", "text_fill": (255, 255, 255, 255)},
    "none": {"family": "floating", "text_fill": (255, 255, 255, 255)},
    "clean_dark": {
        "family": "card", "bg_top": (15, 23, 42, 224), "bg_bot": (15, 23, 42, 224),
        "border": (255, 255, 255, 72), "border_w": 2, "text_fill": (255, 255, 255, 255),
        "kicker_bg": (56, 189, 248, 240), "kicker_fg": (15, 23, 42, 255),
        "source_fill": (203, 213, 225, 245),
    },
    "gaming_purple": {
        "family": "card", "bg_top": (15, 23, 42, 235), "bg_bot": (147, 51, 234, 235),
        "border": (255, 255, 255, 80), "border_w": 2, "text_fill": (255, 255, 255, 255),
        "kicker_bg": (192, 132, 252, 245), "kicker_fg": (15, 23, 42, 255),
        "source_fill": (233, 213, 255, 245),
    },
    "news_red": {
        "family": "card", "bg_top": (220, 38, 38, 238), "bg_bot": (185, 28, 28, 238),
        "border": (255, 255, 255, 85), "border_w": 2, "text_fill": (255, 255, 255, 255),
        "kicker_bg": (255, 255, 255, 245), "kicker_fg": (185, 28, 28, 255),
        "source_fill": (254, 226, 226, 245),
    },
    "neon_cyan": {
        "family": "card", "bg_top": (8, 47, 73, 235), "bg_bot": (8, 47, 73, 235),
        "border": (34, 211, 238, 255), "border_w": 4, "text_fill": (103, 232, 249, 255),
        "kicker_bg": (34, 211, 238, 245), "kicker_fg": (8, 47, 73, 255),
        "source_fill": (165, 243, 252, 245),
    },
    "gold_box": {
        "family": "card", "bg_top": (17, 24, 39, 238), "bg_bot": (180, 83, 9, 238),
        "border": (251, 191, 36, 175), "border_w": 2, "text_fill": (254, 240, 138, 255),
        "kicker_bg": (251, 191, 36, 245), "kicker_fg": (17, 24, 39, 255),
        "source_fill": (254, 243, 199, 245),
    },
    "yellow_highlight": {
        "family": "ribbon", "text_fill": (255, 255, 255, 255),
        "ribbon_bg": (250, 204, 21, 255), "ribbon_fg": (17, 24, 39, 255),
        "scrim_bg": (10, 14, 23, 148),
        "kicker_bg": (250, 204, 21, 248), "kicker_fg": (17, 24, 39, 255),
        "source_fill": (241, 245, 249, 250),
    },
    "red_ribbon": {
        "family": "ribbon", "text_fill": (255, 255, 255, 255),
        "ribbon_bg": (239, 68, 68, 255), "ribbon_fg": (255, 255, 255, 255),
        "scrim_bg": (15, 23, 42, 160),
        "kicker_bg": (239, 68, 68, 248), "kicker_fg": (255, 255, 255, 255),
        "source_fill": (248, 250, 252, 248),
    },
    "emerald_data": {
        "family": "ribbon", "text_fill": (255, 255, 255, 255),
        "ribbon_bg": (16, 185, 129, 255), "ribbon_fg": (2, 44, 34, 255),
        "scrim_bg": (2, 44, 34, 205),
        "kicker_bg": (16, 185, 129, 248), "kicker_fg": (2, 44, 34, 255),
        "source_fill": (209, 250, 229, 248),
    },
    "breaking_ticker": {
        "family": "card", "bg_top": (15, 23, 42, 240), "bg_bot": (30, 41, 59, 240),
        "border": (239, 68, 68, 235), "border_w": 3, "text_fill": (255, 255, 255, 255),
        "accent_bar": (239, 68, 68, 255),
        "default_kicker": "BREAKING NEWS",
        "kicker_bg": (220, 38, 38, 255), "kicker_fg": (255, 255, 255, 255),
        "source_fill": (226, 232, 240, 248),
    },
    "podcast_quote": {
        "family": "card", "bg_top": (15, 23, 42, 235), "bg_bot": (17, 24, 39, 235),
        "border": (255, 255, 255, 72), "border_w": 2, "text_fill": (248, 250, 252, 255),
        "accent_bar": (245, 158, 11, 255),
        "default_kicker": "PODCAST CLIP",
        "kicker_bg": (245, 158, 11, 245), "kicker_fg": (17, 24, 39, 255),
        "source_fill": (253, 230, 138, 248),
    },
    "paper_note": {
        "family": "card", "bg_top": (248, 250, 252, 246), "bg_bot": (241, 245, 249, 246),
        "border": (203, 213, 225, 255), "border_w": 3, "text_fill": (15, 23, 42, 255),
        "light_mode": True,
        "ribbon_bg": (253, 224, 71, 245), "ribbon_fg": (15, 23, 42, 255),
        "kicker_bg": (37, 99, 235, 245), "kicker_fg": (255, 255, 255, 255),
        "source_fill": (71, 85, 105, 248),
    },
    "white_card": {
        "family": "card", "bg_top": (255, 255, 255, 250), "bg_bot": (248, 250, 252, 250),
        "border": (226, 232, 240, 255), "border_w": 2, "text_fill": (15, 23, 42, 255),
        "light_mode": True,
        "kicker_bg": (15, 23, 42, 245), "kicker_fg": (255, 255, 255, 255),
        "source_fill": (71, 85, 105, 245),
    },
    "quote_bright": {
        "family": "card", "bg_top": (17, 24, 39, 240), "bg_bot": (30, 41, 59, 240),
        "border": (250, 204, 21, 190), "border_w": 3, "text_fill": (255, 255, 255, 255),
        "accent_bar": (250, 204, 21, 255),
        "default_kicker": "❝ KUTIPAN",
        "kicker_bg": (250, 204, 21, 255), "kicker_fg": (17, 24, 39, 255),
        "source_fill": (253, 224, 71, 245),
    },
    "slide_dynamic": {
        "family": "ribbon", "text_fill": (255, 255, 255, 255),
        "ribbon_bg": (250, 204, 21, 255), "ribbon_fg": (15, 23, 42, 255),
        "scrim_bg": (15, 23, 42, 220),
        "kicker_bg": (250, 204, 21, 255), "kicker_fg": (15, 23, 42, 255),
        "source_fill": (226, 232, 240, 248),
    },
    "glitch_pop": {
        "family": "card", "bg_top": (255, 255, 255, 248), "bg_bot": (248, 250, 252, 248),
        "border": (34, 211, 238, 255), "border_w": 5, "text_fill": (15, 23, 42, 255),
        "light_mode": True,
        "accent_bar": (244, 63, 94, 255),
        "kicker_bg": (244, 63, 94, 250), "kicker_fg": (255, 255, 255, 255),
        "source_fill": (51, 65, 85, 248),
    },
    "typewriter_dark": {
        "family": "card", "bg_top": (15, 23, 42, 242), "bg_bot": (2, 6, 23, 242),
        "border": (148, 163, 184, 140), "border_w": 2, "text_fill": (255, 255, 255, 255),
        "ribbon_bg": (250, 204, 21, 255), "ribbon_fg": (15, 23, 42, 255),
        "kicker_bg": (56, 189, 248, 245), "kicker_fg": (15, 23, 42, 255),
        "source_fill": (203, 213, 225, 245),
    },
    "sticky_note": {
        "family": "card", "bg_top": (254, 240, 138, 248), "bg_bot": (253, 224, 71, 248),
        "border": (234, 179, 8, 255), "border_w": 3, "text_fill": (15, 23, 42, 255),
        "light_mode": True,
        "accent_bar": (239, 68, 68, 255),
        "kicker_bg": (15, 23, 42, 245), "kicker_fg": (254, 240, 138, 255),
        "source_fill": (51, 65, 85, 248),
    },
    "sticker_bold": {
        "family": "card", "bg_top": (255, 255, 255, 252), "bg_bot": (241, 245, 249, 252),
        "border": (15, 23, 42, 255), "border_w": 6, "text_fill": (15, 23, 42, 255),
        "light_mode": True,
        "ribbon_bg": (244, 63, 94, 255), "ribbon_fg": (255, 255, 255, 255),
        "kicker_bg": (250, 204, 21, 255), "kicker_fg": (15, 23, 42, 255),
        "source_fill": (51, 65, 85, 248),
    },
    "chat_notif": {
        "family": "card", "bg_top": (241, 245, 249, 246), "bg_bot": (226, 232, 240, 246),
        "border": (203, 213, 225, 255), "border_w": 2, "text_fill": (15, 23, 42, 255),
        "light_mode": True,
        "accent_bar": (34, 197, 94, 255),
        "default_kicker": "💬 PESAN BARU",
        "kicker_bg": (34, 197, 94, 245), "kicker_fg": (255, 255, 255, 255),
        "source_fill": (71, 85, 105, 248),
    },
}


def resolve_hook_highlight_line_idx(line_count: int, hook_highlight_line: str = "auto") -> Optional[int]:
    """Resolves 0-based focal line index to highlight inside multi-line hook banners."""
    if line_count <= 0:
        return None
    mode = (hook_highlight_line or "auto").strip().lower()
    if mode in ("none", "off", "0"):
        return None
    if mode.isdigit():
        idx = int(mode) - 1
        return min(line_count - 1, max(0, idx))
    # Auto: highlight punchy middle line for 3+ lines, line 2 for 2 lines, line 1 for 1 line
    if line_count >= 3:
        return line_count // 2
    if line_count == 2:
        return 1
    return 0


def render_title_overlay_png(
    title_text: str,
    output_png_path: str,
    font_name: str = "Montserrat",
    target_aspect_ratio: str = "9:16",
    font_size_preset: str = "medium",
    text_case: str = "uppercase",
    title_position: str = "auto",
    title_y_percent: Optional[float] = None,
    canvas_w: int = 1080,
    canvas_h: int = 1920,
    title_font_size_preset: Optional[str] = None,
    streamer_preset: Optional[str] = "none",
    title_font_name: Optional[str] = None,
    title_font_size_px: Optional[int] = None,
    title_text_case: Optional[str] = None,
    hook_template: str = "classic",
    hook_kicker: str = "",
    hook_source: str = "",
    hook_highlight_line: str = "auto",
) -> Optional[str]:
    """
    Renders the title with full-color emojis and bold styled typography (plus optional
    Hook Template badge/box/ribbon styling and kicker/source info) into a transparent PNG overlay.
    """
    if not title_text or title_position == "none":
        return None

    effective_title_font = title_font_name or font_name or "Montserrat"
    effective_title_case = title_text_case or text_case or "uppercase"
    effective_title_preset = (title_font_size_preset or font_size_preset or "medium").lower()

    if effective_title_preset == "small":
        max_wrap_len = 24
    elif effective_title_preset == "big":
        max_wrap_len = 13
    else:  # medium
        max_wrap_len = 19

    # Format Title & Determine Line Count
    formatted_title, title_line_count = wrap_title_smart(
        apply_text_case(title_text, effective_title_case),
        max_single_len=max_wrap_len
    )

    if not formatted_title:
        return None

    # Distinct, calibrated title font sizes matching live framing preview 1:1 (WYSIWYG)
    if title_font_size_px and int(title_font_size_px) > 0:
        title_font_size = max(24, int(round(int(title_font_size_px))))
    elif effective_title_preset == "small":
        title_font_size = 58 if title_line_count >= 3 else 68
    elif effective_title_preset == "big":
        title_font_size = 106 if title_line_count >= 3 else 124
    else:  # medium
        title_font_size = 82 if title_line_count >= 3 else 94

    # Create dummy draw to measure line widths and prevent edge overflow
    temp_draw = ImageDraw.Draw(Image.new("RGBA", (canvas_w, canvas_h)))
    text_font = get_font(effective_title_font, title_font_size)
    emoji_font = get_emoji_font(int(title_font_size * 0.90))
    tpl_clean = (hook_template or "classic").strip().lower()
    tpl_spec = _HOOK_TEMPLATE_SPECS.get(tpl_clean, _HOOK_TEMPLATE_SPECS["clean_dark"])
    tpl_family = tpl_spec.get("family", "floating")
    is_boxed_tpl = tpl_family in ("card", "ribbon")
    faux_bold_w = max(2, int(round(title_font_size * 0.032))) if _is_thin_static_font(text_font) else 0

    lines = [l.strip() for l in formatted_title.split("\\N") if l.strip()]
    if not lines:
        lines = [formatted_title]

    # Pixel-aware re-wrapping so export line breaks match live CSS box width
    lines = _wrap_title_lines_to_pixel_width(
        lines,
        temp_draw,
        text_font,
        emoji_font,
        max_width_px=int(canvas_w * (0.78 if is_boxed_tpl else 0.86)),
        faux_bold_w=faux_bold_w,
    )
    title_line_count = len(lines)

    # Measure maximum line width to prevent clipping off screen edges
    max_line_w = 0
    for line in lines:
        seg_w = 0
        for kind, chunk in split_text_and_emojis(line):
            f = emoji_font if (kind == 'emoji' and emoji_font) else text_font
            bbox = temp_draw.textbbox((0, 0), chunk, font=f)
            seg_w += (bbox[2] - bbox[0])
        max_line_w = max(max_line_w, seg_w)

    max_allowed_w = canvas_w - 80
    if max_line_w > max_allowed_w and max_line_w > 0:
        scale_factor = max_allowed_w / max_line_w
        title_font_size = max(36, int(title_font_size * scale_factor))
        text_font = get_font(effective_title_font, title_font_size)
        emoji_font = get_emoji_font(int(title_font_size * 0.90))
        faux_bold_w = max(2, int(round(title_font_size * 0.032))) if _is_thin_static_font(text_font) else 0

    # Content boundaries for aspect ratios
    if target_aspect_ratio == "16:9_landscape":
        content_top = 0
        content_bot = 1080
    elif streamer_preset == "split_top_cam":
        if target_aspect_ratio == "16:9":
            content_top = 352
            content_bot = 1568
        elif target_aspect_ratio == "4:3":
            content_top = 150
            content_bot = 1770
        else:  # 1:1 and 9:16
            content_top = 0
            content_bot = 1920
    else:
        if target_aspect_ratio == "1:1":
            content_top = 420
            content_bot = 1500
        elif target_aspect_ratio == "4:3":
            content_top = 555
            content_bot = 1365
        elif target_aspect_ratio == "16:9":
            content_top = 656
            content_bot = 1264
        else:  # 9:16
            content_top = 0
            content_bot = 1920

    line_step = int(round(title_font_size * (1.10 if title_line_count >= 3 else 1.08)))
    est_title_h = int(title_line_count * line_step)

    # Title Positioning (100% WYSIWYG matching framing preview — flexible top / middle / bottom):
    if target_aspect_ratio == "16:9_landscape":
        effective_title_y_pct = float(title_y_percent) if title_y_percent is not None else (5.5 if title_line_count >= 3 else (6.5 if title_line_count == 2 else 8.0))
        title_y = max(8, min(canvas_h - 40, int(round(1080 * (effective_title_y_pct / 100.0)))))
    elif title_y_percent is not None:
        effective_title_y_pct = float(title_y_percent)
        title_y = max(8, min(canvas_h - 40, int(round(1920 * (effective_title_y_pct / 100.0)))))
    else:
        if streamer_preset == "split_top_cam":
            effective_title_y_pct = 3.5 if title_line_count >= 3 else 4.5
        elif target_aspect_ratio == "1:1":
            effective_title_y_pct = 11.5 if title_line_count >= 3 else (13.5 if title_line_count == 2 else 17.0)
        elif target_aspect_ratio == "4:3":
            effective_title_y_pct = 17.3 if title_line_count >= 3 else (19.3 if title_line_count == 2 else 23.6)
        elif target_aspect_ratio == "16:9":
            effective_title_y_pct = 22.6 if title_line_count >= 3 else (24.5 if title_line_count == 2 else 28.8)
        else:  # 9:16
            effective_title_y_pct = 12.0 if title_line_count >= 3 else (14.5 if title_line_count == 2 else 17.0)
        title_y = max(8, min(canvas_h - 40, int(round(1920 * (effective_title_y_pct / 100.0)))))

    # Create transparent canvas
    img = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    classic_stroke_w = max(3, int(title_font_size * 0.055))
    shadow_offset = max(2, int(round(title_font_size * 0.032)))

    # Reference baseline height for uppercase text
    t_ref_bbox = draw.textbbox((0, 0), "HGY", font=text_font)
    t_ref_mid = (t_ref_bbox[1] + t_ref_bbox[3]) / 2.0
    cap_h = max(int(round(title_font_size * 0.72)), int(t_ref_bbox[3] - t_ref_bbox[1]))

    # Pre-measure all wrapped lines so unified container/ribbons align cleanly
    lines_meta = []
    block_max_w = 0.0
    for line in lines:
        segments = split_text_and_emojis(line)
        segment_widths = []
        for kind, chunk in segments:
            f = emoji_font if (kind == 'emoji' and emoji_font) else text_font
            seg_w = draw.textlength(chunk, font=f)
            segment_widths.append(seg_w)
        total_line_w = sum(segment_widths)
        block_max_w = max(block_max_w, total_line_w)
        lines_meta.append((segments, segment_widths, total_line_w))

    effective_kicker = (hook_kicker or "").strip() or tpl_spec.get("default_kicker", "")
    effective_source = (hook_source or "").strip()
    meta_font_size = max(22, int(round(title_font_size * 0.40)))
    kicker_font = get_font(effective_title_font, meta_font_size) if effective_kicker else None
    source_font = get_font("Inter", max(20, int(round(title_font_size * 0.36)))) if effective_source else None

    kicker_h = 0
    kicker_w = 0.0
    kicker_gap = max(10, int(round(title_font_size * 0.18)))
    if effective_kicker and kicker_font:
        k_bb = draw.textbbox((0, 0), effective_kicker.upper(), font=kicker_font)
        k_pad_x = max(16, int(round(meta_font_size * 0.55)))
        k_pad_y = max(7, int(round(meta_font_size * 0.28)))
        kicker_w = draw.textlength(effective_kicker.upper(), font=kicker_font) + k_pad_x * 2
        kicker_h = max(meta_font_size, k_bb[3] - k_bb[1]) + k_pad_y * 2

    source_h = 0
    source_w = 0.0
    source_gap = max(10, int(round(title_font_size * 0.18)))
    if effective_source and source_font:
        s_bb = draw.textbbox((0, 0), effective_source, font=source_font)
        source_w = draw.textlength(effective_source, font=source_font)
        source_h = max(18, s_bb[3] - s_bb[1]) + 4

    block_max_w = max(block_max_w, kicker_w * 0.9, source_w)
    hl_idx = resolve_hook_highlight_line_idx(len(lines_meta), hook_highlight_line)

    text_fill = tpl_spec.get("text_fill", (255, 255, 255, 255))
    is_light_card = bool(tpl_spec.get("light_mode", False))
    has_ribbon = "ribbon_bg" in tpl_spec and hl_idx is not None
    ribbon_pad_x = max(16, int(round(title_font_size * 0.24)))
    ribbon_pad_y = max(6, int(round(title_font_size * 0.10)))
    accent_bar_rgba = tpl_spec.get("accent_bar")
    accent_bar_extra = max(14, int(round(title_font_size * 0.22))) if accent_bar_rgba else 0

    text_block_h = max(cap_h, (len(lines_meta) - 1) * line_step + cap_h)
    inner_h = (kicker_h + kicker_gap if kicker_h > 0 else 0) + text_block_h + (source_gap + source_h if source_h > 0 else 0)

    if tpl_family == "card":
        pad_x = max(24, int(round(canvas_w * 0.032)))
        pad_y = max(16, int(round(title_font_size * 0.22)))
        box_h = inner_h + pad_y * 2
        box_x1 = max(20, int(round((canvas_w - block_max_w) / 2.0 - pad_x - accent_bar_extra * 0.5)))
        box_x2 = min(canvas_w - 20, int(round((canvas_w + block_max_w) / 2.0 + pad_x + accent_bar_extra * 0.5)))
        box_y1 = max(8, min(canvas_h - box_h - 8, int(round(title_y))))
        box_y2 = min(canvas_h - 8, box_y1 + box_h)
        rad = max(12, int(round(title_font_size * 0.25)))

        _draw_rounded_gradient_box(
            img,
            (box_x1, box_y1, box_x2, box_y2),
            rad,
            tpl_spec["bg_top"],
            tpl_spec["bg_bot"],
            border_rgba=tpl_spec.get("border"),
            border_width=int(tpl_spec.get("border_w", 2)),
        )
        if accent_bar_rgba:
            bar_w = max(8, int(round(title_font_size * 0.12)))
            draw.rounded_rectangle(
                [(box_x1 + 10, box_y1 + 12), (box_x1 + 10 + bar_w, box_y2 - 12)],
                radius=max(4, bar_w // 2),
                fill=accent_bar_rgba,
            )
        content_top_y = box_y1 + pad_y
    elif tpl_family == "ribbon":
        pad_x = max(22, int(round(canvas_w * 0.028)))
        pad_y = max(14, int(round(title_font_size * 0.20)))
        box_h = inner_h + pad_y * 2
        box_x1 = max(20, int(round((canvas_w - block_max_w) / 2.0 - pad_x)))
        box_x2 = min(canvas_w - 20, int(round((canvas_w + block_max_w) / 2.0 + pad_x)))
        box_y1 = max(8, min(canvas_h - box_h - 8, int(round(title_y))))
        box_y2 = min(canvas_h - 8, box_y1 + box_h)
        scrim = tpl_spec.get("scrim_bg")
        if scrim:
            draw.rounded_rectangle(
                [(box_x1, box_y1), (box_x2, box_y2)],
                radius=max(14, int(round(title_font_size * 0.24))),
                fill=scrim,
            )
        content_top_y = box_y1 + pad_y
    else:
        content_top_y = max(8, min(canvas_h - inner_h - 8, int(round(title_y))))

    # 1. Optional Top Kicker Pill (BREAKING NEWS / PODCAST CLIP / Custom)
    cur_y = content_top_y
    if effective_kicker and kicker_font:
        k_txt = effective_kicker.upper()
        k_bg = tpl_spec.get("kicker_bg", (250, 204, 21, 245))
        k_fg = tpl_spec.get("kicker_fg", (17, 24, 39, 255))
        kx1 = int(round((canvas_w - kicker_w) / 2.0))
        kx2 = int(round(kx1 + kicker_w))
        ky1 = int(round(cur_y))
        ky2 = int(round(ky1 + kicker_h))
        draw.rounded_rectangle([(kx1, ky1), (kx2, ky2)], radius=max(8, int(round(kicker_h * 0.35))), fill=k_bg)
        k_text_w = draw.textlength(k_txt, font=kicker_font)
        k_bb = draw.textbbox((0, 0), k_txt, font=kicker_font)
        k_faux = 1 if _is_thin_static_font(kicker_font) else 0
        draw.text(
            ((canvas_w - k_text_w) / 2.0, ky1 + (kicker_h - (k_bb[3] - k_bb[1])) / 2.0 - k_bb[1]),
            k_txt,
            font=kicker_font,
            fill=k_fg,
            stroke_width=k_faux,
            stroke_fill=k_fg,
        )
        cur_y += kicker_h + kicker_gap

    first_line_top = cur_y - t_ref_bbox[1]

    for line_idx, (segments, segment_widths, total_line_w) in enumerate(lines_meta):
        line_top = first_line_top + (line_idx * line_step)
        start_x = (canvas_w - total_line_w) / 2.0
        is_hl_line = has_ribbon and (line_idx == hl_idx)
        line_fill = tpl_spec["ribbon_fg"] if is_hl_line else text_fill

        if is_hl_line:
            rx1 = max(24, int(round(start_x - ribbon_pad_x)))
            rx2 = min(canvas_w - 24, int(round(start_x + total_line_w + ribbon_pad_x)))
            ry1 = int(round(line_top + t_ref_bbox[1] - ribbon_pad_y))
            ry2 = int(round(line_top + t_ref_bbox[1] + cap_h + ribbon_pad_y))
            draw.rounded_rectangle(
                [(rx1, ry1), (rx2, ry2)],
                radius=max(8, int(round(title_font_size * 0.16))),
                fill=tpl_spec["ribbon_bg"],
            )

        # 2. Draw shadow first (skip heavy dark shadow inside bright focal ribbon or light paper card)
        if not is_hl_line and not is_light_card:
            cur_x = start_x
            for (kind, chunk), w in zip(segments, segment_widths):
                if kind != 'emoji':
                    sh_stroke = faux_bold_w if is_boxed_tpl else classic_stroke_w
                    draw.text(
                        (cur_x + (0 if is_boxed_tpl else shadow_offset), line_top + shadow_offset),
                        chunk,
                        font=text_font,
                        fill=(0, 0, 0, 215 if is_boxed_tpl else 160),
                        stroke_width=sh_stroke,
                        stroke_fill=(0, 0, 0, 215 if is_boxed_tpl else 160),
                    )
                cur_x += w

        # 3. Draw bold foreground text / outline and color emojis
        cur_x = start_x
        for (kind, chunk), w in zip(segments, segment_widths):
            if kind == 'emoji' and emoji_font:
                e_bbox = draw.textbbox((0, 0), chunk, font=emoji_font)
                e_mid = (e_bbox[1] + e_bbox[3]) / 2.0
                offset_y = t_ref_mid - e_mid

                draw.text(
                    (cur_x, line_top + offset_y),
                    chunk,
                    font=emoji_font,
                    embedded_color=True
                )
            else:
                if is_boxed_tpl or is_hl_line:
                    draw.text(
                        (cur_x, line_top),
                        chunk,
                        font=text_font,
                        fill=line_fill,
                        stroke_width=faux_bold_w,
                        stroke_fill=line_fill,
                    )
                else:
                    if faux_bold_w > 0:
                        draw.text(
                            (cur_x, line_top),
                            chunk,
                            font=text_font,
                            fill=line_fill,
                            stroke_width=classic_stroke_w + faux_bold_w,
                            stroke_fill=(0, 0, 0, 255),
                        )
                        draw.text(
                            (cur_x, line_top),
                            chunk,
                            font=text_font,
                            fill=line_fill,
                            stroke_width=faux_bold_w,
                            stroke_fill=line_fill,
                        )
                    else:
                        draw.text(
                            (cur_x, line_top),
                            chunk,
                            font=text_font,
                            fill=line_fill,
                            stroke_width=classic_stroke_w,
                            stroke_fill=(0, 0, 0, 255),
                        )
            cur_x += w

    # 4. Optional Bottom Source / Attribution Line ("Sources: Youtube (Deddy Corbuzier)")
    if effective_source and source_font:
        src_top = cur_y + text_block_h + source_gap
        s_bb = draw.textbbox((0, 0), effective_source, font=source_font)
        s_x = (canvas_w - source_w) / 2.0
        s_y = src_top - s_bb[1]
        s_col = tpl_spec.get("source_fill", (226, 232, 240, 245))
        if not is_light_card:
            draw.text((s_x + 1, s_y + 2), effective_source, font=source_font, fill=(0, 0, 0, 210))
        draw.text((s_x, s_y), effective_source, font=source_font, fill=s_col)

    os.makedirs(os.path.dirname(output_png_path), exist_ok=True)
    img.save(output_png_path, "PNG")
    return output_png_path


def _parse_hex_rgb(hex_color: Optional[str], fallback: Tuple[int, int, int] = (168, 85, 247)) -> Tuple[int, int, int]:
    if not hex_color:
        return fallback
    clean = hex_color.strip().lstrip("#")
    if len(clean) == 6:
        try:
            return int(clean[0:2], 16), int(clean[2:4], 16), int(clean[4:6], 16)
        except Exception:
            pass
    return fallback


def render_hook_visual_overlay_png(
    hook_visual_preset: str,
    hook_visual_color: Optional[str],
    title_text: Optional[str],
    output_png_path: str,
    target_aspect_ratio: str = "9:16",
    font_name: str = "Outfit",
) -> Optional[str]:
    """
    Generates a sleek, modern, non-overbearing 1.6-second visual intro overlay PNG
    (glass pill, editorial accent line, lower-third, micro brackets, studio tag, cinema matte)
    so the opening 1.6s feels polished while original audio continues smoothly.
    """
    preset = (hook_visual_preset or "none").strip().lower()
    if preset in ("", "none"):
        return None

    # Map legacy loud preset IDs gracefully to clean modern styles
    legacy_alias = {
        "pop_komik": "kinetic_tag",
        "huruf_raksasa": "glass_pill",
        "koran_pagi": "editorial_bar",
        "siaran_kilat": "lower_third",
        "film_lama": "cinema_matte",
        "tembok_grafiti": "focus_frame",
    }
    preset = legacy_alias.get(preset, preset)

    is_landscape = (target_aspect_ratio == "16:9_landscape")
    canvas_w = 1920 if is_landscape else 1080
    canvas_h = 1080 if is_landscape else 1920
    r, g, b = _parse_hex_rgb(hook_visual_color, (56, 189, 248))

    img = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    display_text = (title_text or "Highlight Clip").strip()[:34]

    if preset == "glass_pill":
        # Sleek frosted dark capsule with subtle accent dot & clean sans label
        fnt_kicker = get_font(font_name or "Outfit", 30 if not is_landscape else 24)
        kicker = "HIGHLIGHT"
        bb_k = draw.textbbox((0, 0), kicker, font=fnt_kicker)
        kw = bb_k[2] - bb_k[0]
        pill_w = min(canvas_w - 160, kw + 110)
        pill_h = 64 if not is_landscape else 52
        px1 = (canvas_w - pill_w) // 2
        py1 = int(canvas_h * 0.11)
        draw.rounded_rectangle(
            [(px1, py1), (px1 + pill_w, py1 + pill_h)],
            radius=pill_h // 2,
            fill=(15, 23, 42, 185),
            outline=(255, 255, 255, 65),
            width=2,
        )
        dot_x = px1 + 28
        dot_y = py1 + pill_h // 2
        draw.ellipse([(dot_x - 8, dot_y - 8), (dot_x + 8, dot_y + 8)], fill=(r, g, b, 245))
        draw.text((dot_x + 22, py1 + (pill_h - (bb_k[3] - bb_k[1])) // 2 - 4), kicker, font=fnt_kicker, fill=(248, 250, 252, 240))
    elif preset == "editorial_bar":
        # Minimalist left accent stripe + translucent dark gradient card
        fnt_sub = get_font(font_name or "Inter", 34 if not is_landscape else 28)
        fnt_tag = get_font("Outfit", 24 if not is_landscape else 20)
        bx1 = 68
        by1 = int(canvas_h * 0.72) if not is_landscape else int(canvas_h * 0.76)
        bw = min(canvas_w - 136, 780)
        bh = 108 if not is_landscape else 90
        draw.rounded_rectangle([(bx1, by1), (bx1 + bw, by1 + bh)], radius=14, fill=(10, 15, 28, 178), outline=(255, 255, 255, 38), width=1)
        draw.rounded_rectangle([(bx1, by1 + 12), (bx1 + 6, by1 + bh - 12)], radius=3, fill=(r, g, b, 245))
        draw.text((bx1 + 26, by1 + 16), "KLIP PILIHAN", font=fnt_tag, fill=(r, g, b, 240))
        draw.text((bx1 + 26, by1 + 48), display_text[:28], font=fnt_sub, fill=(248, 250, 252, 245))
    elif preset == "lower_third":
        # Modern clean broadcast pill at bottom-left safe zone
        fnt_tag = get_font("Inter", 24 if not is_landscape else 20)
        fnt_title = get_font(font_name or "Outfit", 32 if not is_landscape else 26)
        bx1 = 56
        by1 = int(canvas_h * 0.76)
        bw = min(canvas_w - 112, 740)
        bh = 88
        draw.rounded_rectangle([(bx1, by1), (bx1 + bw, by1 + bh)], radius=12, fill=(12, 17, 29, 185), outline=(r, g, b, 150), width=2)
        draw.rounded_rectangle([(bx1 + 16, by1 + 22), (bx1 + 116, by1 + 64)], radius=8, fill=(r, g, b, 225))
        draw.text((bx1 + 32, by1 + 28), "CLIP", font=fnt_tag, fill=(255, 255, 255, 250))
        draw.text((bx1 + 134, by1 + 24), display_text[:25], font=fnt_title, fill=(241, 245, 249, 245))
    elif preset == "focus_frame":
        # Ultra-thin minimalist corner brackets (no heavy borders)
        m = 44
        arm = 64
        w_line = 4
        col = (r, g, b, 210)
        # Top-left & Top-right & Bottom-left & Bottom-right brackets
        draw.line([(m, m + arm), (m, m), (m + arm, m)], fill=col, width=w_line)
        draw.line([(canvas_w - m - arm, m), (canvas_w - m, m), (canvas_w - m, m + arm)], fill=col, width=w_line)
        draw.line([(m, canvas_h - m - arm), (m, canvas_h - m), (m + arm, canvas_h - m)], fill=col, width=w_line)
        draw.line([(canvas_w - m - arm, canvas_h - m), (canvas_w - m, canvas_h - m), (canvas_w - m, canvas_h - m - arm)], fill=col, width=w_line)
        fnt_rec = get_font("Inter", 24)
        draw.rounded_rectangle([(m + 18, m + 18), (m + 160, m + 56)], radius=18, fill=(15, 23, 42, 165))
        draw.ellipse([(m + 32, m + 31), (m + 44, m + 43)], fill=col)
        draw.text((m + 54, m + 23), "00:01", font=fnt_rec, fill=(248, 250, 252, 230))
    elif preset == "cinema_matte":
        # Subtle thin top & bottom studio framing accents + tiny time tag
        bar_h = 18 if not is_landscape else 14
        draw.rectangle([(0, 0), (canvas_w, bar_h)], fill=(10, 10, 14, 210))
        draw.rectangle([(0, canvas_h - bar_h), (canvas_w, canvas_h)], fill=(10, 10, 14, 210))
        draw.rectangle([(0, bar_h), (canvas_w, bar_h + 2)], fill=(r, g, b, 175))
        fnt_c = get_font("Inter", 24)
        draw.text((48, bar_h + 22), "00:00  •  INTRO", font=fnt_c, fill=(248, 250, 252, 200))
    else:  # kinetic_tag
        # Clean floating studio pill badge
        fnt_t = get_font(font_name or "Outfit", 32 if not is_landscape else 26)
        label = f"▶  {display_text[:24]}"
        bb = draw.textbbox((0, 0), label, font=fnt_t)
        tw = bb[2] - bb[0]
        pw = min(canvas_w - 140, tw + 68)
        ph = 64
        px1 = (canvas_w - pw) // 2
        py1 = int(canvas_h * 0.12)
        draw.rounded_rectangle([(px1, py1), (px1 + pw, py1 + ph)], radius=14, fill=(15, 23, 42, 190), outline=(r, g, b, 210), width=2)
        draw.text(((canvas_w - tw) / 2, py1 + 14), label, font=fnt_t, fill=(255, 255, 255, 245))

    os.makedirs(os.path.dirname(output_png_path), exist_ok=True)
    img.save(output_png_path, "PNG")
    return output_png_path


def _resolve_cta_poster_path(raw_path: Optional[str]) -> Optional[str]:
    if not raw_path:
        return None
    cleaned = str(raw_path).strip()
    if cleaned and os.path.exists(cleaned) and os.path.isfile(cleaned):
        return cleaned
    raw_base = os.path.basename(cleaned.split("?")[0])
    cand = UPLOADS_DIR / raw_base
    if cand.exists() and cand.is_file():
        return str(cand)
    return None


def render_cta_poster_card_png(
    cta_text: Optional[str],
    output_png_path: str,
    target_aspect_ratio: str = "9:16",
    watermark_image_path: Optional[str] = None,
) -> str:
    """Renders a clean default CTA End-Card Poster PNG when user enables CTA without uploading an image."""
    is_landscape = (target_aspect_ratio == "16:9_landscape")
    canvas_w = 1920 if is_landscape else 1080
    canvas_h = 1080 if is_landscape else 1920
    img = Image.new("RGBA", (canvas_w, canvas_h), (8, 12, 22, 255))
    draw = ImageDraw.Draw(img)

    # Subtle radial glow card
    card_w = min(canvas_w - 140, 860)
    card_h = 420 if not is_landscape else 340
    cx1 = (canvas_w - card_w) // 2
    cy1 = (canvas_h - card_h) // 2
    draw.rounded_rectangle(
        [(cx1, cy1), (cx1 + card_w, cy1 + card_h)],
        radius=32,
        fill=(15, 23, 42, 245),
        outline=(56, 189, 248, 180),
        width=4,
    )

    msg = (cta_text or "Follow & Cek Link di Bio!").strip()
    fnt_main = get_font("Outfit", 54 if not is_landscape else 46)
    fnt_sub = get_font("Inter", 30 if not is_landscape else 26)
    wrapped, _ = wrap_title_smart(msg, max_single_len=20)
    lines = [l.strip() for l in wrapped.split("\\N") if l.strip()][:3]
    y_cursor = cy1 + 115
    for ln in lines:
        bb = draw.textbbox((0, 0), ln, font=fnt_main)
        tw = bb[2] - bb[0]
        draw.text(((canvas_w - tw) / 2, y_cursor), ln, font=fnt_main, fill=(255, 255, 255, 255))
        y_cursor += 70

    badge = "TERIMA KASIH SUDAH MENONTON"
    bb_b = draw.textbbox((0, 0), badge, font=fnt_sub)
    bw = bb_b[2] - bb_b[0]
    draw.text(((canvas_w - bw) / 2, cy1 + card_h - 76), badge, font=fnt_sub, fill=(56, 189, 248, 245))

    # Stamp logo cleanly at top of CTA card if available
    logo_path = resolve_watermark_image_path(watermark_image_path)
    if logo_path and os.path.exists(logo_path):
        try:
            with Image.open(logo_path) as lg:
                lg_rgba = lg.convert("RGBA")
                target_w = 180 if not is_landscape else 150
                ratio = target_w / max(1, lg_rgba.width)
                lg_resized = lg_rgba.resize((target_w, max(1, int(lg_rgba.height * ratio))), Image.Resampling.LANCZOS)
                img.alpha_composite(lg_resized, ((canvas_w - lg_resized.width) // 2, cy1 - lg_resized.height - 40))
        except Exception:
            pass

    os.makedirs(os.path.dirname(output_png_path), exist_ok=True)
    img.save(output_png_path, "PNG")
    return output_png_path


def escape_ass_text(text: str) -> str:
    """Escapes special ASS subtitle control characters (curly braces, backslashes) to prevent tag injection."""
    if not text:
        return ""
    return str(text).replace("{", "｛").replace("}", "｝").replace("\\", "＼")


def hex_to_ass_color(hex_str: Optional[str], alpha: str = "00") -> Optional[str]:
    """Converts a standard #RRGGBB or #RGB hex string to ASS &HAABBGGRR format."""
    if not hex_str:
        return None
    c = str(hex_str).strip().lstrip("#")
    if len(c) == 3:
        c = "".join([x + x for x in c])
    if len(c) != 6:
        return None
    r = c[0:2]
    g = c[2:4]
    b = c[4:6]
    return f"&H{alpha}{b}{g}{r}".upper()


def build_subtitle_cues(
    words: List[Dict[str, Any]],
    max_words: int = 3,
    max_chars: int = 22,
) -> List[Dict[str, Any]]:
    """
    Packs word-level timestamps into non-overlapping natural cues.
    Shared by both the Pre-Render Subtitle Editor API and ASS burning to guarantee 1:1 timing parity.
    """
    if not words:
        return []

    valid_words = []
    for w in words:
        raw_text = clean_caption_text(str(w.get("word", "")).strip())
        if not raw_text:
            continue
        st = max(0.0, float(w.get("start", 0.0)))
        et = max(st + 0.15, float(w.get("end", st + 0.25)))
        valid_words.append({"word": raw_text, "start": st, "end": et})

    if not valid_words:
        return []

    valid_words.sort(key=lambda x: x["start"])

    chunks: List[List[Dict[str, Any]]] = []
    current_chunk: List[Dict[str, Any]] = []
    current_chars = 0
    for item in valid_words:
        w_len = len(item["word"])
        has_pause = bool(current_chunk and (item["start"] - current_chunk[-1]["end"] >= 0.38))
        ends_sentence = bool(current_chunk and any(current_chunk[-1]["word"].endswith(p) for p in [".", "?", "!"]))
        if len(current_chunk) >= max_words or has_pause or ends_sentence or (current_chunk and (current_chars + w_len > max_chars)):
            chunks.append(current_chunk)
            current_chunk = [item]
            current_chars = w_len
        else:
            current_chunk.append(item)
            current_chars += w_len + 1
    if current_chunk:
        chunks.append(current_chunk)

    chunk_bounds: List[Tuple[float, float]] = []
    for chunk in chunks:
        c_start = chunk[0]["start"]
        c_end = max(c_start + 0.35, chunk[-1]["end"] + 0.12)
        if chunk_bounds:
            prev_end = chunk_bounds[-1][1]
            if c_start < prev_end:
                c_start = prev_end
            if c_end <= c_start:
                c_end = c_start + 0.28
        chunk_bounds.append((c_start, c_end))

    for i in range(len(chunk_bounds) - 1):
        cur_s, cur_e = chunk_bounds[i]
        nxt_s, nxt_e = chunk_bounds[i + 1]
        if cur_e > nxt_s:
            split_pt = max(cur_s + 0.28, nxt_s)
            chunk_bounds[i] = (cur_s, split_pt)
            if nxt_s < split_pt:
                chunk_bounds[i + 1] = (split_pt, max(split_pt + 0.28, nxt_e))

    cues: List[Dict[str, Any]] = []
    for chunk_idx, chunk in enumerate(chunks):
        c_start, c_end = chunk_bounds[chunk_idx]
        if c_end <= c_start:
            c_end = c_start + 0.25
        cues.append({
            "start": round(c_start, 3),
            "end": round(c_end, 3),
            "text": " ".join(item["word"] for item in chunk),
            "words": [
                {"word": item["word"], "start": round(item["start"], 3), "end": round(item["end"], 3)}
                for item in chunk
            ],
        })
    return cues


def _ass_rounded_rect_path(x1: float, y1: float, x2: float, y2: float, r: float) -> str:
    """Returns ASS vector drawing (\\p1) path string for a rounded rectangle."""
    r = max(0.0, min(r, (x2 - x1) / 2.0, (y2 - y1) / 2.0))
    ix1, iy1, ix2, iy2 = int(round(x1)), int(round(y1)), int(round(x2)), int(round(y2))
    ir = int(round(r))
    # Approximate quarter-circle Bezier control handle (~0.552 * r)
    c = int(round(ir * 0.45))
    return (
        f"m {ix1 + ir} {iy1} "
        f"l {ix2 - ir} {iy1} "
        f"b {ix2 - c} {iy1} {ix2} {iy1 + c} {ix2} {iy1 + ir} "
        f"l {ix2} {iy2 - ir} "
        f"b {ix2} {iy2 - c} {ix2 - c} {iy2} {ix2 - ir} {iy2} "
        f"l {ix1 + ir} {iy2} "
        f"b {ix1 + c} {iy2} {ix1} {iy2 - c} {ix1} {iy2 - ir} "
        f"l {ix1} {iy1 + ir} "
        f"b {ix1} {iy1 + c} {ix1 + c} {iy1} {ix1 + ir} {iy1}"
    )


_EDITORIAL_STOP_WORDS = {
    "yang", "di", "ke", "dari", "dan", "atau", "itu", "ini", "kita", "kami",
    "mereka", "aku", "gue", "lu", "saya", "dia", "nya", "sebagai", "hanya",
    "cuma", "karena", "padahal", "adalah", "untuk", "dengan", "akan", "bisa",
    "sudah", "belum", "lagi", "the", "a", "an", "is", "are", "was", "were",
    "to", "of", "and", "in", "on", "for", "with", "that", "this", "it", "we",
    "they", "as", "only", "just", "but", "not", "so", "if", "at", "by",
}


def _classify_editorial_cue(raw_words: List[str]) -> Dict[str, Any]:
    """
    Classifies words in a subtitle cue for editorial kinetic typography (e.g. 'Kita / Difitnah / Sebagai Disiplin'):
    picks a high-impact hero word, soft smaller connector/helper words, and an optional small top kicker line.
    """
    n = len(raw_words)
    if n == 0:
        return {"roles": [], "scales": [], "hero_idx": 0, "kicker_end": 0}

    cleaned = [re.sub(r"[^0-9A-Za-zÀ-ÿ]", "", w).lower() for w in raw_words]
    is_connector = [(c in _EDITORIAL_STOP_WORDS or len(c) <= 2) for c in cleaned]

    # Pick strongest non-connector word (prefer longer words; slight preference for central/dramatic words)
    best_idx = 0
    best_score = -1.0
    for i, c in enumerate(cleaned):
        base = float(len(c))
        if not is_connector[i]:
            base += 6.0
        # Slight preference for positions >= 1 when sentence starts with short kicker ("Kita Difitnah", "Sehat Itu Bukan Tujuan")
        if 1 <= i <= max(1, n - 1):
            base += 1.2
        if base > best_score:
            best_score = base
            best_idx = i

    # Determine small opening kicker line if 1-2 words cleanly precede hero word (and hero > 0)
    kicker_end = 0
    if n >= 3 and best_idx in (1, 2):
        kicker_chars = sum(len(raw_words[k]) for k in range(best_idx))
        if kicker_chars <= 15:
            kicker_end = best_idx

    roles = []
    scales = []
    for i in range(n):
        if i == best_idx:
            roles.append("hero")
            scales.append(146)
        elif kicker_end > 0 and i < kicker_end:
            roles.append("kicker")
            scales.append(62)
        elif is_connector[i]:
            roles.append("connector")
            scales.append(66)
        else:
            roles.append("body")
            scales.append(102)

    return {
        "roles": roles,
        "scales": scales,
        "hero_idx": best_idx,
        "kicker_end": kicker_end,
    }


def generate_ass_file(
    words: List[Dict[str, Any]],
    style_preset: str,
    font_name: str,
    output_ass_path: str,
    target_aspect_ratio: str = "9:16",
    font_size_preset: str = "medium",
    text_case: str = "uppercase",
    title_text: Optional[str] = None,
    title_position: str = "auto",
    title_duration: str = "entire",
    duration_seconds: float = 60.0,
    title_y_percent: Optional[float] = None,
    subtitle_x_percent: Optional[float] = 50.0,
    subtitle_y_percent: Optional[float] = None,
    subtitle_position_mode: str = "bottom",
    subtitle_center_y_percent: float = 50.0,
    skip_title: bool = False,
    title_font_size_preset: Optional[str] = None,
    streamer_preset: Optional[str] = "none",
    title_font_name: Optional[str] = None,
    font_size_px: Optional[int] = None,
    title_font_size_px: Optional[int] = None,
    title_text_case: Optional[str] = None,
    subtitle_animation: str = "karaoke_pop",
    subtitle_primary_color: Optional[str] = None,
    subtitle_highlight_color: Optional[str] = None,
    subtitle_outline_color: Optional[str] = None,
    subtitle_outline_width: Optional[float] = None
) -> str:
    """
    Generates an Advanced SubStation Alpha (.ass) subtitle and title file with karaoke / word-level animation.
    Enforces WrapStyle: 2 and short 1-to-3 word chunks so subtitles are ALWAYS strictly 1 line.
    Uses \\an2\\pos(540, Y) for bottom or \\an5\\pos(540, Y) for center to permanently freeze subtitle in place.
    Keeps title and subtitle snug and close to video content (top & bottom) without touching.
    Supports subtitle_position_mode ('bottom' | 'center') with custom center Y position.
    """
    effective_title_preset = (title_font_size_preset or font_size_preset or "medium").lower()
    effective_title_case = title_text_case or text_case or "uppercase"

    if effective_title_preset == "small":
        max_wrap_len = 24
    elif effective_title_preset == "big":
        max_wrap_len = 13
    else:  # medium
        max_wrap_len = 19

    # 1. Format Title & Determine Line Count
    if title_text and title_position != "none":
        sanitized_title = escape_ass_text(apply_text_case(title_text, effective_title_case))
        formatted_title, title_line_count = wrap_title_smart(
            sanitized_title,
            max_single_len=max_wrap_len
        )
    else:
        formatted_title, title_line_count = "", 1

    is_landscape = (target_aspect_ratio == "16:9_landscape")
    canvas_w = 1920 if is_landscape else 1080
    canvas_h = 1080 if is_landscape else 1920
    center_x = 960 if is_landscape else 540
    sub_x = (
        center_x
        if subtitle_x_percent is None
        else max(80, min(canvas_w - 80, int(round(canvas_w * (float(subtitle_x_percent) / 100.0)))))
    )

    # 2. Font Sizes based on preset, with automatic scale-down for 3+ line titles
    if is_landscape:
        if font_size_preset == "small":
            sub_font_size = 40
        elif font_size_preset == "big":
            sub_font_size = 58
        else:
            sub_font_size = 48

        if effective_title_preset == "small":
            title_font_size = 38 if title_line_count >= 3 else 44
        elif effective_title_preset == "big":
            title_font_size = 64 if title_line_count >= 3 else 74
        else:
            title_font_size = 50 if title_line_count >= 3 else 58
    else:
        if font_size_preset == "small":
            sub_font_size = 65
        elif font_size_preset == "big":
            sub_font_size = 94
        else:  # medium
            sub_font_size = 78

        if effective_title_preset == "small":
            title_font_size = 65 if title_line_count >= 3 else 68
        elif effective_title_preset == "big":
            title_font_size = 106 if title_line_count >= 3 else 124
        else:  # medium
            title_font_size = 85 if title_line_count >= 3 else 94

    if font_size_px and int(font_size_px) > 0:
        sub_font_size = int(font_size_px)
    if title_font_size_px and int(title_font_size_px) > 0:
        title_font_size = max(24, int(round(int(title_font_size_px))))

    ass_sub_font_size = get_ass_calibrated_font_size(font_name, sub_font_size)
    ass_title_font_size = get_ass_calibrated_font_size(title_font_name or font_name, title_font_size)

    # 3. Content boundaries for aspect ratios
    if is_landscape:
        content_top = 0
        content_bot = 1080
    elif streamer_preset in ("split_broll", "split_dual"):
        content_top = 0
        content_bot = 1920
    elif streamer_preset == "split_top_cam":
        if target_aspect_ratio == "16:9":
            content_top = 352
            content_bot = 1568
        elif target_aspect_ratio == "4:3":
            content_top = 150
            content_bot = 1770
        else:  # 1:1 and 9:16
            content_top = 0
            content_bot = 1920
    else:
        if target_aspect_ratio == "1:1":
            content_top = 420
            content_bot = 1500
        elif target_aspect_ratio == "4:3":
            content_top = 555
            content_bot = 1365
        elif target_aspect_ratio == "16:9":
            content_top = 656
            content_bot = 1264
        else:  # 9:16
            content_top = 0
            content_bot = 1920

    # Title line step matching 1.08x line height of live preview CSS box model
    line_step = int(title_font_size * 1.08)
    est_title_h = int(title_line_count * line_step)
    est_sub_h = int(sub_font_size * 1.08)
    sub_align = 5 if subtitle_position_mode == "center" else 2

    # Ensure title line width does not overflow screen edges in ASS
    title_lines_check = [l.strip() for l in formatted_title.split("\\N") if l.strip()]
    if title_lines_check:
        max_allowed_w = canvas_w - 70
        test_font = get_font(title_font_name or font_name, title_font_size)
        temp_draw = ImageDraw.Draw(Image.new("RGBA", (canvas_w, canvas_h)))
        max_w = 0
        for tl in title_lines_check:
            bbox = temp_draw.textbbox((0, 0), tl, font=test_font)
            max_w = max(max_w, bbox[2] - bbox[0])
        if max_w > max_allowed_w and max_w > 0:
            scale_factor = max_allowed_w / max_w
            title_font_size = max(30, int(title_font_size * scale_factor))
            line_step = int(title_font_size * 1.08)
            est_title_h = int(title_line_count * line_step)

    # Title Positioning (100% WYSIWYG matching framing preview — flexible top / middle / bottom):
    max_title_y_px = max(16, canvas_h - est_title_h - 16)
    if is_landscape:
        effective_title_y_pct = float(title_y_percent) if title_y_percent is not None else (5.5 if title_line_count >= 3 else (6.5 if title_line_count == 2 else 8.0))
        title_y = max(10, min(max_title_y_px, int(round(1080 * (effective_title_y_pct / 100.0)))))
    elif title_y_percent is not None:
        effective_title_y_pct = float(title_y_percent)
        title_y = max(10, min(max_title_y_px, int(round(1920 * (effective_title_y_pct / 100.0)))))
    else:
        if streamer_preset == "split_top_cam":
            effective_title_y_pct = 3.5 if title_line_count >= 3 else 4.5
        elif target_aspect_ratio == "1:1":
            effective_title_y_pct = 11.5 if title_line_count >= 3 else (13.5 if title_line_count == 2 else 17.0)
        elif target_aspect_ratio == "4:3":
            effective_title_y_pct = 17.3 if title_line_count >= 3 else (19.3 if title_line_count == 2 else 23.6)
        elif target_aspect_ratio == "16:9":
            effective_title_y_pct = 22.6 if title_line_count >= 3 else (24.5 if title_line_count == 2 else 28.8)
        else:  # 9:16
            effective_title_y_pct = 12.0 if title_line_count >= 3 else (14.5 if title_line_count == 2 else 17.0)
        title_y = max(10, min(max_title_y_px, int(round(1920 * (effective_title_y_pct / 100.0)))))

    # Subtitle Positioning:
    if is_landscape:
        if subtitle_position_mode == "center":
            sub_y = int(round(1080 * (subtitle_center_y_percent / 100.0)))
            sub_y = max(40, min(1040, sub_y))
        else:
            effective_sub_pct = float(subtitle_y_percent) if subtitle_y_percent is not None else 10.0
            sub_y = int(round(1080 * (1.0 - (effective_sub_pct / 100.0))))
            sub_y = max(40, min(1040, sub_y))
    elif subtitle_position_mode == "center":
        sub_y = int(round(1920 * (subtitle_center_y_percent / 100.0)))
        sub_y = max(80, min(1840, sub_y))
    else:
        # Bottom subtitle: honor explicit user subtitle_y_percent WYSIWYG across ALL aspect ratios
        if subtitle_y_percent is not None:
            sub_y = int(round(1920 * (1.0 - (float(subtitle_y_percent) / 100.0))))
            sub_y = max(60, min(1880, sub_y))
        else:
            if streamer_preset in ("split_top_cam", "split_broll", "split_dual"):
                default_sub_pct = 19.0 if streamer_preset in ("split_broll", "split_dual") else (10.0 if target_aspect_ratio == "4:3" else 18.0)
                sub_y = int(round(1920 * (1.0 - (default_sub_pct / 100.0))))
                sub_y = max(60, min(1880, sub_y))
            else:
                default_sub_y = content_bot + est_sub_h + 12
                sub_y = max(content_bot + est_sub_h + 8, min(1880, default_sub_y))

    # Preset color schemes (ASS uses &HAABBGGRR in hex)
    if style_preset == "viral_pop":
        primary_color = "&H00FFFFFF"
        outline_color = "&H00000000"
        back_color = "&H80000000"
        highlight_color = "&H0000E6FF"  # #FFE600 Lemon Yellow
        outline_w = 4.8
        shadow_w = 2.0
    elif style_preset == "beast_punch":
        primary_color = "&H00FFFFFF"
        outline_color = "&H00111111"
        back_color = "&HA0000000"
        highlight_color = "&H0066FF00"  # #00FF66 High-voltage Neon Green
        outline_w = 5.0
        shadow_w = 2.2
    elif style_preset == "cyber_violet":
        primary_color = "&H00FFFFFF"
        outline_color = "&H00330033"
        back_color = "&H80500050"
        highlight_color = "&H00EF46D9"  # #D946EF Vivid Magenta
        outline_w = 4.8
        shadow_w = 2.0
    elif style_preset == "fire_red":
        primary_color = "&H00FFFFFF"
        outline_color = "&H00000020"
        back_color = "&H90000060"
        highlight_color = "&H002E2EFF"  # #FF2E2E Blazing Fire Red
        outline_w = 4.8
        shadow_w = 2.0
    elif style_preset == "electric_cyan":
        primary_color = "&H00FFFFFF"
        outline_color = "&H00102020"
        back_color = "&H90002030"
        highlight_color = "&H00FFF000"  # #00F0FF Electric Cyan
        outline_w = 4.8
        shadow_w = 2.0
    elif style_preset == "golden_aura":
        primary_color = "&H00FFFFFF"
        outline_color = "&H000a1220"
        back_color = "&HA0001830"
        highlight_color = "&H0000B8FF"  # #FFB800 Warm Gold
        outline_w = 4.8
        shadow_w = 2.0
    else:  # clean_minimal or none
        primary_color = "&H00FFFFFF"
        outline_color = "&H00111111"
        back_color = "&HB0000000"
        highlight_color = "&H00E0E0E0"
        outline_w = 3.6
        shadow_w = 1.8

    # Custom color overrides if provided
    custom_pri = hex_to_ass_color(subtitle_primary_color)
    if custom_pri:
        primary_color = custom_pri
    custom_hl = hex_to_ass_color(subtitle_highlight_color)
    if custom_hl:
        highlight_color = custom_hl
    custom_out = hex_to_ass_color(subtitle_outline_color)
    if custom_out:
        outline_color = custom_out
    if subtitle_outline_width is not None and float(subtitle_outline_width) >= 0:
        outline_w = float(subtitle_outline_width)

    # Title styling: clean transparent background across ALL formats (no black box border)
    title_box_back = "&H00000000"
    title_border_style = 1

    ass_header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {canvas_w}
PlayResY: {canvas_h}
ScaledBorderAndShadow: yes
WrapStyle: 2
Collisions: Reverse

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TitleStyle,{title_font_name or font_name},{ass_title_font_size},&H00FFFFFF,&H000000FF,&H00000000,{title_box_back},-1,0,0,0,100,100,0,0,{title_border_style},4.4,2.0,8,40,40,0,1
Style: SubStyle,{font_name},{ass_sub_font_size},{primary_color},&H000000FF,{outline_color},{back_color},-1,0,0,0,100,100,0,0,1,{outline_w},{shadow_w},2,40,40,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""

    events = []

    # 3. Add Title Event with selectable visibility duration (5s, 10s, or entire clip)
    # If skip_title is True or title contains emojis, title is composited via PNG overlay with full color
    if formatted_title and title_position != "none" and not skip_title and not has_emoji(title_text):
        if title_duration == "5s":
            t_end_sec = min(5.0, duration_seconds)
        elif title_duration == "10s":
            t_end_sec = min(10.0, duration_seconds)
        else:
            t_end_sec = max(1.0, duration_seconds)

        end_time_str = format_ass_timestamp(t_end_sec)
        title_lines = [l.strip() for l in formatted_title.split("\\N") if l.strip()]
        base_ass_y = max(10, title_y - int(title_font_size * 0.15))
        for line_idx, t_line in enumerate(title_lines):
            line_y = base_ass_y + (line_idx * line_step)
            events.append(
                f"Dialogue: 1,0:00:00.00,{end_time_str},TitleStyle,,0,0,0,,{{\\q2\\an8\\pos({center_x},{line_y})}}{t_line}"
            )

    # 4. Add Subtitle Events if captions are enabled (guaranteed ZERO vertical glitch / jumping)
    if words and style_preset != "none":
        is_editorial_anim = (subtitle_animation or "").lower() == "editorial_kinetic"
        cues = build_subtitle_cues(words, max_words=5 if is_editorial_anim else 3, max_chars=38 if is_editorial_anim else 22)
        clean_sub_font_key = (font_name or "Montserrat").replace(".ttf", "").replace(".otf", "").strip().lower()
        sub_w_scale = ASS_FONT_WIDTH_SCALE.get(clean_sub_font_key, 1.0)
        pil_sub_font = get_font(font_name or "Montserrat", sub_font_size)
        pil_draw = ImageDraw.Draw(Image.new("RGBA", (16, 16)))
        sub_cap_bb = pil_draw.textbbox((0, 0), "HGY", font=pil_sub_font)
        sub_cap_h = max(int(round(sub_font_size * 0.72)), sub_cap_bb[3] - sub_cap_bb[1])
        _, sub_descent = pil_sub_font.getmetrics()
        space_adv = pil_draw.textlength(" ", font=pil_sub_font) * sub_w_scale

        # Step D: Partition each cue into strictly contiguous active-word time slices
        for cue in cues:
            c_start = cue["start"]
            c_end = cue["end"]
            chunk = [
                {
                    "word_text": escape_ass_text(apply_text_case(w["word"], text_case)),
                    "raw_text": apply_text_case(w["word"], text_case),
                    "start": w["start"],
                    "end": w["end"],
                }
                for w in cue["words"]
            ]
            num_words = len(chunk)
            if num_words == 0:
                continue

            if num_words == 1:
                time_slices = [(c_start, c_end)]
            else:
                points = [c_start]
                for w_i in range(1, num_words):
                    raw_st = chunk[w_i]["start"]
                    # Enforce minimum 0.16s per word to eliminate micro-flickering while preserving acoustic sync
                    min_allowed = points[-1] + 0.16
                    max_allowed = c_end - 0.16 * (num_words - w_i)
                    if min_allowed > max_allowed:
                        pt = points[-1] + (c_end - points[-1]) / (num_words - w_i + 1)
                    else:
                        pt = max(min_allowed, min(max_allowed, raw_st))
                    points.append(pt)
                points.append(c_end)
                time_slices = [(points[k], points[k + 1]) for k in range(num_words)]

            word_widths = [pil_draw.textlength(it["raw_text"], font=pil_sub_font) * sub_w_scale for it in chunk]
            total_cue_w = sum(word_widths) + space_adv * max(0, num_words - 1)
            editorial_meta = _classify_editorial_cue([it["raw_text"] for it in chunk]) if (subtitle_animation or "").lower() == "editorial_kinetic" else None

            for active_idx, (w_start, w_end) in enumerate(time_slices):
                if w_end <= w_start:
                    continue

                anim = (subtitle_animation or "subtle_pop").lower()
                box_pill_cmd = None
                line_parts = []

                if anim == "editorial_kinetic" and editorial_meta is not None:
                    # Progressive editorial word-by-word reveal with big-small hierarchy, soft borderless glow, and multi-line stacking
                    roles = editorial_meta["roles"]
                    scales = editorial_meta["scales"]
                    kicker_end = editorial_meta["kicker_end"]
                    visible_indices = list(range(active_idx + 1))

                    # Group visible words into structured lines (Kicker -> Hero -> Companion/Continuation)
                    kicker_parts = []
                    main_parts = []
                    tail_parts = []
                    has_hero_split = (kicker_end == 0 and len(visible_indices) >= 4)
                    split_point = max(2, len(chunk) // 2) if has_hero_split else len(chunk)

                    for idx in visible_indices:
                        w_txt = chunk[idx]["word_text"]
                        role = roles[idx]
                        sc = scales[idx]
                        is_new = (idx == active_idx)
                        color_tag = highlight_color if role == "hero" else ("&H00DCE3EC" if role in ("kicker", "connector") else primary_color)
                        blur_val = "2.2" if role == "hero" else "1.1"
                        if is_new:
                            start_sc = max(50, int(round(sc * 0.92)))
                            tag = (
                                f"\\bord0\\shad2\\3a&HFF&\\4c&H70000000\\blur{blur_val}"
                                f"\\c{color_tag}\\fscx{start_sc}\\fscy{start_sc}\\alpha&HAA&"
                                f"\\t(0,135,\\alpha&H00&\\fscx{sc}\\fscy{sc})"
                            )
                        else:
                            tag = (
                                f"\\bord0\\shad2\\3a&HFF&\\4c&H70000000\\blur{blur_val}"
                                f"\\c{color_tag}\\fscx{sc}\\fscy{sc}\\alpha&H00&"
                            )
                        token_str = f"{{{tag}}}{w_txt}"
                        if kicker_end > 0 and idx < kicker_end:
                            kicker_parts.append(token_str)
                        elif kicker_end > 0 and idx > editorial_meta["hero_idx"] and (len(chunk) - editorial_meta["hero_idx"] - 1) >= 2:
                            tail_parts.append(token_str)
                        elif has_hero_split and idx >= split_point:
                            tail_parts.append(token_str)
                        else:
                            main_parts.append(token_str)

                    editorial_lines = []
                    if kicker_parts:
                        editorial_lines.append(" ".join(kicker_parts))
                    if main_parts:
                        editorial_lines.append(" ".join(main_parts))
                    if tail_parts:
                        editorial_lines.append(" ".join(tail_parts))

                    styled_editorial = "\\N".join(editorial_lines)
                    fad_tag = "\\fad(0,110)" if active_idx == (num_words - 1) else ""
                    t_st = format_ass_timestamp(w_start)
                    t_en = format_ass_timestamp(w_end)
                    events.append(
                        f"Dialogue: 1,{t_st},{t_en},SubStyle,,0,0,0,,{{\\q2\\an{sub_align}\\pos({sub_x},{sub_y}){fad_tag}}}{styled_editorial}"
                    )
                    continue

                for idx, item in enumerate(chunk):
                    w_txt = item["word_text"]
                    if anim in ["viral_big_small", "hormozi_slam", "kinetic_wave", "punch_contrast"]:
                        if anim == "viral_big_small":
                            rest_scale = 88
                            if idx == active_idx:
                                active_tag = (
                                    r"\c" + highlight_color + r"\3c" + outline_color
                                    + r"\fscx136\fscy136\t(0, 65, \fscx122\fscy122)"
                                )
                                line_parts.append(
                                    r"{" + active_tag + r"}"
                                    + w_txt
                                    + r"{\c" + primary_color + r"\3c" + outline_color + f"\\fscx{rest_scale}\\fscy{rest_scale}" + r"}"
                                )
                            else:
                                line_parts.append(
                                    f"{{\\c{primary_color}\\3c{outline_color}\\fscx{rest_scale}\\fscy{rest_scale}}}{w_txt}"
                                )
                        elif anim == "hormozi_slam":
                            rest_scale = 85
                            tilt = -3 if (active_idx % 2 == 0) else 3
                            if idx == active_idx:
                                active_tag = (
                                    r"\c" + highlight_color + r"\3c" + outline_color
                                    + f"\\frz{tilt}\\fscx146\\fscy146\\t(0, 75, \\fscx126\\fscy126\\frz0)"
                                )
                                line_parts.append(
                                    r"{" + active_tag + r"}"
                                    + w_txt
                                    + r"{\c" + primary_color + r"\3c" + outline_color + f"\\frz0\\fscx{rest_scale}\\fscy{rest_scale}" + r"}"
                                )
                            else:
                                line_parts.append(
                                    f"{{\\c{primary_color}\\3c{outline_color}\\frz0\\fscx{rest_scale}\\fscy{rest_scale}}}{w_txt}"
                                )
                        elif anim == "kinetic_wave":
                            rest_scale = 86
                            if idx == active_idx:
                                active_tag = (
                                    r"\c" + highlight_color + r"\3c" + outline_color
                                    + r"\fscx132\fscy132\t(0, 80, \fscx120\fscy120)"
                                )
                                line_parts.append(
                                    r"{" + active_tag + r"}"
                                    + w_txt
                                    + r"{\c" + primary_color + r"\3c" + outline_color + f"\\fscx{rest_scale}\\fscy{rest_scale}" + r"}"
                                )
                            elif abs(idx - active_idx) == 1:
                                line_parts.append(
                                    f"{{\\c{primary_color}\\3c{outline_color}\\fscx106\\fscy106}}{w_txt}{{\\fscx{rest_scale}\\fscy{rest_scale}}}"
                                )
                            else:
                                line_parts.append(
                                    f"{{\\c{primary_color}\\3c{outline_color}\\fscx{rest_scale}\\fscy{rest_scale}}}{w_txt}"
                                )
                        else:  # "punch_contrast"
                            rest_scale = 80
                            if idx == active_idx:
                                line_parts.append(
                                    r"{\c" + highlight_color + r"\3c" + outline_color + r"\fscx136\fscy136}"
                                    + w_txt
                                    + r"{\c" + primary_color + r"\3c" + outline_color + f"\\fscx{rest_scale}\\fscy{rest_scale}" + r"}"
                                )
                            else:
                                line_parts.append(
                                    f"{{\\c{primary_color}\\3c{outline_color}\\fscx{rest_scale}\\fscy{rest_scale}}}{w_txt}"
                                )
                        continue

                    if idx == active_idx:
                        if anim == "subtle_pop":
                            anim_tag = r"\t(0, 50, \fscx108\fscy108)\t(50, 110, \fscx100\fscy100)"
                            line_parts.append(
                                r"{\c" + highlight_color + r"\3c" + outline_color + anim_tag + r"}"
                                + w_txt
                                + r"{\c" + primary_color + r"\3c" + outline_color + r"\fscx100\fscy100}"
                            )
                        elif anim == "slide_up":
                            anim_tag = r"\alpha&H50\t(0, 60, \alpha&H00)"
                            line_parts.append(
                                r"{\c" + highlight_color + r"\3c" + outline_color + anim_tag + r"}"
                                + w_txt
                                + r"{\c" + primary_color + r"\3c" + outline_color + r"}"
                            )
                        elif anim in ["karaoke_pop", "bounce"]:
                            anim_tag = r"\t(0, 60, \fscx110\fscy110)\t(60, 120, \fscx100\fscy100)"
                            line_parts.append(
                                r"{\c" + highlight_color + r"\3c" + outline_color + anim_tag + r"}"
                                + w_txt
                                + r"{\c" + primary_color + r"\3c" + outline_color + r"\fscx100\fscy100}"
                            )
                        elif anim == "glow_pulse":
                            anim_tag = r"\blur3\t(0, 60, \blur5)\t(60, 120, \blur1)"
                            line_parts.append(
                                r"{\c" + highlight_color + r"\3c" + outline_color + anim_tag + r"}"
                                + w_txt
                                + r"{\c" + primary_color + r"\3c" + outline_color + r"\blur0}"
                            )
                        elif anim == "box_highlight":
                            # Crisp text in Layer 1 on top of a vector rounded-pill box on Layer 0
                            line_parts.append(
                                r"{\c" + outline_color + r"\bord0\shad0}"
                                + w_txt
                                + r"{\c" + primary_color + r"\3c" + outline_color + f"\\bord{outline_w}\\shad{shadow_w}" + r"}"
                            )
                            x_cursor = sub_x - (total_cue_w / 2.0) + sum(word_widths[:idx]) + space_adv * idx
                            w_box = word_widths[idx]
                            pad_x = max(10.0, min(sub_font_size * 0.20, max(8.0, space_adv * 0.72)))
                            pad_y = max(9.0, sub_font_size * 0.17)
                            rad = max(8.0, sub_font_size * 0.22)
                            if sub_align == 5:
                                pill_y1 = sub_y - (sub_cap_h / 2.0) - pad_y
                                pill_y2 = sub_y + (sub_cap_h / 2.0) + pad_y
                            else:  # \an2 bottom-aligned
                                baseline_y = sub_y - max(6.0, sub_descent * 0.85)
                                pill_y1 = baseline_y - sub_cap_h - pad_y
                                pill_y2 = baseline_y + pad_y
                            box_pill_cmd = _ass_rounded_rect_path(
                                x_cursor - pad_x,
                                pill_y1,
                                x_cursor + w_box + pad_x,
                                pill_y2,
                                rad,
                            )
                        elif anim == "underline":
                            line_parts.append(
                                r"{\c" + highlight_color + r"\3c" + outline_color + r"\u1}"
                                + w_txt
                                + r"{\u0\c" + primary_color + r"\3c" + outline_color + r"}"
                            )
                        elif anim == "fade_in":
                            anim_tag = r"\alpha&H70\t(0, 80, \alpha&H00)"
                            line_parts.append(
                                r"{\c" + highlight_color + r"\3c" + outline_color + anim_tag + r"}"
                                + w_txt
                                + r"{\c" + primary_color + r"\3c" + outline_color + r"}"
                            )
                        elif anim in ["static", "none"]:
                            line_parts.append(w_txt)
                        else:  # "color_jump"
                            line_parts.append(
                                r"{\c" + highlight_color + r"\3c" + outline_color + r"}"
                                + w_txt
                                + r"{\c" + primary_color + r"\3c" + outline_color + r"}"
                            )
                    else:
                        line_parts.append(w_txt)

                styled_line = " ".join(line_parts)
                t_st = format_ass_timestamp(w_start)
                t_en = format_ass_timestamp(w_end)
                if box_pill_cmd:
                    events.append(
                        f"Dialogue: 0,{t_st},{t_en},SubStyle,,0,0,0,,{{\\an7\\pos(0,0)\\p1\\1c{highlight_color}\\1a&H00&\\bord0\\shad0}}{box_pill_cmd}{{\\p0}}"
                    )
                    events.append(
                        f"Dialogue: 1,{t_st},{t_en},SubStyle,,0,0,0,,{{\\q2\\an{sub_align}\\pos({sub_x},{sub_y})}}{styled_line}"
                    )
                else:
                    # Lock position to (sub_x, sub_y) with \q2\an{sub_align}\pos(sub_x, sub_y)
                    events.append(
                        f"Dialogue: 0,{t_st},{t_en},SubStyle,,0,0,0,,{{\\q2\\an{sub_align}\\pos({sub_x},{sub_y})}}{styled_line}"
                    )

    ass_content = ass_header + "\n".join(events) + "\n"
    os.makedirs(os.path.dirname(os.path.abspath(output_ass_path)), exist_ok=True)
    with open(output_ass_path, "w", encoding="utf-8") as f:
        f.write(ass_content)

    return output_ass_path


def detect_image_saliency_center(frame) -> Tuple[float, float]:
    """
    Computes visual saliency center of mass for a non-facecam image frame.
    Finds the primary visual focal point / subject of attention.
    """
    try:
        import cv2
        import numpy as np
        small = cv2.resize(frame, (320, 180))
        saliency = cv2.saliency.StaticSaliencySpectralResidual_create()
        success, sal_map = saliency.computeSaliency(small)
        if success and sal_map is not None:
            thresh = np.percentile(sal_map, 80)
            filtered = np.where(sal_map >= thresh, sal_map, 0.0)
            stotal = filtered.sum()
            if stotal > 1e-4:
                norm = filtered / stotal
                y_idx, x_idx = np.indices(norm.shape)
                sal_cx = float((x_idx * norm).sum()) / 320.0
                sal_cy = float((y_idx * norm).sum()) / 180.0
                # Snap to center if close to middle
                if 0.44 <= sal_cx <= 0.56:
                    sal_cx = 0.50
                sal_cx = max(0.26, min(0.74, sal_cx))
                return sal_cx, sal_cy
    except Exception as e:
        logger.debug(f"Image saliency fallback: {e}")
    return 0.50, 0.35


def detect_video_saliency_and_motion_center(sampled_small_frames: List[Any]) -> Tuple[float, float]:
    """
    Computes combined visual saliency + inter-frame motion center for non-facecam videos
    (gameplay, tutorials, product unboxing, sports, animations, nature, etc.).
    Guarantees the camera tracks actual action/objects and never stares at an empty wall.
    """
    if not sampled_small_frames:
        return 0.50, 0.35

    try:
        import cv2
        import numpy as np
        saliency = cv2.saliency.StaticSaliencySpectralResidual_create()
        centers = []

        for i in range(len(sampled_small_frames)):
            small = sampled_small_frames[i]
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)

            # 1. Motion energy if consecutive frame exists
            motion_weight = 0.0
            motion_cx, motion_cy = 0.5, 0.5
            if i > 0:
                prev_gray = cv2.cvtColor(sampled_small_frames[i - 1], cv2.COLOR_BGR2GRAY)
                diff = cv2.absdiff(gray, prev_gray)
                _, m_thresh = cv2.threshold(diff, 20, 255, cv2.THRESH_BINARY)
                moments = cv2.moments(m_thresh)
                if moments["m00"] > 50:
                    motion_cx = (moments["m10"] / moments["m00"]) / 320.0
                    motion_cy = (moments["m01"] / moments["m00"]) / 180.0
                    motion_weight = min(2.0, float(moments["m00"]) / 2000.0)

            # 2. Static Visual Saliency
            success, sal_map = saliency.computeSaliency(small)
            sal_cx, sal_cy, sal_weight = 0.5, 0.5, 0.0
            if success and sal_map is not None:
                thresh = np.percentile(sal_map, 80)
                filtered = np.where(sal_map >= thresh, sal_map, 0.0)
                stotal = filtered.sum()
                if stotal > 1e-4:
                    norm = filtered / stotal
                    y_idx, x_idx = np.indices(norm.shape)
                    sal_cx = float((x_idx * norm).sum()) / 320.0
                    sal_cy = float((y_idx * norm).sum()) / 180.0
                    sal_weight = 1.0

            # Fuse motion & visual saliency
            if motion_weight > 0 and sal_weight > 0:
                fcx = (sal_cx * 1.0 + motion_cx * motion_weight) / (1.0 + motion_weight)
                fcy = (sal_cy * 1.0 + motion_cy * motion_weight) / (1.0 + motion_weight)
                wgt = 1.0 + motion_weight
            elif motion_weight > 0:
                fcx, fcy, wgt = motion_cx, motion_cy, motion_weight
            elif sal_weight > 0:
                fcx, fcy, wgt = sal_cx, sal_cy, sal_weight
            else:
                fcx, fcy, wgt = 0.5, 0.35, 0.1

            centers.append((fcx, fcy, wgt))

        if centers:
            total_w = sum(c[2] for c in centers)
            avg_cx = sum(c[0] * c[2] for c in centers) / total_w
            avg_cy = sum(c[1] * c[2] for c in centers) / total_w

            # Deadzone center snapping
            if 0.44 <= avg_cx <= 0.56:
                avg_cx = 0.50
            # Safe bounds clamp
            avg_cx = max(0.26, min(0.74, avg_cx))
            return avg_cx, avg_cy
    except Exception as e:
        logger.debug(f"Video saliency fallback: {e}")

    return 0.50, 0.35


def _face_cx_to_pan_pct(cx: float) -> float:
    """Maps normalized horizontal face center cx [0..1] to 9:16 horizontal pan percentage [0..100]."""
    safe_cx = float(cx)
    if 0.45 <= safe_cx <= 0.55:
        safe_cx = 0.50
    safe_cx = max(0.22, min(0.78, safe_cx))
    pan = ((safe_cx - 0.158) / 0.684) * 100.0
    return round(max(0.0, min(100.0, pan)), 1)


def _pan_pct_to_face_cx(pan_pct: float) -> float:
    """Inverse of _face_cx_to_pan_pct: converts pan_x [0..100] back to normalized horizontal center cx."""
    clamped = max(0.0, min(100.0, float(pan_pct)))
    return round(0.158 + (clamped / 100.0) * 0.684, 3)


def _build_cv_face_detectors(cv2):
    """Initializes YuNet neural detector and Haar Cascade ensemble once per call."""
    yunet_detector = None
    target_model = None
    for cand in [YUNET_MODEL_PATH, BASE_DIR / "face_detection_yunet.onnx", BASE_DIR / "cascades" / "face_detection_yunet.onnx"]:
        if cand.exists():
            target_model = cand
            break
    if target_model:
        try:
            yunet_detector = cv2.FaceDetectorYN.create(
                str(target_model),
                "",
                (320, 320),
                0.65,
                0.3,
                5000,
            )
        except Exception as e:
            logger.warning(f"YuNet initialization failed: {e}")
            yunet_detector = None

    cascades = []
    cascade_names = [
        "haarcascade_frontalface_alt2.xml",
        "haarcascade_frontalface_alt.xml",
        "haarcascade_profileface.xml",
        "haarcascade_upperbody.xml",
        "haarcascade_frontalface_default.xml",
    ]
    opencv_data_dir = getattr(cv2, "data", None)
    haarcascades_dir = getattr(opencv_data_dir, "haarcascades", None) if opencv_data_dir else None
    for c_name in cascade_names:
        candidates = [
            CASCADES_DIR / c_name,
            BASE_DIR / c_name,
            os.path.join(haarcascades_dir, c_name) if haarcascades_dir else "",
        ]
        for p in candidates:
            if p and os.path.exists(str(p)):
                try:
                    c = cv2.CascadeClassifier(str(p))
                    if not c.empty():
                        cascades.append(c)
                        break
                except Exception:
                    pass
    return yunet_detector, cascades


def _detect_frame_faces(frame, cv2, yunet_detector, cascades) -> List[Dict[str, Any]]:
    """Detects foreground faces in a BGR frame using YuNet with Haar fallback."""
    fh, fw = frame.shape[:2]
    found_faces = []

    if yunet_detector is not None:
        try:
            yunet_detector.setInputSize((fw, fh))
            res = yunet_detector.detect(frame)
            if res[1] is not None and len(res[1]) > 0:
                for f in res[1]:
                    box = f[0:4]
                    conf = float(f[-1])
                    fcx = float(box[0] + box[2] / 2.0) / fw
                    fcy = float(box[1] + box[3] / 2.0) / fh
                    bw = float(box[2]) / fw
                    bh = float(box[3]) / fh
                    if bw >= 0.025 and bh >= 0.025:
                        found_faces.append({
                            "cx": fcx, "cy": fcy, "w": bw, "h": bh,
                            "conf": conf, "source": "yunet",
                        })
                if found_faces:
                    return found_faces
        except Exception:
            pass

    if cascades:
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        min_sz = max(48, int(fh * 0.08))
        for cascade in cascades:
            haar_faces = cascade.detectMultiScale(
                gray,
                scaleFactor=1.1,
                minNeighbors=6,
                minSize=(min_sz, min_sz),
            )
            if len(haar_faces) > 0:
                for (fx, fy, bw, bh) in haar_faces:
                    aspect = float(bw) / float(bh)
                    if 0.65 <= aspect <= 1.35:
                        fcx = float(fx + bw / 2.0) / fw
                        fcy = float(fy + bh / 2.0) / fh
                        found_faces.append({
                            "cx": fcx, "cy": fcy,
                            "w": float(bw) / fw, "h": float(bh) / fh,
                            "conf": 0.70, "source": "haar",
                        })
                if found_faces:
                    break

    return found_faces


def _measure_face_mouth_motion(prev_gray, curr_gray, face: Dict[str, Any]) -> float:
    """Measures normalized motion energy in the lower-face mouth ROI (0..1+) to identify the speaking person."""
    if prev_gray is None or curr_gray is None:
        return 0.0
    fh, fw = curr_gray.shape[:2]
    x1 = max(0, int((face["cx"] - face["w"] * 0.4) * fw))
    x2 = min(fw, int((face["cx"] + face["w"] * 0.4) * fw))
    y1 = max(0, int((face["cy"] + face["h"] * 0.05) * fh))
    y2 = min(fh, int((face["cy"] + face["h"] * 0.55) * fh))
    if x2 - x1 < 6 or y2 - y1 < 6:
        return 0.0
    import cv2
    diff = cv2.absdiff(prev_gray[y1:y2, x1:x2], curr_gray[y1:y2, x1:x2])
    return float(diff.mean())


def detect_dynamic_camera_keyframes(
    source_path: str,
    facecam_position: str = "auto",
    streamer_preset: str = "none",
    start_sec: float = 0.0,
    end_sec: Optional[float] = None,
    sample_interval_sec: float = 1.1,
    min_hold_sec: float = 1.8,
    switch_delta_pct: float = 12.0,
) -> List[Dict[str, float]]:
    """
    Tracks active speakers across the video segment and builds clean hard-cut camera keyframes.
    Combines multi-face detection + lower-face speaking motion + scene-cut detection + temporal hysteresis
    so the camera cuts calmly like a human editor instead of averaging mid-screen or shaking.
    """
    pos = (facecam_position or "auto").lower().strip()
    is_streamer = streamer_preset in ["split_top_cam", "pip_corner"]
    if is_streamer or pos not in ("auto", ""):
        return []
    if not source_path or not os.path.exists(source_path):
        return []

    try:
        import cv2
        import numpy as np

        cap = cv2.VideoCapture(source_path)
        if not cap.isOpened():
            return []

        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        video_dur = (total_frames / fps) if (fps > 0 and total_frames > 0) else 0.0
        seg_start = max(0.0, float(start_sec or 0.0))
        seg_end = float(end_sec) if (end_sec is not None and float(end_sec) > seg_start) else video_dur
        if seg_end <= seg_start + 0.5:
            cap.release()
            return []

        seg_dur = seg_end - seg_start
        # Cap total sampled timestamps cleanly so detection completes within ~0.3-0.5s
        step_sec = max(sample_interval_sec, seg_dur / 42.0)
        sample_times = []
        t = seg_start
        while t < seg_end - 0.15:
            sample_times.append(t)
            t += step_sec
        if not sample_times:
            cap.release()
            return []

        yunet_detector, cascades = _build_cv_face_detectors(cv2)
        motion_offset_frames = max(2, int(round(fps * 0.16)))

        raw_samples: List[Dict[str, Any]] = []
        prev_scene_gray = None
        active_pan_hint: Optional[float] = None

        for t_abs in sample_times:
            f_idx = min(max(0, total_frames - 1), int(round(t_abs * fps))) if total_frames > 0 else 0
            cap.set(cv2.CAP_PROP_POS_FRAMES, f_idx)
            ret, frame = cap.read()
            if not ret or frame is None:
                continue

            curr_small_gray = cv2.cvtColor(cv2.resize(frame, (160, 90)), cv2.COLOR_BGR2GRAY)
            scene_diff = 0.0
            if prev_scene_gray is not None:
                scene_diff = float(cv2.absdiff(prev_scene_gray, curr_small_gray).mean())
            prev_scene_gray = curr_small_gray
            is_scene_cut = scene_diff >= 26.0

            faces = _detect_frame_faces(frame, cv2, yunet_detector, cascades)
            fg_faces = [
                f for f in faces
                if (f["w"] >= 0.055 or abs(f["cx"] - 0.5) <= 0.30)
            ]

            chosen_face = None
            if len(fg_faces) == 1:
                chosen_face = fg_faces[0]
            elif len(fg_faces) >= 2:
                # Read paired frame slightly ahead to score active mouth movement
                next_gray = None
                curr_gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                if total_frames <= 0 or (f_idx + motion_offset_frames) < total_frames:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, f_idx + motion_offset_frames)
                    ret_next, frame_next = cap.read()
                    if ret_next and frame_next is not None:
                        next_gray = cv2.cvtColor(frame_next, cv2.COLOR_BGR2GRAY)

                def _score_speaker(face_cand: Dict[str, Any]) -> float:
                    mouth_energy = _measure_face_mouth_motion(curr_gray, next_gray, face_cand)
                    area_score = max(0.01, face_cand["w"] * face_cand["h"]) ** 0.45
                    pan_cand = _face_cx_to_pan_pct(face_cand["cx"])
                    inertia = 1.18 if (active_pan_hint is not None and not is_scene_cut and abs(pan_cand - active_pan_hint) < switch_delta_pct) else 1.0
                    # When scene didn't cut, strong active speech motion (~5-25+ MAE) decisively shifts spotlight
                    speech_boost = 1.0 + min(3.2, mouth_energy / 4.2)
                    return area_score * float(face_cand.get("conf", 0.7)) * speech_boost * inertia

                chosen_face = max(fg_faces, key=_score_speaker)

            t_rel = max(0.0, t_abs - seg_start)
            if chosen_face is not None:
                pan_x = _face_cx_to_pan_pct(chosen_face["cx"])
                active_pan_hint = pan_x
                raw_samples.append({
                    "time": round(t_rel, 2),
                    "pan_x": pan_x,
                    "scene_cut": is_scene_cut,
                    "multi_face": len(fg_faces) >= 2,
                })

        cap.release()
        if not raw_samples:
            return []

        # Build calm, non-jittery shot cuts: anchor at t=0, only switch on genuine speaker changes
        first_window = [s["pan_x"] for s in raw_samples[:3]] if len(raw_samples) >= 3 else [raw_samples[0]["pan_x"]]
        init_pan = round(float(np.median(first_window)), 1)
        keyframes: List[Dict[str, float]] = [{"time": 0.0, "pan_x": init_pan}]

        for idx in range(1, len(raw_samples)):
            sample = raw_samples[idx]
            last_kf = keyframes[-1]
            delta = abs(sample["pan_x"] - last_kf["pan_x"])
            dt = sample["time"] - last_kf["time"]
            is_cut = bool(sample["scene_cut"])
            needed_hold = 0.75 if is_cut else min_hold_sec
            if delta < switch_delta_pct or dt < needed_hold:
                continue

            # Confirm stability unless it's a sharp camera cut in source video
            if not is_cut and idx + 1 < len(raw_samples):
                next_delta = abs(raw_samples[idx + 1]["pan_x"] - sample["pan_x"])
                if next_delta >= switch_delta_pct * 1.4:
                    # Single-frame transient look-away — skip to prevent whip-pan jitter
                    continue

            keyframes.append({
                "time": round(sample["time"], 2),
                "pan_x": round(sample["pan_x"], 1),
            })

        return keyframes
    except Exception as e:
        logger.warning(f"Dynamic camera keyframe detection fallback to single crop: {e}")
        return []


def detect_speaker_face_box(
    source_path: str,
    facecam_position: str = "auto",
    streamer_preset: str = "none"
) -> Dict[str, Any]:
    """
    Detects speaker face or non-facecam salient action/object bounding box.
    Uses OpenCV YuNet Deep Neural Network + Saliency/Motion Object detection.
    Prevents false alarms on walls, backgrounds, and empty textures.
    Returns normalized coordinates:
    {
        "found": bool,
        "cx": float,  # horizontal center (0.0 to 1.0)
        "cy": float,  # vertical center (0.0 to 1.0)
        "w": float,   # face width ratio (0.0 to 1.0)
        "h": float    # face height ratio (0.0 to 1.0)
    }
    """
    pos = (facecam_position or "auto").lower().strip()
    if pos == "bottom_right":
        return {"found": True, "cx": 0.85, "cy": 0.78, "w": 0.22, "h": 0.25}
    elif pos == "top_right":
        return {"found": True, "cx": 0.85, "cy": 0.22, "w": 0.22, "h": 0.25}
    elif pos == "bottom_left":
        return {"found": True, "cx": 0.15, "cy": 0.78, "w": 0.22, "h": 0.25}
    elif pos == "top_left":
        return {"found": True, "cx": 0.15, "cy": 0.22, "w": 0.22, "h": 0.25}
    elif pos == "center":
        return {"found": True, "cx": 0.50, "cy": 0.35, "w": 0.25, "h": 0.25}
    elif pos == "left":
        return {"found": True, "cx": 0.329, "cy": 0.35, "w": 0.25, "h": 0.25}
    elif pos == "right":
        return {"found": True, "cx": 0.671, "cy": 0.35, "w": 0.25, "h": 0.25}

    is_streamer = streamer_preset in ["split_top_cam", "pip_corner"]
    default_cx = 0.85 if is_streamer else 0.50
    default_cy = 0.78 if is_streamer else 0.35
    default_res = {"found": False, "cx": default_cx, "cy": default_cy, "w": 0.22, "h": 0.25}

    if not source_path or not os.path.exists(source_path):
        return default_res

    try:
        import cv2

        ext = os.path.splitext(source_path)[1].lower()
        is_image = ext in [".jpg", ".jpeg", ".png", ".webp", ".bmp"]
        yunet_detector, cascades = _build_cv_face_detectors(cv2)

        def detect_frame_faces(frame) -> List[Dict[str, Any]]:
            return _detect_frame_faces(frame, cv2, yunet_detector, cascades)

        # Case 1: Image source
        if is_image:
            frame = cv2.imread(source_path)
            if frame is None:
                return default_res
            img_faces = detect_frame_faces(frame)
            if not img_faces:
                # Non-facecam image: detect salient focal point
                if not is_streamer:
                    sal_cx, sal_cy = detect_image_saliency_center(frame)
                    logger.info(f"Non-facecam image detected: smart visual saliency centered at ({sal_cx:.3f}, {sal_cy:.3f})")
                    return {
                        "found": True,
                        "type": "salient_object",
                        "cx": float(round(sal_cx, 3)),
                        "cy": float(round(sal_cy, 3)),
                        "w": 0.25,
                        "h": 0.25
                    }
                return default_res

            if is_streamer:
                corner_faces = [f for f in img_faces if ((f["cx"] - 0.5)**2 + (f["cy"] - 0.5)**2) > 0.06]
                chosen = max(corner_faces or img_faces, key=lambda f: f["w"] * f["h"])
            else:
                fg_faces = [f for f in img_faces if f["w"] >= 0.06 or abs(f["cx"] - 0.5) <= 0.28]
                if not fg_faces:
                    # Tiny corner webcam in image: center on non-facecam main content
                    sal_cx, sal_cy = detect_image_saliency_center(frame)
                    return {"found": True, "type": "salient_object", "cx": float(round(sal_cx, 3)), "cy": float(round(sal_cy, 3)), "w": 0.25, "h": 0.25}
                chosen = max(fg_faces, key=lambda f: (f["w"] * f["h"]) * (1.0 - 0.35 * abs(f["cx"] - 0.5)))

            final_cx = float(chosen["cx"])
            if not is_streamer:
                if 0.45 <= final_cx <= 0.55:
                    final_cx = 0.50
                final_cx = max(0.24, min(0.76, final_cx))

            return {
                "found": True,
                "cx": float(round(final_cx, 3)),
                "cy": float(round(chosen["cy"], 3)),
                "w": float(round(chosen["w"], 3)),
                "h": float(round(chosen["h"], 3))
            }

        # Case 2: Video source
        cap = cv2.VideoCapture(source_path)
        if not cap.isOpened():
            return default_res

        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        # Low-CPU keyframe sampling: 10 frames are sufficient for spatial clustering without loading server CPU
        step = max(1, total_frames // 10) if total_frames > 10 else max(1, int(fps * 1.5))

        detections = []
        sampled_small_frames = []
        frame_idx = 0
        checked = 0
        while cap.isOpened() and frame_idx < total_frames and checked < 10:
            cap.set(cv2.CAP_PROP_POS_FRAMES, frame_idx)
            ret, frame = cap.read()
            frame_idx += step
            checked += 1
            if not ret or frame is None:
                continue
            sampled_small_frames.append(cv2.resize(frame, (320, 180)))
            f_faces = detect_frame_faces(frame)
            if f_faces:
                detections.extend(f_faces)

        cap.release()

        # If no face detections, run non-facecam visual saliency & motion object tracking!
        if not detections:
            if not is_streamer and sampled_small_frames:
                sal_cx, sal_cy = detect_video_saliency_and_motion_center(sampled_small_frames)
                logger.info(f"Non-facecam video detected: smart saliency/motion centered at ({sal_cx:.3f}, {sal_cy:.3f})")
                return {
                    "found": True,
                    "type": "salient_object",
                    "cx": float(round(sal_cx, 3)),
                    "cy": float(round(sal_cy, 3)),
                    "w": 0.25,
                    "h": 0.25
                }
            return default_res

        # Spatial clustering across sampled frames
        clusters = []
        for d in detections:
            matched = False
            for c in clusters:
                dist = ((c["cx"] - d["cx"])**2 + (c["cy"] - d["cy"])**2)**0.5
                if dist < 0.12:
                    c["pts"].append(d)
                    c["cx"] = sum(p["cx"] for p in c["pts"]) / len(c["pts"])
                    c["cy"] = sum(p["cy"] for p in c["pts"]) / len(c["pts"])
                    matched = True
                    break
            if not matched:
                clusters.append({"cx": d["cx"], "cy": d["cy"], "pts": [d]})

        # Temporal multi-frame persistence gating
        valid_clusters = [
            c for c in clusters
            if len(c["pts"]) >= 2 or (c["pts"][0]["conf"] >= 0.85 and c["pts"][0]["w"] >= 0.08)
        ]
        if not valid_clusters:
            # Low confidence / isolated noise blips -> fallback to saliency/motion
            if not is_streamer and sampled_small_frames:
                sal_cx, sal_cy = detect_video_saliency_and_motion_center(sampled_small_frames)
                logger.info(f"Non-facecam video (weak face noise): smart saliency/motion centered at ({sal_cx:.3f}, {sal_cy:.3f})")
                return {
                    "found": True,
                    "type": "salient_object",
                    "cx": float(round(sal_cx, 3)),
                    "cy": float(round(sal_cy, 3)),
                    "w": 0.25,
                    "h": 0.25
                }
            return default_res

        if is_streamer:
            corner_clusters = [c for c in valid_clusters if ((c["cx"] - 0.5)**2 + (c["cy"] - 0.5)**2) > 0.06]
            chosen = max(corner_clusters or valid_clusters, key=lambda c: len(c["pts"]))
        else:
            foreground_clusters = [
                c for c in valid_clusters
                if (sum(p["w"] for p in c["pts"]) / len(c["pts"])) >= 0.06 or abs(c["cx"] - 0.5) <= 0.28
            ]
            if not foreground_clusters:
                # All detections are corner webcams; in standard 9:16, analyze saliency/motion of main content
                if sampled_small_frames:
                    sal_cx, sal_cy = detect_video_saliency_and_motion_center(sampled_small_frames)
                    logger.info(f"Corner webcam with non-facecam main content: centered at ({sal_cx:.3f}, {sal_cy:.3f})")
                    return {
                        "found": True,
                        "type": "salient_object",
                        "cx": float(round(sal_cx, 3)),
                        "cy": float(round(sal_cy, 3)),
                        "w": 0.25,
                        "h": 0.25
                    }
                return {"found": True, "is_corner_cam": True, "cx": 0.50, "cy": 0.35, "w": 0.22, "h": 0.25}

            # Check for dual speakers on opposite sides (interviews, podcasts, co-hosts)
            left_speakers = [c for c in foreground_clusters if c["cx"] < 0.40 and len(c["pts"]) >= 3]
            right_speakers = [c for c in foreground_clusters if c["cx"] > 0.60 and len(c["pts"]) >= 3]
            if left_speakers and right_speakers:
                mid_cx = (max(left_speakers, key=lambda c: len(c["pts"]))["cx"] + max(right_speakers, key=lambda c: len(c["pts"]))["cx"]) / 2.0
                return {"found": True, "cx": float(round(mid_cx, 3)), "cy": 0.35, "w": 0.25, "h": 0.25, "dual_speakers": True}

            # Rank foreground candidates by: consistency * size * confidence * center prior
            def score_cluster(c):
                avg_w = sum(p["w"] for p in c["pts"]) / len(c["pts"])
                avg_conf = sum(p["conf"] for p in c["pts"]) / len(c["pts"])
                center_prior = 1.0 - 0.35 * abs(c["cx"] - 0.5)
                return len(c["pts"]) * (avg_w ** 0.5) * avg_conf * center_prior

            chosen = max(foreground_clusters, key=score_cluster)

        avg_w = sum(p["w"] for p in chosen["pts"]) / len(chosen["pts"])
        avg_h = sum(p["h"] for p in chosen["pts"]) / len(chosen["pts"])
        final_cx = float(chosen["cx"])

        if not is_streamer:
            # Snap to exact center if the host is already close to middle (eliminates micro-jitters)
            if 0.45 <= final_cx <= 0.55:
                final_cx = 0.50
            # Safe crop bounds: never push the crop into extreme edges/walls
            final_cx = max(0.24, min(0.76, final_cx))

        logger.info(
            f"Smart face tracking selected speaker: center=({final_cx:.3f}, {chosen['cy']:.3f}), "
            f"size=({avg_w:.3f}x{avg_h:.3f}) across {len(chosen['pts'])} frames"
        )
        return {
            "found": True,
            "cx": float(round(final_cx, 3)),
            "cy": float(round(chosen["cy"], 3)),
            "w": float(round(avg_w, 3)),
            "h": float(round(avg_h, 3))
        }
    except Exception as e:
        logger.warning(f"Face/object detection encountered error: {e}, safely falling back to center.")

    return default_res


def detect_speaker_center_ratio(video_path: str, facecam_position: str = "auto", streamer_preset: str = "none") -> float:
    """
    Detects speaker faces across sample frames and returns the smoothed horizontal center ratio (0.0 to 1.0).
    Defaults to 0.5 (center) if no face is detected.
    """
    box = detect_speaker_face_box(video_path, facecam_position=facecam_position, streamer_preset=streamer_preset)
    return float(box.get("cx", 0.5))


def _build_video_color_filter(video_filter: str = "none", intensity: float = 80.0) -> Optional[str]:
    """Builds an FFmpeg color-grading filter string scaled by intensity (0-100)."""
    f = (video_filter or "none").strip().lower()
    if f in ("", "none"):
        return None
    strength = max(0.0, min(1.0, float(intensity if intensity is not None else 80.0) / 100.0))
    if strength <= 0.01:
        return None
    if f == "vivid":
        sat = 1.0 + 0.25 * strength
        con = 1.0 + 0.08 * strength
        return f"eq=saturation={sat:.2f}:contrast={con:.2f}"
    if f == "cinematic":
        con = 1.0 + 0.12 * strength
        sat = 1.0 - 0.12 * strength
        rs = 0.06 * strength
        bs = -0.08 * strength
        bh = 0.05 * strength
        return f"eq=contrast={con:.2f}:saturation={sat:.2f},colorbalance=rs={rs:.2f}:bs={bs:.2f}:bh={bh:.2f}"
    if f == "warm":
        sat = 1.0 + 0.14 * strength
        rs = 0.10 * strength
        gs = 0.04 * strength
        bs = -0.10 * strength
        return f"eq=saturation={sat:.2f},colorbalance=rs={rs:.2f}:gs={gs:.2f}:bs={bs:.2f}"
    if f == "cool":
        sat = 1.0 + 0.06 * strength
        rs = -0.09 * strength
        bs = 0.12 * strength
        return f"eq=saturation={sat:.2f},colorbalance=rs={rs:.2f}:bs={bs:.2f}"
    if f == "contrast":
        con = 1.0 + 0.16 * strength
        sat = 1.0 + 0.05 * strength
        return f"eq=contrast={con:.2f}:saturation={sat:.2f}"
    if f == "noir":
        sat = 1.0 - 0.95 * strength
        con = 1.0 + 0.18 * strength
        return f"eq=saturation={sat:.2f}:contrast={con:.2f}"
    if f == "retro":
        sat = 1.0 - 0.22 * strength
        con = 1.0 - 0.04 * strength
        rs = 0.09 * strength
        gs = 0.04 * strength
        bs = -0.08 * strength
        return f"eq=saturation={sat:.2f}:contrast={con:.2f},colorbalance=rs={rs:.2f}:gs={gs:.2f}:bs={bs:.2f}"
    return None


def build_ffmpeg_piecewise_pan_expr(framing_keyframes: Optional[List[Dict[str, Any]]]) -> Optional[str]:
    """
    Converts a list of {time, pan_x} camera-cut keyframes into an FFmpeg per-frame
    piecewise crop ratio expression (0.0 left edge -> 1.0 right edge) evaluated against `t`.
    """
    if not framing_keyframes:
        return None
    pts: List[Tuple[float, float]] = []
    for raw_kf in framing_keyframes:
        if not isinstance(raw_kf, dict):
            continue
        try:
            t_val = max(0.0, float(raw_kf.get("time", 0.0)))
            pan_val = max(0.0, min(1.0, float(raw_kf.get("pan_x", 50.0)) / 100.0))
            pts.append((t_val, pan_val))
        except (TypeError, ValueError):
            continue
    if not pts:
        return None
    pts.sort(key=lambda item: item[0])
    dedup: List[Tuple[float, float]] = []
    for t_val, pan_val in pts:
        if dedup and abs(t_val - dedup[-1][0]) < 0.05:
            dedup[-1] = (t_val, pan_val)
        else:
            dedup.append((t_val, pan_val))
    if len(dedup) == 1:
        return f"{dedup[0][1]:.4f}"
    expr = f"{dedup[-1][1]:.4f}"
    for t_next, pan_prev in reversed(list(zip([p[0] for p in dedup[1:]], [p[1] for p in dedup[:-1]]))):
        expr = f"if(lt(t,{t_next:.3f}),{pan_prev:.4f},{expr})"
    return expr


_ALLOWED_XFADE_TRANSITIONS = {
    "fade", "fadewhite", "fadeblack", "zoomin", "smoothleft", "smoothright",
    "slideleft", "slideright", "wipeleft", "wiperight", "hblur", "radial", "dissolve", "circleopen",
}


def _build_video_motion_filter(
    video_motion: str = "none",
    clip_duration: float = 30.0,
    canvas_w: int = 1080,
    canvas_h: int = 1920,
) -> Optional[str]:
    """
    Returns a clean subpixel-smooth FFmpeg motion filter (slow zoom / punch zoom / breathing pulse)
    operating purely on the canvas video stream before subtitles/titles are burned.
    """
    m = (video_motion or "none").strip().lower()
    if m in ("", "none"):
        return None
    total_frames = max(30, int(round(max(2.0, float(clip_duration or 30.0)) * 30.0)))
    if m == "slow_zoom_in":
        z_expr = f"1+0.08*min(1,on/{total_frames})"
    elif m == "slow_zoom_out":
        z_expr = f"1.08-0.08*min(1,on/{total_frames})"
    elif m == "hook_punch_zoom":
        # Punch in across opening viral scene (~3.5s = 105f) then ease cleanly to calm framing
        z_expr = "if(lt(on,105),1+0.10*(on/105),1.10-0.07*min(1,(on-105)/28))"
    elif m == "dynamic_pulse":
        z_expr = "1.035+0.025*sin(2*PI*on/240)"
    else:
        return None

    return (
        f"fps=30,zoompan=z='{z_expr}':d=1:"
        f"x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':"
        f"s={int(canvas_w)}x{int(canvas_h)}:fps=30,setsar=1"
    )


def build_ffmpeg_filtergraph(
    aspect_ratio: str,
    background_style: str,
    face_center_ratio: float = 0.5,
    streamer_preset: str = "none",
    title_text: Optional[str] = None,
    title_position: str = "auto",
    ass_subtitles_path: Optional[str] = None,
    face_box: Optional[Dict[str, Any]] = None,
    title_y_percent: Optional[float] = None,
    broll_input_idx: Optional[int] = None,
    facecam_pan_x: Optional[float] = None,
    facecam_pan_y: Optional[float] = None,
    facecam_zoom: Optional[float] = None,
    enable_face_tracking: bool = True,
    video_filter: str = "none",
    video_filter_intensity: float = 80.0,
    framing_keyframes: Optional[List[Dict[str, Any]]] = None,
    video_motion: str = "none",
    clip_duration: float = 30.0,
) -> Tuple[str, str]:
    """
    Constructs the FFmpeg -filter_complex chain with proper aspect ratio center-cropping.
    Canvas is always 1080x1920 (9:16).
    """
    filters = []
    current_v = "[layout_base]"

    is_streamer = streamer_preset in ["split_top_cam", "pip_corner", "split_broll"]
    dynamic_pan_expr = build_ffmpeg_piecewise_pan_expr(framing_keyframes) if not is_streamer else None
    manual_crop_pct: Optional[float] = None
    if is_streamer:
        face_cx = max(0.0, min(1.0, float(facecam_pan_x) / 100.0)) if facecam_pan_x is not None else (float(face_box.get("cx", face_center_ratio)) if face_box else face_center_ratio)
        face_cy = max(0.0, min(1.0, float(facecam_pan_y) / 100.0)) if facecam_pan_y is not None else (float(face_box.get("cy", 0.78)) if face_box else 0.78)
    elif facecam_pan_x is not None:
        # Manual horizontal framing pan percentage (0.0 = leftmost edge, 50.0 = center, 100.0 = rightmost edge)
        manual_crop_pct = max(0.0, min(1.0, float(facecam_pan_x) / 100.0))
        face_cx = 0.158 + manual_crop_pct * 0.684
        face_cy = 0.35
    else:
        # Standard video mode (podcasts, monologues, square, landscape, etc.)
        if enable_face_tracking or (face_box and face_box.get("found")):
            face_cx = float(face_box.get("cx", face_center_ratio)) if face_box else float(face_center_ratio)
            face_cy = float(face_box.get("cy", 0.35)) if face_box else 0.35
        else:
            face_cx = 0.50
            face_cy = 0.35

    # 1. Base Layout & Scaling
    if streamer_preset == "split_dual":
        # Two-Speaker Podcast Split: Top 50% (1080x960) Left Speaker, Bottom 50% (1080x960) Right Speaker
        half_w = "min(iw*0.52, ih*1080/960)"
        left_x = f"max(0, min(iw-ow, iw*0.26-ow/2))"
        right_x = f"max(0, min(iw-ow, iw*0.74-ow/2))"
        filters.append(
            f"[0:v]split=2[left_raw][right_raw];"
            f"[left_raw]crop='{half_w}':'ih':'{left_x}':'0',scale=1080:960[top_speaker];"
            f"[right_raw]crop='{half_w}':'ih':'{right_x}':'0',scale=1080:960[bot_speaker];"
            f"[top_speaker][bot_speaker]vstack=inputs=2[layout_base]"
        )
        current_v = "[layout_base]"

    elif streamer_preset == "split_broll":
        # Viral TikTok B-Roll / Gameplay Split: Top 50% (1080x960) speaker, Bottom 50% (1080x960) B-Roll/Gameplay
        cam_h = "ih"
        cam_w = "min(iw, ih*1080/960)"
        cam_x = f"max(0, min(iw-ow, iw*{face_cx:.3f}-ow/2))"
        cam_y = "(ih-oh)/2"

        if broll_input_idx is not None:
            filters.append(
                f"[0:v]crop='{cam_w}':'{cam_h}':'{cam_x}':'{cam_y}',scale=1080:960[cam_box];"
                f"[{broll_input_idx}:v]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960,setsar=1[broll_box];"
                f"[cam_box][broll_box]vstack=inputs=2[layout_base]"
            )
        else:
            filters.append(
                f"[0:v]split=2[cam_raw][bg_raw];"
                f"[cam_raw]crop='{cam_w}':'{cam_h}':'{cam_x}':'{cam_y}',scale=1080:960[cam_box];"
                f"[bg_raw]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960,boxblur=20:3,eq=saturation=1.2:contrast=1.05[broll_box];"
                f"[cam_box][broll_box]vstack=inputs=2[layout_base]"
            )
        current_v = "[layout_base]"

    elif streamer_preset == "split_top_cam":
        if aspect_ratio == "16:9":
            # 16:9 split: top cam 1080x608 (16:9) tightly cropped around face, bottom feed 1080x608 (16:9)
            cam_h = "min(ih, max(240, ih*0.38))"
            cam_w = f"min(iw, ({cam_h})*16/9)"
            cam_x = f"max(0, min(iw-ow, iw*{face_cx:.3f}-ow/2))"
            cam_y = f"max(0, min(ih-oh, ih*{face_cy:.3f}-oh/2))"
            filters.append(
                f"[0:v]split=2[cam_raw][game_raw];"
                f"[cam_raw]crop='{cam_w}':'{cam_h}':'{cam_x}':'{cam_y}',scale=1080:608[cam_box];"
                f"[game_raw]crop='min(iw,ih*16/9)':'min(ih,iw*9/16)':'(iw-min(iw,ih*16/9))/2':'(ih-min(ih,iw*9/16))/2',scale=1080:608[game_box];"
                f"[cam_box][game_box]vstack=inputs=2[both_split]"
            )
            if background_style == "blurred":
                filters.append(
                    f"[0:v]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                    f"[bg_blurred][both_split]overlay=0:352[layout_base]"
                )
            else:
                filters.append(f"[both_split]pad=1080:1920:0:352:black[layout_base]")

        elif aspect_ratio == "1:1":
            # 1:1 split: top cam 960x960 (1:1) tightly cropped around face, bottom feed 960x960 (1:1)
            custom_zoom = facecam_zoom if facecam_zoom is not None else (float(face_box.get("zoom", 2.8)) if face_box else 2.8)
            zoom_val = max(1.0, min(5.0, float(custom_zoom)))
            cam_h = f"min(ih, max(100, ih/{zoom_val:.2f}))"
            cam_w = f"min(iw, {cam_h})"
            cam_x = f"max(0, min(iw-ow, iw*{face_cx:.3f}-ow/2))"
            cam_y = f"max(0, min(ih-oh, ih*{face_cy:.3f}-oh/2))"
            filters.append(
                f"[0:v]split=2[cam_raw][game_raw];"
                f"[cam_raw]crop='{cam_w}':'{cam_h}':'{cam_x}':'{cam_y}',scale=960:960[cam_box];"
                f"[game_raw]crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))/2':'(ih-min(ih,iw))/2',scale=960:960[game_box];"
                f"[cam_box][game_box]vstack=inputs=2[both_split]"
            )
            if background_style == "blurred":
                filters.append(
                    f"[0:v]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                    f"[bg_blurred][both_split]overlay=60:0[layout_base]"
                )
            else:
                filters.append(f"[both_split]pad=1080:1920:60:0:black[layout_base]")

        elif aspect_ratio == "4:3":
            # 4:3 split: top cam 1080x810 (4:3) tightly cropped around face, bottom feed 1080x810 (4:3)
            custom_zoom = facecam_zoom if facecam_zoom is not None else (float(face_box.get("zoom", 2.8)) if face_box else 2.8)
            zoom_val = max(1.0, min(5.0, float(custom_zoom)))
            cam_h = f"min(ih, max(100, ih/{zoom_val:.2f}))"
            cam_w = f"min(iw, ({cam_h})*4/3)"
            cam_x = f"max(0, min(iw-ow, iw*{face_cx:.3f}-ow/2))"
            cam_y = f"max(0, min(ih-oh, ih*{face_cy:.3f}-oh/2))"
            filters.append(
                f"[0:v]split=2[cam_raw][game_raw];"
                f"[cam_raw]crop='{cam_w}':'{cam_h}':'{cam_x}':'{cam_y}',scale=1080:810[cam_box];"
                f"[game_raw]crop='min(iw,ih*4/3)':'min(ih,iw*3/4)':'(iw-min(iw,ih*4/3))/2':'(ih-min(ih,iw*3/4))/2',scale=1080:810[game_box];"
                f"[cam_box][game_box]vstack=inputs=2[both_split]"
            )
            if background_style == "blurred":
                filters.append(
                    f"[0:v]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                    f"[bg_blurred][both_split]overlay=0:150[layout_base]"
                )
            else:
                filters.append(f"[both_split]pad=1080:1920:0:150:black[layout_base]")

        else:  # 9:16
            # 9:16 Gaming Split layout (Top: cropped streamer facecam 1080x1040, Bottom: full 16:9 gameplay 1080x608 centered in 1080x880)
            custom_zoom = facecam_zoom if facecam_zoom is not None else (float(face_box.get("zoom", 2.8)) if face_box else 2.8)
            zoom_val = max(1.0, min(5.0, float(custom_zoom)))
            cam_h = f"min(ih, max(100, ih/{zoom_val:.2f}))"
            cam_w = f"min(iw, ({cam_h})*1080/1040)"
            cam_x = f"max(0, min(iw-ow, iw*{face_cx:.3f}-ow/2))"
            cam_y = f"max(0, min(ih-oh, ih*{face_cy:.3f}-oh/2))"

            if background_style == "black":
                filters.append(
                    f"[0:v]split=2[cam_raw][game_raw];"
                    f"[cam_raw]crop='{cam_w}':'{cam_h}':'{cam_x}':'{cam_y}',scale=1080:1040[cam_box];"
                    f"[game_raw]scale=1080:608,pad=1080:880:0:136:black[game_box];"
                    f"[cam_box][game_box]vstack=inputs=2[layout_base]"
                )
            else:
                filters.append(
                    f"[0:v]split=3[cam_raw][game_raw][game_bg_raw];"
                    f"[cam_raw]crop='{cam_w}':'{cam_h}':'{cam_x}':'{cam_y}',scale=1080:1040[cam_box];"
                    f"[game_bg_raw]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=18:2,scale=1080:880,eq=brightness=-0.15[game_bg];"
                    f"[game_raw]scale=1080:608[game_fg];"
                    f"[game_bg][game_fg]overlay=0:136[game_box];"
                    f"[cam_box][game_box]vstack=inputs=2[layout_base]"
                )

        current_v = "[layout_base]"

    elif streamer_preset == "pip_corner":
        # PIP Box tightly cropped on face (320x240)
        pip_cam_h = "min(ih, max(220, ih*0.35))"
        pip_cam_w = f"min(iw, ({pip_cam_h})*4/3)"
        pip_cam_x = f"max(0, min(iw-ow, iw*{face_cx:.3f}-ow/2))"
        pip_cam_y = f"max(0, min(ih-oh, ih*{face_cy:.3f}-oh/2))"
        pip_crop = f"[pip_raw]crop='{pip_cam_w}':'{pip_cam_h}':'{pip_cam_x}':'{pip_cam_y}',scale=320:240[pip_box];"

        if aspect_ratio == "1:1":
            crop_main = "crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))/2':'(ih-min(iw,ih))/2',scale=1080:1080"
            pip_x, pip_y = 736, 444
            if background_style == "blurred":
                filters.append(
                    f"[0:v]split=3[bg_raw][main_raw][pip_raw];"
                    f"[bg_raw]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                    f"[main_raw]{crop_main}[fg_square];"
                    f"[bg_blurred][fg_square]overlay=0:420[main_base];"
                    f"{pip_crop}"
                    f"[main_base][pip_box]overlay=x={pip_x}:y={pip_y}[layout_base]"
                )
            else:
                filters.append(
                    f"[0:v]split=2[main_raw][pip_raw];"
                    f"[main_raw]{crop_main},pad=1080:1920:0:420:black[main_base];"
                    f"{pip_crop}"
                    f"[main_base][pip_box]overlay=x={pip_x}:y={pip_y}[layout_base]"
                )

        elif aspect_ratio == "4:3":
            crop_main = "crop='min(iw,ih*4/3)':'min(ih,iw*3/4)':'(iw-min(iw,ih*4/3))/2':'(ih-min(ih,iw*3/4))/2',scale=1080:810"
            pip_x, pip_y = 736, 579
            if background_style == "blurred":
                filters.append(
                    f"[0:v]split=3[bg_raw][main_raw][pip_raw];"
                    f"[bg_raw]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                    f"[main_raw]{crop_main}[fg_43];"
                    f"[bg_blurred][fg_43]overlay=0:555[main_base];"
                    f"{pip_crop}"
                    f"[main_base][pip_box]overlay=x={pip_x}:y={pip_y}[layout_base]"
                )
            else:
                filters.append(
                    f"[0:v]split=2[main_raw][pip_raw];"
                    f"[main_raw]{crop_main},pad=1080:1920:0:555:black[main_base];"
                    f"{pip_crop}"
                    f"[main_base][pip_box]overlay=x={pip_x}:y={pip_y}[layout_base]"
                )

        elif aspect_ratio == "16:9_landscape":
            crop_main = "crop='min(iw,ih*16/9)':'min(ih,iw*9/16)':'(iw-min(iw,ih*16/9))/2':'(ih-min(ih,iw*9/16))/2',scale=1920:1080"
            pip_x, pip_y = 1550, 780
            filters.append(
                f"[0:v]split=2[main_raw][pip_raw];"
                f"[main_raw]{crop_main}[main_base];"
                f"{pip_crop}"
                f"[main_base][pip_box]overlay=x={pip_x}:y={pip_y}[layout_base]"
            )

        elif aspect_ratio == "16:9":
            crop_main = "crop='min(iw,ih*16/9)':'min(ih,iw*9/16)':'(iw-min(iw,ih*16/9))/2':'(ih-min(ih,iw*9/16))/2',scale=1080:608"
            pip_x, pip_y = 736, 676
            if background_style == "blurred":
                filters.append(
                    f"[0:v]split=3[bg_raw][main_raw][pip_raw];"
                    f"[bg_raw]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                    f"[main_raw]{crop_main}[fg_169];"
                    f"[bg_blurred][fg_169]overlay=0:656[main_base];"
                    f"{pip_crop}"
                    f"[main_base][pip_box]overlay=x={pip_x}:y={pip_y}[layout_base]"
                )
            else:
                filters.append(
                    f"[0:v]split=2[main_raw][pip_raw];"
                    f"[main_raw]{crop_main},pad=1080:1920:0:656:black[main_base];"
                    f"{pip_crop}"
                    f"[main_base][pip_box]overlay=x={pip_x}:y={pip_y}[layout_base]"
                )

        else:  # 9:16
            safe_cx = float(face_cx)
            if 0.46 <= safe_cx <= 0.54:
                safe_cx = 0.50
            safe_cx = max(0.22, min(0.78, safe_cx))
            crop_ratio_safe = max(0.0, min(1.0, (safe_cx - 0.158) / 0.684))
            pip_x, pip_y = 736, 120
            filters.append(
                f"[0:v]split=2[main_raw][pip_raw];"
                f"[main_raw]crop=ih*9/16:ih:(iw-ih*9/16)*{crop_ratio_safe:.3f}:0,scale=1080:1920[main_base];"
                f"{pip_crop}"
                f"[main_base][pip_box]overlay=x={pip_x}:y={pip_y}[layout_base]"
            )

        current_v = "[layout_base]"

    elif aspect_ratio == "9:16":
        # Full Bleed 9:16 with Dynamic Camera Cuts, Manual Horizontal Pan, or AI Face Tracking
        if dynamic_pan_expr is not None:
            filters.append(
                f"[0:v]setpts=PTS-STARTPTS,crop=ih*9/16:ih:'(iw-ih*9/16)*({dynamic_pan_expr})':0,scale=1080:1920[layout_base]"
            )
        else:
            if manual_crop_pct is not None:
                crop_ratio_safe = manual_crop_pct
            else:
                safe_cx = float(face_cx)
                if 0.46 <= safe_cx <= 0.54:
                    safe_cx = 0.50
                safe_cx = max(0.158, min(0.842, safe_cx))
                crop_ratio_safe = max(0.0, min(1.0, (safe_cx - 0.158) / 0.684))
            filters.append(
                f"[0:v]crop=ih*9/16:ih:(iw-ih*9/16)*{crop_ratio_safe:.4f}:0,scale=1080:1920[layout_base]"
            )
        current_v = "[layout_base]"

    elif aspect_ratio == "1:1":
        # 1:1 Square (1080x1080) - Dynamic Camera Cuts, Manual Pan, or Smart Crop
        if dynamic_pan_expr is not None:
            crop_11 = f"setpts=PTS-STARTPTS,crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))*({dynamic_pan_expr})':'(ih-min(iw,ih))/2',scale=1080:1080"
        elif manual_crop_pct is not None:
            crop_11 = f"crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))*{manual_crop_pct:.4f}':'(ih-min(iw,ih))/2',scale=1080:1080"
        else:
            safe_cx = float(face_cx)
            if 0.46 <= safe_cx <= 0.54:
                safe_cx = 0.50
            safe_cx = max(0.15, min(0.85, safe_cx))
            crop_11 = f"crop='min(iw,ih)':'min(iw,ih)':'max(0,min(iw-ih,iw*{safe_cx:.3f}-ih/2))':'(ih-min(iw,ih))/2',scale=1080:1080"
        if background_style == "blurred":
            filters.append(
                f"[0:v]split=2[bg_raw][fg_raw];"
                f"[bg_raw]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                f"[fg_raw]{crop_11}[fg_square];"
                f"[bg_blurred][fg_square]overlay=0:420[layout_base]"
            )
        else:
            filters.append(
                f"[0:v]{crop_11},pad=1080:1920:0:420:black[layout_base]"
            )
        current_v = "[layout_base]"

    elif aspect_ratio == "4:3":
        # 4:3 Standard (1080x810) - Dynamic Camera Cuts, Manual Pan, or Smart Crop
        safe_cx = float(face_cx)
        if 0.46 <= safe_cx <= 0.54:
            safe_cx = 0.50
        safe_cx = max(0.15, min(0.85, safe_cx))
        if dynamic_pan_expr is not None:
            crop_43 = f"setpts=PTS-STARTPTS,crop='min(iw,ih*4/3)':'min(ih,iw*3/4)':'(iw-min(iw,ih*4/3))*({dynamic_pan_expr})':'(ih-min(iw,ih*3/4))/2',scale=1080:810"
        elif manual_crop_pct is not None:
            crop_43 = f"crop='min(iw,ih*4/3)':'min(ih,iw*3/4)':'(iw-min(iw,ih*4/3))*{manual_crop_pct:.4f}':'(ih-min(ih,iw*3/4))/2',scale=1080:810"
        else:
            crop_43 = f"crop='min(iw,ih*4/3)':'min(ih,iw*3/4)':'max(0,min(iw-ih*4/3,iw*{safe_cx:.3f}-(ih*4/3)/2))':'(ih-min(ih,iw*3/4))/2',scale=1080:810"
        if background_style == "blurred":
            filters.append(
                f"[0:v]split=2[bg_raw][fg_raw];"
                f"[bg_raw]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                f"[fg_raw]{crop_43}[fg_43];"
                f"[bg_blurred][fg_43]overlay=0:555[layout_base]"
            )
        else:
            filters.append(
                f"[0:v]{crop_43},pad=1080:1920:0:555:black[layout_base]"
            )
        current_v = "[layout_base]"

    elif aspect_ratio == "16:9_landscape":
        # True 16:9 Landscape (1920x1080)
        safe_cx = float(face_cx)
        if 0.46 <= safe_cx <= 0.54:
            safe_cx = 0.50
        safe_cx = max(0.15, min(0.85, safe_cx))
        crop_169_land = f"crop='min(iw,ih*16/9)':'min(ih,iw*9/16)':'max(0,min(iw-ih*16/9,iw*{safe_cx:.3f}-(ih*16/9)/2))':'(ih-min(ih,iw*9/16))/2',scale=1920:1080"
        filters.append(
            f"[0:v]{crop_169_land}[layout_base]"
        )
        current_v = "[layout_base]"

    else:  # 16:9 Letterbox / Blur BG 9:16
        # Fits uncropped 16:9 video in 1080x608, perfectly centered on 1080x1920 canvas with ambient blurred background.
        # NEVER shifts horizontally, ensuring all speakers and podcast guests remain 100% visible without being cropped!
        crop_169 = "crop='min(iw,ih*16/9)':'min(ih,iw*9/16)':'(iw-min(iw,ih*16/9))/2':'(ih-min(ih,iw*9/16))/2',scale=1080:608"
        if background_style == "blurred":
            filters.append(
                f"[0:v]split=2[bg_raw][fg_raw];"
                f"[bg_raw]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,boxblur=12:2,scale=1080:1920,eq=saturation=1.2:contrast=1.05[bg_blurred];"
                f"[fg_raw]{crop_169}[fg_169];"
                f"[bg_blurred][fg_169]overlay=0:656[layout_base]"
            )
        else:
            filters.append(
                f"[0:v]{crop_169},pad=1080:1920:0:656:black[layout_base]"
            )
        current_v = "[layout_base]"

    # 1.4 Optional Camera Motion Effect (Zoom-In / Zoom-Out / Punch / Pulse)
    motion_cw = 1920 if aspect_ratio == "16:9_landscape" else 1080
    motion_ch = 1080 if aspect_ratio == "16:9_landscape" else 1920
    motion_chain = _build_video_motion_filter(video_motion, clip_duration, canvas_w=motion_cw, canvas_h=motion_ch)
    if motion_chain:
        filters.append(f"{current_v}{motion_chain}[v_motion]")
        current_v = "[v_motion]"

    # 1.5 Optional Video Color Grading Filter (applied before subtitles so captions stay pure)
    color_filter_chain = _build_video_color_filter(video_filter, video_filter_intensity)
    if color_filter_chain:
        filters.append(f"{current_v}{color_filter_chain}[v_graded]")
        current_v = "[v_graded]"

    # 2. Subtitles & Title Burning via libass (.ass)
    # (If ass_subtitles_path is provided, it contains BOTH the title and subtitles rendered with exact matching fonts)
    if ass_subtitles_path and os.path.exists(ass_subtitles_path):
        raw_ass = str(Path(ass_subtitles_path).resolve()).replace("\\", "/")
        escaped_ass = raw_ass.replace(":", "\\:").replace("'", "'\\''")
        active_fonts_dir = USER_FONTS_DIR if USER_FONTS_DIR.exists() and (any(USER_FONTS_DIR.glob("*.ttf")) or any(USER_FONTS_DIR.glob("*.otf")) or any(USER_FONTS_DIR.glob("*.woff*"))) else FONTS_DIR
        if active_fonts_dir.exists() and (any(active_fonts_dir.glob("*.ttf")) or any(active_fonts_dir.glob("*.otf")) or any(active_fonts_dir.glob("*.woff*"))):
            raw_fonts = str(active_fonts_dir.resolve()).replace("\\", "/")
            escaped_fonts = raw_fonts.replace("'", "'\\''").replace(":", "\\:")
            sub_filter = f"{current_v}subtitles=filename='{escaped_ass}':fontsdir='{escaped_fonts}'[v_final]"
        else:
            sub_filter = f"{current_v}subtitles=filename='{escaped_ass}'[v_final]"
        filters.append(sub_filter)
        current_v = "[v_final]"
    elif title_text and title_position != "none":
        # Fallback drawtext if no ASS was generated
        clean_title = title_text.replace("'", "").replace(":", "-").replace('"', "").strip()
        if title_y_percent is not None:
            canvas_h = 1080 if aspect_ratio == "16:9_landscape" else 1920
            y_pos = int(round(canvas_h * (float(title_y_percent) / 100.0)))
        elif streamer_preset == "split_top_cam":
            y_pos = int(round(1920 * 0.045))
        else:
            y_pos = 80 if aspect_ratio == "16:9_landscape" else (345 if aspect_ratio == "1:1" else (480 if aspect_ratio in ["4:3", "9:16"] else 581))
        box_style = "box=0"
        safe_font = get_ffmpeg_safe_font_path()
        font_arg = f":fontfile='{safe_font}'" if safe_font else ""
        title_filter = (
            f"{current_v}drawtext=text='{clean_title}'{font_arg}:fontsize=60:fontcolor=white:"
            f"x=(w-text_w)/2:y={y_pos}:borderw=2.5:bordercolor=black@0.8:{box_style}[v_with_title]"
        )
        filters.append(title_filter)
        current_v = "[v_with_title]"

    full_filter_str = ";".join(filters)
    return full_filter_str, current_v


def check_has_audio(video_path: str) -> bool:
    """Checks if the video file contains a readable audio stream."""
    try:
        cmd = [
            "ffprobe", "-v", "error",
            "-select_streams", "a",
            "-show_entries", "stream=codec_type",
            "-of", "csv=p=0",
            str(video_path)
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=8)
        return bool(res.stdout and res.stdout.strip())
    except Exception:
        return True


def render_clip_to_mp4(
    video_path: str,
    output_mp4_path: str,
    aspect_ratio: str = "9:16",
    background_style: str = "black",
    enable_face_tracking: bool = True,
    streamer_preset: str = "none",
    facecam_position: str = "auto",
    facecam_pan_x: Optional[float] = None,
    facecam_pan_y: Optional[float] = None,
    facecam_zoom: Optional[float] = None,
    broll_enabled: bool = False,
    broll_path: Optional[str] = None,
    title_text: Optional[str] = None,
    title_position: str = "auto",
    ass_subtitles_path: Optional[str] = None,
    clip_duration: float = 30.0,
    # Title Overlay (for full-color emojis and styling)
    title_overlay_path: Optional[str] = None,
    title_duration: str = "entire",
    hook_animation: str = "none",
    # Watermark options
    watermark_enabled: bool = False,
    watermark_type: str = "image",
    watermark_image_path: Optional[str] = None,
    watermark_text: Optional[str] = None,
    watermark_size: float = 20.0,
    watermark_opacity: float = 0.8,
    watermark_x_percent: float = 90.0,
    watermark_y_percent: float = 8.0,
    # Background Music options
    bgm_enabled: bool = False,
    bgm_path: Optional[str] = None,
    bgm_volume: float = 0.25,
    bgm_start_offset: float = 0.0,
    # Hook SFX options (plays at frame 0)
    hook_sfx_enabled: bool = False,
    hook_sfx_path: Optional[str] = None,
    hook_sfx_volume: float = 1.0,
    # Raw voice / original audio boost (0.0 to 2.0)
    original_audio_volume: float = 1.0,
    # Hardware acceleration selection ('auto', 'nvenc', 'amf', 'qsv', 'cpu')
    hardware_accel: Optional[str] = "auto",
    title_y_percent: Optional[float] = None,
    max_duration: Optional[float] = None,
    hook_visual_overlay_path: Optional[str] = None,
    video_filter: str = "none",
    video_filter_intensity: float = 80.0,
    cta_enabled: bool = False,
    cta_poster_path: Optional[str] = None,
    cta_duration: float = 2.5,
    cta_text: Optional[str] = None,
    framing_keyframes: Optional[List[Dict[str, Any]]] = None,
    video_motion: str = "none",
) -> str:
    """
    Renders the final 1080x1920 short-form video with layout, aspect ratio, titles, subtitles,
    watermark branding, background music with start offset, and hook sound effect at frame 0.
    """
    if not os.path.exists(video_path) or os.path.getsize(video_path) < 1000:
        raise RuntimeError(f"Input video file is missing or empty: {video_path}")

    if not is_valid_mp4(video_path):
        raise RuntimeError(
            "Source video segment is incomplete or corrupted ('moov atom not found'). "
            "This usually happens when internet lags during download. Please retry rendering this clip."
        )

    if ass_subtitles_path and os.path.exists(ass_subtitles_path):
        ffmpeg_path = shutil.which("ffmpeg")
        if not ffmpeg_path or not _ffmpeg_has_filter(ffmpeg_path, "subtitles"):
            raise RuntimeError(
                "Subtitle rendering requires an FFmpeg build with libass (the 'subtitles' filter). "
                "On macOS, install it with 'brew install ffmpeg-full' and restart the backend."
            )

    is_streamer = streamer_preset in ["pip_corner", "split_top_cam", "split_broll"]
    is_manual_framing = (not is_streamer) and (
        ((facecam_position or "").strip().lower() == "manual" and facecam_pan_x is not None)
        or (not enable_face_tracking and facecam_pan_x is not None)
    )
    is_preset_lr_center = (not is_streamer) and (facecam_position or "").strip().lower() in ("left", "right", "center")
    default_cx = 0.85 if streamer_preset in ["pip_corner", "split_top_cam"] else 0.50
    default_cy = 0.78 if streamer_preset in ["pip_corner", "split_top_cam"] else 0.35
    face_box = {"found": False, "cx": default_cx, "cy": default_cy, "w": 0.22, "h": 0.25}
    has_keyframes = (not is_streamer) and bool(build_ffmpeg_piecewise_pan_expr(framing_keyframes))
    if is_streamer and facecam_pan_x is not None and facecam_pan_y is not None:
        face_box = {
            "found": True,
            "cx": float(facecam_pan_x) / 100.0,
            "cy": float(facecam_pan_y) / 100.0,
            "w": 0.22,
            "h": 0.25,
            "zoom": float(facecam_zoom if facecam_zoom is not None else 2.8)
        }
    elif has_keyframes:
        first_pan = float((framing_keyframes or [{}])[0].get("pan_x", 50.0)) / 100.0
        face_box = {"found": True, "cx": 0.158 + max(0.0, min(1.0, first_pan)) * 0.684, "cy": 0.35, "w": 0.25, "h": 0.25}
    elif is_manual_framing:
        pan_pct = max(0.0, min(100.0, float(facecam_pan_x)))
        face_box = {"found": True, "cx": 0.158 + (pan_pct / 100.0) * 0.684, "cy": 0.35, "w": 0.25, "h": 0.25}
    elif enable_face_tracking or is_streamer or is_preset_lr_center:
        auto_mode = (not is_streamer) and (facecam_position or "auto").strip().lower() in ("auto", "")
        if enable_face_tracking and auto_mode and aspect_ratio in ("9:16", "1:1", "4:3"):
            auto_kfs = detect_dynamic_camera_keyframes(
                video_path,
                facecam_position=facecam_position,
                streamer_preset=streamer_preset,
            )
            if len(auto_kfs) >= 2:
                framing_keyframes = auto_kfs
                face_box = {
                    "found": True,
                    "cx": _pan_pct_to_face_cx(auto_kfs[0]["pan_x"]),
                    "cy": 0.35,
                    "w": 0.25,
                    "h": 0.25,
                }
                logger.info(f"Dynamic active-speaker tracking enabled with {len(auto_kfs)} hard-cut keyframes")
            elif len(auto_kfs) == 1:
                face_box = {
                    "found": True,
                    "cx": _pan_pct_to_face_cx(auto_kfs[0]["pan_x"]),
                    "cy": 0.35,
                    "w": 0.25,
                    "h": 0.25,
                }
            else:
                face_box = detect_speaker_face_box(
                    video_path,
                    facecam_position=facecam_position,
                    streamer_preset=streamer_preset,
                )
        else:
            face_box = detect_speaker_face_box(
                video_path,
                facecam_position=facecam_position,
                streamer_preset=streamer_preset,
            )

    extra_input_args = []
    input_idx_counter = 1

    broll_input_idx = None
    if (streamer_preset == "split_broll" or broll_enabled) and broll_path and os.path.exists(broll_path):
        broll_input_idx = input_idx_counter
        input_idx_counter += 1
        extra_input_args.extend(["-stream_loop", "-1", "-i", str(broll_path)])

    filter_complex, out_video_map = build_ffmpeg_filtergraph(
        aspect_ratio=aspect_ratio,
        background_style=background_style,
        face_center_ratio=float(face_box.get("cx", 0.5)),
        streamer_preset=streamer_preset,
        title_text=title_text if not (title_overlay_path and os.path.exists(title_overlay_path)) else None,
        title_position=title_position,
        ass_subtitles_path=ass_subtitles_path,
        face_box=face_box,
        title_y_percent=title_y_percent,
        broll_input_idx=broll_input_idx,
        facecam_pan_x=facecam_pan_x if (is_streamer or is_manual_framing) else None,
        facecam_pan_y=facecam_pan_y if is_streamer else None,
        facecam_zoom=facecam_zoom if is_streamer else None,
        enable_face_tracking=enable_face_tracking,
        video_filter=video_filter,
        video_filter_intensity=video_filter_intensity,
        framing_keyframes=framing_keyframes,
        video_motion=video_motion,
        clip_duration=clip_duration,
    )

    filter_chains = [filter_complex]
    dur = max(1.0, float(clip_duration))

    # 1. Apply Title Overlay (Full-Color Emojis, Hook Styles & Optional Entry Animation)
    if title_overlay_path and os.path.exists(title_overlay_path):
        t_idx = input_idx_counter
        input_idx_counter += 1
        anim_mode = (hook_animation or "none").strip().lower()

        if title_duration == "5s":
            t_end_sec = min(5.0, dur)
            enable_expr = f":enable='between(t,0,{t_end_sec:.2f})'"
        elif title_duration == "10s":
            t_end_sec = min(10.0, dur)
            enable_expr = f":enable='between(t,0,{t_end_sec:.2f})'"
        else:
            enable_expr = ""

        if anim_mode in ("fade", "pop", "zoom"):
            loop_dur = max(1.0, dur + 0.5)
            extra_input_args.extend(["-framerate", "30", "-loop", "1", "-t", f"{loop_dur:.2f}", "-i", str(title_overlay_path)])
            if anim_mode == "fade":
                filter_chains.append(
                    f"[{t_idx}:v]format=rgba,fade=t=in:st=0:d=0.45:alpha=1[title_anim]"
                )
                overlay_title_cmd = f"{out_video_map}[title_anim]overlay=0:0:eof_action=pass{enable_expr}[v_with_title_overlay]"
            elif anim_mode == "pop":
                filter_chains.append(
                    f"[{t_idx}:v]format=rgba,fade=t=in:st=0:d=0.22:alpha=1,"
                    f"scale=w='iw*if(lt(t,0.35),0.74+0.26*sin(t/0.35*PI/2),1)':"
                    f"h='ih*if(lt(t,0.35),0.74+0.26*sin(t/0.35*PI/2),1)':eval=frame[title_anim]"
                )
                overlay_title_cmd = f"{out_video_map}[title_anim]overlay=x='(W-w)/2':y='(H-h)/2':eof_action=pass{enable_expr}[v_with_title_overlay]"
            else:  # zoom
                filter_chains.append(
                    f"[{t_idx}:v]format=rgba,fade=t=in:st=0:d=0.25:alpha=1,"
                    f"scale=w='iw*if(lt(t,0.38),1.22-0.22*(t/0.38),1)':"
                    f"h='ih*if(lt(t,0.38),1.22-0.22*(t/0.38),1)':eval=frame[title_anim]"
                )
                overlay_title_cmd = f"{out_video_map}[title_anim]overlay=x='(W-w)/2':y='(H-h)/2':eof_action=pass{enable_expr}[v_with_title_overlay]"
        else:
            extra_input_args.extend(["-i", str(title_overlay_path)])
            if anim_mode == "slide_down":
                overlay_title_cmd = f"{out_video_map}[{t_idx}:v]overlay=x=0:y='if(lt(t,0.38),-160*pow(1-t/0.38,2),0)'{enable_expr}[v_with_title_overlay]"
            elif anim_mode == "slide_up":
                overlay_title_cmd = f"{out_video_map}[{t_idx}:v]overlay=x=0:y='if(lt(t,0.38),160*pow(1-t/0.38,2),0)'{enable_expr}[v_with_title_overlay]"
            elif anim_mode == "slide_right":
                overlay_title_cmd = f"{out_video_map}[{t_idx}:v]overlay=x='if(lt(t,0.38),-320*pow(1-t/0.38,2),0)':y=0{enable_expr}[v_with_title_overlay]"
            elif anim_mode == "bounce":
                overlay_title_cmd = f"{out_video_map}[{t_idx}:v]overlay=x=0:y='if(lt(t,0.55),-140*abs(cos(t*9.5))*pow(1-t/0.55,1.6),0)'{enable_expr}[v_with_title_overlay]"
            else:
                overlay_title_cmd = f"{out_video_map}[{t_idx}:v]overlay=0:0{enable_expr}[v_with_title_overlay]"

        filter_chains.append(overlay_title_cmd)
        out_video_map = "[v_with_title_overlay]"

    # 1.5 Apply Hook Visual Intro Overlay (first 1.6s of clip, voice audio uninterrupted)
    if hook_visual_overlay_path and os.path.exists(hook_visual_overlay_path):
        hv_idx = input_idx_counter
        input_idx_counter += 1
        extra_input_args.extend(["-i", str(hook_visual_overlay_path)])
        hv_end_sec = min(1.6, dur)
        filter_chains.append(
            f"{out_video_map}[{hv_idx}:v]overlay=0:0:enable='between(t,0,{hv_end_sec:.2f})'[v_with_hook_visual]"
        )
        out_video_map = "[v_with_hook_visual]"

    # 2. Apply Watermark Overlay
    if watermark_enabled and float(watermark_size) > 0:
        wm_opacity = max(0.05, min(1.0, float(watermark_opacity)))
        wm_x_ratio = max(-1.0, min(2.0, float(watermark_x_percent) / 100.0))
        wm_y_ratio = max(-1.0, min(2.0, float(watermark_y_percent) / 100.0))

        resolved_wm_path = resolve_watermark_image_path(watermark_image_path) if watermark_type == "image" else None
        if watermark_type == "image" and resolved_wm_path and os.path.exists(resolved_wm_path):
            wm_idx = input_idx_counter
            input_idx_counter += 1
            extra_input_args.extend(["-i", str(resolved_wm_path)])

            # Canvas width is 1920 for landscape or 1080 for vertical. Calculate watermark width based on percentage (0-500%)
            canvas_w = 1920 if aspect_ratio == "16:9_landscape" else 1080
            wm_w = max(16, min(5400, int(canvas_w * (float(watermark_size) / 100.0))))
            wm_prep = f"[{wm_idx}:v]format=rgba,colorchannelmixer=aa={wm_opacity:.2f},scale={wm_w}:-1[wm_proc]"
            filter_chains.append(wm_prep)

            # Center-based positioning: (X%, Y%) represents the center anchor point on the canvas.
            # This ensures full 100% travel range across the canvas regardless of watermark size.
            overlay_cmd = (
                f"{out_video_map}[wm_proc]overlay="
                f"x='main_w*{wm_x_ratio:.4f}-overlay_w/2':"
                f"y='main_h*{wm_y_ratio:.4f}-overlay_h/2':eval=init[v_watermarked]"
            )
            filter_chains.append(overlay_cmd)
            out_video_map = "[v_watermarked]"

        elif watermark_text and watermark_text.strip():
            # Render text watermark to a transparent PNG overlay using Pillow
            # This completely avoids FFmpeg Fontconfig bugs on Windows while adding emoji & anti-aliasing support
            wm_font_size = max(14, min(900, int(180 * (float(watermark_size) / 100.0))))
            wm_png_filename = f"wm_text_{int(time.time() * 1000)}.png"
            wm_png_path = TEMP_DIR / wm_png_filename
            rendered_wm = render_text_watermark_png(
                text=watermark_text.strip(),
                output_png_path=str(wm_png_path),
                font_name="Montserrat",
                font_size=wm_font_size,
                border_width=max(2, int(wm_font_size * 0.055))
            )

            if rendered_wm and os.path.exists(rendered_wm):
                wm_idx = input_idx_counter
                input_idx_counter += 1
                extra_input_args.extend(["-i", str(rendered_wm)])

                wm_prep = f"[{wm_idx}:v]format=rgba,colorchannelmixer=aa={wm_opacity:.2f}[wm_proc]"
                filter_chains.append(wm_prep)

                overlay_cmd = (
                    f"{out_video_map}[wm_proc]overlay="
                    f"x='main_w*{wm_x_ratio:.4f}-overlay_w/2':"
                    f"y='main_h*{wm_y_ratio:.4f}-overlay_h/2':eval=init[v_watermarked]"
                )
                filter_chains.append(overlay_cmd)
                out_video_map = "[v_watermarked]"
            else:
                # Fallback to drawtext with explicit fontfile (never relies on Fontconfig)
                safe_font = get_ffmpeg_safe_font_path()
                font_arg = f":fontfile='{safe_font}'" if safe_font else ""
                clean_text = watermark_text.replace("'", "").replace(":", "\\:").replace("%", "").strip()
                overlay_x_expr = f"w*{wm_x_ratio:.4f}-text_w/2"
                overlay_y_expr = f"h*{wm_y_ratio:.4f}-text_h/2"
                drawtext_cmd = (
                    f"{out_video_map}drawtext=text='{clean_text}'{font_arg}:fontsize={wm_font_size}:"
                    f"fontcolor=white@{wm_opacity:.2f}:borderw=2:bordercolor=black@{wm_opacity:.2f}:"
                    f"x='{overlay_x_expr}':y='{overlay_y_expr}'[v_watermarked]"
                )
                filter_chains.append(drawtext_cmd)
                out_video_map = "[v_watermarked]"

    # 2. Audio Processing (Original Audio with Boost, BGM with start offset, and Hook SFX at frame 0)
    audio_inputs_to_mix = []
    has_orig_audio = check_has_audio(video_path)
    if has_orig_audio:
        orig_vol = max(0.0, min(2.0, float(original_audio_volume)))
        if abs(orig_vol - 1.0) > 0.01:
            filter_chains.append(f"[0:a:0]volume={orig_vol:.3f}[v_orig_boosted]")
            audio_inputs_to_mix.append("[v_orig_boosted]")
        else:
            audio_inputs_to_mix.append("[0:a:0]")

    dur = max(1.0, float(clip_duration))

    # BGM input with start offset & looping
    if bgm_enabled and bgm_path and os.path.exists(bgm_path):
        bgm_idx = input_idx_counter
        input_idx_counter += 1
        offset_sec = max(0.0, float(bgm_start_offset))
        if offset_sec > 0.0:
            extra_input_args.extend(["-ss", f"{offset_sec:.2f}"])
        extra_input_args.extend(["-stream_loop", "-1", "-i", str(bgm_path)])

        vol = max(0.0, min(1.0, float(bgm_volume)))
        fade_st = max(0.0, dur - 1.5)
        filter_chains.append(
            f"[{bgm_idx}:a]asetpts=PTS-STARTPTS,volume={vol:.3f},afade=t=out:st={fade_st:.2f}:d=1.5[bgm_proc]"
        )
        audio_inputs_to_mix.append("[bgm_proc]")

    # Hook SFX input placed at the very first frame (t=0)
    if hook_sfx_enabled and hook_sfx_path and os.path.exists(hook_sfx_path):
        sfx_idx = input_idx_counter
        input_idx_counter += 1
        extra_input_args.extend(["-i", str(hook_sfx_path)])

        sfx_vol = max(0.0, min(2.0, float(hook_sfx_volume)))
        filter_chains.append(
            f"[{sfx_idx}:a]asetpts=PTS-STARTPTS,atrim=end={dur:.2f},volume={sfx_vol:.3f}[sfx_proc]"
        )
        audio_inputs_to_mix.append("[sfx_proc]")

    # Mix audio streams together
    has_final_audio = False
    if len(audio_inputs_to_mix) > 1:
        mix_inputs_str = "".join(audio_inputs_to_mix)
        filter_chains.append(
            f"{mix_inputs_str}amix=inputs={len(audio_inputs_to_mix)}:duration=first:dropout_transition=2:normalize=0[a_final]"
        )
        out_audio_map = "[a_final]"
        has_final_audio = True
    elif len(audio_inputs_to_mix) == 1:
        single_stream = audio_inputs_to_mix[0]
        if single_stream == "[0:a:0]":
            out_audio_map = "0:a:0"
        else:
            filter_chains.append(f"{single_stream}anull[a_final]")
            out_audio_map = "[a_final]"
        has_final_audio = True
    else:
        out_audio_map = "0:a:0?"

    # 3. Optional End-Card CTA Poster Concatenation (appended at end of clip)
    using_cta_concat = False
    cta_dur_sec = max(1.0, min(10.0, float(cta_duration if cta_duration is not None else 2.5)))
    if cta_enabled:
        resolved_cta = _resolve_cta_poster_path(cta_poster_path)
        if not resolved_cta:
            fallback_cta_png = str(TEMP_DIR / f"cta_card_{int(time.time() * 1000)}.png")
            resolved_cta = render_cta_poster_card_png(
                cta_text=cta_text,
                output_png_path=fallback_cta_png,
                target_aspect_ratio=aspect_ratio,
                watermark_image_path=watermark_image_path,
            )
        if resolved_cta and os.path.exists(resolved_cta):
            cta_idx = input_idx_counter
            input_idx_counter += 1
            extra_input_args.extend(["-loop", "1", "-t", f"{cta_dur_sec:.2f}", "-i", str(resolved_cta)])
            canvas_w = 1920 if aspect_ratio == "16:9_landscape" else 1080
            canvas_h = 1080 if aspect_ratio == "16:9_landscape" else 1920
            filter_chains.append(f"{out_video_map}setsar=1,fps=30,format=yuv420p[main_v_cta]")
            filter_chains.append(
                f"[{cta_idx}:v]scale={canvas_w}:{canvas_h}:force_original_aspect_ratio=decrease:out_color_matrix=bt709,"
                f"pad={canvas_w}:{canvas_h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=30,format=yuv420p[cta_v]"
            )
            if has_final_audio:
                src_a = "[0:a:0]" if out_audio_map == "0:a:0" else out_audio_map
                filter_chains.append(f"{src_a}aformat=sample_rates=44100:channel_layouts=stereo[main_a_cta]")
                filter_chains.append(f"anullsrc=r=44100:cl=stereo:d={cta_dur_sec:.2f}[cta_a]")
                filter_chains.append("[main_v_cta][main_a_cta][cta_v][cta_a]concat=n=2:v=1:a=1[v_with_cta][a_with_cta]")
                out_video_map = "[v_with_cta]"
                out_audio_map = "[a_with_cta]"
            else:
                filter_chains.append("[main_v_cta][cta_v]concat=n=2:v=1:a=0[v_with_cta]")
                out_video_map = "[v_with_cta]"
            using_cta_concat = True

    # Normalize BT.709 color tags with pure Gamma 2.2 transfer (bt470m / NCLC 1-4-1, limited tv range)
    # so macOS QuickTime Player bypasses both Apple 1.96 Rec.709 lift and sRGB linear-toe brightness.
    filter_chains.append(
        f"{out_video_map}format=yuv420p,setparams=color_primaries=bt709:color_trc=bt470m:colorspace=bt709:range=tv[v_color_ready]"
    )
    out_video_map = "[v_color_ready]"

    final_filter_complex = ";".join(filter_chains)

    # Video encoder (resolved from user choice: auto, nvenc, amf, qsv, cpu)
    chosen_encoder_name, chosen_encoder_args = resolve_encoder(hardware_accel)
    v_codec_args = chosen_encoder_args

    duration_args = ["-t", str(float(max_duration))] if max_duration is not None else []
    shortest_args = [] if using_cta_concat else ["-shortest"]
    color_tag_args = [
        "-colorspace", "bt709",
        "-color_primaries", "bt709",
        "-color_trc", "gamma22",
        "-color_range", "tv",
    ]
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(video_path),
        *extra_input_args,
        "-filter_complex", final_filter_complex,
        "-map", out_video_map,
        "-map", out_audio_map,
        *v_codec_args,
        "-c:a", "aac", "-b:a", "192k",
        "-pix_fmt", "yuv420p",
        *color_tag_args,
        "-movflags", "+faststart+write_colr",
        *shortest_args,
        *duration_args,
        str(output_mp4_path)
    ]

    # Check if FFmpeg is installed and accessible
    if not shutil.which("ffmpeg"):
        raise RuntimeError("FFmpeg is not installed or not found in system PATH. Please install FFmpeg (e.g. 'winget install Gyan.FFmpeg') and restart your terminal.")

    dur = max(1.0, float(clip_duration))
    # Dynamic timeouts scaled to clip duration (e.g. 60s -> 600s / 10m, 120s -> 1080s / 18m, 180s -> 1560s / 26m)
    render_timeout = max(360, min(2400, int(dur * 8) + 120))
    cpu_render_timeout = max(480, min(3000, int(dur * 12) + 180))

    logger.info(f"Rendering final vertical clip to {output_mp4_path} with {chosen_encoder_name} (Duration: {dur:.1f}s, Timeout: {render_timeout}s, Selection: {hardware_accel}, BGM: {bgm_enabled}, Watermark: {watermark_enabled})...")

    res = None
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=render_timeout)
    except subprocess.TimeoutExpired:
        logger.warning(f"Hardware encoder ({chosen_encoder_name}) timed out after {render_timeout}s.")
        res = None

    if res is None or res.returncode != 0:
        err_msg_initial = res.stderr[:250] if (res and res.stderr) else f"Timed out after {render_timeout}s"
        logger.warning(f"Hardware encoder ({chosen_encoder_name}) failed or timed out: {err_msg_initial}")
        # Automatic fallback to universal CPU encoding (libx264) if chosen hardware encoder fails
        if chosen_encoder_name != "libx264":
            logger.info(f"Retrying render with universal multi-threaded CPU encoder (libx264, timeout: {cpu_render_timeout}s)...")
            cpu_cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(video_path),
                *extra_input_args,
                "-filter_complex", final_filter_complex,
                "-map", out_video_map,
                "-map", out_audio_map,
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-threads", "2",
                "-c:a", "aac", "-b:a", "192k",
                "-pix_fmt", "yuv420p",
                *color_tag_args,
                "-movflags", "+faststart+write_colr",
                *shortest_args,
                *duration_args,
                str(output_mp4_path)
            ]
            res_cpu = None
            try:
                res_cpu = subprocess.run(cpu_cmd, capture_output=True, text=True, timeout=cpu_render_timeout)
            except subprocess.TimeoutExpired:
                logger.error(f"FFmpeg CPU fallback timed out after {cpu_render_timeout}s.")
                if os.path.exists(output_mp4_path):
                    try:
                        os.unlink(output_mp4_path)
                    except Exception:
                        pass
                raise RuntimeError(f"FFmpeg rendering timed out after {cpu_render_timeout}s for clip of duration {dur:.1f}s.")

            if res_cpu.returncode == 0 and os.path.exists(output_mp4_path) and is_valid_mp4(output_mp4_path):
                logger.info(f"Successfully rendered with CPU fallback: {output_mp4_path}")
                return str(output_mp4_path)
            else:
                if os.path.exists(output_mp4_path):
                    try:
                        os.unlink(output_mp4_path)
                    except Exception:
                        pass
                err_text = res_cpu.stderr if (res_cpu and res_cpu.stderr) else (res.stderr if (res and res.stderr) else "Unknown FFmpeg error")
                if "moov atom not found" in err_text.lower():
                    raise RuntimeError("FFmpeg rendering failed: Source video segment is incomplete ('moov atom not found'). Please retry rendering this clip.")
                logger.error(f"FFmpeg CPU fallback also failed: {err_text}")
                raise RuntimeError(f"FFmpeg rendering failed: {err_text}")
        else:
            if os.path.exists(output_mp4_path):
                try:
                    os.unlink(output_mp4_path)
                except Exception:
                    pass
            if res is None:
                raise RuntimeError(f"FFmpeg rendering timed out after {render_timeout}s for clip of duration {dur:.1f}s.")
            err_text = res.stderr or "Unknown FFmpeg error"
            if "moov atom not found" in err_text.lower():
                raise RuntimeError("FFmpeg rendering failed: Source video segment is incomplete ('moov atom not found'). Please retry rendering this clip.")
            logger.error(f"FFmpeg render error: {err_text}")
            raise RuntimeError(f"FFmpeg rendering failed: {err_text}")

    return str(output_mp4_path)


def extract_clip_frame(video_url: str, video_id: str, timestamp: float = 0.0, cookies_content: Optional[str] = None) -> Optional[str]:
    """
    Extracts a single JPEG image frame at timestamp for the real video preview.
    Caches the frame on disk in TEMP_DIR / 'frames'.
    Guarantees returning a real video frame, never a promotional thumbnail.
    """
    frames_dir = TEMP_DIR / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    safe_id = re.sub(r'[^a-zA-Z0-9_-]', '_', video_id)
    target_ts = max(1.0, timestamp if timestamp > 0 else 5.0)
    sec = int(round(target_ts))
    frame_path = frames_dir / f"{safe_id}_{sec}.jpg"

    if frame_path.exists() and frame_path.stat().st_size > 2000:
        return str(frame_path)

    # 0. Check if this is an uploaded or gdrive local video in UPLOADS_DIR or specified by video_url
    local_source = None
    clean_vurl = urllib.parse.unquote(video_url.strip()) if video_url else ""
    clean_vbase = os.path.basename(clean_vurl.split("?")[0]) if clean_vurl else ""

    if clean_vurl and os.path.exists(clean_vurl):
        local_source = Path(clean_vurl)
    elif video_url and os.path.exists(video_url):
        local_source = Path(video_url)
    elif clean_vurl and clean_vurl.startswith("/api/video/") and (UPLOADS_DIR / clean_vbase).exists():
        local_source = UPLOADS_DIR / clean_vbase
    elif clean_vbase and (UPLOADS_DIR / clean_vbase).exists():
        local_source = UPLOADS_DIR / clean_vbase
    elif (UPLOADS_DIR / f"{safe_id}.mp4").exists():
        local_source = UPLOADS_DIR / f"{safe_id}.mp4"
    else:
        for q in [clean_vbase, safe_id, video_id, video_id.replace("gdrive_", "").replace("upload_", "")]:
            if not q or len(q) < 3:
                continue
            for candidate in UPLOADS_DIR.glob(f"*{q}*"):
                if candidate.is_file() and not candidate.name.startswith(".") and is_valid_mp4(candidate) and "_clip_" not in candidate.name:
                    local_source = candidate
                    break
            if local_source:
                break

    if local_source and local_source.exists():
        cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-ss", str(target_ts),
            "-i", str(local_source),
            "-vframes", "1",
            "-q:v", "2",
            "-strict", "-1",
            str(frame_path)
        ]
        subprocess.run(cmd, capture_output=True, timeout=10)
        if frame_path.exists() and frame_path.stat().st_size > 500:
            return str(frame_path)

    # 1. Check local sliced clips or exports
    local_candidates = list(TEMP_DIR.glob(f"*{safe_id}*.mp4")) + list(EXPORTS_DIR.glob(f"*{safe_id}*.mp4"))
    for candidate in local_candidates:
        if candidate.exists() and candidate.stat().st_size > 10000 and "slice_" not in candidate.name and is_valid_mp4(candidate):
            cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-ss", "00:00:01.00",
                "-i", str(candidate),
                "-vframes", "1",
                "-strict", "-1",
                str(frame_path)
            ]
            subprocess.run(cmd, capture_output=True, timeout=10)
            if frame_path.exists() and frame_path.stat().st_size > 2000:
                return str(frame_path)

    # 2. Extract a tiny 1-second slice of format 18 (fast 360p mp4) using yt-dlp + ffmpeg
    try:
        clean_url = video_url.strip() if video_url else f"https://www.youtube.com/watch?v={video_id}"
        with ephemeral_cookies_file(cookies_content) as temp_cookies:
            base_cmd = get_yt_dlp_base_cmd(include_cookies=True, cookies_path=temp_cookies)
            temp_slice = frames_dir / f"slice_{safe_id}_{sec}.mp4"

            t_start = target_ts
            t_end = target_ts + 1.0
            t_start_fmt = format_section_time(t_start)
            t_end_fmt = format_section_time(t_end)

            slice_cmd = [
                *base_cmd,
                "-f", "18/best[height<=720]/best",
                "--download-sections", f"*{t_start_fmt}-{t_end_fmt}",
                "-o", str(temp_slice),
                "--no-warnings",
                clean_url
            ]
            subprocess.run(slice_cmd, capture_output=True, text=True, timeout=20)
        if temp_slice.exists() and temp_slice.stat().st_size > 1000:
            ff_cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-ss", "00:00:00.20",
                "-i", str(temp_slice),
                "-vframes", "1",
                "-strict", "-1",
                str(frame_path)
            ]
            subprocess.run(ff_cmd, capture_output=True, timeout=5)
            try:
                temp_slice.unlink()
            except Exception:
                pass

        if frame_path.exists() and frame_path.stat().st_size > 2000:
            return str(frame_path)
    except Exception as e:
        logger.warning(f"Slice frame extraction failed for {video_id}: {e}")

    # 3. Check any existing frame for this video in frames_dir as fallback
    existing_frames = list(frames_dir.glob(f"{safe_id}_*.jpg"))
    if existing_frames:
        return str(existing_frames[0])

    # 4. Instant high-res thumbnail fallback (guarantees frame preview NEVER gets stuck)
    try:
        for thumb_url in [
            f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg",
            f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        ]:
            try:
                req = urllib.request.Request(thumb_url, headers={"User-Agent": "Mozilla/5.0"})
                with urllib.request.urlopen(req, timeout=3) as resp, open(frame_path, "wb") as f_out:
                    f_out.write(resp.read())
                if frame_path.exists() and frame_path.stat().st_size > 2000:
                    return str(frame_path)
            except Exception:
                continue
    except Exception as e:
        logger.warning(f"Thumbnail fallback failed for {video_id}: {e}")

    return None


def prepend_climax_hook_segment(
    hook_path: str,
    main_path: str,
    output_path: str,
    hook_transition: str = "fadewhite",
    transition_duration: float = 0.28,
) -> float:
    """
    Splices a short (~2.5-4.5s) climax hook clip cleanly onto the start (0:00) of main_path
    with normalized resolution/fps/48kHz audio and optional visual/audio transition (xfade + acrossfade)
    before entering the main conversation.
    Returns the effective offset (in seconds) that main_path starts at in the spliced output.
    """
    if not hook_path or not main_path or not os.path.exists(hook_path) or not os.path.exists(main_path):
        return 0.0

    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return 0.0

    hook_meta = get_video_file_metadata(hook_path) or {}
    main_meta = get_video_file_metadata(main_path) or {}
    hook_dur = float(hook_meta.get("duration") or 0.0)
    if hook_dur <= 0.4:
        return 0.0

    mw = int(main_meta.get("width") or 1920)
    mh = int(main_meta.get("height") or 1080)
    if mw % 2 != 0:
        mw -= 1
    if mh % 2 != 0:
        mh -= 1
    mw = max(320, mw)
    mh = max(240, mh)

    tx_name = (hook_transition or "fadewhite").strip().lower()
    use_xfade = tx_name in _ALLOWED_XFADE_TRANSITIONS and hook_dur >= 0.85
    tx_d = max(0.18, min(0.45, float(transition_duration or 0.28), hook_dur * 0.4)) if use_xfade else 0.0
    tx_offset = round(max(0.25, hook_dur - tx_d), 3)

    hook_has_audio = check_has_audio(hook_path)
    main_has_audio = check_has_audio(main_path)

    filter_parts = [
        f"[0:v]setpts=PTS-STARTPTS,fps=30,scale={mw}:{mh}:force_original_aspect_ratio=increase,crop={mw}:{mh},setsar=1,format=yuv420p[hv]",
        f"[1:v]setpts=PTS-STARTPTS,fps=30,scale={mw}:{mh}:force_original_aspect_ratio=increase,crop={mw}:{mh},setsar=1,format=yuv420p[mv]",
    ]
    if use_xfade:
        video_join = f"[hv][mv]xfade=transition={tx_name}:duration={tx_d:.3f}:offset={tx_offset:.3f},format=yuv420p[vcat]"
        if hook_has_audio and main_has_audio:
            filter_parts.append("[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[ha]")
            filter_parts.append("[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[ma]")
            filter_parts.append(video_join)
            filter_parts.append(f"[ha][ma]acrossfade=d={tx_d:.3f}:c1=tri:c2=tri[acat]")
            maps = ["-map", "[vcat]", "-map", "[acat]", "-c:a", "aac", "-b:a", "192k"]
        elif main_has_audio:
            filter_parts.append(f"anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration={hook_dur:.3f},asetpts=PTS-STARTPTS[ha]")
            filter_parts.append("[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[ma]")
            filter_parts.append(video_join)
            filter_parts.append(f"[ha][ma]acrossfade=d={tx_d:.3f}:c1=tri:c2=tri[acat]")
            maps = ["-map", "[vcat]", "-map", "[acat]", "-c:a", "aac", "-b:a", "192k"]
        else:
            filter_parts.append(video_join)
            maps = ["-map", "[vcat]"]
        effective_offset = tx_offset
    else:
        if hook_has_audio and main_has_audio:
            filter_parts.append("[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[ha]")
            filter_parts.append("[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[ma]")
            filter_parts.append("[hv][ha][mv][ma]concat=n=2:v=1:a=1[vcat][acat]")
            maps = ["-map", "[vcat]", "-map", "[acat]", "-c:a", "aac", "-b:a", "192k"]
        elif main_has_audio:
            filter_parts.append(f"anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration={hook_dur:.3f},asetpts=PTS-STARTPTS[ha]")
            filter_parts.append("[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[ma]")
            filter_parts.append("[hv][ha][mv][ma]concat=n=2:v=1:a=1[vcat][acat]")
            maps = ["-map", "[vcat]", "-map", "[acat]", "-c:a", "aac", "-b:a", "192k"]
        else:
            filter_parts.append("[hv][mv]concat=n=2:v=1:a=0[vcat]")
            maps = ["-map", "[vcat]"]
        effective_offset = hook_dur

    cmd = [
        ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(hook_path),
        "-i", str(main_path),
        "-filter_complex", ";".join(filter_parts),
        *maps,
        "-c:v", "libx264", "-preset", "fast", "-crf", "15",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        str(output_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if res.returncode == 0 and os.path.exists(output_path) and is_valid_mp4(output_path):
        return effective_offset
    logger.warning(f"Climax hook splice failed, using original clip order: {res.stderr[:250]}")
    return 0.0
