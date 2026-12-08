import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from backend.schemas.analyze import AnalyzeRequest
from backend.services.football_service import (
    FootballAnalysis, GoalEvent, football_events, normalize_goals, youtube_url,
)


def goal(**changes):
    return GoalEvent(**(dict(title='Goal', start_time=10, goal_time=25,
        end_time=60, replay_start=40, replay_end=58, evidence='Ball crosses line',
        confidence=90, caption='Goal highlight') | changes))


class FootballTests(unittest.TestCase):
    def test_regular_is_default(self):
        self.assertEqual(AnalyzeRequest(url='https://youtu.be/abcdefghijk').analysis_mode, 'regular')
        self.assertEqual(AnalyzeRequest(url='https://youtu.be/abcdefghijk').model, 'gemini-3.8-flash')

    def test_only_youtube_hosts_are_accepted(self):
        self.assertEqual(youtube_url('https://youtu.be/abcdefghijk?t=10'),
                         'https://www.youtube.com/watch?v=abcdefghijk')
        for value in ('https://example.com/?v=abcdefghijk', 'https://youtube.com.evil.test/?v=abcdefghijk', 'upload_test.mp4'):
            with self.assertRaises(ValueError):
                youtube_url(value)

    def test_buildup_replay_and_long_events_are_preserved(self):
        clips = normalize_goals(FootballAnalysis(summary='', goals=[goal(end_time=130, replay_end=125)]), 0, 150)
        self.assertEqual((clips[0].start_time, clips[0].end_time), (10, 130))
        self.assertEqual(clips[0].goal_time, 25)
        self.assertTrue(clips[0].replay_included)
        self.assertEqual(clips[0].transcript, '')

    def test_bad_uncertain_and_duplicate_detections_are_removed(self):
        events = [goal(), goal(goal_time=25.5, start_time=20), goal(goal_time=80, start_time=70, end_time=95, confidence=40), goal(start_time=float('nan'))]
        self.assertEqual(len(normalize_goals(FootballAnalysis(summary='', goals=events), 0, 100)), 1)

    def test_range_clamping_and_absent_replay(self):
        clips = normalize_goals(FootballAnalysis(summary='', goals=[goal()]), 20, 45)
        self.assertEqual((clips[0].start_time, clips[0].end_time), (20, 45))
        self.assertFalse(clips[0].replay_included)
        self.assertEqual(normalize_goals(FootballAnalysis(summary='', goals=[goal()]), 30, 100), [])

    def test_overlapping_distinct_goals_are_not_limited_to_two(self):
        events = [goal(start_time=i * 30, goal_time=i * 30 + 10,
                       end_time=i * 30 + 50, replay_start=None, replay_end=None,
                       goal_id=f'score-{i + 1}') for i in range(6)]
        clips = normalize_goals(FootballAnalysis(summary='', goals=events), 0, 300)
        self.assertEqual(len(clips), 6)
        for previous, current in zip(clips, clips[1:]):
            self.assertLess(previous.goal_time, previous.end_time)
            self.assertLessEqual(previous.end_time, current.start_time)

    def test_replay_identity_is_deduplicated_at_a_later_timestamp(self):
        events = [goal(goal_id='1-0'), goal(start_time=65, goal_time=80, end_time=100, goal_id='1-0')]
        self.assertEqual(len(normalize_goals(FootballAnalysis(summary='', goals=events), 0, 150)), 1)


class FootballStreamTests(unittest.IsolatedAsyncioTestCase):
    async def test_two_visual_passes_without_transcript_dependency(self):
        analysis = FootballAnalysis(summary='Goal highlight', goals=[goal()])
        generate = AsyncMock(return_value=SimpleNamespace(text=analysis.model_dump_json()))
        client = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
        context = AsyncMock()
        context.__aenter__.return_value = client
        with patch('backend.services.football_service.fetch_video_metadata', return_value={'title': 'Match', 'duration': 180}), patch('backend.services.football_service.genai.Client', return_value=SimpleNamespace(aio=context)):
            events = [event async for event in football_events(AnalyzeRequest(url='https://youtu.be/abcdefghijk'), 'test-key')]
        self.assertEqual(generate.await_count, 2)
        self.assertEqual(generate.call_args_list[0].kwargs['contents'].parts[0].video_metadata.fps, 2)
        self.assertEqual(generate.call_args_list[1].kwargs['contents'].parts[0].video_metadata.fps, 4)
        result = events[-1]['result']
        self.assertEqual(result['analysis_mode'], 'football')
        self.assertEqual(len(result['clips']), 1)
        self.assertEqual(result['transcript'], [])

    async def test_no_goals_is_valid_and_never_synthesizes_clips(self):
        generate = AsyncMock(return_value=SimpleNamespace(text='{"summary":"No goals", "goals":[]}'))
        context = AsyncMock()
        context.__aenter__.return_value = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
        with patch('backend.services.football_service.fetch_video_metadata', return_value={'duration': 100}), patch('backend.services.football_service.genai.Client', return_value=SimpleNamespace(aio=context)):
            events = [event async for event in football_events(AnalyzeRequest(url='https://youtu.be/abcdefghijk'), 'test-key')]
        self.assertEqual(events[-1]['result']['clips'], [])

    async def run_retry_scenario(self, responses, fallbacks=None):
        generate = AsyncMock(side_effect=responses)
        context = AsyncMock()
        context.__aenter__.return_value = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
        with patch('backend.services.football_service.fetch_video_metadata', return_value={'duration': 180}), patch('backend.services.football_service.genai.Client', return_value=SimpleNamespace(aio=context)), patch('backend.services.football_service.get_flash_models_for_key', return_value=fallbacks or ['gemini-3.8-flash']), patch('backend.services.football_service.wait_before_retry', new_callable=AsyncMock) as wait:
            events = [event async for event in football_events(AnalyzeRequest(url='https://youtu.be/abcdefghijk'), 'test-key')]
        return events, generate, wait

    async def test_503_retries_then_succeeds(self):
        success = SimpleNamespace(text=FootballAnalysis(summary='', goals=[goal()]).model_dump_json())
        events, generate, wait = await self.run_retry_scenario([RuntimeError('503 UNAVAILABLE'), success, success])
        self.assertTrue(events[-1]['done'])
        self.assertEqual(generate.await_count, 3)
        self.assertEqual(wait.await_count, 1)
        self.assertTrue(any(event.get('stage') == 'Menunggu layanan AI' for event in events))

    async def test_retry_during_verification_preserves_discovery(self):
        success = SimpleNamespace(text=FootballAnalysis(summary='', goals=[goal()]).model_dump_json())
        events, generate, _ = await self.run_retry_scenario([success, RuntimeError('503 UNAVAILABLE'), success])
        self.assertTrue(events[-1]['done'])
        self.assertEqual([call.kwargs['contents'].parts[0].video_metadata.fps for call in generate.await_args_list], [2, 4, 4])

    async def test_busy_model_switches_after_bounded_retries(self):
        success = SimpleNamespace(text=FootballAnalysis(summary='', goals=[goal()]).model_dump_json())
        events, generate, _ = await self.run_retry_scenario([RuntimeError('503 UNAVAILABLE')] * 4 + [success, success], ['gemini-3.8-flash', 'gemini-3.5-flash-lite'])
        self.assertEqual(events[-1]['result']['model'], 'gemini-3.5-flash-lite')
        self.assertEqual(generate.await_count, 6)

    async def test_persistent_503_reports_service_failure_not_bad_input(self):
        events, generate, _ = await self.run_retry_scenario([RuntimeError('503 UNAVAILABLE')] * 4)
        self.assertEqual(events[-1]['status'], 503)
        self.assertIn('masih sibuk', events[-1]['error'])
        self.assertEqual(generate.await_count, 4)
        self.assertFalse(any(event.get('done') for event in events))

    async def test_authentication_errors_are_not_retried(self):
        events, generate, wait = await self.run_retry_scenario([RuntimeError('401 UNAUTHORIZED')])
        self.assertEqual(events[-1]['status'], 401)
        self.assertEqual(generate.await_count, 1)
        wait.assert_not_awaited()

    async def test_retired_model_404_switches_and_completes_both_visual_passes(self):
        analysis = FootballAnalysis(summary='Goal highlight', goals=[goal()])
        success = SimpleNamespace(text=analysis.model_dump_json())
        generate = AsyncMock(side_effect=[RuntimeError('404 NOT_FOUND: model retired'), success, success])
        context = AsyncMock()
        context.__aenter__.return_value = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
        with patch('backend.services.football_service.fetch_video_metadata', return_value={'duration': 180}), patch('backend.services.football_service.genai.Client', return_value=SimpleNamespace(aio=context)), patch('backend.services.football_service.get_flash_models_for_key', return_value=['gemini-3.8-flash']):
            request = AnalyzeRequest(url='https://youtu.be/abcdefghijk', model='gemini-2.5-flash')
            events = [event async for event in football_events(request, 'test-key')]
        self.assertEqual(events[-1]['result']['model'], 'gemini-3.8-flash')
        self.assertEqual([call.kwargs['model'] for call in generate.await_args_list], ['gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.8-flash'])
        self.assertTrue(any(event.get('stage') == 'Mengganti model AI' for event in events))
        self.assertTrue(generate.await_args.kwargs['config'].automatic_function_calling.disable)

    async def test_video_failure_does_not_fall_back_to_text(self):
        generate = AsyncMock(side_effect=RuntimeError('Video unavailable'))
        context = AsyncMock()
        context.__aenter__.return_value = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
        with patch('backend.services.football_service.fetch_video_metadata', return_value={'duration': 100}), patch('backend.services.football_service.genai.Client', return_value=SimpleNamespace(aio=context)):
            events = [event async for event in football_events(AnalyzeRequest(url='https://youtu.be/abcdefghijk'), 'test-key')]
        self.assertIn('error', events[-1])
        self.assertFalse(any(event.get('done') for event in events))


if __name__ == '__main__':
    unittest.main()
