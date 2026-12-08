import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import cv2
import numpy as np

from backend.services.chatgpt_auth import ChatGPTError
from backend.services.chatgpt_football import (
    downloaded_range, ffmpeg_frame, frame_content, frame_times, probe_video,
)


class FrameSamplingTests(unittest.TestCase):
    def test_stream_duration_wins_over_longer_audio_container(self):
        response = SimpleNamespace(stdout=json.dumps({'streams': [{'duration': '536.52'}], 'format': {'duration': '537.0'}}))
        with patch('backend.services.chatgpt_football.subprocess.run', return_value=response):
            self.assertEqual(probe_video('/tmp/fixture.mp4'), 536.52)
        self.assertEqual(downloaded_range(537, 536.52, 0), 536.52)
        self.assertEqual(downloaded_range(537, 536.52, 0, 537), 536.52)
        self.assertEqual(downloaded_range(537, 536.52, 10, 100), 100)

    def test_truncated_download_and_range_past_eof_fail_before_ai(self):
        with self.assertRaisesRegex(ChatGPTError, 'terpotong'):
            downloaded_range(537, 400, 0)
        with self.assertRaisesRegex(ChatGPTError, 'di luar durasi'):
            downloaded_range(537, 536.52, 536.8)
        # Rounding a timestamp must never produce a sample at the exclusive end.
        self.assertTrue(all(value < 1.0004 for value in frame_times(1.0003, 1.0004)))

    def test_millisecond_seek_at_536_5_retries_last_valid_frame_index(self):
        capture = Mock()
        capture.isOpened.return_value = True
        values = {cv2.CAP_PROP_FPS: 25.0, cv2.CAP_PROP_FRAME_COUNT: 13413,
                  cv2.CAP_PROP_POS_MSEC: 536480.0}
        capture.get.side_effect = lambda prop: values[prop]
        capture.read.side_effect = [(False, None), (True, np.zeros((48, 64, 3), dtype=np.uint8))]
        with patch('backend.services.chatgpt_football.cv2.VideoCapture', return_value=capture), patch(
            'backend.services.chatgpt_football.ffmpeg_frame') as fallback:
            content = frame_content('/tmp/fixture.mp4', [536.5])
        capture.set.assert_any_call(cv2.CAP_PROP_POS_FRAMES, 13412)
        self.assertIn('536.480', content[0]['text'])
        self.assertEqual(content[1]['type'], 'input_image')
        fallback.assert_not_called()
        capture.release.assert_called_once()

    def test_ffmpeg_recovers_unreadable_opencv_frame_with_actual_timestamp(self):
        capture = Mock()
        capture.isOpened.return_value = False
        with patch('backend.services.chatgpt_football.cv2.VideoCapture', return_value=capture), patch(
            'backend.services.chatgpt_football.ffmpeg_frame', return_value=(b'jpeg', 42.04)) as fallback:
            content = frame_content('/tmp/fixture.mp4', [42.02])
        self.assertIn('42.040', content[0]['text'])
        fallback.assert_called_once_with('/tmp/fixture.mp4', 42.02)

    def test_unrecoverable_frame_remains_an_error_not_a_missing_goal(self):
        capture = Mock()
        capture.isOpened.return_value = False
        with patch('backend.services.chatgpt_football.cv2.VideoCapture', return_value=capture), patch(
            'backend.services.chatgpt_football.ffmpeg_frame', side_effect=ChatGPTError('Video rusak')):
            with self.assertRaisesRegex(ChatGPTError, 'rusak'):
                frame_content('/tmp/fixture.mp4', [42])
        capture.release.assert_called_once()

    def test_repeated_tail_frame_is_not_mislabeled_as_new_footage(self):
        capture = Mock()
        capture.isOpened.return_value = False
        with patch('backend.services.chatgpt_football.cv2.VideoCapture', return_value=capture), patch(
            'backend.services.chatgpt_football.ffmpeg_frame', return_value=(b'jpeg', 536.48)):
            content = frame_content('/tmp/fixture.mp4', [536.48, 536.5])
        self.assertEqual(len(content), 2)


@unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'FFmpeg required for real decoder regression')
class RealDecoderTests(unittest.TestCase):
    def test_short_fractional_video_tail_and_independent_decoder(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'fractional-tail.mp4'
            subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
                            '-i', 'testsrc2=size=96x54:rate=25:duration=1.64',
                            '-c:v', 'mpeg4', '-y', str(path)], check=True, capture_output=True, timeout=20)
            duration = probe_video(path)
            self.assertAlmostEqual(duration, 1.64, places=2)
            content = frame_content(path, frame_times(0, duration, fps=4))
            self.assertGreater(len(content), 2)
            self.assertLessEqual(float(content[-2]['text'].split(': ')[1].split()[0]), duration)
            # Force OpenCV failure to exercise FFmpeg against a real MP4.
            capture = Mock()
            capture.isOpened.return_value = False
            with patch('backend.services.chatgpt_football.cv2.VideoCapture', return_value=capture):
                recovered = frame_content(path, [0.52])
            self.assertIn('0.520', recovered[0]['text'])
            jpeg, timestamp = ffmpeg_frame(path, 1.56)
            self.assertTrue(jpeg.startswith(b'\xff\xd8'))
            self.assertAlmostEqual(timestamp, 1.56, places=2)
