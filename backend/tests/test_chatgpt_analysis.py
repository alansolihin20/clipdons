import json
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from starlette.requests import Request

from backend.schemas.analyze import AnalyzeRequest, VideoAnalysis
from backend.services.chatgpt_auth import ChatGPTError
from backend.services.chatgpt_client import analyze_content, model_catalog
from backend.services.chatgpt_football import chatgpt_football_events, frame_times, scan_windows
from backend.services.football_service import FootballAnalysis, GoalEvent


def completion(text):
    return {'type': 'response.completed', 'response': {'status': 'completed', 'output': [
        {'type': 'message', 'content': [{'type': 'output_text', 'text': text}]}]}}


class ResponsesTests(unittest.IsolatedAsyncioTestCase):
    async def run_inference(self, events):
        captured = []
        def handler(request):
            captured.append(request)
            return httpx.Response(200, text=''.join('data: ' + json.dumps(event) + '\n\n' for event in events),
                                  headers={'Content-Type': 'text/event-stream'})
        original = httpx.AsyncClient
        with patch('backend.services.chatgpt_client.chatgpt_auth.access_token', return_value='oauth-private'), patch(
            'backend.services.chatgpt_client.httpx.AsyncClient', side_effect=lambda **kw: original(transport=httpx.MockTransport(handler), **kw)):
            value = await analyze_content('account', 'eligible-model', [{'type': 'input_text', 'text': 'Transcript'}], VideoAnalysis)
        return value, captured

    async def test_public_responses_contract_and_completed_required(self):
        analysis = {'summary': 'Summary', 'clips': []}
        value, calls = await self.run_inference([completion(json.dumps(analysis))])
        self.assertEqual(value.summary, 'Summary')
        self.assertEqual(str(calls[0].url), 'https://api.openai.com/v1/responses')
        body = json.loads(calls[0].content)
        self.assertFalse(body['store'])
        self.assertTrue(body['stream'])
        self.assertIsInstance(body['input'], list)
        for field in ('temperature', 'max_output_tokens', 'previous_response_id', 'metadata'):
            self.assertNotIn(field, body)
        self.assertNotIn('oauth-private', calls[0].url.query.decode())
        with self.assertRaisesRegex(ChatGPTError, 'terputus'):
            await self.run_inference([{'type': 'response.output_text.delta', 'delta': json.dumps(analysis)}])

    async def test_limits_after_stream_start_and_invalid_json_fail_clearly(self):
        with self.assertRaisesRegex(ChatGPTError, 'settings/usage') as error:
            await self.run_inference([{'type': 'response.failed', 'response': {'error': {'code': 'subscription_sharing_usage_limit_exceeded'}}}])
        self.assertEqual(error.exception.status, 429)
        with self.assertRaisesRegex(ChatGPTError, 'bukan JSON'):
            await self.run_inference([completion('{broken')])
        with self.assertRaisesRegex(ChatGPTError, 'terhenti'):
            await self.run_inference([{'type': 'response.incomplete'}])

    async def test_text_events_are_preserved_when_final_output_is_empty(self):
        text = json.dumps({'summary': 'Streamed summary', 'clips': []})
        final = {'type': 'response.completed', 'response': {'status': 'completed', 'output': []}}
        for events in (
            [{'type': 'response.output_text.delta', 'output_index': 1, 'content_index': 0, 'delta': text[:20]},
             {'type': 'response.output_text.delta', 'output_index': 1, 'content_index': 0, 'delta': text[20:]}, final],
            [{'type': 'response.output_text.done', 'text': text}, final],
            [{'type': 'response.output_item.done', 'output_index': 1, 'item': completion(text)['response']['output'][0]}, final],
        ):
            with self.subTest(events=events):
                value, _ = await self.run_inference(events)
                self.assertEqual(value.summary, 'Streamed summary')

    async def test_text_is_not_duplicated_and_complete_markdown_json_is_accepted(self):
        text = json.dumps({'summary': 'Once', 'clips': []})
        events = [{'type': 'response.output_text.delta', 'delta': text},
                  {'type': 'response.output_text.done', 'text': text}, completion(text)]
        value, _ = await self.run_inference(events)
        self.assertEqual(value.summary, 'Once')
        value, _ = await self.run_inference([completion('```json\n' + text + '\n```')])
        self.assertEqual(value.summary, 'Once')

    async def test_empty_refused_and_schema_errors_are_distinguished_without_source_leaks(self):
        with self.assertRaisesRegex(ChatGPTError, 'tanpa teks'):
            await self.run_inference([completion('')])
        refusal = {'type': 'response.completed', 'response': {'status': 'completed', 'output': [
            {'type': 'message', 'content': [{'type': 'refusal', 'refusal': 'private explanation'}]}]}}
        with self.assertRaisesRegex(ChatGPTError, 'menolak'):
            await self.run_inference([refusal])
        with self.assertLogs('cheat-clip-pro', level='WARNING') as logs:
            with self.assertRaisesRegex(ChatGPTError, 'kolom: clips'):
                await self.run_inference([completion(json.dumps({'summary': 'private source text'}))])
        self.assertNotIn('private source text', str(logs.output))
        self.assertNotIn('oauth-private', str(logs.output))

    async def test_catalog_uses_visible_models_in_server_order(self):
        original = httpx.AsyncClient
        handler = lambda _: httpx.Response(200, json={'models': [
            {'slug': 'b', 'display_name': 'Model B', 'visibility': 'list'},
            {'slug': 'hidden', 'visibility': 'hide'}, {'slug': 'a', 'display_name': 'Model A', 'visibility': 'list'}]})
        with patch('backend.services.chatgpt_client.chatgpt_auth.access_token', return_value='private'), patch(
            'backend.services.chatgpt_client.httpx.AsyncClient', side_effect=lambda **kw: original(transport=httpx.MockTransport(handler), **kw)):
            self.assertEqual(await model_catalog('account'), [{'slug': 'b', 'display_name': 'Model B'}, {'slug': 'a', 'display_name': 'Model A'}])


class FootballTests(unittest.IsolatedAsyncioTestCase):
    def test_window_coverage_and_dense_verification_timestamps(self):
        windows = list(scan_windows(5, 605))
        self.assertEqual(windows[0][0], 5)
        self.assertEqual(windows[-1][1], 605)
        for previous, current in zip(windows, windows[1:]):
            self.assertLess(current[0], previous[1])
        times = frame_times(0, 20, fps=1, goal_time=10)
        self.assertIn(9.75, times)
        self.assertTrue(all(0 <= value < 20 for value in times))

    async def test_all_goals_combined_capped_and_images_are_sent(self):
        def goal(index):
            return GoalEvent(title=f'Goal {index}', goal_id=f'score-{index}', start_time=index*40,
                             goal_time=index*40+15, end_time=index*40+38, confidence=95,
                             replay_start=index*40+22, replay_end=index*40+35,
                             evidence='Ball crosses line and scoreboard changes', caption='Goal')
        goals = [goal(index) for index in range(10)]
        discovery = FootballAnalysis(summary='', goals=goals)
        outputs = [discovery for _ in scan_windows(0, 400)] + [FootballAnalysis(summary='', goals=[event]) for event in goals]
        infer = AsyncMock(side_effect=outputs)
        frames = [{'type': 'input_image', 'image_url': 'data:image/jpeg;base64,mock'}]
        request = AnalyzeRequest(url='https://youtu.be/abcdefghijk', provider='chatgpt', model='eligible-model',
                                 chatgpt_account_id='account', analysis_mode='football', football_versions=1)
        with patch('backend.services.chatgpt_football.fetch_video_metadata', return_value={'duration': 400, 'title': 'Football'}), patch(
            'backend.services.chatgpt_football.probe_video', return_value=400), patch(
            'backend.services.chatgpt_football.download_full_raw_video'), patch(
            'backend.services.chatgpt_football.transcribe_local_video_file', return_value=[{'text': 'Goal', 'start': 15, 'duration': 2}]), patch(
            'backend.services.chatgpt_football.frame_content', side_effect=lambda *_: list(frames)), patch(
            'backend.services.chatgpt_football.analyze_content', infer):
            events = [event async for event in chatgpt_football_events(request)]
        self.assertNotIn('error', events[-1])
        result = events[-1]['result']
        self.assertEqual(len(result['clips']), 10)
        self.assertEqual(len(result['football_highlights']), 1)
        self.assertLessEqual(result['football_highlights'][0]['duration'], 180)
        self.assertEqual(result['transcript'][0]['text'], 'Goal')
        self.assertTrue(any(part['type'] == 'input_image' for part in infer.call_args.args[2]))
        self.assertEqual(infer.call_args.args[0:2], ('account', 'eligible-model'))

    async def test_visual_provider_error_does_not_synthesize_goals(self):
        request = AnalyzeRequest(url='https://youtu.be/abcdefghijk', provider='chatgpt', model='eligible-model', analysis_mode='football')
        with patch('backend.services.chatgpt_football.fetch_video_metadata', return_value={'duration': 20}), patch(
            'backend.services.chatgpt_football.probe_video', return_value=20), patch(
            'backend.services.chatgpt_football.download_full_raw_video'), patch(
            'backend.services.chatgpt_football.transcribe_local_video_file', return_value=[]), patch(
            'backend.services.chatgpt_football.frame_content', return_value=[]), patch(
            'backend.services.chatgpt_football.analyze_content', side_effect=ChatGPTError('Plan limit', 429)):
            events = [event async for event in chatgpt_football_events(request)]
        self.assertEqual(events[-1], {'error': 'Plan limit', 'status': 429})
        self.assertFalse(any(event.get('done') for event in events))


class RegularRouteTests(unittest.IsolatedAsyncioTestCase):
    async def test_regular_chatgpt_uses_existing_transcript_without_gemini_key(self):
        from backend.routers.analyze import analyze_video
        request = AnalyzeRequest(url='https://youtu.be/abcdefghijk', provider='chatgpt', model='eligible-model', chatgpt_account_id='account',
                                 subtitles='1\n00:00:01,000 --> 00:00:09,000\nThis is an interesting conversation with useful ideas.\n', subtitles_filename='test.srt')
        incoming = Request({'type': 'http', 'method': 'POST', 'scheme': 'http', 'path': '/api/analyze',
                            'headers': [(b'host', b'localhost:8000')], 'client': ('127.0.0.1', 1234)})
        analysis = VideoAnalysis(summary='Summary', clips=[])
        with patch('backend.services.chatgpt_client.model_catalog', new=AsyncMock(return_value=[{'slug': 'eligible-model'}])), patch(
            'backend.services.chatgpt_client.analyze_content', new=AsyncMock(return_value=analysis)) as infer, patch(
            'backend.routers.analyze.fetch_video_metadata', return_value={'title': 'Test', 'duration': 30, 'channel': 'Channel', 'heatmap': []}), patch(
            'backend.routers.analyze.genai.Client') as gemini:
            response = await analyze_video(request, incoming)
            raw = ''.join([chunk async for chunk in response.body_iterator])
        events = [json.loads(line[6:]) for line in raw.splitlines() if line.startswith('data: ')]
        self.assertTrue(events[-1].get('done'), events[-1])
        self.assertEqual(events[-1]['result']['clips'], [])
        self.assertEqual(events[-1]['result']['model'], 'eligible-model')
        infer.assert_awaited_once()
        gemini.assert_not_called()
