import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from backend import video_engine


class DownloadClipSegmentCacheTests(unittest.TestCase):
    def test_is_valid_mp4_rejects_appledouble_and_tiny_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            appledouble = Path(tmp) / "._sub_cache_ZoS_H4OKGTA_18768_19012.mp4"
            appledouble.write_bytes(b"\x00\x05\x16\x07" * 1024)
            self.assertFalse(video_engine.is_valid_mp4(appledouble))

            tiny = Path(tmp) / "tiny.mp4"
            tiny.write_bytes(b"0" * 512)
            self.assertFalse(video_engine.is_valid_mp4(tiny))

    def test_ignores_appledouble_sub_cache_and_audio_only_files_for_slicing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            uploads = root / "uploads"
            temp_dir = root / "temp"
            exports = root / "exports"
            for d in (uploads, temp_dir, exports):
                d.mkdir(parents=True, exist_ok=True)

            # Simulate Lexar exFAT AppleDouble metadata + another clip's 24s sub_cache + audio-only cache
            appledouble = temp_dir / "._sub_cache_ZoS_H4OKGTA_18768_19012.mp4"
            appledouble.write_bytes(b"\x00" * 4096)
            other_sub_cache = temp_dir / "sub_cache_ZoS_H4OKGTA_18768_19012.mp4"
            other_sub_cache.write_bytes(b"1" * 50000)
            audio_only = temp_dir / "yt_audio_ZoS_H4OKGTA.m4a"
            audio_only.write_bytes(b"2" * 50000)

            fake_ffmpeg_calls = []

            def fake_subproc(cmd, *args, **kwargs):
                fake_ffmpeg_calls.append(cmd)
                # Write a fake output only when yt-dlp runs (method 1)
                if cmd and "yt_dlp" in " ".join(cmd):
                    out_idx = cmd.index("-o") + 1
                    Path(cmd[out_idx]).write_bytes(b"3" * 50000)
                    return SimpleNamespace(returncode=0, stdout="", stderr="")
                return SimpleNamespace(returncode=1, stdout="", stderr="should not slice")

            def fake_valid_mp4(path):
                p = Path(path)
                return not p.name.startswith("._") and p.exists() and p.stat().st_size >= 10000

            with (
                patch.object(video_engine, "UPLOADS_DIR", uploads),
                patch.object(video_engine, "TEMP_DIR", temp_dir),
                patch.object(video_engine, "EXPORTS_DIR", exports),
                patch.object(video_engine, "is_valid_mp4", side_effect=fake_valid_mp4),
                patch.object(video_engine, "get_effective_cookies_path", return_value=None),
                patch.object(video_engine, "get_yt_dlp_base_cmd", return_value=["python3", "-m", "yt_dlp"]),
                patch.object(video_engine.subprocess, "run", side_effect=fake_subproc),
            ):
                # Different timestamp range [100.0 -> 130.0] MUST NOT match AppleDouble, 1876.8 sub_cache, or yt_audio
                out = video_engine.download_clip_segment(
                    "https://youtu.be/ZoS_H4OKGTA",
                    100.0,
                    130.0,
                    "batch_clip_0_raw.mp4",
                )
                self.assertEqual(Path(out).name, "batch_clip_0_raw.mp4")
                self.assertTrue(any("yt_dlp" in " ".join(c) for c in fake_ffmpeg_calls))
                self.assertFalse(any("._sub_cache_" in " ".join(c) for c in fake_ffmpeg_calls))

    def test_reuses_exact_sub_cache_segment_directly_without_slicing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            uploads = root / "uploads"
            temp_dir = root / "temp"
            exports = root / "exports"
            for d in (uploads, temp_dir, exports):
                d.mkdir(parents=True, exist_ok=True)

            # Poison with AppleDouble file alongside valid exact sub_cache for [1876.8 -> 1901.2]
            (temp_dir / "._sub_cache_ZoS_H4OKGTA_18768_19012.mp4").write_bytes(b"\x00" * 4096)
            exact_cache = temp_dir / "sub_cache_ZoS_H4OKGTA_18768_19012.mp4"
            exact_cache.write_bytes(b"VALID_MP4_DATA" * 2000)

            def fake_valid_mp4(path):
                p = Path(path)
                return not p.name.startswith("._") and p.exists() and p.stat().st_size >= 10000

            with (
                patch.object(video_engine, "UPLOADS_DIR", uploads),
                patch.object(video_engine, "TEMP_DIR", temp_dir),
                patch.object(video_engine, "EXPORTS_DIR", exports),
                patch.object(video_engine, "is_valid_mp4", side_effect=fake_valid_mp4),
                patch.object(video_engine, "get_effective_cookies_path", return_value=None),
                patch.object(video_engine.subprocess, "run") as run_mock,
            ):
                out = video_engine.download_clip_segment(
                    "https://youtu.be/ZoS_H4OKGTA",
                    1876.8,
                    1901.2,
                    "batch_clip_0_raw.mp4",
                )
                self.assertEqual(Path(out).name, "batch_clip_0_raw.mp4")
                self.assertEqual(Path(out).read_bytes(), exact_cache.read_bytes())
                run_mock.assert_not_called()

    def test_slices_valid_local_upload_while_skipping_appledouble(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            uploads = root / "uploads"
            temp_dir = root / "temp"
            exports = root / "exports"
            for d in (uploads, temp_dir, exports):
                d.mkdir(parents=True, exist_ok=True)

            (uploads / "._upload_abc123.mp4").write_bytes(b"\x00" * 4096)
            real_upload = uploads / "upload_abc123.mp4"
            real_upload.write_bytes(b"REAL_VIDEO" * 3000)

            sliced_inputs = []

            def fake_subproc(cmd, *args, **kwargs):
                if cmd and cmd[0] == "ffmpeg":
                    in_idx = cmd.index("-i") + 1
                    sliced_inputs.append(Path(cmd[in_idx]).name)
                    Path(cmd[-1]).write_bytes(b"SLICED" * 3000)
                    return SimpleNamespace(returncode=0, stdout="", stderr="")
                return SimpleNamespace(returncode=0, stdout="1080", stderr="")

            def fake_valid_mp4(path):
                p = Path(path)
                return not p.name.startswith("._") and p.exists() and p.stat().st_size >= 10000

            with (
                patch.object(video_engine, "UPLOADS_DIR", uploads),
                patch.object(video_engine, "TEMP_DIR", temp_dir),
                patch.object(video_engine, "EXPORTS_DIR", exports),
                patch.object(video_engine, "is_valid_mp4", side_effect=fake_valid_mp4),
                patch.object(video_engine, "get_effective_cookies_path", return_value=None),
                patch.object(video_engine.subprocess, "run", side_effect=fake_subproc),
            ):
                out = video_engine.download_clip_segment(
                    "upload_abc123.mp4",
                    10.0,
                    30.0,
                    "batch_clip_0_raw.mp4",
                )
                self.assertEqual(Path(out).name, "batch_clip_0_raw.mp4")
                self.assertEqual(sliced_inputs, ["upload_abc123.mp4"])

    def test_yt_dlp_base_cmd_passes_bundled_ffmpeg_location(self):
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir(parents=True, exist_ok=True)
            ffmpeg_name = "ffmpeg.exe" if os.name == "nt" else "ffmpeg"
            (bin_dir / ffmpeg_name).write_bytes(b"fake")

            with patch.dict(os.environ, {"FFMPEG_BIN_DIR": str(bin_dir)}):
                cmd = video_engine.get_yt_dlp_base_cmd(include_cookies=False)

            self.assertIn("--ffmpeg-location", cmd)
            idx = cmd.index("--ffmpeg-location")
            self.assertEqual(Path(cmd[idx + 1]), bin_dir.resolve())


if __name__ == "__main__":
    unittest.main()
