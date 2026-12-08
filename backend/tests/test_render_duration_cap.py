import unittest
from types import SimpleNamespace
from unittest.mock import patch
from backend.video_engine import render_clip_to_mp4


class RenderDurationCapTests(unittest.TestCase):
    def render_commands(self, cap, fallback=False):
        responses = [SimpleNamespace(returncode=1, stderr='Encoder unavailable'), SimpleNamespace(returncode=0, stderr='')] if fallback else [SimpleNamespace(returncode=0, stderr='')]
        encoder = ('h264_nvenc', ['-c:v', 'h264_nvenc']) if fallback else ('libx264', ['-c:v', 'libx264'])
        with patch('backend.video_engine.os.path.exists', return_value=True), patch('backend.video_engine.os.path.getsize', return_value=2000), patch('backend.video_engine.is_valid_mp4', return_value=True), patch('backend.video_engine.build_ffmpeg_filtergraph', return_value=('[0:v]null[v]', '[v]')), patch('backend.video_engine.check_has_audio', return_value=True), patch('backend.video_engine.shutil.which', return_value='/mock/ffmpeg'), patch('backend.video_engine.resolve_encoder', return_value=encoder), patch('backend.video_engine.subprocess.run', side_effect=responses) as run:
            render_clip_to_mp4('/tmp/input.mp4', '/tmp/output.mp4', enable_face_tracking=False, clip_duration=250, max_duration=cap)
        return [call.args[0] for call in run.call_args_list]

    def test_maximum_applies_to_hardware_and_cpu_fallback(self):
        commands = self.render_commands(180, fallback=True)
        self.assertEqual(len(commands), 2)
        for command in commands:
            self.assertEqual(command[command.index('-t') + 1], '180.0')

    def test_regular_render_does_not_receive_a_duration_cap(self):
        self.assertNotIn('-t', self.render_commands(None)[0])
