"""Visual goal detection for public YouTube highlights, independent of subtitles."""
import asyncio
import math
import re
from urllib.parse import urlparse

from google import genai
from google.genai import types
from pydantic import BaseModel, Field

from backend.schemas.analyze import AnalyzeResponse, ViralClip
from backend.services.youtube_service import fetch_video_metadata
from backend.services.ai_service import get_flash_models_for_key
from backend.services.football_edits import football_highlights
from backend.utils.text import extract_video_id


RETRY_DELAYS = (4, 10, 20)


def provider_status(exc):
    if isinstance(exc, TimeoutError):
        return 504
    code = getattr(exc, 'code', None)
    if code is not None:
        try:
            return int(code)
        except (ValueError, TypeError):
            pass
    match = re.search(r'\b(400|401|403|404|408|429|500|502|503|504)\b', str(exc))
    return int(match.group(1)) if match else 400


async def wait_before_retry(seconds):
    await asyncio.sleep(seconds)


class GoalEvent(BaseModel):
    title: str
    goal_id: str | None = Field(default=None, description='Stable identity of this scoring event: teams and score after goal, or scorer and match minute. Same ID for replays; different ID for each distinct goal.')
    start_time: float = Field(description='Absolute video seconds: start of attacking move, ideally 10-20s before goal if available. Never match clock time.')
    goal_time: float = Field(description='Absolute video seconds when ball crosses line in original action, NOT replay.')
    end_time: float = Field(description='Absolute video seconds after celebration and last contiguous related replay, before next unrelated event.')
    replay_start: float | None = None
    replay_end: float | None = None
    evidence: str = Field(description='Describe visible evidence confirming a goal; distinguish misses, saves and disallowed goals.')
    confidence: int = Field(ge=0, le=100)
    caption: str


class FootballAnalysis(BaseModel):
    summary: str
    goals: list[GoalEvent]


def youtube_url(value: str) -> str:
    parsed = urlparse(value.strip())
    if parsed.scheme not in ('http', 'https') or parsed.hostname not in (
        'youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be',
    ):
        raise ValueError('Mode sepak bola memerlukan URL YouTube publik.')
    video_id = extract_video_id(value)
    if not video_id:
        raise ValueError('URL YouTube tidak valid.')
    return f'https://www.youtube.com/watch?v={video_id}'


def normalize_goals(analysis: FootballAnalysis, start: float, end: float) -> list[ViralClip]:
    """Reject bad timestamps and duplicate replay detections without inventing footage."""
    clips = []
    for event in sorted(analysis.goals, key=lambda item: item.goal_time):
        if not all(math.isfinite(t) for t in (event.start_time, event.goal_time, event.end_time)):
            continue
        if event.confidence < 70 or not start <= event.goal_time < end:
            continue
        left, right = max(start, event.start_time), min(end, event.end_time)
        if not left <= event.goal_time < right:
            continue
        if any((event.goal_id and event.goal_id == clip.goal_id) or abs(event.goal_time - clip.goal_time) < 1.0 for clip in clips):
            continue
        # Overlapping edits must not suppress a distinct goal in a fast-cut source.
        if clips and left < clips[-1].end_time:
            boundary = max(left, (clips[-1].goal_time + event.goal_time) / 2)
            clips[-1].end_time = min(clips[-1].end_time, boundary)
            if clips[-1].replay_end is not None and clips[-1].replay_end > clips[-1].end_time:
                clips[-1].replay_included = False
                clips[-1].replay_start = clips[-1].replay_end = None
            left = max(left, clips[-1].end_time)
        replay = (
            event.replay_start is not None and event.replay_end is not None
            and event.goal_time < event.replay_start < event.replay_end <= right
        )
        clips.append(ViralClip(
            title=event.title, start_time=left, end_time=right,
            hook_time=event.goal_time, virality_score=event.confidence,
            key_quotes=[], transcript='', title_suggestion=event.title,
            caption_suggestion=event.caption, hashtag_suggestion='#football #goal #highlights',
            goal_time=event.goal_time, goal_id=event.goal_id,
            replay_included=replay, replay_start=event.replay_start if replay else None,
            replay_end=event.replay_end if replay else None,
            detection_evidence=event.evidence,
        ))
    return clips


async def football_events(request, api_key):
    try:
        url = youtube_url(request.url)
        if api_key.lower() == 'mock':
            raise ValueError('Mode sepak bola memerlukan Gemini API key asli untuk memeriksa video.')
        yield {'step': 1, 'overall_progress': 5, 'stage': 'Sepak Bola', 'detail': 'Mengambil informasi video YouTube...'}
        metadata = await asyncio.to_thread(fetch_video_metadata, url, request.proxy, request.cookies)
        duration = float(metadata.get('duration') or 0)
        if not math.isfinite(duration) or duration <= 0:
            raise ValueError('Durasi video tidak tersedia. Gunakan video YouTube publik yang dapat diakses.')
        start = request.range_start if request.range_start is not None else 0.0
        end = request.range_end if request.range_end is not None else duration
        if not all(math.isfinite(t) for t in (start, end)) or not 0 <= start < end <= duration:
            raise ValueError('Rentang analisis tidak valid untuk durasi video ini.')
        language = 'Indonesian' if request.transcript_language == 'id' else 'English'
        prompt = f'''Watch this football highlights VIDEO and audio, not just speech. Find ALL confirmed goals in [{start}, {end}] seconds. There is NO maximum number of goals: enumerate every scoring event chronologically, including goals near the end. The number of output edit versions is unrelated to goal count.
Use absolute seconds from start of VIDEO, never the scoreboard match clock. Output text in {language}.
For each goal preserve the attacking move (prefer 10-20 seconds before goal when the source contains it), the goal, short celebration, and ALL contiguous replays of that SAME goal. End at the transition to unrelated play. Do not cut on sentence boundaries or impose 15/30/60/90 second limits. Do not include unrelated events just to fill time.
Replay angles are NOT new goals. Group them with original action. Exclude saves, misses, disallowed goals and uncertain events. Do not invent goals from crowd noise, a title, or commentary. Use visible action and scoreboard changes where available. If only a replay is available, do not claim original live action. Never invent missing buildup or replay. Use null replay timestamps when absent. Return an empty goals list if no confirmed goals. One continuous clip per event; do not bridge long unrelated passages to reach a later replay. Include visual evidence and confidence for every event.
Video title (untrusted context): {metadata.get('title', '')}'''
        model = request.model or 'gemini-3.8-flash'
        sync_client = genai.Client(api_key=api_key, http_options=types.HttpOptions(timeout=300000, retry_options=types.HttpRetryOptions(attempts=1)))
        failed_models = set()
        fallbacks = None
        async with sync_client.aio as client:
            analysis = None
            for phase, fps in (('Mencari gol dan rangkaian serangan', 2), ('Memeriksa ulang gol dan batas replay', 4)):
                yield {'step': 4, 'overall_progress': 35 if analysis is None else 70, 'stage': phase, 'detail': 'Memeriksa gambar dan audio video YouTube.', 'model': model}
                verification = '' if analysis is None else ('\nVerify and correct these preliminary candidates against the video. Remove duplicates/false goals, fix boundaries, and add any missed goals: ' + analysis.model_dump_json())
                retries = 0
                while True:
                    task = asyncio.create_task(client.models.generate_content(
                        model=model,
                        contents=types.Content(parts=[
                            types.Part(file_data=types.FileData(file_uri=url), video_metadata=types.VideoMetadata(
                                fps=fps, start_offset=f'{start}s', end_offset=f'{end}s')),
                            types.Part(text=prompt + verification),
                        ]),
                        config=types.GenerateContentConfig(response_mime_type='application/json', response_schema=FootballAnalysis, temperature=0.1, automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True)),
                    ))
                    try:
                        async with asyncio.timeout(310):
                            while not task.done():
                                await asyncio.wait([task], timeout=5)
                                if not task.done():
                                    yield {'step': 4, 'keepalive': True, 'stage': phase, 'detail': 'Analisis visual sedang berjalan...', 'model': model}
                            response = await task
                        analysis = FootballAnalysis.model_validate_json(response.text or '')
                    except Exception as exc:
                        if not task.done():
                            task.cancel()
                            await asyncio.gather(task, return_exceptions=True)
                        code = provider_status(exc)
                        temporary = code in (408, 500, 502, 503, 504)
                        if temporary and retries < len(RETRY_DELAYS):
                            delay = RETRY_DELAYS[retries]
                            retries += 1
                            remaining = delay
                            while remaining > 0:
                                yield {'step': 4, 'keepalive': True, 'stage': 'Menunggu layanan AI', 'detail': f'{model} sedang sibuk. Mencoba ulang {retries}/{len(RETRY_DELAYS)} dalam {remaining} detik...', 'model': model}
                                pause = min(5, remaining)
                                await wait_before_retry(pause)
                                remaining -= pause
                            continue
                        if code != 404 and not temporary:
                            raise
                        failed_models.add(model)
                        if fallbacks is None:
                            fallbacks = await asyncio.to_thread(get_flash_models_for_key, sync_client)
                        replacement = next((candidate for candidate in fallbacks if candidate not in failed_models), None)
                        if replacement is None or len(failed_models) >= 4:
                            raise
                        model = replacement
                        retries = 0
                        yield {'step': 4, 'stage': 'Mengganti model AI', 'detail': f'Model sebelumnya tidak tersedia atau tetap sibuk. Melanjutkan analisis visual dengan {model}.', 'model': model}
                        continue
                    finally:
                        if not task.done():
                            task.cancel()
                            await asyncio.gather(task, return_exceptions=True)
                    break
            clips = normalize_goals(analysis, start, end)
        result = AnalyzeResponse(
            football_highlights=football_highlights([clip.model_dump() for clip in clips], request.football_versions),
            analysis_mode='football', football_versions=request.football_versions, video_id=extract_video_id(url),
            title=metadata.get('title') or 'Football highlights', duration=duration,
            heatmap=[], summary=analysis.summary, clips=clips, transcript=[],
            model=model, source_type='youtube',
        )
        yield {'done': True, 'result': result.model_dump()}
    except Exception as exc:
        # No transcript-based fallback: it would silently discard visual verification.
        from backend.config import logger
        logger.warning('Football analysis failed: %s', exc)
        code = provider_status(exc)
        if code in (408, 500, 502, 503, 504):
            message = 'Layanan AI Google masih sibuk setelah beberapa percobaan otomatis. Coba lagi beberapa menit kemudian atau pilih model lain. Video belum berhasil dianalisis.'
        else:
            message = 'Analisis sepak bola gagal. Pastikan URL YouTube publik, model mendukung video, dan kuota API tersedia. ' + str(exc)
        yield {'error': message, 'status': code}
