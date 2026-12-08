import unittest
from unittest.mock import AsyncMock, patch
from fastapi import BackgroundTasks
from pydantic import ValidationError

from backend.schemas.analyze import AnalyzeRequest
from backend.schemas.render import RenderBatchRequest, RenderSettingsModel
from backend.services.football_edits import football_edit_plans
from backend.services.render_service import BATCH_REQUESTS, RENDER_BATCHES, process_batch_rendering, process_batch_retry, render_merged_batch_clips
from backend.routers.render import start_batch_render


def goals(count=6):
    return [dict(title=f'Goal {i+1}', start_time=i*200, goal_time=i*200+20,
                 end_time=i*200+140, replay_start=i*200+40, replay_end=i*200+135,
                 replay_included=True) for i in range(count)]


class EditPlanTests(unittest.TestCase):
    def test_every_version_contains_every_goal_within_three_minutes(self):
        source = goals()
        plans = football_edit_plans(source, 2)
        self.assertEqual(len(plans), 2)
        for _, segments in plans:
            for goal in source:
                self.assertTrue(any(segment['start_time'] <= goal['goal_time'] < segment['end_time'] for segment in segments))
                self.assertTrue(any(max(segment['start_time'], goal['replay_start']) < min(segment['end_time'], goal['replay_end']) for segment in segments))
            self.assertLessEqual(sum(segment['end_time'] - segment['start_time'] for segment in segments), 180)
        self.assertNotEqual(plans[0][1], plans[1][1])
        self.assertEqual(source, goals())  # Planning never modifies analysis data.

    def test_ten_goals_all_survive_the_duration_budget(self):
        source = goals(10)
        for _, segments in football_edit_plans(source, 2):
            self.assertLessEqual(sum(s['end_time'] - s['start_time'] for s in segments), 180)
            for clip in source:
                self.assertTrue(any(s['start_time'] <= clip['goal_time'] < s['end_time'] for s in segments))
            for segment in segments:
                self.assertGreater(segment['end_time'], segment['start_time'])

    def test_short_highlight_is_not_padded_to_three_minutes(self):
        source = [dict(start_time=5, goal_time=10, end_time=20)]
        self.assertEqual(football_edit_plans(source, 1)[0][1], source)

    def test_single_version_and_replay_absence(self):
        source = [dict(start_time=0, goal_time=2, end_time=6)]
        self.assertEqual(len(football_edit_plans(source, 1)), 1)
        compact = football_edit_plans(source, 2)[1][1][0]
        self.assertLessEqual(compact['start_time'], 2)
        self.assertGreater(compact['end_time'], 2)

    def test_maximum_two_versions_is_validated(self):
        for schema, args in [(AnalyzeRequest, dict(url='test', football_versions=3)),
                             (RenderSettingsModel, dict(football_versions=3))]:
            with self.assertRaises(ValidationError):
                schema(**args)
        with self.assertRaises(ValueError):
            football_edit_plans(goals(), 3)
        with self.assertRaises(ValueError):
            football_edit_plans([dict(start_time=0, goal_time=10, end_time=5)], 1)


class RenderVersionsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncTearDown(self):
        RENDER_BATCHES.clear()
        BATCH_REQUESTS.clear()

    async def make_batch(self, versions=2, football=True, merged=False):
        request = RenderBatchRequest(video_url='https://youtu.be/abcdefghijk', video_id='abcdefghijk',
            clips=goals(), settings=RenderSettingsModel(football_versions=versions if football else None,
                render_mode='merged' if merged else 'separate'))
        result = await start_batch_render(request, BackgroundTasks())
        return result, request

    async def test_two_output_jobs_not_two_goals_and_retry_is_per_version(self):
        result, request = await self.make_batch()
        self.assertEqual(result['total_clips'], 2)
        self.assertEqual(len(result['clips']), 2)
        self.assertEqual(len(request.clips), 6)
        renderer = AsyncMock()
        with patch('backend.services.render_service.render_merged_batch_clips', renderer), patch('backend.services.render_service.update_batch_summary_and_zip'):
            await process_batch_rendering(result['batch_id'], request)
            self.assertEqual(renderer.await_count, 2)
            for call in renderer.await_args_list:
                for goal in request.clips:
                    self.assertTrue(any(c['start_time'] <= goal['goal_time'] < c['end_time'] for c in call.kwargs['clips']))
            self.assertEqual([call.kwargs['output_index'] for call in renderer.await_args_list], [0, 1])
            renderer.reset_mock()
            await process_batch_retry(result['batch_id'], [1])
            self.assertEqual(renderer.await_count, 1)
            self.assertEqual(renderer.await_args.kwargs['output_index'], 1)

    async def test_cached_goal_analysis_can_be_replanned_without_gemini(self):
        from backend.routers.analyze import plan_football_highlights
        from backend.schemas.analyze import FootballPlanRequest
        clips = [dict(clip, hook_time=clip['goal_time'], virality_score=95, key_quotes=[], transcript='') for clip in goals(10)]
        result = await plan_football_highlights(FootballPlanRequest(clips=clips, versions=1))
        self.assertEqual(len(result['highlights']), 1)
        self.assertLessEqual(result['highlights'][0]['duration'], 180)
        for clip in clips:
            self.assertTrue(any(segment['start_time'] <= clip['goal_time'] < segment['end_time'] for segment in result['highlights'][0]['segments']))

    async def test_regular_separate_and_merged_job_counts_are_unchanged(self):
        separate, _ = await self.make_batch(football=False)
        merged, _ = await self.make_batch(football=False, merged=True)
        self.assertEqual(separate['total_clips'], 6)
        self.assertEqual(merged['total_clips'], 1)

    async def test_each_version_gets_its_own_rendered_file_and_status(self):
        result, request = await self.make_batch()
        request.settings.caption_style = 'none'
        request.settings.title_position = 'none'
        with patch('backend.services.render_service.download_clip_segment', return_value='/tmp/mock-football.mp4'), patch('backend.services.render_service.os.path.exists', return_value=True), patch('backend.services.render_service.is_valid_mp4', return_value=True), patch('backend.services.render_service.subprocess.run'), patch('backend.services.render_service.render_clip_to_mp4') as render, patch('backend.services.render_service.os.unlink'):
            for idx, (_, segments) in enumerate(football_edit_plans(request.clips, 2)):
                await render_merged_batch_clips(result['batch_id'], segments, request.settings, request.video_url, output_index=idx)
        outputs = RENDER_BATCHES[result['batch_id']]['clips']
        self.assertEqual([c['status'] for c in outputs], ['completed', 'completed'])
        self.assertNotEqual(outputs[0]['download_url'], outputs[1]['download_url'])
        self.assertGreater(render.call_args_list[0].kwargs['clip_duration'], 90)
        self.assertGreater(render.call_args_list[1].kwargs['clip_duration'], 90)
        for call in render.call_args_list:
            self.assertLessEqual(call.kwargs['clip_duration'], 180)
            self.assertEqual(call.kwargs['max_duration'], 180)
        self.assertNotEqual(render.call_args_list[0].kwargs['video_path'], render.call_args_list[1].kwargs['video_path'])

    async def test_football_keeps_subtitles_but_never_burns_output_name(self):
        result, request = await self.make_batch()
        request.settings.title_position = 'auto'
        request.settings.title_text = 'A1'
        with patch('backend.services.render_service.download_clip_segment', return_value='/tmp/mock-football.mp4'), patch('backend.services.render_service.os.path.exists', return_value=True), patch('backend.services.render_service.is_valid_mp4', return_value=True), patch('backend.services.render_service.subprocess.run'), patch('backend.services.render_service.render_clip_to_mp4') as render, patch('backend.services.render_service.os.unlink'), patch('backend.services.render_service.transcribe_clip_words', return_value=[{'start': 0, 'end': 1, 'word': 'Gol'}]), patch('backend.services.render_service.generate_ass_file') as captions, patch('backend.services.render_service.render_title_overlay_png') as title_image:
            await render_merged_batch_clips(result['batch_id'], request.clips, request.settings, request.video_url)
        self.assertIsNone(render.call_args.kwargs['title_text'])
        self.assertEqual(render.call_args.kwargs['title_position'], 'none')
        self.assertIsNotNone(render.call_args.kwargs['ass_subtitles_path'])
        self.assertIsNone(captions.call_args.kwargs['title_text'])
        self.assertTrue(captions.call_args.kwargs['words'])
        title_image.assert_not_called()
        self.assertEqual(request.settings.title_position, 'auto')
        self.assertIn('Highlight 1', RENDER_BATCHES[result['batch_id']]['clips'][0]['title'])
