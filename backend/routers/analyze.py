import asyncio
import json
import logging
import os
import re
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from google import genai
from google.genai import types
from pathlib import Path

from backend.config import (
    TEMP_DIR,
    UPLOADS_DIR,
    compute_audio_energy_heatmap,
    get_video_file_metadata,
    logger,
    transcribe_local_video_file,
)
from backend.schemas.analyze import (
    AnalyzeRequest,
    AnalyzeResponse,
    HeatmapPoint,
    TranscriptLine,
    VideoAnalysis,
    ViralClip,
    FootballPlanRequest,
)
from backend.services.ai_service import (
    get_resilient_gemini_fallback_models,
    list_available_gemini_models,
)
from backend.services.gdrive_service import (
    download_google_drive_video,
    is_google_drive_url,
)
from backend.services.system_service import (
    is_server_environment,
)
from backend.services.youtube_service import (
    download_youtube_audio_file,
    fetch_transcript,
    fetch_video_metadata,
    get_supadata_keys,
    get_supadata_usage_data,
)
from backend.utils.heatmap import get_average_heatmap_value
from backend.utils.proxy import get_proxy_url
from backend.utils.sse import _sse
from backend.utils.text import (
    detect_transcript_language,
    validate_transcript_language,
    extract_video_id,
    lowercase_hashtags_in_string,
    parse_manual_subtitles,
    sanitize_first_person_title,
)


_INCOMPLETE_TRAILING_WORDS = {
    "dan", "tapi", "tetapi", "karena", "sebab", "sehingga", "yang", "untuk", "atau",
    "kalau", "jika", "jadi", "lalu", "kemudian", "yaitu", "yakni", "seperti", "bahwa",
    "agar", "supaya", "ketika", "saat", "dengan", "dari", "di", "ke",
    "and", "but", "or", "so", "because", "that", "which", "who", "if", "when",
    "while", "then", "to", "for", "with", "of", "in", "on", "as",
}


def _snap_clip_bounds_to_complete_sentences(
    start: float,
    end: float,
    transcript_lines: List[Dict[str, Any]],
    video_duration: float,
    hard_max_dur: float = 125.0,
) -> tuple[float, float]:
    """
    Adjusts AI clip start/end strictly to complete spoken thoughts:
    1. Steps `start` backward slightly so opening context is never truncated mid-sentence.
    2. Advances `end` until the punchline / conclusion closes a full sentence (within hard_max_dur).
    """
    s = max(0.0, float(start))
    e = max(s + 5.0, float(end))
    if not transcript_lines:
        return s, (min(video_duration, e) if video_duration > 0 else e)

    n = len(transcript_lines)
    # Locate first overlapping line index for start
    start_idx = 0
    for i, line in enumerate(transcript_lines):
        if float(line.get("end", 0.0)) > s + 0.1:
            start_idx = i
            break

    # Walk backward if `start` cut mid-sentence or immediately after a non-terminated line
    back_floor = max(0.0, s - 10.0)
    while start_idx > 0:
        cur_line = transcript_lines[start_idx]
        cur_start = float(cur_line.get("start", 0.0))
        prev_line = transcript_lines[start_idx - 1]
        prev_text = str(prev_line.get("text", "")).strip()
        prev_end = float(prev_line.get("end", 0.0))
        prev_start = float(prev_line.get("start", 0.0))
        gap = max(0.0, cur_start - prev_end)
        prev_closed = prev_text.endswith((".", "?", "!"))
        if prev_start < back_floor:
            break
        # Pull back only when the previous line clearly continues into cur_line (or we landed inside cur_line)
        if not prev_closed and gap < 0.65:
            start_idx -= 1
            continue
        break

    snapped_start = max(0.0, float(transcript_lines[start_idx].get("start", s)) - 0.18)
    # Keep at most 12s before original start even after padding
    if s - snapped_start > 12.0:
        snapped_start = max(0.0, float(transcript_lines[start_idx].get("start", s)))

    # Locate last overlapping line index for end
    end_idx = start_idx
    for i in range(start_idx, n):
        if float(transcript_lines[i].get("start", 0.0)) < e:
            end_idx = i
        else:
            break

    max_allowed_end = snapped_start + hard_max_dur
    if video_duration > 0:
        max_allowed_end = min(video_duration, max_allowed_end)

    forward_ceil = min(max_allowed_end, e + 16.0)
    while end_idx < n:
        cur_text = str(transcript_lines[end_idx].get("text", "")).strip()
        cur_end = float(transcript_lines[end_idx].get("end", e))
        last_word = re.sub(r"[^0-9A-Za-zÀ-ÿ]", "", cur_text.split()[-1]).lower() if cur_text.split() else ""
        is_closed = cur_text.endswith((".", "?", "!")) and (last_word not in _INCOMPLETE_TRAILING_WORDS)
        if is_closed and cur_end >= e - 0.35:
            break
        if end_idx + 1 >= n:
            break
        next_line = transcript_lines[end_idx + 1]
        next_start = float(next_line.get("start", cur_end))
        next_end = float(next_line.get("end", cur_end))
        gap = max(0.0, next_start - cur_end)
        if gap >= 0.85 or next_end > forward_ceil:
            break
        end_idx += 1

    snapped_end = float(transcript_lines[end_idx].get("end", e)) + 0.25
    if video_duration > 0:
        snapped_end = min(video_duration, snapped_end)
    if snapped_end - snapped_start > hard_max_dur:
        snapped_end = snapped_start + hard_max_dur

    return round(snapped_start, 2), round(max(snapped_start + 5.0, snapped_end), 2)


def _coerce_seconds(val: Any) -> Optional[float]:
    """Converts float seconds or 'MM:SS' / 'HH:MM:SS' strings safely into float seconds."""
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).strip()
    if not s:
        return None
    if ":" in s:
        parts = s.split(":")
        try:
            nums = [float(p) for p in parts]
            if len(nums) == 2:
                return nums[0] * 60.0 + nums[1]
            if len(nums) == 3:
                return nums[0] * 3600.0 + nums[1] * 60.0 + nums[2]
        except Exception:
            return None
    try:
        return float(s)
    except Exception:
        return None


def _format_parsed_dict(data: dict, channel: str, lang_code: str) -> dict:
    raw_clips = data.get("clips") or []
    formatted_clips = []
    for c in raw_clips:
        if not isinstance(c, dict):
            continue
        title = sanitize_first_person_title(str(c.get('title', '')), channel, lang=lang_code)
        title_sug = sanitize_first_person_title(str(c.get('title_suggestion', '')), channel, lang=lang_code)

        start_s = _coerce_seconds(c.get('start_time')) or 0.0
        end_s = _coerce_seconds(c.get('end_time')) or 0.0
        hook_s = _coerce_seconds(c.get('hook_time'))
        hr_start = _coerce_seconds(c.get('hook_reorder_start'))
        hr_end = _coerce_seconds(c.get('hook_reorder_end'))
        # Validate climax reorder segment cleanly (must sit >= 5.5s inside clip and span 1.5s..5.0s)
        if hr_start is not None and hr_end is not None and end_s > start_s:
            hr_dur = hr_end - hr_start
            if not (1.5 <= hr_dur <= 5.0 and hr_start >= start_s + 5.5 and hr_end <= end_s + 1.0):
                hr_start = None
                hr_end = None
        else:
            hr_start = None
            hr_end = None

        raw_hooks = c.get('hook_variations')
        hooks = []
        if isinstance(raw_hooks, list):
            hooks = [str(h).strip() for h in raw_hooks if str(h).strip()]

        if len(hooks) < 3:
            raw_title = title or str(c.get('title', ''))
            quotes = c.get('key_quotes') if isinstance(c.get('key_quotes'), list) else []
            quote_lead = quotes[0] if quotes else raw_title
            clean_lead = quote_lead[:60].strip()
            if lang_code in ('id', 'in'):
                hooks = [
                    f"Kenapa justru titik ini yang bikin segalanya berubah? {raw_title}",
                    f"Jangan lewatkan fakta di akhir tentang {raw_title}!",
                    f"Awalnya terlihat biasa, tapi ternyata: \"{clean_lead}\""
                ]
            else:
                hooks = [
                    f"Why does this one turning point change everything? {raw_title}",
                    f"Wait until the final 10 seconds about {raw_title}!",
                    f"What looked ordinary turns into a twist: \"{clean_lead}\""
                ]

        story_stages = []
        raw_story = c.get('story_structure') or c.get('struktur_klip')
        if isinstance(raw_story, list):
            for idx_s, st_item in enumerate(raw_story):
                if not isinstance(st_item, dict):
                    continue
                st_a = _coerce_seconds(st_item.get('start_time'))
                st_b = _coerce_seconds(st_item.get('end_time'))
                if st_a is None:
                    st_a = start_s
                if st_b is None or st_b <= st_a:
                    st_b = min(end_s, st_a + 5.0) if end_s > st_a else st_a + 3.0
                story_stages.append({
                    "order": int(st_item.get('order') or st_item.get('urutan') or (idx_s + 1)),
                    "role": str(st_item.get('role') or st_item.get('peran') or f"Part {idx_s + 1}"),
                    "start_time": float(st_a),
                    "end_time": float(st_b),
                    "transcript_excerpt": str(st_item.get('transcript_excerpt') or st_item.get('teks_transkrip') or ''),
                })

        visual_dirs = []
        raw_vis = c.get('visual_instructions') or c.get('instruksi_visual_ai')
        if isinstance(raw_vis, list):
            for v_item in raw_vis:
                if not isinstance(v_item, dict):
                    continue
                v_ts = str(v_item.get('relative_timestamp') or v_item.get('timestamp_relatif') or '').strip()
                v_act = str(v_item.get('action') or v_item.get('aksi') or '').strip()
                if v_ts or v_act:
                    visual_dirs.append({"relative_timestamp": v_ts or "00:00", "action": v_act})

        formatted_clips.append({
            "title": title,
            "start_time": float(start_s),
            "end_time": float(end_s),
            "hook_time": float(hook_s) if hook_s is not None else None,
            "hook_reorder_start": float(hr_start) if hr_start is not None else None,
            "hook_reorder_end": float(hr_end) if hr_end is not None else None,
            "virality_score": int(c.get('virality_score', 0) or 0),
            "key_quotes": c.get('key_quotes') if isinstance(c.get('key_quotes'), list) else [],
            "title_suggestion": title_sug,
            "caption_suggestion": str(c.get('caption_suggestion', '') or ''),
            "hashtag_suggestion": str(c.get('hashtag_suggestion', '') or ''),
            "hook_variations": hooks,
            "story_structure": story_stages,
            "visual_instructions": visual_dirs,
        })
    return {
        "summary": str(data.get("summary", "") or ""),
        "clips": formatted_clips
    }


def parse_lenient_json_analysis(raw_text: str, channel: str = "", lang_code: str = "en") -> Optional[dict]:
    """Robust parser that extracts and repairs structured analysis even if truncated, unescaped, or containing trailing commas."""
    if not raw_text or not raw_text.strip():
        return None

    clean_text = raw_text.strip()
    if clean_text.startswith("```"):
        clean_text = re.sub(r"^```[a-zA-Z]*\n?", "", clean_text)
        clean_text = re.sub(r"\n?```$", "", clean_text)
    clean_text = clean_text.strip()

    # 1. Standard json parse
    try:
        data = json.loads(clean_text)
        if isinstance(data, dict):
            return _format_parsed_dict(data, channel, lang_code)
    except Exception:
        pass

    # 2. Fix trailing commas (e.g. [...,])
    try:
        no_trailing_commas = re.sub(r',\s*([\]}])', r'\1', clean_text)
        data = json.loads(no_trailing_commas)
        if isinstance(data, dict):
            return _format_parsed_dict(data, channel, lang_code)
    except Exception:
        pass

    # 3. Truncated JSON repair (recovers clips when output was cut off mid-response)
    try:
        last_brace_idx = clean_text.rfind("}")
        if last_brace_idx != -1:
            truncated_candidate = clean_text[:last_brace_idx + 1]
            if '"clips"' in truncated_candidate:
                if not truncated_candidate.endswith("]}"):
                    if truncated_candidate.endswith("]"):
                        truncated_candidate += "}"
                    else:
                        truncated_candidate += "\n]}"
                truncated_candidate = re.sub(r',\s*([\]}])', r'\1', truncated_candidate)
                data = json.loads(truncated_candidate)
                if isinstance(data, dict):
                    return _format_parsed_dict(data, channel, lang_code)
    except Exception:
        pass

    # 4. Lenient Regex-based Clip Extraction (recovers individual clips even with corrupted JSON syntax)
    try:
        clips_list = []
        summary_match = re.search(r'"summary"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"', clean_text)
        summary = summary_match.group(1).encode().decode('unicode_escape') if summary_match else ""

        raw_clip_blocks = re.findall(r'\{[^{}]*?"(?:title|start_time)"[^{}]*?\}', clean_text, re.DOTALL)
        for block in raw_clip_blocks:
            try:
                clip_obj = json.loads(block)
            except Exception:
                title_m = re.search(r'"title"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"', block)
                start_m = re.search(r'"start_time"\s*:\s*([\d\.]+)', block)
                end_m = re.search(r'"end_time"\s*:\s*([\d\.]+)', block)
                hook_m = re.search(r'"hook_time"\s*:\s*([\d\.]+)', block)
                score_m = re.search(r'"virality_score"\s*:\s*(\d+)', block)
                sug_m = re.search(r'"title_suggestion"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"', block)
                cap_m = re.search(r'"caption_suggestion"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"', block)
                tag_m = re.search(r'"hashtag_suggestion"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"', block)
                quotes_m = re.findall(r'"([^"\\]*(?:\\.[^"\\]*)*)"', block)

                clip_obj = {
                    "title": title_m.group(1) if title_m else "",
                    "start_time": float(start_m.group(1)) if start_m else 0.0,
                    "end_time": float(end_m.group(1)) if end_m else 0.0,
                    "hook_time": float(hook_m.group(1)) if hook_m else None,
                    "virality_score": int(score_m.group(1)) if score_m else 75,
                    "key_quotes": quotes_m[:2] if quotes_m else [],
                    "title_suggestion": sug_m.group(1) if sug_m else "",
                    "caption_suggestion": cap_m.group(1) if cap_m else "",
                    "hashtag_suggestion": tag_m.group(1) if tag_m else "",
                }

            if clip_obj.get("start_time", 0.0) or clip_obj.get("end_time", 0.0) or clip_obj.get("title"):
                clips_list.append(clip_obj)

        if clips_list:
            return _format_parsed_dict({"summary": summary, "clips": clips_list}, channel, lang_code)
    except Exception as e:
        logger.warning(f"Lenient regex parsing error: {e}")

    return None


router = APIRouter(tags=["Analyze"])


@router.post("/api/football-plan")
async def plan_football_highlights(request: FootballPlanRequest):
    from backend.services.football_edits import football_highlights
    try:
        return {"highlights": football_highlights([clip.model_dump() for clip in request.clips], request.versions)}
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/api/health")
def health_check(refresh: bool = False):
    is_vercel = bool(os.environ.get("VERCEL") or os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))
    keys = get_supadata_keys()
    proxy = get_proxy_url()
    has_gemini = bool(os.environ.get("GEMINI_API_KEY"))
    supadata_info = get_supadata_usage_data(force=refresh) if keys else {
        "total_keys": 0,
        "total_limit": 0,
        "total_used": 0,
        "total_remaining": 0,
        "usage_percent": 0.0,
        "active_keys": 0,
        "exhausted_keys": 0,
        "keys_detail": [],
        "status": "not_configured"
    }
    return {
        "status": "ok",
        "message": "CHEAT CLIP PRO API is active",
        "is_vercel": is_vercel,
        "is_server": is_server_environment(),
        "proxy_configured": bool(proxy),
        "gemini_env_configured": has_gemini,
        "supadata_keys_count": len(keys),
        "supadata": supadata_info
    }


@router.get("/api/supadata-usage")
def supadata_usage_endpoint(refresh: bool = False):
    """Returns real-time usage and remaining credit quota across all configured Supadata API keys."""
    return get_supadata_usage_data(force=refresh)


@router.get("/api/models")
def list_available_models(api_key: str = ""):
    """Fetches list of available Gemini models using the user's API key, prioritizing Flash models (newest first)."""
    models = list_available_gemini_models(api_key)
    return {"models": models}


@router.post("/api/analyze")
async def analyze_video(request: AnalyzeRequest, http_request: Request):
    """Stream real-time progress via Server-Sent Events, then deliver the final result."""

    if request.provider == 'chatgpt':
        from backend.services.chatgpt_auth import require_local
        require_local(http_request)

    async def stream():
        gemini_key = (request.api_key or os.environ.get("GEMINI_API_KEY") or '').strip()
        is_mock = request.provider == 'gemini' and gemini_key.lower() == "mock"

        if request.provider == 'gemini' and not gemini_key:
            yield _sse({"error": "Gemini API Key is required. Enter it in the web interface.", "status": 400})
            return

        if request.provider == 'chatgpt':
            from backend.services.chatgpt_auth import ChatGPTError
            from backend.services.chatgpt_client import model_catalog
            try:
                catalog = await model_catalog(request.chatgpt_account_id)
                if request.model not in {item['slug'] for item in catalog}:
                    raise ChatGPTError('Pilih model yang tersedia untuk akun ChatGPT ini.')
            except ChatGPTError as exc:
                yield _sse({'error': str(exc), 'status': exc.status})
                return

        if request.analysis_mode == 'football' and request.provider == 'chatgpt':
            from backend.services.chatgpt_football import chatgpt_football_events
            async for event in chatgpt_football_events(request):
                yield _sse(event)
            return

        if request.analysis_mode == 'football':
            from backend.services.football_service import football_events
            async for event in football_events(request, gemini_key):
                yield _sse(event)
            return

        # ── Step 1: Detect Source Type & Extract Metadata ───────────────────
        req_clean = request.url.strip()
        is_uploaded = False
        is_gdrive = is_google_drive_url(req_clean)
        uploaded_file_path: Optional[Path] = None

        if is_gdrive:
            yield _sse({
                "step": 1,
                "step_progress": 10,
                "overall_progress": 5,
                "stage": "Connecting to Google Drive",
                "detail": "Resolving Google Drive sharing link & preparing download...",
                "message": "Connecting to Google Drive..."
            })
            loop = asyncio.get_running_loop()
            gdrive_queue: asyncio.Queue = asyncio.Queue()

            def gdrive_progress(stage: str, detail: str, step_pct: int = 30):
                loop.call_soon_threadsafe(gdrive_queue.put_nowait, {
                    "step": 1,
                    "step_progress": step_pct,
                    "overall_progress": min(22, 5 + int(step_pct * 0.17)),
                    "stage": stage,
                    "detail": detail,
                    "message": detail
                })

            try:
                task = asyncio.create_task(
                    asyncio.to_thread(download_google_drive_video, req_clean, gdrive_progress)
                )
                while not task.done():
                    try:
                        evt = await asyncio.wait_for(gdrive_queue.get(), timeout=0.2)
                        yield _sse(evt)
                    except asyncio.TimeoutError:
                        pass
                while not gdrive_queue.empty():
                    yield _sse(gdrive_queue.get_nowait())

                uploaded_file_path = await task
                is_uploaded = True
            except Exception as e:
                yield _sse({"error": f"Failed to fetch video from Google Drive: {str(e)}", "status": 400})
                return
        elif req_clean.startswith("upload_") or req_clean.startswith("/api/video/") or req_clean.startswith("file://") or os.path.exists(req_clean):
            is_uploaded = True
        elif (UPLOADS_DIR / os.path.basename(req_clean.split("?")[0])).exists():
            is_uploaded = True
        else:
            from backend.routers.media import _find_video_file_on_disk
            found_candidate = _find_video_file_on_disk(req_clean)
            if found_candidate and found_candidate.exists():
                is_uploaded = True
                uploaded_file_path = found_candidate

        if is_uploaded:
            if uploaded_file_path is None:
                from backend.routers.media import _find_video_file_on_disk
                found = _find_video_file_on_disk(req_clean)
                if found and found.exists():
                    uploaded_file_path = found
                elif os.path.exists(req_clean):
                    uploaded_file_path = Path(req_clean)
                elif (UPLOADS_DIR / os.path.basename(req_clean.split("?")[0])).exists():
                    uploaded_file_path = UPLOADS_DIR / os.path.basename(req_clean.split("?")[0])
                elif (TEMP_DIR / os.path.basename(req_clean.split("?")[0])).exists():
                    uploaded_file_path = TEMP_DIR / os.path.basename(req_clean.split("?")[0])
                else:
                    yield _sse({"error": "Uploaded video file not found on disk. Please upload again.", "status": 404})
                    return

            video_id = uploaded_file_path.stem
            canonical_url = req_clean if is_gdrive else f"/api/video/{uploaded_file_path.name}"
            video_url = f"/api/video/{uploaded_file_path.name}"
            source_type = "gdrive" if is_gdrive else "upload"

            yield _sse({
                "step": 1,
                "step_progress": 30,
                "overall_progress": 8,
                "stage": "Inspecting Video File",
                "detail": f"Reading streams & container metadata from {uploaded_file_path.name}...",
                "message": f"Inspecting video file: {uploaded_file_path.name}..."
            })

            try:
                metadata = await asyncio.to_thread(get_video_file_metadata, uploaded_file_path)
                title = metadata.get("title") or (uploaded_file_path.stem.replace("gdrive_", "GDrive: ") if is_gdrive else uploaded_file_path.stem)
                channel = "Google Drive" if is_gdrive else "Local Upload"
                duration = metadata.get("duration", 0.0)
                is_live = False
                live_status = "not_live"
                yield _sse({
                    "step": 1,
                    "step_progress": 100,
                    "overall_progress": 25,
                    "stage": "Video Verified",
                    "detail": f"Loaded video \"{title[:45]}\" ({int(duration)}s, {metadata.get('width')}x{metadata.get('height')})",
                    "message": f"Loaded video — \"{title[:45]}\" ({int(duration)}s)"
                })
            except Exception as e:
                yield _sse({"error": f"Failed to probe uploaded video metadata: {str(e)}", "status": 500})
                return

            logger.info(f"Local video loaded: title='{title}', duration={duration}s, path={uploaded_file_path}")

            # ── Step 2: Heatmap via acoustic energy ──────────────────────────
            yield _sse({
                "step": 2,
                "step_progress": 40,
                "overall_progress": 35,
                "stage": "Computing Acoustic Heatmap",
                "detail": "Analyzing audio energy envelope & speech intensity peaks...",
                "message": "Computing audio engagement curve..."
            })
            try:
                heatmap = await asyncio.to_thread(compute_audio_energy_heatmap, uploaded_file_path, duration)
                yield _sse({
                    "step": 2,
                    "step_progress": 100,
                    "overall_progress": 50,
                    "stage": "Acoustic Peaks Decoded",
                    "detail": f"Acoustic engagement heatmap parsed — {len(heatmap)} audience interest data points generated.",
                    "message": f"Acoustic energy heatmap loaded ({len(heatmap)} points)."
                })
            except Exception as e:
                logger.warning(f"Heatmap calculation error: {e}")
                heatmap = []
                yield _sse({
                    "step": 2,
                    "step_progress": 100,
                    "overall_progress": 50,
                    "stage": "Dialogue Fallback",
                    "detail": "Proceeding with full dialogue transcript analysis.",
                    "message": "Proceeding with speech transcription..."
                })

            # ── Step 3: Speech Recognition via Whisper AI ───────────────────
            expected_video_lang = None
            req_lang = (request.transcript_language or "").lower().strip()
            if req_lang in ("id", "in"):
                expected_video_lang = "id"
            elif req_lang == "en":
                expected_video_lang = "en"

            if request.subtitles:
                yield _sse({
                    "step": 3,
                    "step_progress": 30,
                    "overall_progress": 55,
                    "stage": "Parsing Subtitles",
                    "detail": "Parsing custom SRT/TXT subtitle timestamps...",
                    "message": "Parsing manual subtitles..."
                })
                try:
                    transcript_lines = parse_manual_subtitles(request.subtitles, duration)
                    if not transcript_lines:
                        raise Exception("Custom subtitles parsed into empty array.")
                    check_man = validate_transcript_language(transcript_lines, title=title)
                    if not check_man['is_supported']:
                        yield _sse({
                            "error": f"Bahasa subtitle tidak didukung: terdeteksi {check_man['name']}. Cheat Clip Pro hanya memproses bahasa Indonesia dan Inggris.",
                            "status": 400
                        })
                        return
                    yield _sse({
                        "step": 3,
                        "step_progress": 100,
                        "overall_progress": 70,
                        "stage": "Subtitles Ready",
                        "detail": f"Custom subtitles parsed — {len(transcript_lines)} timestamped lines loaded ({check_man['name']}).",
                        "message": f"Custom subtitles parsed — {len(transcript_lines)} lines loaded successfully ({check_man['name']})."
                    })
                except Exception as e:
                    yield _sse({"error": f"Failed to parse manual subtitles: {str(e)}", "status": 400})
                    return
            else:
                loop = asyncio.get_running_loop()
                progress_queue = asyncio.Queue()

                def whisper_progress(stage: str, detail: str, step_pct: int = 30):
                    loop.call_soon_threadsafe(progress_queue.put_nowait, {
                        "step": 3,
                        "step_progress": step_pct,
                        "overall_progress": min(68, 50 + int(step_pct * 0.2)),
                        "stage": stage,
                        "detail": detail,
                        "message": detail
                    })

                yield _sse({
                    "step": 3,
                    "step_progress": 25,
                    "overall_progress": 55,
                    "stage": "Transcribing with Whisper",
                    "detail": "Running OpenAI Whisper neural speech model on video audio track...",
                    "message": "Transcribing video dialogue with Whisper AI..."
                })

                try:
                    task = asyncio.create_task(
                        asyncio.to_thread(transcribe_local_video_file, uploaded_file_path, whisper_progress, expected_video_lang)
                    )
                    while not task.done():
                        try:
                            evt = await asyncio.wait_for(progress_queue.get(), timeout=0.2)
                            yield _sse(evt)
                        except asyncio.TimeoutError:
                            pass

                    while not progress_queue.empty():
                        yield _sse(progress_queue.get_nowait())

                    transcript_lines = await task
                    if not transcript_lines:
                        if is_mock:
                            transcript_lines = [
                                {"text": "Hello and welcome to this video.",            "start":  0.0, "duration": 3.0},
                                {"text": "Today we are looking at how this app works.",  "start":  3.0, "duration": 4.0},
                                {"text": "It finds viral hotspots and highlights them.",  "start":  7.0, "duration": 4.0},
                                {"text": "This works locally on any uploaded file.",     "start": 11.0, "duration": 3.0},
                            ]
                        else:
                            yield _sse({
                                "error": "No spoken words were detected in this video file. Ensure the video contains clear audible speech.",
                                "status": 400
                            })
                            return

                    check_up = validate_transcript_language(transcript_lines, title=title)
                    if not check_up['is_supported']:
                        yield _sse({
                            "error": (
                                f"Video ini terdeteksi menggunakan percakapan dalam bahasa {check_up['name']}. "
                                "Cheat Clip Pro difokuskan khusus untuk video dalam Bahasa Indonesia dan Bahasa Inggris saja."
                            ),
                            "status": 400
                        })
                        return

                    yield _sse({
                        "step": 3,
                        "step_progress": 100,
                        "overall_progress": 70,
                        "stage": "Dialogue Transcribed",
                        "detail": f"Whisper speech-to-text complete ({check_up['name']}) — {len(transcript_lines)} timestamped dialogue sentences ready.",
                        "message": f"Whisper transcribed {len(transcript_lines)} dialogue segments successfully ({check_up['name']})."
                    })
                except Exception as e:
                    if is_mock:
                        transcript_lines = [
                            {"text": "Sample speech from uploaded mock video.", "start": 0.0, "duration": 4.0},
                            {"text": "Highlighting viral moments automatically.", "start": 4.0, "duration": 5.0}
                        ]
                    else:
                        yield _sse({"error": f"Whisper transcription failed: {str(e)}", "status": 500})
                        return

        else:
            # ── YouTube extraction path ──────────────────────────────────────
            source_type = "youtube"
            video_url = None
            video_id = extract_video_id(request.url)
            if not video_id:
                if not is_mock:
                    yield _sse({"error": "Invalid YouTube URL or file reference. Please check and try again.", "status": 400})
                    return
                video_id = "dQw4w9WgXcQ"

            canonical_url = f"https://www.youtube.com/watch?v={video_id}"

            yield _sse({
                "step": 1,
                "step_progress": 30,
                "overall_progress": 8,
                "stage": "Connecting to YouTube",
                "detail": "Connecting to YouTube & fetching video metadata...",
                "message": "Connecting to YouTube — fetching video title and duration..."
            })

            channel = ""
            expected_video_lang = None
            req_lang = (request.transcript_language or "").lower().strip()
            if req_lang in ("id", "in"):
                expected_video_lang = "id"
            elif req_lang == "en":
                expected_video_lang = "en"

            try:
                metadata = await asyncio.to_thread(fetch_video_metadata, canonical_url, request.proxy, request.cookies)
                title    = metadata["title"]
                channel  = metadata.get("channel", "")
                duration = metadata["duration"]
                heatmap  = metadata.get("heatmap") or []
                is_live  = metadata.get("is_live", False)
                live_status = metadata.get("live_status", "not_live")

                # If transcript_language was not explicitly provided by request, infer from metadata
                if not expected_video_lang:
                    audio_lang_raw = (metadata.get("audio_language") or "").lower().strip()
                    if audio_lang_raw in ("id", "in"):
                        expected_video_lang = "id"
                    elif audio_lang_raw == "en":
                        expected_video_lang = "en"
                yield _sse({
                    "step": 1,
                    "step_progress": 100,
                    "overall_progress": 25,
                    "stage": "Video Verified",
                    "detail": f"Loaded metadata for \"{title[:45]}\" ({int(duration)}s)",
                    "message": f"Connected — \"{title[:45]}\" ({int(duration)}s)"
                })
            except Exception as e:
                if is_mock:
                    title = "Mock YouTube Video"
                    channel = "Cheat Clip Pro"
                    duration = 212.0
                    heatmap = []
                    is_live = False
                    live_status = "not_live"
                    yield _sse({
                        "step": 1,
                        "step_progress": 100,
                        "overall_progress": 25,
                        "stage": "Video Verified",
                        "detail": "Loaded mock video metadata (212s)",
                        "message": "Mock video metadata loaded"
                    })
                else:
                    msg = e.detail if isinstance(e, HTTPException) else str(e)
                    yield _sse({"error": f"Failed to fetch video details: {msg}", "status": 500})
                    return

            logger.info(f"Metadata fetched: title='{title}', duration={duration}s, heatmap_pts={len(heatmap)}")

            # ── Step 2: Heatmap ──────────────────────────────────────────────────
            yield _sse({
                "step": 2,
                "step_progress": 40,
                "overall_progress": 35,
                "stage": "Scraping Retention",
                "detail": "Extracting viewer replay telemetry and retention curve...",
                "message": "Scraping player viewer retention curve..."
            })
            if heatmap:
                yield _sse({
                    "step": 2,
                    "step_progress": 100,
                    "overall_progress": 50,
                    "stage": "Retention Decoded",
                    "detail": f"Viewer retention heatmap loaded — {len(heatmap)} audience interest data points parsed.",
                    "message": f"Viewer retention heatmap loaded — {len(heatmap)} data points scraped."
                })
            else:
                yield _sse({
                    "step": 2,
                    "step_progress": 100,
                    "overall_progress": 50,
                    "stage": "Dialogue Fallback",
                    "detail": "No heatmap curve available — relying on full transcript dialogue analysis.",
                    "message": "No heatmap available for this video — will rely on transcript content analysis."
                })

            # ── Step 3: Transcript ───────────────────────────────────────────────
            if request.subtitles:
                yield _sse({
                    "step": 3,
                    "step_progress": 30,
                    "overall_progress": 55,
                    "stage": "Parsing Subtitles",
                    "detail": "Parsing custom SRT/TXT subtitle timestamps...",
                    "message": "Parsing manual subtitles..."
                })
                try:
                    transcript_lines = parse_manual_subtitles(request.subtitles, duration)
                    if not transcript_lines:
                        raise Exception("Custom subtitles parsed into empty array.")
                    check_man = validate_transcript_language(transcript_lines, expected_video_lang=None, title=title)
                    if not check_man['is_supported']:
                        yield _sse({
                            "error": f"Bahasa subtitle tidak didukung: terdeteksi {check_man['name']}. Cheat Clip Pro hanya memproses bahasa Indonesia dan Inggris.",
                            "status": 400
                        })
                        return
                    if check_man['mismatch_detected']:
                        yield _sse({
                            "error": check_man['error_message'],
                            "status": 400
                        })
                        return

                    yield _sse({
                        "step": 3,
                        "step_progress": 100,
                        "overall_progress": 70,
                        "stage": "Subtitles Ready",
                        "detail": f"Custom subtitles parsed — {len(transcript_lines)} timestamped lines loaded ({check_man['name']}).",
                        "message": f"Custom subtitles parsed — {len(transcript_lines)} lines loaded successfully ({check_man['name']})."
                    })
                except Exception as e:
                    yield _sse({"error": f"Failed to parse manual subtitles: {str(e)}", "status": 400})
                    return
            else:
                loop = asyncio.get_running_loop()
                progress_queue = asyncio.Queue()

                def progress_callback(stage: str, detail: str, step_pct: int = 30):
                    loop.call_soon_threadsafe(progress_queue.put_nowait, {
                        "step": 3,
                        "step_progress": step_pct,
                        "overall_progress": min(68, 50 + int(step_pct * 0.2)),
                        "stage": stage,
                        "detail": detail,
                        "message": detail
                    })

                # Initial stage event
                yield _sse({
                    "step": 3,
                    "step_progress": 25,
                    "overall_progress": 55,
                    "stage": "Fetching Subtitles",
                    "detail": "Initializing multi-tier subtitle extraction pipeline...",
                    "message": "Initializing multi-tier subtitle extraction pipeline..."
                })

                try:
                    task = asyncio.create_task(
                        asyncio.to_thread(fetch_transcript, video_id, request.proxy, progress_callback, request.cookies, expected_video_lang)
                    )

                    while not task.done():
                        try:
                            evt = await asyncio.wait_for(progress_queue.get(), timeout=0.2)
                            yield _sse(evt)
                        except asyncio.TimeoutError:
                            pass

                    while not progress_queue.empty():
                        yield _sse(progress_queue.get_nowait())

                    transcript_lines = await task
                    # Validate that fetched transcript is strictly ID or EN and matches authentic spoken audio
                    val = validate_transcript_language(transcript_lines, expected_video_lang=expected_video_lang, title=title)
                    if not val['is_supported'] or val['mismatch_detected']:
                        logger.warning(f"Fetched YouTube transcript rejected by language validator: {val.get('error_message')}. Discarding to trigger Whisper AI fallback...")
                        transcript_lines = []
                        raise Exception(f"Transcript language validation rejected: {val.get('error_message')}")

                    yield _sse({
                        "step": 3,
                        "step_progress": 100,
                        "overall_progress": 70,
                        "stage": "Subtitles Ready",
                        "detail": f"Subtitles loaded ({val['name']}) — {len(transcript_lines)} dialogue sentences with timestamps ready.",
                        "message": f"Subtitles loaded ({val['name']}) — {len(transcript_lines)} lines parsed successfully."
                    })
                except Exception as e:
                    if is_mock:
                        transcript_lines = [
                            {"text": "Hello and welcome to this video.",            "start":  0.0, "duration": 3.0},
                            {"text": "Today we are looking at how this app works.",  "start":  3.0, "duration": 4.0},
                            {"text": "It finds viral hotspots and highlights them.",  "start":  7.0, "duration": 4.0},
                            {"text": "Most people think it's magic.",               "start": 11.0, "duration": 3.0},
                            {"text": "But it uses YouTube player heatmaps.",         "start": 14.0, "duration": 4.0},
                            {"text": "And processes them with Gemini AI models.",    "start": 18.0, "duration": 4.0},
                            {"text": "This is changing how editors crop videos.",    "start": 22.0, "duration": 5.0},
                            {"text": "If you want to grow on TikTok, try it.",      "start": 27.0, "duration": 5.0},
                            {"text": "We will explore the code next.",               "start": 32.0, "duration": 3.0},
                        ]
                        yield _sse({
                            "step": 3,
                            "step_progress": 100,
                            "overall_progress": 70,
                            "stage": "Subtitles Ready",
                            "detail": "Mock mode — 9 sample dialogue lines loaded.",
                            "message": "Mock mode — using sample transcript."
                        })
                    elif is_live or live_status in ('is_live', 'is_upcoming', 'post_live'):
                        yield _sse({
                            "error": (
                                "No subtitles could be retrieved because this video is currently live, "
                                "upcoming, or recently completed (post-live processing). Subtitles are only "
                                "available once the live stream ends and YouTube finishes processing the video. "
                                "You can upload custom subtitles manually to analyze this video."
                            ),
                            "status": 400
                        })
                        return
                    else:
                        # ── Automatic Whisper AI Neural Speech Recognition Fallback ───
                        logger.info(f"Direct subtitles unavailable for {video_id}. Attempting automatic Whisper AI speech transcription fallback...")
                        yield _sse({
                            "step": 3,
                            "step_progress": 35,
                            "overall_progress": 56,
                            "stage": "AI Speech Fallback",
                            "detail": "Direct YouTube subtitles restricted (Bot check / No CC). Downloading audio track & transcribing with Whisper AI...",
                            "message": "Direct subtitles restricted — downloading audio & running Whisper AI..."
                        })

                        audio_path = None
                        try:
                            whisper_audio_queue = asyncio.Queue()
                            def audio_dl_progress(stage: str, detail: str, step_pct: int = 40):
                                loop.call_soon_threadsafe(whisper_audio_queue.put_nowait, {
                                    "step": 3,
                                    "step_progress": step_pct,
                                    "overall_progress": min(62, 54 + int(step_pct * 0.12)),
                                    "stage": stage,
                                    "detail": detail,
                                    "message": detail
                                })

                            audio_dl_task = asyncio.create_task(
                                asyncio.to_thread(download_youtube_audio_file, video_id, None, request.proxy, request.cookies, audio_dl_progress)
                            )
                            while not audio_dl_task.done():
                                try:
                                    evt = await asyncio.wait_for(whisper_audio_queue.get(), timeout=0.2)
                                    yield _sse(evt)
                                except asyncio.TimeoutError:
                                    pass
                            while not whisper_audio_queue.empty():
                                yield _sse(whisper_audio_queue.get_nowait())

                            audio_path = await audio_dl_task
                        except Exception as dl_err:
                            logger.warning(f"Audio download for Whisper failed: {dl_err}")

                        if audio_path and Path(audio_path).exists():
                            yield _sse({
                                "step": 3,
                                "step_progress": 60,
                                "overall_progress": 60,
                                "stage": "Transcribing with Whisper",
                                "detail": "Running OpenAI Whisper neural speech model on video audio track...",
                                "message": "Transcribing dialogue with Whisper AI..."
                            })

                            whisper_trans_queue = asyncio.Queue()
                            def whisper_trans_progress(stage: str, detail: str, step_pct: int = 50):
                                loop.call_soon_threadsafe(whisper_trans_queue.put_nowait, {
                                    "step": 3,
                                    "step_progress": step_pct,
                                    "overall_progress": min(68, 58 + int(step_pct * 0.12)),
                                    "stage": stage,
                                    "detail": detail,
                                    "message": detail
                                })

                            try:
                                w_task = asyncio.create_task(
                                    asyncio.to_thread(transcribe_local_video_file, audio_path, whisper_trans_progress, expected_video_lang)
                                )
                                while not w_task.done():
                                    try:
                                        evt = await asyncio.wait_for(whisper_trans_queue.get(), timeout=0.2)
                                        yield _sse(evt)
                                    except asyncio.TimeoutError:
                                        pass
                                while not whisper_trans_queue.empty():
                                    yield _sse(whisper_trans_queue.get_nowait())

                                transcript_lines = await w_task
                            except Exception as w_err:
                                logger.warning(f"Whisper transcription failed: {w_err}")
                                transcript_lines = []

                            if transcript_lines:
                                w_check = validate_transcript_language(transcript_lines, expected_video_lang=expected_video_lang, title=title)
                                if not w_check['is_supported']:
                                    yield _sse({
                                        "error": (
                                            f"Audio video ini terdeteksi menggunakan percakapan dalam bahasa {w_check['name']}. "
                                            "Cheat Clip Pro difokuskan khusus untuk video dalam Bahasa Indonesia dan Bahasa Inggris saja."
                                        ),
                                        "status": 400
                                    })
                                    return

                                if duration <= 0.0:
                                    try:
                                        audio_meta = await asyncio.to_thread(get_video_file_metadata, audio_path)
                                        duration = float(audio_meta.get("duration") or 0.0)
                                    except Exception:
                                        pass
                                    if duration <= 0.0 and transcript_lines:
                                        last = transcript_lines[-1]
                                        duration = float(last.get("start", 0.0) + last.get("duration", 0.0))

                                if (not heatmap or len(heatmap) == 0) and duration > 0.0:
                                    try:
                                        heatmap = await asyncio.to_thread(compute_audio_energy_heatmap, audio_path, duration)
                                    except Exception as hm_err:
                                        logger.warning(f"Heatmap calculation from audio failed: {hm_err}")

                                yield _sse({
                                    "step": 3,
                                    "step_progress": 100,
                                    "overall_progress": 70,
                                    "stage": "Subtitles Ready",
                                    "detail": f"Whisper speech-to-text complete ({w_check['name']}) — {len(transcript_lines)} dialogue sentences with timestamps ready.",
                                    "message": f"Whisper transcribed {len(transcript_lines)} lines parsed successfully ({w_check['name']})."
                                })
                            else:
                                msg = e.detail if isinstance(e, HTTPException) else str(e)
                                yield _sse({"error": f"Speech transcription failed: {msg}", "status": 400})
                                return
                        else:
                            msg = e.detail if isinstance(e, HTTPException) else str(e)
                            yield _sse({"error": msg, "status": 400})
                            return

        # Estimate duration from transcript if missing
        if duration == 0.0 and transcript_lines:
            last = transcript_lines[-1]
            duration = last.get("start", 0.0) + last.get("duration", 0.0)

        # Slice transcript based on custom search range if provided
        start_bound = 0.0
        end_bound = duration
        if request.range_start is not None or request.range_end is not None:
            start_bound = request.range_start if request.range_start is not None else 0.0
            end_bound = request.range_end if request.range_end is not None else duration

            if start_bound < 0.0:
                start_bound = 0.0
            if end_bound > duration:
                end_bound = duration

            if start_bound >= end_bound:
                yield _sse({"error": "Invalid search range: start time must be less than end time.", "status": 400})
                return

            filtered_lines = []
            for line in transcript_lines:
                ls = line.get("start", 0.0)
                le = ls + line.get("duration", 0.0)
                if max(ls, start_bound) < min(le, end_bound):
                    filtered_lines.append(line)

            transcript_lines = filtered_lines
            if not transcript_lines:
                yield _sse({"error": f"No subtitles found in the specified range {start_bound}s to {end_bound}s.", "status": 400})
                return

            duration = end_bound - start_bound
            logger.info(f"Filtered transcript to custom range: {start_bound}s to {end_bound}s (duration: {duration}s)")

        # Enrich transcript with heatmap engagement scores
        enriched_transcript = []
        for line in transcript_lines:
            ls   = line.get("start", 0.0)
            ld   = line.get("duration", 0.0)
            le   = ls + ld
            score = get_average_heatmap_value(ls, le, heatmap)
            enriched_transcript.append({
                "start":      round(ls, 2),
                "end":        round(le, 2),
                "text":       line.get("text", ""),
                "engagement": round(score, 3)
            })

        # ── Mock short-circuit ───────────────────────────────────────────────
        if is_mock:
            mock_stages = [
                ("Context Assembly", "Aligning 9 transcript dialogue lines with retention telemetry...", 30, 78),
                ("Viral Hook & Curiosity Detection", "Scanning transcript dialogue for viral hooks & curiosity gaps...", 65, 88),
                ("Virality Scoring & Selection", "Calculating virality coefficients and formatting clip candidates...", 92, 95),
            ]
            for s_name, s_detail, s_prog, o_prog in mock_stages:
                yield _sse({
                    "step": 4,
                    "step_progress": s_prog,
                    "overall_progress": o_prog,
                    "stage": s_name,
                    "detail": s_detail,
                    "model": "gemini-2.5-flash (Mock)",
                    "message": f"Mock AI ({s_name}): {s_detail}"
                })
                await asyncio.sleep(0.7)

            mock_clips = [
                ViralClip(title="Finding hotspots using heatmaps",  start_time=11.0, end_time=22.0, hook_time=14.0, virality_score=95,
                          key_quotes=["Uses YouTube player heatmaps.", "Processes using Gemini AI."],
                          transcript="Most people think it's magic. But it uses YouTube player heatmaps.",
                          title_suggestion="Unlock Video Virality Secrets",
                          caption_suggestion="Stop guessing what works! Here's how to use heatmaps to find viral hotspots in seconds. 🔥",
                          hashtag_suggestion="#viralclips #videoediting #heatmaps #aitools"),
                ViralClip(title="Grow on TikTok or Reels",          start_time=22.0, end_time=32.0, hook_time=27.0, virality_score=88,
                          key_quotes=["Changing how editors crop videos.", "If you want to grow on TikTok, try it."],
                          transcript="This is changing how editors crop videos. If you want to grow on TikTok, try it.",
                          title_suggestion="The Ultimate TikTok Growth Hack",
                          caption_suggestion="Want to scale your TikTok views? This tool will revolutionize your workflow. 🚀",
                          hashtag_suggestion="#tiktokgrowth #reels #shorts #editingtips"),
                ViralClip(title="Introductory overview of the tool", start_time=0.0,  end_time=11.0, hook_time=3.0, virality_score=72,
                          key_quotes=["Hello and welcome.", "Finds viral hotspots."],
                          transcript="Hello and welcome. It finds viral hotspots and highlights them.",
                          title_suggestion="Meet Cheat Clip Pro AI",
                          caption_suggestion="Say hello to your new AI co-editor. Find the absolute best parts of any video instantly.",
                          hashtag_suggestion="#cheatclippro #aiediting #growthmindset"),
            ]
            mock_heatmap = [
                HeatmapPoint(start_time=i*10.0, end_time=(i+1)*10.0,
                             value=0.2 + (0.6 if i in [2,5,8,12,16] else 0.1))
                for i in range(20)
            ] if not heatmap else [
                HeatmapPoint(start_time=float(pt.get('start_time',0.0)),
                             end_time=float(pt.get('end_time',0.0)),
                             value=float(pt.get('value',0.0)))
                for pt in heatmap
            ]
            result = AnalyzeResponse(
                video_id=video_id, title=title, channel=channel, duration=duration or 200.0,
                heatmap=mock_heatmap,
                summary="Mock analysis: this video explains how CHEAT CLIP PRO works. #aitools #videoediting #productivity",
                clips=mock_clips,
                model="Mock Gemini"
            )
            yield _sse({
                "step": 4,
                "step_progress": 100,
                "overall_progress": 100,
                "stage": "Analysis Complete",
                "detail": "Generated 3 viral clip candidates successfully.",
                "done": True,
                "result": result.model_dump()
            })
            return

        is_long_video = duration > 3600
        is_auto_clip_count = False
        target_count_num = None
        if request.target_clip_count is not None:
            if isinstance(request.target_clip_count, str) and request.target_clip_count.lower() == 'auto':
                is_auto_clip_count = True
            else:
                try:
                    target_count_num = int(request.target_clip_count)
                    if target_count_num <= 0:
                        is_auto_clip_count = True
                except (ValueError, TypeError):
                    is_auto_clip_count = True
        else:
            is_auto_clip_count = True

        if not is_auto_clip_count and target_count_num:
            N = target_count_num
            if N <= 5:
                min_clips = max(1, N - 1)
                max_clips = N + 2
            elif N <= 10:
                min_clips = max(1, N - 2)
                max_clips = N + 3
            else:
                min_clips = max(1, N - 5)
                max_clips = N + 5
            clip_range = f"{min_clips}-{max_clips}"
            clip_count_instruction = (
                f"TARGET CLIP COUNT: Approximately {clip_range} clips. "
                f"Identify the highest-quality, most viral segments within this range."
            )
        else:
            if duration <= 300:
                auto_clip_target = "3-5"
            elif duration <= 900:
                auto_clip_target = "5-10"
            elif duration <= 1800:
                auto_clip_target = "8-15"
            elif duration <= 3600:
                auto_clip_target = "10-20"
            else:
                auto_clip_target = "15-25"

            clip_range = f"{auto_clip_target} clips (AI-selected based on viral potential)"
            clip_count_instruction = (
                f"DYNAMIC AUTO CLIP COUNT & TOPIC CURATION RULES:\n"
                f"- Extract approximately {auto_clip_target} high-impact, standalone viral clips based on the most captivating moments in this video.\n"
                f"- High-Interest Standalone Topics Required: Every single clip MUST focus on an interesting, distinct, and compelling topic, idea, debate, story, funny moment, or revelation. Do NOT produce repetitive, weak, or trivial filler clips."
            )

        # ── Step 4: Build prompt & Detect Language ─────────────────────────────
        detected_lang = detect_transcript_language(enriched_transcript, title)
        if not detected_lang.get('is_supported', True):
            yield _sse({
                "error": (
                    f"Transkrip video terdeteksi dalam bahasa {detected_lang.get('name')}. "
                    "Cheat Clip Pro difokuskan khusus untuk video dalam Bahasa Indonesia dan Bahasa Inggris saja."
                ),
                "status": 400
            })
            return

        lang_code = detected_lang.get('code', 'en')
        if lang_code not in ('id', 'en'):
            yield _sse({
                "error": f"Bahasa transkrip ({lang_code}) tidak valid. Cheat Clip Pro hanya memproses bahasa Indonesia dan Inggris.",
                "status": 400
            })
            return

        lang_name = detected_lang.get('name', 'English')
        logger.info(f"Detected video language: {lang_name} ({lang_code}) - confidence {detected_lang.get('confidence', 0.0)}")

        transcript_dump = []
        for line in enriched_transcript:
            eng = f"|{line['engagement']:.2f}" if heatmap and line['engagement'] > 0 else ""
            transcript_dump.append(f"{line['start']:.1f}|{line['end']:.1f}{eng} {line['text']}")

        MAX_LINES = 6000 if is_long_video else 2500
        if len(transcript_dump) > MAX_LINES:
            logger.warning(f"Transcript {len(transcript_dump)} lines — smart-sampling across full duration to preserve late highlights.")
            step = len(transcript_dump) / float(MAX_LINES)
            transcript_dump = [transcript_dump[int(i * step)] for i in range(MAX_LINES)]

        transcript_text = "\n".join(transcript_dump)

        req_dur_lower = str(request.duration).lower()
        is_auto_duration = req_dur_lower == "auto"
        is_long_story_duration = req_dur_lower in ("60plus", "90s", ">60s")
        if is_long_story_duration:
            dur_range = "60-110s (> 60s full storytelling arcs)"
            duration_instruction = (
                "EXTENDED >60s COMPLETE STORYTELLING GUIDELINES:\n"
                "- Select deep, high-retention narrative or debate arcs that naturally run ABOVE 60 seconds (typically 60s to 110s, up to 120s maximum).\n"
                "- NEVER chop an explanation, argument, or twist early just to stay under 60s — keep the full setup, rising conflict, and payoff intact."
            )
        elif is_auto_duration:
            dur_range = "Auto complete story arcs (~20s to ~90s+, max 120s)"
            duration_instruction = (
                "DYNAMIC AUTO CLIP DURATION & COMPLETE STORY GUIDELINES:\n"
                "- Intelligently adapt duration to the speaker's TRUE complete thought (typically 20-75s, extending cleanly to 60-110s when a complete explanation or story requires >60s).\n"
                "- NEVER chop mid-sentence, mid-story, or mid-punchline. Retaining full narrative context from opening question/setup through the final closing sentence ALWAYS takes priority over hitting a short arbitrary duration.\n"
                "- Soft maximum: ~120 seconds (2 minutes). Every clip MUST begin and end strictly at complete sentence boundaries."
            )
        else:
            dur_target = {"15s": "12-24s", "30s": "25-45s", "60s": "48-75s"}.get(request.duration, "25-45s")
            dur_range = dur_target
            duration_instruction = (
                f"Target clip length: {dur_target}. "
                f"Slightly extending past {dur_target} is ALWAYS preferable to cutting a sentence or punchline incomplete."
            )

        heatmap_note = (
            "Columns: start|end|audience_interest(0-1). Prioritise high-interest peaks."
            if heatmap else
            "No audience interest data. Use content hooks, energy, and story arcs."
        )
        focus_instruction = ""
        if request.analysis_mode == 'gaming':
            focus_instruction += (
                "CRITICAL GAMING STREAMER HIGHLIGHT FOCUS:\n"
                "- This video is a GAMING or LIVESTREAM clip.\n"
                "- Aggressively prioritize high-energy, viral streamer moments:\n"
                "  1. Streamer intense reactions, screams, jumpscares, rage quits, laughing fits, and dramatic outbursts.\n"
                "  2. Clutch plays, epic kills, boss fights, unbelievable wins, or funny fails/glitches.\n"
                "  3. Memorable streamer banter with chat, funny sound effects, or unexpected game plot twists.\n"
                "- STRICTLY AVOID boring menu navigation, silent pauses, long loading screens, or monotonous grinding.\n\n"
            )
        if request.custom_prompt and request.custom_prompt.strip():
            focus_instruction += (
                f"CRITICAL USER SEARCH FOCUS:\n"
                f"The user specifically wants you to find clips matching the following query/theme: \"{request.custom_prompt.strip()}\".\n"
                f"Prioritize and tailor your selection of viral clips to fit this request, while still ensuring they make good standalone clips.\n"
                f"IMPORTANT: Regardless of the language this query was typed in, your generated titles, summaries, quotes, and captions MUST REMAIN IN THE VIDEO'S SPOKEN LANGUAGE ({lang_name}). DO NOT translate the video's content to match the language of the search query.\n\n"
            )

        channel_context = f"- Channel / Host / Creator: {channel}\n" if channel else ""

        prompt = (
            f"You are a world-class Short-Form Video Editor and Viral Retention Strategist for TikTok, Instagram Reels, and YouTube Shorts.\n"
            f"Analyze this long-form transcript with timestamps and extract {clip_range} HIGHEST-RETENTION standalone viral clips.\n\n"
            f"MANDATORY SELECTION & RETENTION RULES (MUST FOLLOW STRICTLY):\n"
            f"1. **COMPLETE STORY ARC FROM START TO FINISH (ZERO MID-CUTS)**: Focus strictly on moments with a COMPLETE narrative arc. NEVER start or end mid-sentence, mid-story, or mid-punchline:\n"
            f"   - **`start_time` RULE**: MUST step back slightly before the opening sentence/topic context begins so viewers immediately understand the conversation's background without confusion (still avoiding boring greetings like 'halo guys').\n"
            f"   - **`end_time` RULE**: MUST wait until the core point, conclusion, or punchline finishes completely and closes the sentence cleanly — NEVER leave a clip floating, hanging without resolution, or jumping awkwardly.\n"
            f"   - If the natural complete dialogue runs **20-75s (or >60s up to ~110s)**, preserve the ENTIRE complete story rather than chopping mid-way.\n"
            f"2. **CAUSE & CONFLICT STORY ARC ('A -> BUT B -> THEREFORE C')**: Hunt specifically for segments containing a clear 3-5s opening hook + tension/causality arc: Situation A happens, **BUT** problem/twist B emerges, **THEREFORE** outcome C happens.\n"
            f"3. **OPEN LOOP (CURIOSITY GAP) TO FINAL 10 SECONDS**: Structure every clip so the beginning opens an unanswered question in the viewer's mind, and the core answer, punchline, or resolution lands cleanly inside the LAST ~10 seconds before `end_time`.\n"
            f"4. **CLIMAX 3-SECOND RE-ORDER (`hook_reorder_start` & `hook_reorder_end`)**: If the most shocking, emotional, or unexpected climax quote sits in the MIDDLE or END of the segment (at least 6 seconds after `start_time`), set `hook_reorder_start` and `hook_reorder_end` to that exact ~2.5s–4.0s climax quote so ClipDons can automatically splice that punchy climax into the FIRST 3 seconds as a retention hook before returning cleanly to `start_time` -> `end_time`! Leave them null ONLY if the opening of `start_time` itself is already the strongest shock/hook.\n"
            f"5. **VIRAL PACKAGING & TIMING**:\n"
            f"   - `title` & `title_suggestion`: STRICTLY MAX 5 WORDS of curiosity-sparking on-screen hook text meant to appear during the first 5 seconds (e.g. 'Rahasia Gagalnya Kebiasaan Lama Ini'). Never generic labels.\n"
            f"   - `caption_suggestion`: Concise, natural, human-sounding caption WITHOUT cringy clickbait/salesy hype words, ending with ONE compelling dilemma question to trigger viewer comments.\n"
            f"   - `hashtag_suggestion`: 5–8 clean lowercase hashtags mixing broad discovery + exact topic niche.\n"
            f"   - `story_structure`: Provide 3 stages in order (`1`: Hook (Klimaks/Pancingan), `2`: Konteks & Konflik (Alur Tetapi/Oleh Karena Itu), `3`: Resolusi / Jawaban Akhir) with exact seconds matching this arc.\n"
            f"   - `visual_instructions`: Provide at least 2 concrete visual cues (e.g., `00:00 - 00:05`: Display 5-word on-screen hook title + subtle 105% slow zoom; `00:15`: Pattern-interrupt frame switch or B-roll cut).\n\n"
            f"VIDEO CONTEXT:\n"
            f"- Video Title: {title}\n"
            f"{channel_context}"
            f"- Video Duration: {int(start_bound)}s to {int(end_bound)}s (Total: {int(duration)}s) | Target clip length: {dur_range}\n"
            f"- Heatmap: {heatmap_note}\n"
            f"- DETECTED VIDEO SPOKEN LANGUAGE: {lang_name} (Code: '{lang_code}')\n\n"
            f"================================================================================\n"
            f"CRITICAL MANDATORY LANGUAGE RULE (ZERO TRANSLATION):\n"
            f"================================================================================\n"
            f"THE MAIN SPOKEN LANGUAGE OF THIS VIDEO IS: {lang_name.upper()} (Language Code: '{lang_code}').\n"
            f"YOU MUST GENERATE 100% OF ALL CONTENT STRICTLY AND EXCLUSIVELY IN {lang_name.upper()}.\n\n"
            f"1. NEVER TRANSLATE TO ANY OTHER LANGUAGE!\n"
            f"   - If the video is in English -> ALL titles, title suggestions, summaries, captions, hashtags, and quotes MUST BE 100% IN ENGLISH. Do NOT write Indonesian, Spanish, or any other language!\n"
            f"   - If the video is in Indonesian -> ALL titles, title suggestions, summaries, captions, hashtags, and quotes MUST BE 100% IN INDONESIAN. Do NOT write English, Arabic, or any other language!\n"
            f"   - CRITICAL GUARD FOR INDONESIAN VIDEOS: If speakers use occasional Arabic loanwords or Islamic greetings/phrases (e.g., 'Assalamu\'alaikum', 'Bismillah', 'Alhamdulillah', 'Insya Allah', or Arabic quotes), DO NOT TRANSLATE INTO ARABIC! The video language is 100% BAHASA INDONESIA. All titles, suggestions, and captions MUST be written strictly in BAHASA INDONESIA.\n"
            f"   - If the video is in another language -> ALL output MUST strictly match that language.\n"
            f"   - Even if the user's prompt or search query was written in another language, your output MUST REMAIN 100% IN {lang_name.upper()}.\n"
            f"2. Strict field requirements in {lang_name.upper()}:\n"
            f"   - `summary`: In {lang_name.upper()}.\n"
            f"   - `title`: Catchy title in {lang_name.upper()}, max 8 words.\n"
            f"   - `title_suggestion`: Alternative title in {lang_name.upper()}.\n"
            f"   - `caption_suggestion`: Engaging social caption in {lang_name.upper()}.\n"
            f"   - `hashtag_suggestion`: Relevant hashtags in {lang_name.upper()}.\n"
            f"   - `hook_variations`: Exactly 3 punchy opening hooks (under 12 words each) in {lang_name.upper()} (1. Curiosity, 2. Bold/Controversial, 3. Storytelling) to hook viewer retention in first 3 seconds.\n"
            f"   - `key_quotes`: MUST be verbatim spoken quotes directly from the transcript in {lang_name.upper()}.\n"
            f"================================================================================\n\n"
            f"{duration_instruction}\n\n"
            f"{clip_count_instruction}\n\n"
            f"{focus_instruction}"
            f"CRITICAL TITLE & ATTRIBUTION RULES (NO FIRST-PERSON 'I' OR 'ME'):\n"
            f"1. NEVER write clip titles or title suggestions using first-person pronouns ('I', 'me', 'my', 'mine', 'myself', or equivalents in other languages such as 'saya', 'aku', 'gue')!\n"
            f"2. The user posting or curating these clips is a third-party editor, NOT the person speaking in the video. Titles must NEVER make it look like the clip is expressing the user's personal opinion, story, or reaction (e.g. NEVER write 'Why I think this is bad', 'How I made $100K', 'My biggest mistake', or 'I was shocked' / in Indonesian: NEVER 'Kenapa saya...', 'Cara aku...', 'Opini gue...').\n"
            f"3. ALWAYS attribute statements to the context of the video and the actual person speaking:\n"
            f"   - Use the actual name of the speaker, host, or guest from the video title, channel name ({channel or 'Host'}), or transcript dialogue (e.g. '{channel or 'Speaker'} Explains...', 'Why {channel or 'Host'} Shocked Fans', '[Name] Reveals The Truth' / in Indonesian: '{channel or 'Host'} Menjelaskan...', 'Alasan {channel or 'Host'} Mengungkapkan...').\n"
            f"   - If the speaker's name is not explicitly stated, use their role or descriptive title (e.g. 'Host Reacts...', 'CEO Reveals...', 'Expert Explains...', 'Guest Breaks Down...' / in Indonesian: 'Host Menjelaskan...', 'Pakar Membongkar...').\n"
            f"   - Or use objective, curiosity-driven framing (e.g. 'The Real Truth About...', 'How To Master...', 'Why Most People Fail At...', 'The Harsh Reality of...' / in Indonesian: 'Fakta Sebenarnya Tentang...', 'Cara Menguasai...').\n"
            f"4. Keep titles snappy, viral, engaging, and under 8 words.\n\n"
            f"Transcript (start|end[|interest] text):\n---\n{transcript_text}\n---\n\n"
            f"Rules: use exact seconds from transcript; clips must start/end at sentence boundaries; do not overlap.\n"
            f"Return clips sorted by virality_score desc."
        )

        requested_model = (request.model or 'gemini-2.5-flash').strip()
        if request.provider == 'gemini' and any(dep in requested_model.lower() for dep in ['gemini-1.0', 'gemini-pro-vision']):
            logger.info(f"Requested model '{requested_model}' is outdated. Upgrading to gemini-2.5-flash.")
            requested_model = 'gemini-2.5-flash'

        yield _sse({
            "step": 4,
            "step_progress": 10,
            "overall_progress": 72,
            "stage": "Language & Context Assembly",
            "detail": f"Source language: {lang_name} ({lang_code}). Aligning {len(transcript_dump)} dialogue segments for {requested_model}...",
            "model": requested_model,
            "message": f"Verified language: {lang_name}. Zero-translation rule enforced for {requested_model}."
        })

        if request.provider == 'chatgpt':
            from backend.services.chatgpt_auth import ChatGPTError
            from backend.services.chatgpt_client import analyze_content, with_heartbeat
            try:
                async for event in with_heartbeat(analyze_content(
                    request.chatgpt_account_id, requested_model,
                    [{'type': 'input_text', 'text': prompt}], VideoAnalysis,
                ), 'ChatGPT sedang memilih klip dari transkrip...'):
                    if 'value' in event:
                        analysis_data = _format_parsed_dict(event['value'].model_dump(), channel, lang_code)
                    else:
                        yield _sse(event)
                successful_model = requested_model
            except ChatGPTError as exc:
                yield _sse({'error': str(exc), 'status': exc.status})
                return
        else:
            # ── Step 4: Gemini API call with multi-pool fallback (Flash -> Flash-Lite -> Pro) ──
            client = genai.Client(api_key=gemini_key, http_options=types.HttpOptions(timeout=120000))

            # Discover all available Flash, Flash-Lite, and Pro models for the user's API key
            models_to_try = await asyncio.to_thread(get_resilient_gemini_fallback_models, client, requested_model)
            logger.info(f"Multi-pool Gemini fallback chain prepared: {models_to_try}")

            response = None
            last_error = None
            encountered_quota_error = None
            encountered_auth_error = None
            analysis_data = None
            successful_model = None

            for idx, model_name in enumerate(models_to_try):
                next_model_hint = models_to_try[idx + 1] if idx + 1 < len(models_to_try) else None
                # Fast-switch immediately on 503 if another capacity pool is waiting next; retry once on final pool
                max_attempts = 1 if next_model_hint is not None else 2
                MODEL_TIMEOUT_SEC = 120.0
                model_max_tokens = 8192 if any(v in model_name.lower() for v in ('2.0-flash', '1.5-')) else 65536

                for attempt in range(max_attempts):
                    if attempt > 0:
                        wait = 4 * attempt
                        yield _sse({
                            "step": 4,
                            "step_progress": 25,
                            "overall_progress": 75,
                            "stage": "Transient Retry",
                            "detail": f"{model_name} busy — waiting {wait}s before final retry ({attempt + 1}/{max_attempts})...",
                            "model": model_name,
                            "message": f"{model_name} is busy — waiting {wait}s before retry {attempt + 1}/{max_attempts}..."
                        })
                        await asyncio.sleep(wait)

                    yield _sse({
                        "step": 4,
                        "step_progress": 18,
                        "overall_progress": 74,
                        "stage": "Neural Model Dispatch",
                        "detail": f"Dispatched {len(transcript_dump)} lines to {model_name}...",
                        "model": model_name,
                        "message": f"Calling {model_name} (attempt {attempt + 1}/{max_attempts})..."
                    })

                    # Execute Gemini call with heartbeat and balanced timeout
                    task = asyncio.create_task(asyncio.to_thread(
                        client.models.generate_content,
                        model=model_name,
                        contents=prompt,
                        config=types.GenerateContentConfig(
                            response_mime_type="application/json",
                            response_schema=VideoAnalysis,
                            temperature=0.2,
                            max_output_tokens=model_max_tokens,
                        )
                    ))

                    call_start = asyncio.get_event_loop().time()
                    timed_out = False
                    while not task.done():
                        done, _ = await asyncio.wait([task], timeout=1.5)
                        if not done:
                            elapsed = int(asyncio.get_event_loop().time() - call_start)
                            if elapsed >= MODEL_TIMEOUT_SEC:
                                logger.warning(f"Model {model_name} exceeded {MODEL_TIMEOUT_SEC}s timeout. Cancelling task to fallback...")
                                task.cancel()
                                timed_out = True
                                last_error = TimeoutError(f"{model_name} inference timed out after {MODEL_TIMEOUT_SEC}s")
                                break

                            if elapsed < 8:
                                stage = "Neural Context Loading"
                                detail = f"Transmitting {len(transcript_dump)} timestamped dialogue segments to {model_name}..."
                                step_prog = min(35, 12 + int(elapsed * 2.8))
                            elif elapsed < 20:
                                stage = "Retention Spike Cross-Analysis"
                                detail = f"Correlating viewer retention peaks against speaker dialogue to isolate viral moments..."
                                step_prog = min(55, 35 + int((elapsed - 8) * 1.6))
                            elif elapsed < 40:
                                stage = "Viral Hook & Curiosity Detection"
                                detail = f"Scanning transcript dialogue for opening hooks, punchlines, controversial takes & emotional peaks..."
                                step_prog = min(75, 55 + int((elapsed - 20) * 1.0))
                            elif elapsed < 65:
                                stage = "Coherence & Sentence Boundary Snapping"
                                detail = f"Ensuring clip candidates start and end naturally on sentence boundaries without mid-word cuts..."
                                step_prog = min(88, 75 + int((elapsed - 40) * 0.5))
                            elif elapsed < 90:
                                stage = "Virality Scoring & Selection"
                                display_clip_count = "all high-value" if is_auto_clip_count else f"the top {clip_range}"
                                detail = f"Calculating virality coefficients (1-100) and selecting {display_clip_count} highest potential clips..."
                                step_prog = min(94, 88 + int((elapsed - 65) * 0.24))
                            else:
                                stage = "Social Media Metadata Synthesis"
                                detail = f"Drafting attention-grabbing titles, social captions, and targeted hashtags ({elapsed}s)..."
                                step_prog = min(96, 94 + min(2, int((elapsed - 90) * 0.07)))

                            overall_prog = 70 + int(step_prog * 0.28)
                            yield _sse({
                                "step": 4,
                                "keepalive": True,
                                "step_progress": step_prog,
                                "overall_progress": overall_prog,
                                "stage": stage,
                                "detail": detail,
                                "model": model_name,
                                "elapsed": elapsed,
                                "message": f"[{model_name} | {elapsed}s] {stage}: {detail}"
                            })

                    if timed_out:
                        break

                    try:
                        resp_candidate = await task
                        last_error = None

                        # Parse structured response
                        parsed_data = None
                        if hasattr(resp_candidate, 'parsed') and resp_candidate.parsed is not None:
                            parsed = resp_candidate.parsed
                            if getattr(parsed, 'clips', None):
                                parsed_data = _format_parsed_dict(parsed.model_dump(), channel, lang_code)

                        # Lenient fallback parser (repairs truncated/unescaped JSON from text)
                        if parsed_data is None and hasattr(resp_candidate, 'text') and resp_candidate.text:
                            parsed_data = parse_lenient_json_analysis(resp_candidate.text, channel, lang_code)

                        if parsed_data is not None:
                            clips_found = len(parsed_data.get('clips', []))
                            if clips_found == 0 and next_model_hint is not None:
                                logger.warning(f"{model_name} returned 0 clips. Will try next flash model {next_model_hint}...")
                                yield _sse({
                                    "step": 4,
                                    "step_progress": 40,
                                    "overall_progress": 78,
                                    "stage": "Flash Model Fallback",
                                    "detail": f"{model_name} returned 0 clips — switching to {next_model_hint} for deeper extraction...",
                                    "model": next_model_hint,
                                    "message": f"{model_name} returned 0 clips — switching to {next_model_hint}..."
                                })
                                last_error = Exception(f"{model_name} returned 0 clips")
                                break

                            response = resp_candidate
                            analysis_data = parsed_data
                            successful_model = model_name
                            break
                        else:
                            last_error = Exception(f"{model_name} returned empty or unparseable response")
                            break

                    except Exception as e:
                        last_error = e
                        err_str = str(e).lower()
                        logger.warning(f"Error from {model_name} (attempt {attempt + 1}): {e}")

                        if any(x in err_str for x in ('401', '403', 'api_key_invalid', 'api key not valid', 'permission_denied', 'permission')):
                            encountered_auth_error = e
                            break

                        if any(x in err_str for x in ('429', 'quota', 'resource exhausted', 'rate limit')):
                            encountered_quota_error = e
                            break

                        if any(x in err_str for x in ('404', 'not found', 'not supported')):
                            break

                        is_server_busy = any(x in err_str for x in ('503', 'unavailable', 'overloaded', '500', 'internal'))
                        if not is_server_busy:
                            break

                        if is_server_busy and next_model_hint is not None:
                            logger.info(f"{model_name} is busy/overloaded (503). Fast-switching immediately to fallback {next_model_hint}...")
                            break

                if analysis_data is not None and response is not None:
                    break
                if encountered_auth_error is not None:
                    break

                if next_model_hint is not None:
                    err_summary = "quota reached" if any(x in str(last_error).lower() for x in ('429', 'quota', 'rate limit')) else \
                                  "not available or deprecated" if "404" in str(last_error) else \
                                  "temporarily busy"
                    yield _sse({
                        "step": 4,
                        "step_progress": 35,
                        "overall_progress": 76,
                        "stage": "Model Pool Fallback",
                        "detail": f"{model_name} {err_summary} — switching to {next_model_hint}...",
                        "model": next_model_hint,
                        "message": f"{model_name} {err_summary} — trying next Gemini pool ({next_model_hint})..."
                    })

        if analysis_data is None:
            error_to_report = encountered_auth_error or encountered_quota_error or last_error
            tried_preview = ', '.join(models_to_try[:5])
            if error_to_report is not None:
                err_str = str(error_to_report).lower()
                if any(x in err_str for x in ('401', '403', 'api_key', 'api key not valid', 'invalid', 'permission')):
                    yield _sse({
                        "error": "API key Gemini tidak valid atau dibatasi aksesnya. Pastikan key baru disalin penuh dari aistudio.google.com tanpa spasi.",
                        "status": 401
                    })
                elif any(x in err_str for x in ('429', 'quota', 'resource exhausted', 'rate limit')):
                    yield _sse({
                        "error": f"Batas kuota / rate-limit tercapai pada key ini setelah mencoba {tried_preview}. Tunggu 30–60 detik lalu coba lagi, atau ganti ke Provider ChatGPT.",
                        "status": 429
                    })
                elif any(x in err_str for x in ('503', 'unavailable', 'overloaded')):
                    yield _sse({
                        "error": f"Server Google Gemini sedang padat / overload (503 High Demand) di semua model yang diuji ({tried_preview}). Ini gangguan kapasitas sementara dari server Google (bukan karena API Key baru Anda salah). Tunggu 30–60 detik lalu coba lagi, atau ubah Provider AI ke ChatGPT di atas.",
                        "status": 503
                    })
                elif any(x in err_str for x in ('404', 'not found', 'not supported')):
                    yield _sse({
                        "error": f"Model Gemini yang diuji ({tried_preview}) tidak tersedia untuk API key ini. Pilih model lain dari daftar dropdown atau buat API key baru di aistudio.google.com.",
                        "status": 404
                    })
                else:
                    logger.error(f"Gemini error after all fallback models ({tried_preview}): {error_to_report}")
                    yield _sse({
                        "error": f"Analisis AI gagal setelah mencoba ({tried_preview}): {str(error_to_report)}. Coba ulangi sebentar lagi atau pilih Provider ChatGPT.",
                        "status": 500
                    })
            else:
                yield _sse({
                    "error": f"Tidak ada respons dari Gemini setelah mencoba ({tried_preview}). Silakan coba lagi atau ganti Provider ke ChatGPT.",
                    "status": 500
                })
            return

        # Fallback clip synthesis if 0 clips were returned after all models
        if request.provider == 'gemini' and len(analysis_data.get('clips', [])) == 0 and enriched_transcript:
            logger.info("Generating fallback clips from heatmap and transcript segments...")
            sorted_lines = sorted(enriched_transcript, key=lambda l: l.get('engagement', 0.0), reverse=True)
            candidate_starts = []
            for l in sorted_lines:
                s = l['start']
                if not any(abs(s - existing) < 25.0 for existing in candidate_starts):
                    candidate_starts.append(s)
                if len(candidate_starts) >= 5:
                    break

            fallback_clips_list = []
            for i, st in enumerate(candidate_starts):
                if request.duration == "15s":
                    target_len = 15.0
                elif request.duration == "60s":
                    target_len = 60.0
                elif request.duration == "auto":
                    auto_lens = [25.0, 45.0, 75.0, 35.0, 60.0, 85.0, 20.0, 50.0]
                    target_len = auto_lens[i % len(auto_lens)]
                else:
                    target_len = 30.0
                et = min(duration, st + min(90.0, target_len))
                seg_lines = [l['text'] for l in enriched_transcript if max(l['start'], st) < min(l['end'], et)]
                seg_text = " ".join(seg_lines).strip()
                preview = seg_text[:60] + "..." if len(seg_text) > 60 else seg_text or f"Viral Highlight #{i+1}"
                if lang_code == 'id':
                    fallback_clips_list.append({
                        "title": f"Momen Menarik #{i+1}",
                        "start_time": st,
                        "end_time": et,
                        "hook_time": st,
                        "virality_score": max(70, int(95 - i * 5)),
                        "key_quotes": [seg_text[:80]] if seg_text else [],
                        "title_suggestion": f"Cuplikan Pilihan #{i+1}",
                        "caption_suggestion": f"Momen terbaik dari video: {preview} #viral #trending",
                        "hashtag_suggestion": "#viral #shorts #trending"
                    })
                else:
                    fallback_clips_list.append({
                        "title": f"Key Highlight #{i+1}",
                        "start_time": st,
                        "end_time": et,
                        "hook_time": st,
                        "virality_score": max(70, int(95 - i * 5)),
                        "key_quotes": [seg_text[:80]] if seg_text else [],
                        "title_suggestion": f"Must Watch Moment #{i+1}",
                        "caption_suggestion": f"Key highlight from video: {preview} #viral #trending",
                        "hashtag_suggestion": "#viral #shorts #trending"
                    })
            analysis_data['clips'] = fallback_clips_list
            if not analysis_data.get('summary'):
                if lang_code == 'id':
                    analysis_data['summary'] = f"Analisis video \"{title}\" menemukan {len(fallback_clips_list)} segmen cuplikan pilihan. #viral #highlights"
                else:
                    analysis_data['summary'] = f"Analysis of \"{title}\" identifying {len(fallback_clips_list)} key segments. #viral #highlights"

        clip_count = len(analysis_data.get('clips', []))
        yield _sse({
            "step": 4,
            "step_progress": 98,
            "overall_progress": 98,
            "stage": "Clip Verification & Alignment",
            "detail": f"Verified {clip_count} clip segments with precise video timestamps and key quotes in {lang_name}.",
            "model": successful_model or requested_model,
            "message": f"Found {clip_count} viral clip candidates ({lang_name}) with {successful_model or requested_model} — reconstructing transcripts..."
        })
        logger.info(f"{request.provider} analysis complete with {successful_model or requested_model}. Found {clip_count} clips in {lang_name}.")

        # Reconstruct clip transcripts from enriched_transcript
        final_clips = []
        for raw_clip in analysis_data.get('clips', []):
            start = raw_clip.get('start_time', 0.0)
            end   = raw_clip.get('end_time', 0.0)
            hook  = raw_clip.get('hook_time')
            if hook is None or not (start <= hook <= end):
                hook = start

            # Snap start/end strictly to complete spoken sentences so stories never clip mid-thought
            max_dur_cap = 125.0 if (is_auto_duration or is_long_story_duration) else 95.0
            start, end = _snap_clip_bounds_to_complete_sentences(
                start,
                end,
                enriched_transcript,
                video_duration=duration,
                hard_max_dur=max_dur_cap,
            )
            if hook is None or not (start <= hook <= end):
                hook = start

            clip_lines = [
                line.get("text", "")
                for line in enriched_transcript
                if max(line.get("start", 0.0), start) < min(line.get("end", 0.0), end)
            ]

            # Ensure hashtags are always lowercase and never missing
            caption_sug = lowercase_hashtags_in_string(raw_clip.get('caption_suggestion', ''))
            hashtag_sug = lowercase_hashtags_in_string(raw_clip.get('hashtag_suggestion', ''))
            clean_title_sug = sanitize_first_person_title(raw_clip.get('title_suggestion', ''), channel, lang=lang_code)
            clean_title_main = sanitize_first_person_title(raw_clip.get('title', ''), channel, lang=lang_code)
            if not caption_sug:
                ref_title = clean_title_sug or clean_title_main or "Highlight"
                if lang_code == 'id':
                    caption_sug = f"{ref_title} — simak poin pentingnya sampai habis. Menurut kamu gimana?"
                else:
                    caption_sug = f"{ref_title} — watch till the end for the full takeaway. What do you think?"
            if not hashtag_sug:
                hashtag_sug = "#fyp #reels #shorts #viral #edukasi #podcast" if lang_code == 'id' else "#fyp #reels #shorts #viral #podcast #insights"

            # Default Open-Loop 3-stage arc & visual directives when fallback/model omits them
            raw_story = raw_clip.get('story_structure') or []
            if not raw_story:
                clip_len = max(1.0, end - start)
                mid_t = round(start + min(4.0, clip_len * 0.15), 2)
                payoff_t = round(max(mid_t + 1.0, end - min(10.0, clip_len * 0.25)), 2)
                hr_s = raw_clip.get('hook_reorder_start')
                hr_e = raw_clip.get('hook_reorder_end')
                hook_s_t = hr_s if (hr_s is not None and hr_e is not None) else start
                hook_e_t = hr_e if (hr_s is not None and hr_e is not None) else mid_t
                raw_story = [
                    {
                        "order": 1,
                        "role": "Hook (Klimaks/Pancingan)" if lang_code == 'id' else "Hook (Climax / Teaser)",
                        "start_time": float(hook_s_t),
                        "end_time": float(hook_e_t),
                        "transcript_excerpt": (clip_lines[0] if clip_lines else ""),
                    },
                    {
                        "order": 2,
                        "role": "Konteks & Konflik (Alur Tetapi/Oleh Karena Itu)" if lang_code == 'id' else "Context & Conflict (But / Therefore)",
                        "start_time": float(start),
                        "end_time": float(payoff_t),
                        "transcript_excerpt": (" ".join(clip_lines[1:3]) if len(clip_lines) > 1 else ""),
                    },
                    {
                        "order": 3,
                        "role": "Resolusi / Jawaban Akhir" if lang_code == 'id' else "Resolution / Final Payoff",
                        "start_time": float(payoff_t),
                        "end_time": float(end),
                        "transcript_excerpt": (clip_lines[-1] if clip_lines else ""),
                    },
                ]

            raw_vis = raw_clip.get('visual_instructions') or []
            if not raw_vis:
                hl_txt = clean_title_sug or clean_title_main or "Hook Utama"
                mid_sec = int(max(8, min(25, round((end - start) * 0.4))))
                mid_label = f"00:{mid_sec:02d}"
                raw_vis = (
                    [
                        {"relative_timestamp": "00:00 - 00:05", "action": f"Tampilkan spanduk '{hl_txt}' di atas + efek zoom perlahan 105%"},
                        {"relative_timestamp": mid_label, "action": "Potong sorotan kamera atau sisipkan B-roll untuk menjaga retensi visual"},
                    ]
                    if lang_code == 'id' else
                    [
                        {"relative_timestamp": "00:00 - 00:05", "action": f"Display hook banner '{hl_txt}' at top + subtle 105% slow zoom"},
                        {"relative_timestamp": mid_label, "action": "Switch speaker framing or cut to B-roll to reset visual attention"},
                    ]
                )

            final_clips.append(ViralClip(
                title=clean_title_main,
                start_time=start,
                end_time=end,
                hook_time=hook,
                hook_reorder_start=raw_clip.get('hook_reorder_start'),
                hook_reorder_end=raw_clip.get('hook_reorder_end'),
                virality_score=raw_clip.get('virality_score', 0),
                key_quotes=raw_clip.get('key_quotes') or [],
                transcript=" ".join(clip_lines),
                title_suggestion=clean_title_sug,
                caption_suggestion=caption_sug,
                hashtag_suggestion=hashtag_sug,
                hook_variations=raw_clip.get('hook_variations') or [],
                story_structure=raw_story,
                visual_instructions=raw_vis,
            ))

        # Enforce max constraint of ~200 clips for auto clip count
        if is_auto_clip_count and len(final_clips) > 200:
            final_clips = final_clips[:200]

        response_heatmap = [
            HeatmapPoint(
                start_time=float(pt.get('start_time', 0.0)),
                end_time=float(pt.get('end_time', 0.0)),
                value=float(pt.get('value', 0.0))
            )
            for pt in (heatmap or [])
        ]

        response_transcript = [
            TranscriptLine(
                start=float(line["start"]),
                end=float(line["end"]),
                text=line["text"],
                engagement=line.get("engagement")
            )
            for line in enriched_transcript
        ]

        # Ensure hashtags are lowercase in the overall summary
        clean_summary = lowercase_hashtags_in_string(analysis_data.get("summary", ""))

        final_result = AnalyzeResponse(
            analysis_mode=request.analysis_mode,
            video_id=video_id,
            title=title,
            channel=channel,
            duration=duration,
            heatmap=response_heatmap,
            summary=clean_summary,
            clips=final_clips,
            transcript=response_transcript,
            model=successful_model or requested_model,
            video_url=video_url,
            source_type=source_type
        )

        yield _sse({"done": True, "result": final_result.model_dump()})

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection":    "keep-alive",
            "X-Accel-Buffering": "no",
        }
    )
