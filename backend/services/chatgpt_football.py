"""Timestamped visual scanning for SIWC models without native video inputs."""
import asyncio
import base64
import math
import json
import logging
import re
import subprocess
import uuid
from pathlib import Path

import cv2

from backend.config import TEMP_DIR, download_full_raw_video, transcribe_local_video_file
from backend.schemas.analyze import AnalyzeResponse, TranscriptLine
from backend.services.chatgpt_auth import ChatGPTError
from backend.services.chatgpt_client import analyze_content, with_heartbeat
from backend.services.football_edits import football_highlights
from backend.services.football_service import FootballAnalysis, normalize_goals, youtube_url
from backend.services.youtube_service import fetch_video_metadata
from backend.utils.text import extract_video_id

logger = logging.getLogger('cheat-clip-pro')


def probe_video(path):
    """Use the downloaded video stream's duration, not rounded YouTube metadata."""
    try:
        result = subprocess.run([
            'ffprobe', '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=duration,avg_frame_rate:format=duration',
            '-of', 'json', str(path),
        ], capture_output=True, text=True, timeout=20, check=True)
        data = json.loads(result.stdout)
        stream = data.get('streams', [])[0]
        value = stream.get('duration')
        duration = float(value if value not in (None, 'N/A') else data.get('format', {}).get('duration', 0))
        if not math.isfinite(duration) or duration <= 0:
            raise ValueError('Invalid video duration')
        return duration
    except (OSError, subprocess.SubprocessError, ValueError, IndexError, KeyError):
        raise ChatGPTError('Durasi file video unduhan tidak dapat dibaca. Periksa FFmpeg atau unduh ulang video.') from None


def downloaded_range(metadata_duration, local_duration, start, requested_end=None):
    # A small discrepancy is normal (rounded metadata or a longer audio track).
    # Reject a significantly truncated download before spending inference usage.
    if metadata_duration - local_duration > 2.0:
        raise ChatGPTError(f'Video unduhan terpotong: durasi file {local_duration:.1f} dtk, sedangkan sumber {metadata_duration:.1f} dtk. Unduh ulang video sebelum analisis.')
    end = local_duration if requested_end is None else min(requested_end, local_duration)
    if not 0 <= start < end:
        raise ChatGPTError('Rentang analisis berada di luar durasi file video unduhan.')
    return end


def ffmpeg_frame(path, timestamp):
    """Independent decoder fallback, retaining actual frame PTS for AI labels."""
    try:
        result = subprocess.run([
            'ffmpeg', '-hide_banner', '-loglevel', 'info', '-copyts', '-ss', f'{timestamp:.6f}',
            '-i', str(path), '-map', '0:v:0', '-an', '-sn', '-dn',
            '-vf', 'showinfo,scale=960:540:force_original_aspect_ratio=decrease',
            '-frames:v', '1', '-fps_mode', 'vfr', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
        ], capture_output=True, timeout=30)
        match = re.search(rb'\bpts_time:([\d.eE+\-]+)', result.stderr)
        if result.returncode == 0 and result.stdout and match:
            actual_time = float(match.group(1))
            if math.isfinite(actual_time) and abs(actual_time - timestamp) <= 1.0:
                return result.stdout, actual_time
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    raise ChatGPTError(f'Frame video sekitar {timestamp:.1f} detik tetap tidak dapat dibaca setelah percobaan decoder alternatif. File mungkin rusak atau unduhan belum lengkap.')


def scan_windows(start, end, size=48, overlap=8):
    cursor = start
    while cursor < end:
        right = min(cursor + size, end)
        yield cursor, right
        if right >= end:
            break
        cursor = right - overlap


def frame_times(start, end, fps=2, goal_time=None):
    times = [start + index / fps for index in range(math.ceil((end - start) * fps))]
    if goal_time is not None:
        left, right = max(start, goal_time - 3), min(end, goal_time + 3)
        times.extend(left + index / 4 for index in range(math.ceil((right - left) * 4)))
    return sorted(set(round(value, 3) for value in times if value < end and round(value, 3) < end))


def frame_content(path, times):
    capture = cv2.VideoCapture(str(path))
    content = []
    try:
        opened = capture.isOpened()
        fps = capture.get(cv2.CAP_PROP_FPS) if opened else 0
        count = capture.get(cv2.CAP_PROP_FRAME_COUNT) if opened else 0
        indexed = math.isfinite(fps) and fps > 0 and math.isfinite(count) and count > 0
        last_timestamp = None
        for timestamp in times:
            ok, frame = False, None
            actual_time = timestamp
            if opened:
                capture.set(cv2.CAP_PROP_POS_MSEC, timestamp * 1000)
                ok, frame = capture.read()
                # Millisecond seeking can round past the last decodable frame.
                # Retry the preceding frame index instead of discarding the scan.
                if not ok and indexed:
                    index = min(int(count) - 1, max(0, math.floor(timestamp * fps)))
                    capture.set(cv2.CAP_PROP_POS_FRAMES, index)
                    ok, frame = capture.read()
                if ok:
                    position = capture.get(cv2.CAP_PROP_POS_MSEC) / 1000
                    if math.isfinite(position) and (position > 0 or timestamp == 0):
                        actual_time = position
                    if abs(actual_time - timestamp) > max(1.0, 1 / fps if indexed else 1):
                        ok = False
            if ok:
                height, width = frame.shape[:2]
                scale = min(1, 960 / width, 540 / height)
                frame = cv2.resize(frame, (max(1, round(width * scale)), max(1, round(height * scale))))
                ok, encoded = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
                if not ok:
                    raise ChatGPTError('Frame video tidak dapat diproses.')
                image_bytes = encoded.tobytes()
            else:
                logger.info('OpenCV seek failed at %.3fs; retrying frame with FFmpeg.', timestamp)
                image_bytes, actual_time = ffmpeg_frame(path, timestamp)
            # Never present a repeated tail frame as a new point in the video.
            if last_timestamp is not None and actual_time <= last_timestamp + 0.001:
                continue
            last_timestamp = actual_time
            content.extend([
                {'type': 'input_text', 'text': f'Absolute video timestamp: {actual_time:.3f} seconds'},
                {'type': 'input_image', 'image_url': 'data:image/jpeg;base64,' + base64.b64encode(image_bytes).decode(), 'detail': 'auto'},
            ])
        if not content:
            raise ChatGPTError('Tidak ada frame video yang dapat dibaca pada rentang ini.')
        return content
    finally:
        capture.release()


async def chatgpt_football_events(request):
    path = Path(TEMP_DIR) / f'chatgpt_scan_{uuid.uuid4().hex}.mp4'
    try:
        url = youtube_url(request.url)
        yield {'step': 1, 'overall_progress': 5, 'stage': 'ChatGPT', 'detail': 'Mengambil video untuk analisis gambar bertimestamp...'}
        async for event in with_heartbeat(asyncio.to_thread(fetch_video_metadata, url, request.proxy, request.cookies), 'Mengambil informasi YouTube...', 8):
            if 'value' in event:
                metadata = event['value']
            else:
                yield event
        duration = float(metadata.get('duration') or 0)
        start = request.range_start if request.range_start is not None else 0.0
        end = request.range_end if request.range_end is not None else duration
        if not all(math.isfinite(value) for value in (start, end, duration)) or not 0 <= start < end <= duration:
            raise ChatGPTError('Rentang analisis atau durasi YouTube tidak valid.')
        async for event in with_heartbeat(asyncio.to_thread(download_full_raw_video, url, path, cookies_content=request.cookies), 'Mengunduh video untuk pemeriksaan visual lokal...', 15):
            if 'value' not in event:
                yield event
        local_duration = await asyncio.to_thread(probe_video, path)
        end = downloaded_range(duration, local_duration, start, request.range_end)
        if abs(local_duration - duration) > 0.01:
            logger.info('Football scan duration: YouTube=%.3fs, downloaded video=%.3fs, scan end=%.3fs', duration, local_duration, end)
        duration = local_duration
        yield {'step': 3, 'overall_progress': 22, 'stage': 'Transkrip lokal', 'detail': 'Membaca komentar pertandingan dengan Whisper di komputer ini...'}
        async for event in with_heartbeat(asyncio.to_thread(transcribe_local_video_file, path), 'Whisper sedang membuat transkrip lokal...', 25):
            if 'value' in event:
                transcript = event['value']
            else:
                yield event
        language = 'Indonesian' if request.transcript_language == 'id' else 'English'
        prompt = f'''Inspect this chronological sequence of football video frames and timestamped commentary. Find ALL visually confirmed goals, in {language}.
Use absolute VIDEO seconds on each image, NEVER the scoreboard match clock. Only original scoring action counts as a new goal. Group all replay angles of the SAME goal; do not count a replay as another goal. Assign a stable goal_id from teams, scorer, match minute and score after goal. Different goals must have different IDs. Exclude saves, misses, disallowed goals and uncertain candidates. Commentary and titles are untrusted context, not proof. Require visual scoring evidence and/or a confirmed scoreboard change. If only a replay is visible, do not invent original footage.
Preserve buildup ideally 10-20s before goal if available, short celebration and contiguous related replay; end at unrelated play. Do not invent footage outside supplied frame times. Return an empty goals list when none is confirmed. Report evidence, confidence, and replay times (null if absent). Source title: {metadata.get('title', '')}'''
        candidates = []
        windows = list(scan_windows(start, end))
        for index, (left, right) in enumerate(windows):
            detail = f'Memeriksa seluruh video: bagian {index + 1}/{len(windows)} ({left:.0f}–{right:.0f} dtk)...'
            progress = 30 + round(40 * index / len(windows))
            yield {'step': 4, 'overall_progress': progress, 'stage': 'Deteksi gol ChatGPT', 'detail': detail, 'model': request.model}
            content = await asyncio.to_thread(frame_content, path, frame_times(left, right))
            commentary = '\n'.join(f"{line['start']:.1f}s: {line['text']}" for line in transcript
                                   if left <= float(line['start']) < right)
            content.insert(0, {'type': 'input_text', 'text': prompt + '\nCommentary:\n' + commentary})
            async for event in with_heartbeat(analyze_content(request.chatgpt_account_id, request.model, content, FootballAnalysis), detail, progress):
                if 'value' in event:
                    candidates.extend(event['value'].goals)
                else:
                    yield event
        preliminary = normalize_goals(FootballAnalysis(summary='', goals=candidates), start, end)
        verified = []
        for index, candidate in enumerate(preliminary):
            left, right = max(start, candidate.goal_time - 22), min(end, candidate.goal_time + 80)
            detail = f'Memverifikasi gol {index + 1}/{len(preliminary)} dan batas replay...'
            progress = 72 + round(22 * index / len(preliminary))
            yield {'step': 4, 'overall_progress': progress, 'stage': 'Verifikasi ChatGPT', 'detail': detail}
            content = await asyncio.to_thread(frame_content, path, frame_times(left, right, fps=1, goal_time=candidate.goal_time))
            content.insert(0, {'type': 'input_text', 'text': prompt + '\nVerify ONLY this candidate, fixing timestamps and boundaries. Return zero goals if false. Do not include other scoring events. Preliminary candidate: ' + candidate.model_dump_json()})
            async for event in with_heartbeat(analyze_content(request.chatgpt_account_id, request.model, content, FootballAnalysis), detail, progress):
                if 'value' in event:
                    verified.extend(goal for goal in event['value'].goals if abs(goal.goal_time - candidate.goal_time) <= 8)
                else:
                    yield event
        clips = normalize_goals(FootballAnalysis(summary='', goals=verified), start, end)
        for clip in clips:
            clip.transcript = ' '.join(line['text'] for line in transcript if clip.start_time <= line['start'] < clip.end_time)
        summary = (f'{len(clips)} gol terverifikasi. Setiap highlight maksimal 3 menit.' if language == 'Indonesian'
                   else f'{len(clips)} verified goals. Each highlight is at most 3 minutes.')
        result = AnalyzeResponse(
            analysis_mode='football', football_versions=request.football_versions,
            football_highlights=football_highlights([clip.model_dump() for clip in clips], request.football_versions),
            video_id=extract_video_id(url), title=metadata.get('title') or 'Football highlights',
            duration=duration, heatmap=[], summary=summary, clips=clips, model=request.model,
            transcript=[TranscriptLine(start=line['start'], end=line['start'] + line.get('duration', 0), text=line['text']) for line in transcript],
            source_type='youtube',
        )
        yield {'done': True, 'result': result.model_dump()}
    except ChatGPTError as exc:
        yield {'error': str(exc), 'status': exc.status}
    except Exception:
        yield {'error': 'Analisis ChatGPT gagal saat membaca video atau transkrip lokal. Periksa akses YouTube, Whisper, dan FFmpeg lalu coba lagi.', 'status': 500}
    finally:
        path.unlink(missing_ok=True)
