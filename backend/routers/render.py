import asyncio
import json
import logging
import os
import re
import subprocess
import time
import uuid
import zipfile
from typing import Dict, List, Optional

from fastapi import APIRouter, BackgroundTasks, HTTPException
from fastapi.responses import FileResponse, StreamingResponse

from backend.config import (
    ACTIVE_ENCODER_NAME,
    EXPORTS_DIR,
    TEMP_DIR,
    build_subtitle_cues,
    detect_hardware_support,
    download_clip_segment,
    is_valid_mp4,
    logger,
    transcribe_clip_words,
)
from backend.routers.media import _find_video_file_on_disk
from backend.schemas.render import (
    ClipSubtitlesRequest,
    RenderBatchRequest,
    RenderSettingsModel,
    RetryBatchRequest,
    TranslateSubtitlesRequest,
)
from backend.services.translate_service import normalize_translate_target, translate_subtitle_cues
from backend.services.football_edits import football_edit_plans
from backend.services.render_service import (
    BATCH_REQUESTS,
    RENDER_BATCHES,
    process_batch_rendering,
    process_batch_retry,
)

router = APIRouter(tags=["Render"])


@router.post("/api/render-batch")
async def start_batch_render(request: RenderBatchRequest, background_tasks: BackgroundTasks):
    if not request.clips:
        raise HTTPException(status_code=400, detail="No clips provided for rendering")

    batch_id = f"batch_{int(time.time())}_{uuid.uuid4().hex[:6]}"

    is_merged = bool(request.settings and getattr(request.settings, "render_mode", "separate") == "merged")
    pfx = (request.settings.title_prefix or "") if request.settings else ""
    sfx = (request.settings.title_suffix or "") if request.settings else ""

    clips_status = []
    if request.settings.football_versions:
        try:
            plans = football_edit_plans(request.clips, request.settings.football_versions)
        except (ValueError, TypeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        is_merged = True
        request.settings.render_mode = 'merged'
        for idx, (name, segments) in enumerate(plans):
            title = f'{request.settings.compilation_title or "Semua Gol"} - {name}'
            clips_status.append({
                'clip_index': idx, 'title': f'{pfx}{title}{sfx}', 'base_title': title,
                'status': 'pending', 'progress_percent': 0, 'is_merged': True,
                'segments_count': len(segments),
            })
        RENDER_BATCHES[batch_id] = {
            'batch_id': batch_id, 'total_clips': len(plans), 'current_clip_index': 0,
            'overall_status': 'running', 'clips': clips_status, 'zip_url': None, 'is_merged': True,
        }
    elif is_merged:
        raw_comp_title = (request.settings.compilation_title or "").strip()
        if not raw_comp_title:
            first_clip = request.clips[0]
            first_base = (first_clip.get("custom_title") or first_clip.get("title_suggestion") or first_clip.get("title") or "Highlight Video").strip()
            raw_comp_title = f"{first_base} (Merged)"
        full_comp_title = f"{pfx}{raw_comp_title}{sfx}".strip() if (pfx or sfx) else raw_comp_title
        clips_status.append({
            "clip_index": 0,
            "title": full_comp_title,
            "base_title": raw_comp_title,
            "status": "pending",
            "progress_percent": 0,
            "is_merged": True,
            "segments_count": len(request.clips)
        })
        RENDER_BATCHES[batch_id] = {
            "batch_id": batch_id,
            "total_clips": 1,
            "current_clip_index": 0,
            "overall_status": "running",
            "clips": clips_status,
            "zip_url": None,
            "is_merged": True,
            "merged_segments_count": len(request.clips)
        }
    else:
        for idx, c in enumerate(request.clips):
            base_t = (c.get("custom_title") or c.get("title_suggestion") or c.get("title") or f"Clip {idx+1}").strip()
            full_t = f"{pfx}{base_t}{sfx}".strip() if (pfx or sfx) else base_t
            clips_status.append({
                "clip_index": idx,
                "title": full_t,
                "base_title": base_t,
                "status": "pending",
                "progress_percent": 0
            })
        RENDER_BATCHES[batch_id] = {
            "batch_id": batch_id,
            "total_clips": len(request.clips),
            "current_clip_index": 0,
            "overall_status": "running",
            "clips": clips_status,
            "zip_url": None,
            "is_merged": False
        }

    BATCH_REQUESTS[batch_id] = request

    background_tasks.add_task(process_batch_rendering, batch_id, request)
    return {"batch_id": batch_id, "total_clips": len(clips_status), "clips": clips_status, "is_merged": is_merged}


@router.post("/api/render-batch/{batch_id}/retry")
async def retry_batch_rendering(
    batch_id: str,
    background_tasks: BackgroundTasks,
    body: Optional[RetryBatchRequest] = None
):
    if batch_id not in RENDER_BATCHES:
        raise HTTPException(status_code=404, detail="Batch not found")
    batch = RENDER_BATCHES[batch_id]
    if batch_id not in BATCH_REQUESTS:
        raise HTTPException(status_code=400, detail="Batch configuration expired. Please start a new render.")

    if batch.get("overall_status") == "running":
        # Check if any clip is actively running
        running = any(c.get("status") in ["downloading", "transcribing", "rendering"] for c in batch.get("clips", []))
        if running:
            raise HTTPException(status_code=400, detail="Batch is currently rendering. Please wait for the current clip to finish.")

    req = BATCH_REQUESTS[batch_id]
    if body and body.cookies:
        req.cookies = body.cookies
    indices_to_retry: List[int] = []
    if body and body.clip_indices:
        indices_to_retry = [i for i in body.clip_indices if 0 <= i < len(batch["clips"])]
    else:
        indices_to_retry = [i for i, c in enumerate(batch["clips"]) if c.get("status") == "error"]

    if not indices_to_retry:
        raise HTTPException(status_code=400, detail="No failed clips to retry in this batch.")

    for idx in indices_to_retry:
        batch["clips"][idx]["status"] = "pending"
        batch["clips"][idx]["progress_percent"] = 0
        batch["clips"][idx]["error_message"] = None
        batch["clips"][idx]["error"] = None

    batch["overall_status"] = "running"
    batch["error_message"] = None
    batch["warning_message"] = None

    background_tasks.add_task(process_batch_retry, batch_id, indices_to_retry)
    return {
        "status": "started",
        "batch_id": batch_id,
        "retrying_clips": indices_to_retry
    }


@router.get("/api/render-progress/{batch_id}")
async def get_render_progress(batch_id: str):
    if batch_id not in RENDER_BATCHES:
        raise HTTPException(status_code=404, detail="Batch not found")

    async def stream():
        last_sent_json = None
        idle_count = 0
        while True:
            batch = RENDER_BATCHES.get(batch_id)
            if not batch:
                break
            batch_json = json.dumps(batch)
            if batch_json != last_sent_json:
                yield f"data: {batch_json}\n\n"
                last_sent_json = batch_json
                idle_count = 0
            else:
                idle_count += 1
                # Send SSE keep-alive comment every 5 iterations (~2.5s) to prevent client/proxy timeout during lag
                if idle_count % 5 == 0:
                    yield ": keep-alive\n\n"
            if batch.get("overall_status") in ["completed", "error"]:
                # Yield final state once and break
                yield f"data: {batch_json}\n\n"
                break
            await asyncio.sleep(0.5)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        }
    )


@router.get("/api/download-rendered/{file_name}")
def download_rendered_file(file_name: str, title: Optional[str] = None):
    safe_name = os.path.basename(file_name)
    file_path = EXPORTS_DIR / safe_name
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Rendered clip not found")

    # If title provided, sanitize and use as download filename
    dl_filename = safe_name
    if title and title.strip():
        clean_title = re.sub(r'[\\/*?:"<>|]', "", title.strip())
        if clean_title:
            dl_filename = f"{clean_title}.mp4" if not clean_title.lower().endswith(".mp4") else clean_title

    return FileResponse(file_path, media_type="video/mp4", filename=dl_filename)


@router.get("/api/download-batch-zip/{batch_id}")
def download_batch_zip(batch_id: str):
    clean_id = os.path.basename(batch_id)
    safe_name = f"cheat_clip_pro_{clean_id}.zip"
    file_path = EXPORTS_DIR / safe_name
    if not file_path.exists():
        # Attempt to package any completed clips for this batch on the fly
        job = RENDER_BATCHES.get(batch_id)
        if job and job.get("clips"):
            try:
                title_counts: Dict[str, int] = {}
                with zipfile.ZipFile(file_path, "w", zipfile.ZIP_DEFLATED) as zipf:
                    for c in job["clips"]:
                        c_out = c.get("output_path")
                        if not c_out and c.get("download_url"):
                            fname = c["download_url"].split("/")[-1]
                            c_out = str(EXPORTS_DIR / fname)
                        if c_out and os.path.exists(c_out):
                            raw_title = (c.get("title") or "").strip()
                            clean_title = re.sub(r'[\\/*?:"<>|]', "", raw_title) or os.path.splitext(os.path.basename(c_out))[0]
                            count = title_counts.get(clean_title, 0)
                            title_counts[clean_title] = count + 1
                            arc_name = f"{clean_title}.mp4" if count == 0 else f"{clean_title} ({count}).mp4"
                            zipf.write(c_out, arcname=arc_name)
            except Exception as e:
                logger.error(f"Error packaging batch zip on the fly: {e}")
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Batch zip file not found")
    return FileResponse(file_path, media_type="application/zip", filename=safe_name)


@router.get("/api/hardware-accel")
def get_hardware_acceleration_status():
    """Returns detected GPU/CPU hardware acceleration options and recommendations."""
    support = detect_hardware_support()
    rec = support.get("recommended", "cpu")
    return {
        "status": "success",
        "active_default": ACTIVE_ENCODER_NAME,
        "recommended": rec,
        "support": support,
        "options": [
            {
                "id": "auto",
                "label": "Auto Detect",
                "sub": f"Recommended ({rec.upper()})",
                "available": True,
            },
            {
                "id": "nvenc",
                "label": "NVIDIA NVENC",
                "sub": "GeForce & RTX Hardware Acceleration",
                "available": support.get("nvenc", False),
            },
            {
                "id": "amf",
                "label": "AMD AMF",
                "sub": "Radeon RX & APU Hardware Acceleration",
                "available": support.get("amf", False),
            },
            {
                "id": "qsv",
                "label": "Intel QuickSync",
                "sub": "Intel Arc & UHD Hardware Acceleration",
                "available": support.get("qsv", False),
            },
            {
                "id": "cpu",
                "label": "CPU Software (libx264)",
                "sub": "Multi-threaded CPU (100% Universal)",
                "available": True,
            },
        ],
    }


@router.post("/api/clip-subtitles")
async def generate_clip_subtitles_preview(request: ClipSubtitlesRequest):
    """
    Generates accurate, word-synced subtitle cues for a clip BEFORE rendering using
    Whisper 'small' on the actual clip audio so users can inspect & edit every line in Studio.
    """
    start_t = max(0.0, float(request.start_time))
    end_t = max(start_t + 1.0, float(request.end_time))
    dur_t = end_t - start_t
    safe_vid = re.sub(r"[^a-zA-Z0-9_-]", "", request.video_id or "clip")[:40] or "clip"

    temp_wav_path = TEMP_DIR / f"sub_prev_{safe_vid}_{int(start_t*10)}_{int(end_t*10)}_{uuid.uuid4().hex[:6]}.wav"
    downloaded_seg_path: Optional[str] = None
    audio_source_path: Optional[str] = None

    try:
        # 1. Check local uploads / cached yt_audio files on disk first (ultra-fast 0.2s FFmpeg slice)
        local_src = _find_video_file_on_disk(request.video_id)
        if not local_src:
            for cand in TEMP_DIR.glob(f"yt_audio_{safe_vid}.*"):
                if cand.is_file() and cand.stat().st_size > 10000:
                    local_src = cand
                    break

        if local_src and local_src.exists():
            ffmpeg_cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-ss", f"{start_t:.3f}",
                "-t", f"{dur_t:.3f}",
                "-i", str(local_src),
                "-vn", "-ac", "1", "-ar", "16000",
                str(temp_wav_path),
            ]
            await asyncio.to_thread(subprocess.run, ffmpeg_cmd, check=True, timeout=60)
            if temp_wav_path.exists() and temp_wav_path.stat().st_size > 1000:
                audio_source_path = str(temp_wav_path)

        # 2. Otherwise download/reuse lightweight clip segment from YouTube
        if not audio_source_path:
            cached_seg_name = f"sub_cache_{safe_vid}_{int(start_t*10)}_{int(end_t*10)}.mp4"
            cached_seg_file = TEMP_DIR / cached_seg_name
            if cached_seg_file.exists() and is_valid_mp4(cached_seg_file):
                downloaded_seg_path = str(cached_seg_file)
            else:
                downloaded_seg_path = await asyncio.to_thread(
                    download_clip_segment,
                    request.video_url,
                    start_t,
                    end_t,
                    cached_seg_name,
                    request.cookies,
                )
            if not downloaded_seg_path or not os.path.exists(downloaded_seg_path):
                raise RuntimeError("Could not retrieve audio segment for subtitle preview.")
            audio_source_path = downloaded_seg_path

        # 3. Transcribe spoken audio with Whisper 'small' and pack into exact ASS cues
        words = await asyncio.to_thread(
            transcribe_clip_words,
            audio_source_path,
            request.fallback_transcript,
            start_t,
            end_t,
            None,
            request.language,
        )
        cues = build_subtitle_cues(words)
        return {
            "status": "success",
            "cues": cues,
            "word_count": len(words),
            "source": "whisper" if words else "empty",
        }
    except Exception as e:
        logger.error(f"Pre-render subtitle generation failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        if temp_wav_path.exists():
            try:
                temp_wav_path.unlink()
            except Exception:
                pass


@router.post("/api/translate-subtitles")
async def translate_clip_subtitles_endpoint(request: TranslateSubtitlesRequest):
    """
    Translates pre-render subtitle cues into the user's requested target language while
    preserving timestamps and regenerating word timings for kinetic typography animations.
    """
    target_norm = normalize_translate_target(request.target_language)
    if not target_norm:
        return {
            "status": "success",
            "target_language": "original",
            "cues": request.cues,
        }
    try:
        translated = await asyncio.to_thread(
            translate_subtitle_cues,
            request.cues or [],
            target_norm,
            request.source_language or "auto",
        )
        return {
            "status": "success",
            "target_language": target_norm,
            "cues": translated,
        }
    except Exception as e:
        logger.error(f"Subtitle translation failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))
