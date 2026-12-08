from backend.services.football_edits import football_edit_plans
import asyncio
import logging
import os
import re
import subprocess
import zipfile
from typing import Any, Dict, List, Optional

from backend.config import (
    EXPORTS_DIR,
    TEMP_DIR,
    download_clip_segment,
    generate_ass_file,
    has_emoji,
    is_valid_mp4,
    logger,
    prepend_climax_hook_segment,
    render_clip_to_mp4,
    render_title_overlay_png,
    transcribe_clip_words,
)
from backend.schemas.render import RenderBatchRequest, RenderSettingsModel
from backend.services.translate_service import normalize_translate_target, translate_word_tokens
from backend.video_engine import render_hook_visual_overlay_png

RENDER_BATCHES: Dict[str, Dict[str, Any]] = {}
BATCH_REQUESTS: Dict[str, RenderBatchRequest] = {}
# Concurrency gate: serialize video rendering (1 active render job at a time) to prevent CPU starvation on low-spec servers
_RENDER_SEMAPHORE = asyncio.Semaphore(1)


async def render_single_batch_clip(
    batch_id: str,
    idx: int,
    clip: Dict[str, Any],
    settings: RenderSettingsModel,
    target_url: str,
    transcript: Optional[List[Dict[str, Any]]] = None,
    total_clips: int = 1,
    cookies_content: Optional[str] = None
):
    batch = RENDER_BATCHES.get(batch_id)
    if not batch:
        return

    clip_status = batch["clips"][idx]
    clip_status["status"] = "downloading"
    clip_status["progress_percent"] = 15
    clip_status["error_message"] = None
    clip_status["error"] = None

    raw_path = None
    ass_path = None
    title_overlay_path = None

    try:
        # 1. Download
        start_t = float(clip.get("start_time", 0.0))
        end_t = float(clip.get("end_time", start_t + 30.0))
        seg_filename = f"{batch_id}_clip_{idx}_raw.mp4"

        raw_path = await asyncio.to_thread(
            download_clip_segment,
            target_url,
            start_t,
            end_t,
            seg_filename,
            cookies_content
        )

        if not raw_path or not os.path.exists(raw_path) or not is_valid_mp4(raw_path):
            raise RuntimeError(
                "Source video segment is incomplete or corrupted ('moov atom not found'). "
                "Network lag interrupted the download. Please retry rendering this clip."
            )

        # 1.5 Optional Open-Loop Re-order: Prepend 3s Climax Hook if present mid/late clip
        hook_prepend_offset = 0.0
        raw_hr_start = clip.get("hook_reorder_start")
        raw_hr_end = clip.get("hook_reorder_end")
        if (
            getattr(settings, "enable_hook_reorder", True)
            and raw_hr_start is not None
            and raw_hr_end is not None
        ):
            try:
                hr_s = float(raw_hr_start)
                hr_e = float(raw_hr_end)
                hr_dur = hr_e - hr_s
                if 1.2 <= hr_dur <= 5.5 and hr_s >= start_t + 2.0:
                    hook_raw = None
                    # Fast & 100% reliable path: slice directly from already-downloaded raw_path when inside [start_t, end_t]
                    if hr_s >= start_t - 0.25 and hr_e <= end_t + 0.25:
                        local_hook_path = TEMP_DIR / f"{batch_id}_clip_{idx}_hook_reorder.mp4"
                        rel_s = max(0.0, hr_s - start_t)
                        rel_e = max(rel_s + 1.0, hr_e - start_t)
                        slice_hook_cmd = [
                            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                            "-ss", f"{rel_s:.3f}",
                            "-to", f"{rel_e:.3f}",
                            "-i", str(raw_path),
                            "-c:v", "libx264", "-preset", "veryfast", "-crf", "16",
                            "-c:a", "aac", "-b:a", "192k",
                            "-avoid_negative_ts", "make_zero",
                            str(local_hook_path),
                        ]
                        hook_slice_res = await asyncio.to_thread(
                            subprocess.run,
                            slice_hook_cmd,
                            capture_output=True,
                            text=True,
                            timeout=60,
                        )
                        if hook_slice_res.returncode == 0 and local_hook_path.exists() and is_valid_mp4(str(local_hook_path)):
                            hook_raw = str(local_hook_path)

                    if not hook_raw:
                        hook_seg_name = f"{batch_id}_clip_{idx}_hook_reorder.mp4"
                        hook_raw = await asyncio.to_thread(
                            download_clip_segment,
                            target_url,
                            hr_s,
                            hr_e,
                            hook_seg_name,
                            cookies_content,
                        )

                    if hook_raw and os.path.exists(hook_raw) and is_valid_mp4(hook_raw):
                        spliced_path = str(TEMP_DIR / f"{batch_id}_clip_{idx}_reordered_raw.mp4")
                        tx_mode = getattr(settings, "hook_transition", "fadewhite") or "fadewhite"
                        tx_dur = float(getattr(settings, "hook_transition_duration", 0.28) or 0.28)
                        spliced_dur = await asyncio.to_thread(
                            prepend_climax_hook_segment,
                            hook_raw,
                            raw_path,
                            spliced_path,
                            tx_mode,
                            tx_dur,
                        )
                        if spliced_dur > 0.4 and os.path.exists(spliced_path) and is_valid_mp4(spliced_path):
                            raw_path = spliced_path
                            hook_prepend_offset = spliced_dur
                            logger.info(f"⚡ Climax Re-order Hook spliced ({spliced_dur:.2f}s, transition={tx_mode}) onto start of clip #{idx+1}")
            except Exception as hr_err:
                logger.warning(f"Skipping climax hook reorder splice cleanly: {hr_err}")

        # 2. Transcribe & Generate Subtitles / Title (.ass)
        clip_status["status"] = "transcribing"
        clip_status["progress_percent"] = 40

        display_title = None
        custom_t = (clip.get("custom_title") or "").strip()
        user_single_t = (settings.title_text or "").strip() if total_clips == 1 else ""
        sugg_t = (clip.get("title_suggestion") or clip.get("title") or f"Clip {idx+1}").strip()

        # Custom user-edited title always takes highest priority!
        base_title = custom_t or user_single_t or sugg_t

        if settings.title_position != "none":
            pfx = settings.title_prefix or ""
            sfx = settings.title_suffix or ""
            if pfx or sfx:
                display_title = f"{pfx}{base_title}{sfx}".strip()
            else:
                display_title = base_title

        clip_status["title"] = display_title or base_title
        clip_status["base_title"] = base_title

        skip_ass_title = False
        hook_visual_overlay_path = None
        duration_sec = max(1.0, (end_t - start_t) + hook_prepend_offset)
        hook_tpl = (getattr(settings, "hook_template", None) or "classic").strip().lower()
        hook_anim = (getattr(settings, "hook_animation", None) or "none").strip().lower()
        hook_kicker = (getattr(settings, "hook_kicker", None) or "").strip()
        hook_source = (getattr(settings, "hook_source", None) or "").strip()
        hook_hl_line = (getattr(settings, "hook_highlight_line", None) or "auto").strip().lower()

        # Check if title has emoji, styled Hook Template, animation, or informative kicker/source -> render transparent PNG overlay
        if display_title and settings.title_position != "none" and (has_emoji(display_title) or hook_tpl not in ("classic", "none") or hook_anim not in ("", "none") or bool(hook_kicker) or bool(hook_source)):
            title_png_filename = f"{batch_id}_clip_{idx}_title.png"
            title_png_path = str(TEMP_DIR / title_png_filename)
            try:
                canvas_w = 1920 if (settings.aspect_ratio == "16:9_landscape") else 1080
                canvas_h = 1080 if (settings.aspect_ratio == "16:9_landscape") else 1920
                rendered_overlay = await asyncio.to_thread(
                    render_title_overlay_png,
                    title_text=display_title,
                    output_png_path=title_png_path,
                    font_name=settings.title_font or settings.caption_font or "Outfit",
                    target_aspect_ratio=settings.aspect_ratio or "9:16",
                    font_size_preset=settings.title_font_size or settings.font_size or "medium",
                    text_case=settings.title_text_case or settings.text_case or "uppercase",
                    title_position=settings.title_position or "auto",
                    title_y_percent=settings.title_y_percent,
                    canvas_w=canvas_w,
                    canvas_h=canvas_h,
                    title_font_size_preset=settings.title_font_size or settings.font_size or "medium",
                    streamer_preset=settings.streamer_preset or "none",
                    title_font_name=settings.title_font or settings.caption_font or "Outfit",
                    title_font_size_px=settings.title_font_size_px,
                    title_text_case=settings.title_text_case or settings.text_case or "uppercase",
                    hook_template=hook_tpl,
                    hook_kicker=hook_kicker,
                    hook_source=hook_source,
                    hook_highlight_line=hook_hl_line,
                )
                if rendered_overlay and os.path.exists(rendered_overlay):
                    title_overlay_path = rendered_overlay
                    skip_ass_title = True
                    logger.info(f"Rendered title PNG overlay ({hook_tpl}): {title_overlay_path}")
            except Exception as ex:
                logger.warning(f"Could not render title PNG overlay: {ex}")
                skip_ass_title = False

        # Optional 1.6s Hook Visual Intro Overlay
        hook_visual_preset = (getattr(settings, "hook_visual_preset", None) or "none").strip().lower()
        if hook_visual_preset not in ("", "none"):
            hv_png_path = str(TEMP_DIR / f"{batch_id}_clip_{idx}_hook_visual.png")
            try:
                rendered_hv = await asyncio.to_thread(
                    render_hook_visual_overlay_png,
                    hook_visual_preset=hook_visual_preset,
                    hook_visual_color=getattr(settings, "hook_visual_color", "#A855F7"),
                    title_text=display_title or base_title,
                    output_png_path=hv_png_path,
                    target_aspect_ratio=settings.aspect_ratio or "9:16",
                    font_name=settings.title_font or settings.caption_font or "Outfit",
                )
                if rendered_hv and os.path.exists(rendered_hv):
                    hook_visual_overlay_path = rendered_hv
            except Exception as hv_err:
                logger.warning(f"Could not render Hook Visual intro overlay: {hv_err}")

        if settings.caption_style != "none" or (display_title and settings.title_position != "none" and not skip_ass_title):
            words = []
            if settings.caption_style != "none":
                custom_subtitles = clip.get("custom_subtitles")
                if not isinstance(custom_subtitles, list):
                    custom_subtitles = None
                effective_sub_start = start_t
                effective_transcript = transcript
                if hook_prepend_offset > 0.0:
                    hr_s = float(raw_hr_start)
                    hr_e = float(raw_hr_end)
                    shifted_custom = None
                    if custom_subtitles:
                        shifted_custom = []
                        if isinstance(transcript, list):
                            for line in transcript:
                                ls = float(line.get("start", 0.0))
                                le = float(line.get("end", 0.0))
                                if max(ls, hr_s) < min(le, hr_e):
                                    ns = max(0.0, max(ls, hr_s) - hr_s)
                                    ne = min(hook_prepend_offset, min(le, hr_e) - hr_s)
                                    if ne > ns:
                                        shifted_custom.append({"start": ns, "end": ne, "text": line.get("text", "")})
                        for cue in custom_subtitles:
                            shifted_cue = {
                                **cue,
                                "start": float(cue.get("start", 0.0)) + hook_prepend_offset,
                                "end": float(cue.get("end", 0.0)) + hook_prepend_offset,
                            }
                            if isinstance(cue.get("words"), list):
                                shifted_cue["words"] = [
                                    {
                                        **w,
                                        "start": float(w.get("start", 0.0)) + hook_prepend_offset,
                                        "end": float(w.get("end", 0.0)) + hook_prepend_offset,
                                    }
                                    for w in cue["words"]
                                ]
                            shifted_custom.append(shifted_cue)
                        custom_sub_for_clip = shifted_custom
                    else:
                        custom_sub_for_clip = None
                    # Map [hr_s..hr_e] immediately before start_t so fallback transcripts also sync cleanly
                    if isinstance(transcript, list):
                        hook_lines = []
                        for line in transcript:
                            ls = float(line.get("start", 0.0))
                            le = float(line.get("end", 0.0))
                            if max(ls, hr_s) < min(le, hr_e):
                                ns = (start_t - hook_prepend_offset) + max(0.0, ls - hr_s)
                                ne = min(start_t, (start_t - hook_prepend_offset) + max(0.05, le - hr_s))
                                if ne > ns:
                                    hook_lines.append({**line, "start": ns, "end": ne})
                        main_lines = [l for l in transcript if float(l.get("end", 0.0)) > start_t]
                        effective_transcript = hook_lines + main_lines
                        effective_sub_start = start_t - hook_prepend_offset
                else:
                    custom_sub_for_clip = custom_subtitles

                words = await asyncio.to_thread(
                    transcribe_clip_words,
                    raw_path,
                    effective_transcript,
                    effective_sub_start,
                    end_t,
                    custom_sub_for_clip,
                    getattr(settings, "subtitle_language", None)
                )
                target_translate_lang = normalize_translate_target(getattr(settings, "subtitle_translate_to", None))
                already_translated = normalize_translate_target(clip.get("subtitles_translated_to"))
                if target_translate_lang and words and already_translated != target_translate_lang:
                    words = await asyncio.to_thread(
                        translate_word_tokens,
                        words,
                        target_translate_lang,
                        getattr(settings, "subtitle_language", None) or "auto",
                    )
            ass_filename = f"{batch_id}_clip_{idx}.ass"
            ass_path = str(TEMP_DIR / ass_filename)
            await asyncio.to_thread(
                generate_ass_file,
                words=words,
                style_preset=settings.caption_style,
                font_name=settings.caption_font or "Outfit",
                output_ass_path=ass_path,
                target_aspect_ratio=settings.aspect_ratio,
                font_size_preset=settings.font_size,
                text_case=settings.text_case,
                title_text=display_title if not skip_ass_title else None,
                title_position=settings.title_position,
                title_duration=settings.title_duration if settings.title_duration else "entire",
                duration_seconds=duration_sec,
                title_y_percent=settings.title_y_percent,
                subtitle_x_percent=getattr(settings, "subtitle_x_percent", 50.0),
                subtitle_y_percent=settings.subtitle_y_percent,
                subtitle_position_mode=settings.subtitle_position_mode if settings.subtitle_position_mode else "bottom",
                subtitle_center_y_percent=settings.subtitle_center_y_percent if settings.subtitle_center_y_percent is not None else 50.0,
                skip_title=skip_ass_title,
                title_font_size_preset=settings.title_font_size or settings.font_size or "medium",
                streamer_preset=settings.streamer_preset or "none",
                title_font_name=settings.title_font or settings.caption_font or "Outfit",
                font_size_px=settings.font_size_px,
                title_font_size_px=settings.title_font_size_px,
                title_text_case=settings.title_text_case or settings.text_case or "uppercase",
                subtitle_animation=getattr(settings, "subtitle_animation", "karaoke_pop") or "karaoke_pop",
                subtitle_primary_color=getattr(settings, "subtitle_primary_color", None),
                subtitle_highlight_color=getattr(settings, "subtitle_highlight_color", None),
                subtitle_outline_color=getattr(settings, "subtitle_outline_color", None),
                subtitle_outline_width=getattr(settings, "subtitle_outline_width", None)
            )

        # 3. Render Final Vertical MP4
        clip_status["status"] = "rendering"
        clip_status["progress_percent"] = 70

        out_filename = f"clip_{idx+1}_{batch_id}.mp4"
        out_path = str(EXPORTS_DIR / out_filename)

        clip_framing_kfs = clip.get("framing_keyframes")
        if hook_prepend_offset > 0.0 and isinstance(clip_framing_kfs, list) and clip_framing_kfs:
            shifted_kfs = [{"time": 0.0, "pan_x": float(clip_framing_kfs[0].get("pan_x", 50.0))}]
            for kf in clip_framing_kfs:
                shifted_kfs.append({
                    "time": round(float(kf.get("time", 0.0)) + hook_prepend_offset, 2),
                    "pan_x": float(kf.get("pan_x", 50.0)),
                })
            clip_framing_kfs = shifted_kfs

        await asyncio.to_thread(
            render_clip_to_mp4,
            video_path=raw_path,
            output_mp4_path=out_path,
            aspect_ratio=settings.aspect_ratio,
            background_style=settings.background_style,
            enable_face_tracking=settings.enable_face_tracking,
            streamer_preset=settings.streamer_preset,
            facecam_position=getattr(settings, "facecam_position", "auto") or "auto",
            facecam_pan_x=getattr(settings, "facecam_pan_x", None),
            facecam_pan_y=getattr(settings, "facecam_pan_y", None),
            facecam_zoom=getattr(settings, "facecam_zoom", None),
            framing_keyframes=clip_framing_kfs,
            video_motion=getattr(settings, "video_motion", "none") or "none",
            broll_enabled=bool(getattr(settings, "broll_enabled", False)),
            broll_path=getattr(settings, "broll_file_path", None),
            title_text=display_title if not skip_ass_title else None,
            title_position=settings.title_position,
            ass_subtitles_path=ass_path,
            clip_duration=duration_sec,
            title_overlay_path=title_overlay_path,
            title_duration=settings.title_duration if settings.title_duration else "entire",
            hook_animation=hook_anim,
            watermark_enabled=bool(settings.watermark_enabled),
            watermark_type=settings.watermark_type or "image",
            watermark_image_path=settings.watermark_file_path,
            watermark_text=settings.watermark_text,
            watermark_size=float(settings.watermark_size if settings.watermark_size is not None else 20.0),
            watermark_opacity=float((settings.watermark_opacity if settings.watermark_opacity is not None else 80.0) / 100.0),
            watermark_x_percent=float(settings.watermark_x if settings.watermark_x is not None else 90.0),
            watermark_y_percent=float(settings.watermark_y if settings.watermark_y is not None else 8.0),
            bgm_enabled=bool(settings.bgm_enabled),
            bgm_path=settings.bgm_file_path,
            bgm_volume=float((settings.bgm_volume if settings.bgm_volume is not None else 25.0) / 100.0),
            bgm_start_offset=float(settings.bgm_start_offset or 0.0),
            hook_sfx_enabled=bool(settings.hook_sfx_enabled),
            hook_sfx_path=settings.hook_sfx_file_path,
            hook_sfx_volume=float((settings.hook_sfx_volume if settings.hook_sfx_volume is not None else 100.0) / 100.0),
            original_audio_volume=float((settings.original_audio_volume if settings.original_audio_volume is not None else 100.0) / 100.0),
            hardware_accel=settings.hardware_accel or "auto",
            title_y_percent=settings.title_y_percent,
            hook_visual_overlay_path=hook_visual_overlay_path,
            video_filter=getattr(settings, "video_filter", "none") or "none",
            video_filter_intensity=float(getattr(settings, "video_filter_intensity", 80.0) if getattr(settings, "video_filter_intensity", None) is not None else 80.0),
            cta_enabled=bool(getattr(settings, "cta_enabled", False)),
            cta_poster_path=getattr(settings, "cta_poster_path", None),
            cta_duration=float(getattr(settings, "cta_duration", 2.5) if getattr(settings, "cta_duration", None) is not None else 2.5),
            cta_text=getattr(settings, "cta_text", None)
        )

        if not os.path.exists(out_path) or not is_valid_mp4(out_path):
            raise RuntimeError("Rendered MP4 file is incomplete or missing. Please retry rendering.")

        clip_status["status"] = "completed"
        clip_status["progress_percent"] = 100
        clip_status["download_url"] = f"/api/download-rendered/{out_filename}"
        clip_status["output_path"] = out_path

    except Exception as e:
        logger.error(f"Error rendering clip {idx} in batch {batch_id}: {e}")
        clip_status["status"] = "error"
        err_msg = str(e)
        if "moov atom not found" in err_msg.lower():
            err_msg = "Download interrupted by internet lag ('moov atom not found'). Click Retry to re-download."
        elif "timed out" in err_msg.lower() or "timeout" in err_msg.lower():
            if clip_status.get("status") == "rendering":
                err_msg = "Video rendering timed out. Try switching to 'Universal CPU (libx264)' in Studio Settings or retry."
            else:
                err_msg = "Video download timed out due to slow/laggy internet connection. Click Retry to try again."
        clip_status["error_message"] = err_msg
        clip_status["error"] = err_msg

        # Clean up any partial raw video
        if raw_path and os.path.exists(raw_path):
            try:
                os.unlink(raw_path)
            except Exception:
                pass


def update_batch_summary_and_zip(batch_id: str, settings: RenderSettingsModel):
    """
    Updates the batch ZIP archive and computes overall status and friendly messages.
    """
    batch = RENDER_BATCHES.get(batch_id)
    if not batch:
        return

    # Generate/update ZIP bundle for the batch with title-based filenames and duplicate handling
    try:
        completed_clips = [c for c in batch["clips"] if c.get("status") == "completed" and c.get("download_url")]
        if completed_clips:
            zip_filename = f"cheat_clip_pro_{batch_id}.zip"
            zip_path = EXPORTS_DIR / zip_filename
            title_counts: Dict[str, int] = {}
            with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zipf:
                for c in completed_clips:
                    fname = c["download_url"].split("?")[0].split("/")[-1]
                    fpath = EXPORTS_DIR / fname
                    if fpath.exists():
                        raw_title = (c.get("base_title") or c.get("title") or "").strip()
                        clean_title = re.sub(r'[\\/*?:"<>|]', "", raw_title) or f"clip_{c.get('clip_index', 1)}"
                        fn_pfx = re.sub(r'[\\/*?:"<>|]', "", settings.file_name_prefix or "")
                        fn_sfx = re.sub(r'[\\/*?:"<>|]', "", settings.file_name_suffix or "")
                        formatted_name = f"{fn_pfx}{clean_title}{fn_sfx}".strip() or clean_title
                        count = title_counts.get(formatted_name, 0)
                        title_counts[formatted_name] = count + 1
                        arc_name = f"{formatted_name}.mp4" if count == 0 else f"{formatted_name} ({count}).mp4"
                        zipf.write(fpath, arcname=arc_name)
            batch["zip_url"] = f"/api/download-batch-zip/{batch_id}"
        else:
            batch["zip_url"] = None
    except Exception as e:
        logger.warning(f"Failed to create batch zip: {e}")

    # Determine overall status and error messaging
    failed_clips = [c for c in batch["clips"] if c.get("status") == "error"]
    running_clips = [c for c in batch["clips"] if c.get("status") in ["downloading", "transcribing", "rendering", "pending"]]

    if running_clips:
        batch["overall_status"] = "running"
    elif len(failed_clips) == len(batch["clips"]):
        batch["overall_status"] = "error"
        batch["error_message"] = f"All {len(batch['clips'])} clip(s) failed. You can click 'Retry' to try again."
    elif len(failed_clips) > 0:
        batch["overall_status"] = "completed"
        batch["warning_message"] = f"{len(failed_clips)} of {len(batch['clips'])} clips encountered errors. You can retry failed clips anytime."
    else:
        batch["overall_status"] = "completed"
        batch["warning_message"] = None


async def render_merged_batch_clips(
    batch_id: str,
    clips: List[Dict[str, Any]],
    settings: RenderSettingsModel,
    target_url: str,
    transcript: Optional[List[Dict[str, Any]]] = None,
    cookies_content: Optional[str] = None,
    output_index: int = 0,
):
    if settings.football_versions:
        # Output names identify files/queue entries, never text burned into football footage.
        settings = settings.model_copy(update={"title_position": "none", "title_text": None})
    batch = RENDER_BATCHES.get(batch_id)
    if not batch:
        return

    clip_status = batch["clips"][output_index]
    render_id = f"{batch_id}_v{output_index + 1}"
    clip_status["status"] = "downloading"
    clip_status["progress_percent"] = 10
    clip_status["error_message"] = None
    clip_status["error"] = None

    part_paths: List[str] = []
    raw_merged_path: Optional[str] = None
    ass_path: Optional[str] = None
    title_overlay_path: Optional[str] = None

    try:
        total_segments = len(clips)
        # 1. Download / slice each segment
        for i, seg in enumerate(clips):
            clip_status["progress_percent"] = 10 + int((i / max(1, total_segments)) * 25)
            s_t = float(seg.get("start_time", 0.0))
            e_t = float(seg.get("end_time", s_t + 30.0))
            part_filename = f"{render_id}_part_{i}_raw.mp4"
            p_path = await asyncio.to_thread(
                download_clip_segment,
                target_url,
                s_t,
                e_t,
                part_filename,
                cookies_content
            )
            if not p_path or not os.path.exists(p_path) or not is_valid_mp4(p_path):
                raise RuntimeError(
                    f"Segment #{i+1} ({s_t:.1f}s - {e_t:.1f}s) is incomplete or corrupted. Please retry rendering."
                )
            part_paths.append(p_path)

        # 2. Concatenate raw video segments
        clip_status["status"] = "transcribing"
        clip_status["progress_percent"] = 40

        raw_merged_filename = f"{render_id}_merged_raw.mp4"
        raw_merged_path = str(TEMP_DIR / raw_merged_filename)

        if len(part_paths) == 1:
            raw_merged_path = part_paths[0]
        else:
            inputs = []
            filter_parts = []
            for idx_p, p in enumerate(part_paths):
                inputs.extend(["-i", p])
                filter_parts.append(f"[{idx_p}:v][{idx_p}:a]")
            filter_str = f"{''.join(filter_parts)}concat=n={len(part_paths)}:v=1:a=1[v][a]"
            concat_cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                *inputs,
                "-filter_complex", filter_str,
                "-map", "[v]", "-map", "[a]",
                "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18",
                "-c:a", "aac", "-b:a", "192k",
                "-avoid_negative_ts", "make_zero",
                "-movflags", "+faststart",
                raw_merged_path
            ]
            concat_timeout = max(180, total_segments * 60)
            logger.info(f"Concatenating {len(part_paths)} segments into {raw_merged_path}")
            await asyncio.to_thread(subprocess.run, concat_cmd, check=True, timeout=concat_timeout)

        # 3. Transcribe & generate time-shifted subtitles
        total_duration_sec = 0.0
        merged_words = []
        for i, seg in enumerate(clips):
            s_t = float(seg.get("start_time", 0.0))
            e_t = float(seg.get("end_time", s_t + 30.0))
            seg_dur = max(0.1, e_t - s_t)
            if settings.caption_style != "none":
                seg_custom_subtitles = seg.get("custom_subtitles")
                if not isinstance(seg_custom_subtitles, list):
                    seg_custom_subtitles = None

                seg_words = await asyncio.to_thread(
                    transcribe_clip_words,
                    part_paths[i],
                    transcript,
                    s_t,
                    e_t,
                    seg_custom_subtitles,
                    getattr(settings, "subtitle_language", None)
                )
                target_translate_lang = normalize_translate_target(getattr(settings, "subtitle_translate_to", None))
                already_translated = normalize_translate_target(seg.get("subtitles_translated_to"))
                if target_translate_lang and seg_words and already_translated != target_translate_lang:
                    seg_words = await asyncio.to_thread(
                        translate_word_tokens,
                        seg_words,
                        target_translate_lang,
                        getattr(settings, "subtitle_language", None) or "auto",
                    )
                for w in seg_words:
                    w_copy = dict(w)
                    w_start = float(w.get("start", 0.0))
                    w_end = float(w.get("end", w_start + 0.15))
                    w_copy["start"] = round(total_duration_sec + max(0.0, w_start), 3)
                    w_copy["end"] = round(max(w_copy["start"] + 0.1, total_duration_sec + max(0.0, w_end)), 3)
                    merged_words.append(w_copy)
            total_duration_sec += seg_dur

        total_duration_sec = max(1.0, total_duration_sec)
        if settings.football_versions:
            total_duration_sec = min(180.0, total_duration_sec)

        display_title = (clip_status.get("title") or clip_status.get("base_title") or "Highlight Video") if settings.title_position != "none" else None
        skip_ass_title = False
        hook_visual_overlay_path = None
        hook_tpl = (getattr(settings, "hook_template", None) or "classic").strip().lower()
        hook_anim = (getattr(settings, "hook_animation", None) or "none").strip().lower()
        hook_kicker = (getattr(settings, "hook_kicker", None) or "").strip()
        hook_source = (getattr(settings, "hook_source", None) or "").strip()
        hook_hl_line = (getattr(settings, "hook_highlight_line", None) or "auto").strip().lower()

        if display_title and settings.title_position != "none" and (has_emoji(display_title) or hook_tpl not in ("classic", "none") or hook_anim not in ("", "none") or bool(hook_kicker) or bool(hook_source)):
            title_png_filename = f"{render_id}_merged_title.png"
            title_png_path = str(TEMP_DIR / title_png_filename)
            try:
                canvas_w = 1920 if (settings.aspect_ratio == "16:9_landscape") else 1080
                canvas_h = 1080 if (settings.aspect_ratio == "16:9_landscape") else 1920
                rendered_overlay = await asyncio.to_thread(
                    render_title_overlay_png,
                    title_text=display_title,
                    output_png_path=title_png_path,
                    font_name=settings.title_font or settings.caption_font or "Outfit",
                    target_aspect_ratio=settings.aspect_ratio or "9:16",
                    font_size_preset=settings.title_font_size or settings.font_size or "medium",
                    text_case=settings.title_text_case or settings.text_case or "uppercase",
                    title_position=settings.title_position or "auto",
                    title_y_percent=settings.title_y_percent,
                    canvas_w=canvas_w,
                    canvas_h=canvas_h,
                    title_font_size_preset=settings.title_font_size or settings.font_size or "medium",
                    streamer_preset=settings.streamer_preset or "none",
                    title_font_name=settings.title_font or settings.caption_font or "Outfit",
                    title_font_size_px=settings.title_font_size_px,
                    title_text_case=settings.title_text_case or settings.text_case or "uppercase",
                    hook_template=hook_tpl,
                    hook_kicker=hook_kicker,
                    hook_source=hook_source,
                    hook_highlight_line=hook_hl_line,
                )
                if rendered_overlay and os.path.exists(rendered_overlay):
                    title_overlay_path = rendered_overlay
                    skip_ass_title = True
            except Exception as ex:
                logger.warning(f"Could not render title overlay for merged clip: {ex}")
                skip_ass_title = False

        hook_visual_preset = (getattr(settings, "hook_visual_preset", None) or "none").strip().lower()
        if hook_visual_preset not in ("", "none"):
            hv_png_path = str(TEMP_DIR / f"{render_id}_merged_hook_visual.png")
            try:
                rendered_hv = await asyncio.to_thread(
                    render_hook_visual_overlay_png,
                    hook_visual_preset=hook_visual_preset,
                    hook_visual_color=getattr(settings, "hook_visual_color", "#A855F7"),
                    title_text=display_title or clip_status.get("base_title"),
                    output_png_path=hv_png_path,
                    target_aspect_ratio=settings.aspect_ratio or "9:16",
                    font_name=settings.title_font or settings.caption_font or "Outfit",
                )
                if rendered_hv and os.path.exists(rendered_hv):
                    hook_visual_overlay_path = rendered_hv
            except Exception as hv_err:
                logger.warning(f"Could not render Hook Visual intro overlay for merged clip: {hv_err}")

        if settings.caption_style != "none" or (display_title and settings.title_position != "none" and not skip_ass_title):
            ass_filename = f"{render_id}_merged.ass"
            ass_path = str(TEMP_DIR / ass_filename)
            await asyncio.to_thread(
                generate_ass_file,
                words=merged_words,
                style_preset=settings.caption_style,
                font_name=settings.caption_font or "Outfit",
                output_ass_path=ass_path,
                target_aspect_ratio=settings.aspect_ratio,
                font_size_preset=settings.font_size,
                text_case=settings.text_case,
                title_text=display_title if not skip_ass_title else None,
                title_position=settings.title_position,
                title_duration=settings.title_duration if settings.title_duration else "entire",
                duration_seconds=total_duration_sec,
                title_y_percent=settings.title_y_percent,
                subtitle_x_percent=getattr(settings, "subtitle_x_percent", 50.0),
                subtitle_y_percent=settings.subtitle_y_percent,
                subtitle_position_mode=settings.subtitle_position_mode if settings.subtitle_position_mode else "bottom",
                subtitle_center_y_percent=settings.subtitle_center_y_percent if settings.subtitle_center_y_percent is not None else 50.0,
                skip_title=skip_ass_title,
                title_font_size_preset=settings.title_font_size or settings.font_size or "medium",
                streamer_preset=settings.streamer_preset or "none",
                title_font_name=settings.title_font or settings.caption_font or "Outfit",
                font_size_px=settings.font_size_px,
                title_font_size_px=settings.title_font_size_px,
                title_text_case=settings.title_text_case or settings.text_case or "uppercase",
                subtitle_animation=getattr(settings, "subtitle_animation", "karaoke_pop") or "karaoke_pop",
                subtitle_primary_color=getattr(settings, "subtitle_primary_color", None),
                subtitle_highlight_color=getattr(settings, "subtitle_highlight_color", None),
                subtitle_outline_color=getattr(settings, "subtitle_outline_color", None),
                subtitle_outline_width=getattr(settings, "subtitle_outline_width", None)
            )

        # 4. Render Final Single MP4
        clip_status["status"] = "rendering"
        clip_status["progress_percent"] = 65

        clean_safe_title = re.sub(r'[\\/*?:"<>|]', "", clip_status.get("base_title") or "highlight_compilation")
        clean_safe_title = clean_safe_title.replace(" ", "_")[:40] or "compilation"
        out_filename = f"compilation_{clean_safe_title}_{render_id}.mp4"
        out_path = str(EXPORTS_DIR / out_filename)

        await asyncio.to_thread(
            render_clip_to_mp4,
            video_path=raw_merged_path,
            output_mp4_path=out_path,
            aspect_ratio=settings.aspect_ratio,
            background_style=settings.background_style,
            enable_face_tracking=settings.enable_face_tracking,
            streamer_preset=settings.streamer_preset,
            facecam_position=getattr(settings, "facecam_position", "auto") or "auto",
            facecam_pan_x=getattr(settings, "facecam_pan_x", None),
            facecam_pan_y=getattr(settings, "facecam_pan_y", None),
            facecam_zoom=getattr(settings, "facecam_zoom", None),
            broll_enabled=bool(getattr(settings, "broll_enabled", False)),
            broll_path=getattr(settings, "broll_file_path", None),
            title_text=display_title if not skip_ass_title else None,
            title_position=settings.title_position,
            ass_subtitles_path=ass_path,
            clip_duration=total_duration_sec,
            max_duration=180.0 if settings.football_versions else None,
            title_overlay_path=title_overlay_path,
            title_duration=settings.title_duration if settings.title_duration else "entire",
            hook_animation=hook_anim,
            watermark_enabled=bool(settings.watermark_enabled),
            watermark_type=settings.watermark_type or "image",
            watermark_image_path=settings.watermark_file_path,
            watermark_text=settings.watermark_text,
            watermark_size=float(settings.watermark_size if settings.watermark_size is not None else 20.0),
            watermark_opacity=float((settings.watermark_opacity if settings.watermark_opacity is not None else 80.0) / 100.0),
            watermark_x_percent=float(settings.watermark_x if settings.watermark_x is not None else 90.0),
            watermark_y_percent=float(settings.watermark_y if settings.watermark_y is not None else 8.0),
            bgm_enabled=bool(settings.bgm_enabled),
            bgm_path=settings.bgm_file_path,
            bgm_volume=float((settings.bgm_volume if settings.bgm_volume is not None else 25.0) / 100.0),
            bgm_start_offset=float(settings.bgm_start_offset or 0.0),
            hook_sfx_enabled=bool(settings.hook_sfx_enabled),
            hook_sfx_path=settings.hook_sfx_file_path,
            hook_sfx_volume=float((settings.hook_sfx_volume if settings.hook_sfx_volume is not None else 100.0) / 100.0),
            original_audio_volume=float((settings.original_audio_volume if settings.original_audio_volume is not None else 100.0) / 100.0),
            hardware_accel=settings.hardware_accel or "auto",
            title_y_percent=settings.title_y_percent,
            hook_visual_overlay_path=hook_visual_overlay_path,
            video_filter=getattr(settings, "video_filter", "none") or "none",
            video_filter_intensity=float(getattr(settings, "video_filter_intensity", 80.0) if getattr(settings, "video_filter_intensity", None) is not None else 80.0),
            cta_enabled=bool(getattr(settings, "cta_enabled", False)),
            cta_poster_path=getattr(settings, "cta_poster_path", None),
            cta_duration=float(getattr(settings, "cta_duration", 2.5) if getattr(settings, "cta_duration", None) is not None else 2.5),
            cta_text=getattr(settings, "cta_text", None)
        )

        if not os.path.exists(out_path) or not is_valid_mp4(out_path):
            raise RuntimeError("Merged MP4 file is incomplete or missing. Please retry rendering.")

        clip_status["status"] = "completed"
        clip_status["progress_percent"] = 100
        clip_status["download_url"] = f"/api/download-rendered/{out_filename}"
        clip_status["output_path"] = out_path

    except Exception as e:
        logger.error(f"Error rendering merged batch {batch_id}: {e}")
        clip_status["status"] = "error"
        err_msg = str(e)
        clip_status["error_message"] = err_msg
        clip_status["error"] = err_msg

    finally:
        for p in part_paths:
            if p and os.path.exists(p) and p != raw_merged_path:
                try:
                    os.unlink(p)
                except Exception:
                    pass
        if raw_merged_path and os.path.exists(raw_merged_path):
            try:
                os.unlink(raw_merged_path)
            except Exception:
                pass


async def process_batch_rendering(batch_id: str, request: RenderBatchRequest):
    async with _RENDER_SEMAPHORE:
        batch = RENDER_BATCHES.get(batch_id)
        if not batch:
            return

        clips = request.clips
        settings = request.settings

        # Normalize video URL for history or direct URL
        target_url = (request.video_url or "").strip()
        if request.video_id and (request.video_id.startswith("gdrive_") or request.video_id.startswith("upload_")):
            if not target_url.startswith("/api/video/"):
                target_url = f"/api/video/{request.video_id}"
        elif not target_url:
            if request.video_id:
                target_url = f"https://www.youtube.com/watch?v={request.video_id}"
        elif not target_url.startswith("http") and not target_url.startswith("/api/video/"):
            target_url = f"https://www.youtube.com/watch?v={target_url}"

        cookies_content = getattr(request, "cookies", None)
        is_merged = bool(settings and getattr(settings, "render_mode", "separate") == "merged")
        if settings.football_versions:
            for idx, (_, segments) in enumerate(football_edit_plans(clips, settings.football_versions)):
                batch["current_clip_index"] = idx
                await render_merged_batch_clips(
                    batch_id=batch_id, clips=segments, settings=settings, target_url=target_url,
                    transcript=request.transcript, cookies_content=cookies_content, output_index=idx,
                )
                batch["current_clip_index"] = idx + 1
        elif is_merged:
            batch["current_clip_index"] = 0
            await render_merged_batch_clips(
                batch_id=batch_id,
                clips=clips,
                settings=settings,
                target_url=target_url,
                transcript=request.transcript,
                cookies_content=cookies_content
            )
            batch["current_clip_index"] = 1
        else:
            for idx, clip in enumerate(clips):
                batch["current_clip_index"] = idx
                await render_single_batch_clip(
                    batch_id=batch_id,
                    idx=idx,
                    clip=clip,
                    settings=settings,
                    target_url=target_url,
                    transcript=request.transcript,
                    total_clips=len(clips),
                    cookies_content=cookies_content
                )
                batch["current_clip_index"] = idx + 1

        update_batch_summary_and_zip(batch_id, settings)


async def process_batch_retry(batch_id: str, clip_indices: List[int]):
    async with _RENDER_SEMAPHORE:
        batch = RENDER_BATCHES.get(batch_id)
        request = BATCH_REQUESTS.get(batch_id)
        if not batch or not request:
            logger.error(f"Cannot retry batch {batch_id}: batch or request data not found")
            return

        batch["overall_status"] = "running"
        clips = request.clips
        settings = request.settings
        target_url = (request.video_url or "").strip()
        if request.video_id and (request.video_id.startswith("gdrive_") or request.video_id.startswith("upload_")):
            if not target_url.startswith("/api/video/"):
                target_url = f"/api/video/{request.video_id}"
        elif not target_url:
            if request.video_id:
                target_url = f"https://www.youtube.com/watch?v={request.video_id}"
        elif not target_url.startswith("http") and not target_url.startswith("/api/video/"):
            target_url = f"https://www.youtube.com/watch?v={target_url}"

        cookies_content = getattr(request, "cookies", None)
        is_merged = bool(batch.get("is_merged")) or bool(settings and getattr(settings, "render_mode", "separate") == "merged")
        if settings.football_versions:
            plans = football_edit_plans(clips, settings.football_versions)
            for idx in clip_indices:
                if not 0 <= idx < len(plans):
                    continue
                batch["current_clip_index"] = idx
                await render_merged_batch_clips(
                    batch_id=batch_id, clips=plans[idx][1], settings=settings, target_url=target_url,
                    transcript=request.transcript, cookies_content=cookies_content, output_index=idx,
                )
                batch["current_clip_index"] = idx + 1
        elif is_merged:
            batch["current_clip_index"] = 0
            await render_merged_batch_clips(
                batch_id=batch_id,
                clips=clips,
                settings=settings,
                target_url=target_url,
                transcript=request.transcript,
                cookies_content=cookies_content
            )
            batch["current_clip_index"] = 1
        else:
            for idx in clip_indices:
                if 0 <= idx < len(clips):
                    batch["current_clip_index"] = idx
                    await render_single_batch_clip(
                        batch_id=batch_id,
                        idx=idx,
                        clip=clips[idx],
                        settings=settings,
                        target_url=target_url,
                        transcript=request.transcript,
                        total_clips=len(clips),
                        cookies_content=cookies_content
                    )

        update_batch_summary_and_zip(batch_id, settings)
