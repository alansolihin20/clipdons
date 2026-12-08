import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from backend.routers.render import generate_clip_subtitles_preview
from backend.schemas.render import ClipSubtitlesRequest
from backend.video_engine import (
    build_ffmpeg_filtergraph,
    build_subtitle_cues,
    resolve_watermark_image_path,
    transcribe_clip_words,
)


class SubtitlePreviewAndPriorityTests(unittest.TestCase):
    def test_custom_subtitles_take_highest_priority(self):
        custom = [
            {"start": 0.5, "end": 1.7, "text": "Immersive banget dong."},
            {"start": 2.0, "end": 3.4, "text": "Main Red Dead 2"},
        ]
        fallback = [{"start": 0.0, "end": 4.0, "text": "reddedua emersif salah"}]
        with patch("backend.video_engine.get_whisper_model") as mock_whisper:
            words = transcribe_clip_words(
                "/tmp/nonexistent.mp4",
                fallback_transcript=fallback,
                clip_start_time=0.0,
                clip_end_time=4.0,
                custom_subtitles=custom,
                language_hint="id",
            )
        mock_whisper.assert_not_called()
        self.assertEqual([w["word"] for w in words], ["Immersive", "banget", "dong.", "Main", "Red", "Dead", "2"])
        self.assertAlmostEqual(words[0]["start"], 0.5, places=2)
        self.assertAlmostEqual(words[2]["end"], 1.7, places=2)

    def test_whisper_prioritized_over_fallback_youtube_transcript(self):
        mock_model = MagicMock()
        mock_model.transcribe.return_value = {
            "segments": [
                {
                    "words": [
                        {"word": " Red", "start": 1.0, "end": 1.3},
                        {"word": " Dead", "start": 1.3, "end": 1.6},
                        {"word": " 2", "start": 1.6, "end": 1.9},
                    ]
                }
            ]
        }
        fallback = [{"start": 10.0, "end": 14.0, "text": "reddedua salah banget"}]
        with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp_vid:
            with patch("backend.video_engine.get_whisper_model", return_value=mock_model):
                words = transcribe_clip_words(
                    tmp_vid.name,
                    fallback_transcript=fallback,
                    clip_start_time=10.0,
                    clip_end_time=15.0,
                    language_hint="id",
                )
        self.assertEqual([w["word"] for w in words], ["Red", "Dead", "2"])
        self.assertEqual(mock_model.transcribe.call_args.kwargs["language"], "id")

    def test_fallback_transcript_used_only_when_whisper_unavailable(self):
        fallback = [{"start": 10.0, "end": 12.0, "text": "Halo semua"}]
        with patch("backend.video_engine.get_whisper_model", return_value=None):
            words = transcribe_clip_words(
                "/tmp/missing.mp4",
                fallback_transcript=fallback,
                clip_start_time=10.0,
                clip_end_time=15.0,
            )
        self.assertEqual([w["word"] for w in words], ["Halo", "semua"])
        self.assertGreaterEqual(words[0]["start"], 0.0)

    def test_build_subtitle_cues_non_overlapping(self):
        words = [
            {"word": "Ini", "start": 0.2, "end": 0.4},
            {"word": "sangat", "start": 0.4, "end": 0.7},
            {"word": "bagus.", "start": 0.7, "end": 1.0},
            {"word": "Lanjut", "start": 1.02, "end": 1.3},
            {"word": "lagi", "start": 1.3, "end": 1.6},
        ]
        cues = build_subtitle_cues(words)
        self.assertEqual(len(cues), 2)
        self.assertEqual(cues[0]["text"], "Ini sangat bagus.")
        self.assertEqual(cues[1]["text"], "Lanjut lagi")
        self.assertLessEqual(cues[0]["end"], cues[1]["start"])


class ClipSubtitlesEndpointTests(unittest.IsolatedAsyncioTestCase):
    async def test_clip_subtitles_endpoint_uses_local_source_and_returns_cues(self):
        req = ClipSubtitlesRequest(
            video_url="/api/video/upload_demo.mp4",
            video_id="upload_demo",
            start_time=12.0,
            end_time=24.0,
            language="id",
        )
        fake_words = [
            {"word": "Halo", "start": 0.5, "end": 0.8},
            {"word": "dunia", "start": 0.8, "end": 1.2},
        ]
        with tempfile.NamedTemporaryFile(suffix=".mp4") as src_file:
            src_path = Path(src_file.name)

            def fake_ffmpeg(cmd, **kwargs):
                out_wav = Path(cmd[-1])
                out_wav.write_bytes(b"RIFF" + b"\x00" * 2048)

            with (
                patch("backend.routers.render._find_video_file_on_disk", return_value=src_path),
                patch("backend.routers.render.subprocess.run", side_effect=fake_ffmpeg),
                patch("backend.routers.render.transcribe_clip_words", return_value=fake_words) as mock_trans,
            ):
                res = await generate_clip_subtitles_preview(req)

        self.assertEqual(res["status"], "success")
        self.assertEqual(res["source"], "whisper")
        self.assertEqual(res["word_count"], 2)
        self.assertEqual(len(res["cues"]), 1)
        self.assertEqual(res["cues"][0]["text"], "Halo dunia")
        self.assertEqual(mock_trans.call_args.args[5], "id")


class WatermarkAndDualSplitTests(unittest.TestCase):
    def test_default_donsclips_png_watermark_exists_and_resolves(self):
        from PIL import Image

        resolved = resolve_watermark_image_path("donsclips_logo.png")
        self.assertIsNotNone(resolved)
        self.assertTrue(Path(resolved).exists())
        img = Image.open(resolved)
        self.assertEqual(img.mode, "RGBA")
        extrema = img.getchannel("A").getextrema()
        self.assertEqual(extrema[0], 0)
        self.assertGreater(extrema[1], 200)

    def test_split_dual_filtergraph_stacks_left_and_right_speakers(self):
        fg, out_map = build_ffmpeg_filtergraph(
            aspect_ratio="9:16",
            background_style="black",
            streamer_preset="split_dual",
        )
        self.assertIn("[top_speaker][bot_speaker]vstack=inputs=2[layout_base]", fg)
        self.assertEqual(out_map, "[layout_base]")

    def test_generate_ass_file_honors_user_subtitle_position_without_default_reset(self):
        import re
        from backend.video_engine import generate_ass_file

        sample_words = [
            {"word": "Serius", "start": 0.0, "end": 0.6},
            {"word": "lu?", "start": 0.6, "end": 1.2},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            # 1:1 aspect ratio with user-adjusted bottom position 32% -> expected Y = round(1920 * 0.68) = 1306
            # Previously min_safe_sub_y overrode this to >= 1592 (~17% default)
            out_1_1 = Path(tmp) / "pos_1_1.ass"
            generate_ass_file(
                words=sample_words,
                style_preset="viral_pop",
                font_name="Rubik",
                output_ass_path=str(out_1_1),
                target_aspect_ratio="1:1",
                subtitle_y_percent=32.0,
                subtitle_position_mode="bottom",
            )
            ass_text = out_1_1.read_text(encoding="utf-8")
            m = re.search(r"\\an2\\pos\(540,(\d+)\)", ass_text)
            self.assertIsNotNone(m)
            self.assertEqual(int(m.group(1)), round(1920 * (1.0 - 0.32)))

            # 4:3 with 42% bottom -> expected Y = round(1920 * 0.58) = 1114
            out_4_3 = Path(tmp) / "pos_4_3.ass"
            generate_ass_file(
                words=sample_words,
                style_preset="viral_pop",
                font_name="Rubik",
                output_ass_path=str(out_4_3),
                target_aspect_ratio="4:3",
                subtitle_y_percent=42.0,
                subtitle_position_mode="bottom",
            )
            ass_4_3 = out_4_3.read_text(encoding="utf-8")
            m2 = re.search(r"\\an2\\pos\(540,(\d+)\)", ass_4_3)
            self.assertIsNotNone(m2)
            self.assertEqual(int(m2.group(1)), round(1920 * (1.0 - 0.42)))

            # split_dual with center mode at 35% -> expected \an5\pos(540, 672)
            out_center = Path(tmp) / "pos_center.ass"
            generate_ass_file(
                words=sample_words,
                style_preset="viral_pop",
                font_name="Rubik",
                output_ass_path=str(out_center),
                target_aspect_ratio="1:1",
                streamer_preset="split_dual",
                subtitle_position_mode="center",
                subtitle_center_y_percent=35.0,
            )
            ass_center = out_center.read_text(encoding="utf-8")
            m3 = re.search(r"\\an5\\pos\(540,(\d+)\)", ass_center)
            self.assertIsNotNone(m3)
            self.assertEqual(int(m3.group(1)), round(1920 * 0.35))


class WhisperReshapeRecoveryTests(unittest.TestCase):
    def test_transcribe_clip_words_recovers_from_zero_element_tensor_reshape(self):
        mock_model = MagicMock()
        mock_model.transcribe.side_effect = [
            RuntimeError(
                "cannot reshape tensor of 0 elements into shape [1, 0, 12, -1] "
                "because the unspecified dimension size -1 can be any value and is ambiguous"
            ),
            {
                "segments": [
                    {"start": 0.0, "end": 1.5, "text": "Nenek gamer di warnet"}
                ]
            },
        ]
        with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp_vid:
            with patch("backend.video_engine.get_whisper_model", return_value=mock_model):
                words = transcribe_clip_words(tmp_vid.name, language_hint="id")

        self.assertEqual([w["word"] for w in words], ["Nenek", "gamer", "di", "warnet"])
        self.assertEqual(mock_model.transcribe.call_count, 2)
        retry_kwargs = mock_model.transcribe.call_args_list[1].kwargs
        self.assertFalse(retry_kwargs["word_timestamps"])
        self.assertFalse(retry_kwargs["condition_on_previous_text"])
        self.assertNotIn("initial_prompt", retry_kwargs)

    def test_transcribe_local_video_file_recovers_from_zero_element_reshape(self):
        from backend.video_engine import transcribe_local_video_file

        mock_model = MagicMock()
        mock_model.transcribe.side_effect = [
            RuntimeError("cannot reshape tensor of 0 elements into shape [1, 0, 12, -1]"),
            {"segments": [{"start": 0.0, "end": 2.4, "text": "Halo semua"}]},
        ]
        with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp_vid:
            with patch("backend.video_engine.get_whisper_model", return_value=mock_model):
                segments = transcribe_local_video_file(tmp_vid.name, target_language="id")

        self.assertEqual(len(segments), 1)
        self.assertEqual(segments[0]["text"], "Halo semua")
        first_kwargs = mock_model.transcribe.call_args_list[0].kwargs
        self.assertFalse(first_kwargs["word_timestamps"])
        self.assertFalse(first_kwargs["condition_on_previous_text"])


class StudioVisualFeaturesTests(unittest.TestCase):
    def test_generate_ass_file_honors_subtitle_x_percent(self):
        import re
        from backend.video_engine import generate_ass_file

        sample_words = [{"word": "Halo", "start": 0.0, "end": 0.8}]
        with tempfile.TemporaryDirectory() as tmp:
            out_ass = Path(tmp) / "sub_x.ass"
            generate_ass_file(
                words=sample_words,
                style_preset="viral_pop",
                font_name="Outfit",
                output_ass_path=str(out_ass),
                target_aspect_ratio="9:16",
                subtitle_x_percent=25.0,
                subtitle_y_percent=21.0,
            )
            ass_text = out_ass.read_text(encoding="utf-8")
            m = re.search(r"\\an2\\pos\((\d+),(\d+)\)", ass_text)
            self.assertIsNotNone(m)
            self.assertEqual(int(m.group(1)), 270)

    def test_hook_visual_overlay_and_hook_template_render_png(self):
        from PIL import Image
        from backend.video_engine import (
            render_cta_poster_card_png,
            render_hook_visual_overlay_png,
            render_title_overlay_png,
            resolve_watermark_image_path,
        )
        from backend import video_engine

        with tempfile.TemporaryDirectory() as tmp:
            hv_out = Path(tmp) / "hv.png"
            res_hv = render_hook_visual_overlay_png(
                hook_visual_preset="glass_pill",
                hook_visual_color="#38BDF8",
                title_text="HIGHLIGHT MODERN",
                output_png_path=str(hv_out),
            )
            self.assertEqual(res_hv, str(hv_out))
            self.assertTrue(hv_out.exists())
            with Image.open(hv_out) as img:
                self.assertEqual(img.size, (1080, 1920))
                self.assertEqual(img.mode, "RGBA")

            title_out = Path(tmp) / "hook_tpl.png"
            res_title = render_title_overlay_png(
                title_text="TEMPLATE KHUSUS GAMING",
                output_png_path=str(title_out),
                hook_template="gaming_purple",
            )
            self.assertEqual(res_title, str(title_out))
            self.assertTrue(title_out.exists())

            # Built-in fallback CTA Poster renders valid RGBA 1080x1920 PNG
            cta_out = Path(tmp) / "cta_card.png"
            render_cta_poster_card_png(
                cta_text="Follow & Cek Link di Bio!",
                output_png_path=str(cta_out),
            )
            self.assertTrue(cta_out.exists())
            with Image.open(cta_out) as cimg:
                self.assertEqual(cimg.size, (1080, 1920))

            # Custom uploaded logo resolves ahead of default DonsClips logo
            custom_wm = Path(tmp) / "wm_custom_brand.png"
            custom_wm.write_bytes(b"PNG_DATA")
            with patch.object(video_engine, "UPLOADS_DIR", Path(tmp)):
                self.assertEqual(resolve_watermark_image_path("wm_custom_brand.png"), str(custom_wm))

    def test_build_ffmpeg_filtergraph_applies_video_filter(self):
        fg, out_map = build_ffmpeg_filtergraph(
            aspect_ratio="9:16",
            background_style="black",
            video_filter="vivid",
            video_filter_intensity=100.0,
        )
        self.assertIn("eq=saturation=1.25:contrast=1.08", fg)
        self.assertEqual(out_map, "[v_graded]")

    def test_render_clip_to_mp4_appends_cta_poster_concat(self):
        from types import SimpleNamespace
        from backend import video_engine

        with tempfile.TemporaryDirectory() as tmp:
            vid = Path(tmp) / "in.mp4"
            vid.write_bytes(b"MP4" * 2000)
            cta_img = Path(tmp) / "cta.png"
            cta_img.write_bytes(b"PNG" * 200)
            out_mp4 = Path(tmp) / "out.mp4"
            captured = []

            def fake_subproc(cmd, *args, **kwargs):
                captured.append(cmd)
                return SimpleNamespace(returncode=0, stdout="", stderr="")

            with (
                patch.object(video_engine, "is_valid_mp4", return_value=True),
                patch.object(video_engine, "check_has_audio", return_value=True),
                patch.object(video_engine, "detect_speaker_face_box", return_value={"found": False, "cx": 0.5, "cy": 0.35}),
                patch.object(video_engine, "resolve_encoder", return_value=("libx264", ["-c:v", "libx264"])),
                patch.object(video_engine.shutil, "which", return_value="/usr/bin/ffmpeg"),
                patch.object(video_engine.subprocess, "run", side_effect=fake_subproc),
            ):
                video_engine.render_clip_to_mp4(
                    video_path=str(vid),
                    output_mp4_path=str(out_mp4),
                    enable_face_tracking=False,
                    watermark_enabled=False,
                    cta_enabled=True,
                    cta_poster_path=str(cta_img),
                    cta_duration=3.0,
                )

            self.assertEqual(len(captured), 1)
            flat_cmd = " ".join(captured[0])
            self.assertIn("-loop 1 -t 3.00", flat_cmd)
            self.assertIn("concat=n=2:v=1:a=1[v_with_cta][a_with_cta]", flat_cmd)
            self.assertIn("setparams=color_primaries=bt709:color_trc=bt470m:colorspace=bt709:range=tv", flat_cmd)
            self.assertIn("-color_trc gamma22", flat_cmd)
            self.assertNotIn("-shortest", flat_cmd)

    def test_title_overlay_wysiwyg_1x_scale_and_unified_box(self):
        from PIL import Image
        from backend.video_engine import render_title_overlay_png

        with tempfile.TemporaryDirectory() as tmp:
            out_png = Path(tmp) / "title_clean_dark.png"
            render_title_overlay_png(
                title_text="MAU BUKA FRANCHISE? TONTON INI DULU",
                output_png_path=str(out_png),
                font_name="Outfit",
                title_font_name="Outfit",
                title_font_size_px=75,
                hook_template="clean_dark",
                title_y_percent=14.5,
            )
            with Image.open(out_png) as img:
                bbox = img.getbbox()
                self.assertIsNotNone(bbox)
                x1, y1, x2, y2 = bbox
                # Box width should be wrapped ~700-860px (not wide 1010px stretched),
                # and vertical slice at center must contain one continuous opaque container (no split boxes).
                self.assertLess(x2 - x1, 900)
                mid_x = (x1 + x2) // 2
                col_alphas = [img.getpixel((mid_x, yy))[3] for yy in range(y1 + 8, y2 - 8)]
                self.assertTrue(all(a > 100 for a in col_alphas))

    def test_generate_ass_box_highlight_uses_layer0_vector_pill_and_calibrated_font(self):
        from backend.video_engine import generate_ass_file

        sample_words = [
            {"word": "MENURUT", "start": 0.0, "end": 0.4},
            {"word": "GUE", "start": 0.4, "end": 0.8},
            {"word": "FRANCHISE", "start": 0.8, "end": 1.4},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            out_ass = Path(tmp) / "box_hl.ass"
            generate_ass_file(
                words=sample_words,
                style_preset="fire_red",
                font_name="Outfit",
                font_size_px=55,
                subtitle_animation="box_highlight",
                subtitle_y_percent=21.0,
                output_ass_path=str(out_ass),
            )
            ass_text = out_ass.read_text(encoding="utf-8")
            # Outfit 55px CSS EM height calibrates to 70 in libass
            self.assertIn("Style: SubStyle,Outfit,70,", ass_text)
            # Vector rounded pill rendered cleanly on Layer 0 behind Layer 1 text without wavy \bord7
            self.assertIn("Dialogue: 0,", ass_text)
            self.assertIn("\\an7\\pos(0,0)\\p1\\1c&H002E2EFF", ass_text)
            self.assertIn("Dialogue: 1,", ass_text)
            self.assertNotIn("\\bord7", ass_text)

    def test_informative_hook_templates_render_with_kicker_ribbon_and_source(self):
        from PIL import Image
        from backend.video_engine import render_title_overlay_png, resolve_hook_highlight_line_idx

        self.assertEqual(resolve_hook_highlight_line_idx(3, "auto"), 1)
        self.assertEqual(resolve_hook_highlight_line_idx(3, "1"), 0)
        self.assertEqual(resolve_hook_highlight_line_idx(2, "3"), 1)
        self.assertIsNone(resolve_hook_highlight_line_idx(3, "none"))

        templates = [
            "yellow_highlight",
            "red_ribbon",
            "emerald_data",
            "breaking_ticker",
            "podcast_quote",
            "paper_note",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            for tpl in templates:
                out_png = Path(tmp) / f"hook_{tpl}.png"
                res = render_title_overlay_png(
                    title_text="AI OPEN CLAW, AI YANG BISA JALAN SENDIRI BUAT BIKIN KONTEN",
                    output_png_path=str(out_png),
                    font_name="Outfit",
                    title_font_name="Outfit",
                    title_font_size_px=68,
                    hook_template=tpl,
                    hook_kicker="INFO AI",
                    hook_source="Sources: Youtube (Deddy Corbuzier)",
                    hook_highlight_line="auto",
                    title_y_percent=15.0,
                )
                self.assertEqual(res, str(out_png))
                self.assertTrue(out_png.exists())
                with Image.open(out_png) as im:
                    self.assertEqual(im.size, (1080, 1920))
                    self.assertIsNotNone(im.getbbox())

    def test_title_overlay_flexible_top_middle_bottom_positions(self):
        from PIL import Image
        from backend.video_engine import render_title_overlay_png

        y_tops = {}
        with tempfile.TemporaryDirectory() as tmp:
            for pct in (12.0, 46.0, 70.0):
                out_png = Path(tmp) / f"pos_{int(pct)}.png"
                render_title_overlay_png(
                    title_text="AI OPEN CLAW BIKIN KONTEN",
                    output_png_path=str(out_png),
                    font_name="Outfit",
                    title_font_name="Outfit",
                    title_font_size_px=64,
                    hook_template="yellow_highlight",
                    title_y_percent=pct,
                )
                with Image.open(out_png) as im:
                    bb = im.getbbox()
                    self.assertIsNotNone(bb)
                    y_tops[pct] = bb[1]

        # Ensure top (12%) < middle (46%) < bottom (70%) and strictly matches requested coordinates
        self.assertLess(y_tops[12.0], y_tops[46.0])
        self.assertLess(y_tops[46.0], y_tops[70.0])
        self.assertGreater(y_tops[70.0], 1300)

    def test_download_youtube_audio_file_prefers_lightweight_audio_and_ignores_dotfiles(self):
        from backend.services import youtube_service

        captured_opts = []

        class FakeYDL:
            def __init__(self, opts):
                captured_opts.append(opts)
                self.opts = opts

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def download(self, urls):
                out_tpl = self.opts["outtmpl"]
                target = Path(out_tpl.replace("%(ext)s", "m4a"))
                target.write_bytes(b"M4A" * 3000)

        with tempfile.TemporaryDirectory() as tmp:
            # Stale AppleDouble resource fork must be skipped
            (Path(tmp) / "._yt_audio_test123.m4a").write_bytes(b"APPLEDOUBLE" * 2000)
            with patch.object(youtube_service.yt_dlp, "YoutubeDL", FakeYDL):
                res = youtube_service.download_youtube_audio_file("test123", output_dir=tmp)
            self.assertIsNotNone(res)
            self.assertEqual(res.name, "yt_audio_test123.m4a")
            self.assertGreater(len(captured_opts), 0)
            self.assertTrue(captured_opts[0]["format"].startswith("worstaudio"))
            self.assertEqual(captured_opts[0].get("concurrent_fragment_downloads"), 4)

    def test_manual_horizontal_pan_916_edge_to_edge_without_face_clamp(self):
        from backend.video_engine import build_ffmpeg_filtergraph

        fg_left, _ = build_ffmpeg_filtergraph(
            aspect_ratio="9:16",
            background_style="black",
            streamer_preset="none",
            facecam_pan_x=0.0,
            enable_face_tracking=False,
        )
        fg_right, _ = build_ffmpeg_filtergraph(
            aspect_ratio="9:16",
            background_style="black",
            streamer_preset="none",
            facecam_pan_x=100.0,
            enable_face_tracking=False,
        )
        self.assertIn("crop=ih*9/16:ih:(iw-ih*9/16)*0.0000:0", fg_left)
        self.assertIn("crop=ih*9/16:ih:(iw-ih*9/16)*1.0000:0", fg_right)

    def test_dynamic_camera_cut_keyframes_build_piecewise_ffmpeg_crop(self):
        from backend.video_engine import build_ffmpeg_filtergraph, build_ffmpeg_piecewise_pan_expr

        expr = build_ffmpeg_piecewise_pan_expr([
            {"time": 12.5, "pan_x": 50},
            {"time": 0.0, "pan_x": 10},
            {"time": 26.0, "pan_x": 88},
        ])
        self.assertEqual(expr, "if(lt(t,12.500),0.1000,if(lt(t,26.000),0.5000,0.8800))")

        fg, _ = build_ffmpeg_filtergraph(
            aspect_ratio="9:16",
            background_style="black",
            streamer_preset="none",
            framing_keyframes=[
                {"time": 0.0, "pan_x": 10},
                {"time": 12.5, "pan_x": 50},
                {"time": 26.0, "pan_x": 88},
            ],
        )
        self.assertIn("crop=ih*9/16:ih:'(iw-ih*9/16)*(if(lt(t,12.500),0.1000,if(lt(t,26.000),0.5000,0.8800)))':0", fg)

    def test_viral_big_small_typography_animations_generate_scale_tags(self):
        from backend.video_engine import generate_ass_file

        with tempfile.TemporaryDirectory() as tmp:
            words = [
                {"word": "RAHASIA", "start": 0.1, "end": 0.45},
                {"word": "BISNIS", "start": 0.45, "end": 0.8},
                {"word": "SUKSES", "start": 0.8, "end": 1.2},
            ]
            for anim, expected_active, expected_rest in [
                ("viral_big_small", r"\fscx136\fscy136", r"\fscx88\fscy88"),
                ("hormozi_slam", r"\fscx146\fscy146", r"\fscx85\fscy85"),
                ("kinetic_wave", r"\fscx132\fscy132", r"\fscx106\fscy106"),
                ("punch_contrast", r"\fscx136\fscy136", r"\fscx80\fscy80"),
            ]:
                out_ass = str(Path(tmp) / f"{anim}.ass")
                generate_ass_file(
                    words=words,
                    style_preset="viral_pop",
                    font_name="Outfit",
                    output_ass_path=out_ass,
                    subtitle_animation=anim,
                )
                content = Path(out_ass).read_text(encoding="utf-8")
                self.assertIn(expected_active, content, msg=f"Missing active scale tag for {anim}")
                self.assertIn(expected_rest, content, msg=f"Missing rest scale tag for {anim}")

    def test_editorial_kinetic_builds_progressive_big_small_glow_ass(self):
        from backend.video_engine import generate_ass_file

        words = [
            {"word": "Kita", "start": 0.0, "end": 0.35},
            {"word": "Difitnah", "start": 0.35, "end": 0.85},
            {"word": "Sebagai", "start": 0.85, "end": 1.15},
            {"word": "Disiplin", "start": 1.15, "end": 1.65},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            out_ass = str(Path(tmp) / "editorial.ass")
            generate_ass_file(
                words=words,
                style_preset="viral_pop",
                font_name="Outfit",
                output_ass_path=out_ass,
                subtitle_animation="editorial_kinetic",
            )
            content = Path(out_ass).read_text(encoding="utf-8")
            dialogue_lines = [ln for ln in content.splitlines() if ln.startswith("Dialogue: 1,")]
            # First word slice shows only the progressive kicker 'KITA' cleanly borderless
            self.assertGreaterEqual(len(dialogue_lines), 4)
            self.assertNotIn("DIFITNAH", dialogue_lines[0])
            # Hero keyword slice emphasizes 'DIFITNAH' with big scale (~146%), borderless glow (\bord0\blur), and fade-in \t(...)
            self.assertIn(r"\bord0\shad2", content)
            self.assertIn(r"\fscx146\fscy146", content)
            self.assertIn(r"\fscx62\fscy62", content)
            self.assertIn(r"\N", dialogue_lines[-1])

    def test_translate_subtitle_cues_preserves_timestamps_and_rebuilds_words(self):
        from backend.services import translate_service

        cues = [
            {"start": 0.5, "end": 2.0, "text": "Why this matters"},
            {"start": 2.2, "end": 3.8, "text": "Watch until the end"},
        ]

        with patch.object(
            translate_service,
            "translate_texts_batch",
            return_value=["Kenapa ini penting", "Tonton sampai selesai"],
        ):
            translated = translate_service.translate_subtitle_cues(cues, "id")

        self.assertEqual(len(translated), 2)
        self.assertEqual(translated[0]["text"], "Kenapa ini penting")
        self.assertAlmostEqual(translated[0]["start"], 0.5)
        self.assertAlmostEqual(translated[0]["end"], 2.0)
        self.assertEqual(len(translated[0]["words"]), 3)
        self.assertEqual([w["word"] for w in translated[1]["words"]], ["Tonton", "sampai", "selesai"])
        self.assertGreater(translated[1]["words"][-1]["end"], translated[1]["words"][0]["start"])

    def test_render_clip_to_mp4_uses_dynamic_speaker_keyframes_when_auto(self):
        from types import SimpleNamespace
        from backend import video_engine

        with tempfile.TemporaryDirectory() as tmp:
            vid = Path(tmp) / "podcast.mp4"
            vid.write_bytes(b"MP4" * 2000)
            out_mp4 = Path(tmp) / "podcast_out.mp4"
            captured = []

            def fake_subproc(cmd, *args, **kwargs):
                captured.append(cmd)
                return SimpleNamespace(returncode=0, stdout="", stderr="")

            auto_kfs = [
                {"time": 0.0, "pan_x": 18.0},
                {"time": 4.2, "pan_x": 82.0},
            ]

            with (
                patch.object(video_engine, "is_valid_mp4", return_value=True),
                patch.object(video_engine, "check_has_audio", return_value=True),
                patch.object(video_engine, "detect_dynamic_camera_keyframes", return_value=auto_kfs),
                patch.object(video_engine, "resolve_encoder", return_value=("libx264", ["-c:v", "libx264"])),
                patch.object(video_engine.shutil, "which", return_value="/usr/bin/ffmpeg"),
                patch.object(video_engine.subprocess, "run", side_effect=fake_subproc),
            ):
                video_engine.render_clip_to_mp4(
                    video_path=str(vid),
                    output_mp4_path=str(out_mp4),
                    aspect_ratio="9:16",
                    facecam_position="auto",
                    enable_face_tracking=True,
                    watermark_enabled=False,
                )

            self.assertEqual(len(captured), 1)
            flat_cmd = " ".join(captured[0])
            self.assertIn("if(lt(t,4.200),0.1800,0.8200)", flat_cmd)
            self.assertIn("setpts=PTS-STARTPTS", flat_cmd)

    def test_detect_dynamic_camera_keyframes_tracks_speaker_switch_and_mouth_activity(self):
        import cv2
        import numpy as np
        from backend import video_engine

        with tempfile.TemporaryDirectory() as tmp:
            vid_path = Path(tmp) / "dual_speakers.mp4"
            w, h, fps = 320, 180, 10.0
            writer = cv2.VideoWriter(str(vid_path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (w, h))
            # Write 50 frames (5 seconds total) with uniform frames; we'll mock _detect_frame_faces
            for i in range(50):
                frame = np.zeros((h, w, 3), dtype=np.uint8)
                # Inject localized mouth motion on left (0..2.2s) vs right (2.2..5.0s)
                if i < 22 and (i % 3 == 0):
                    cv2.rectangle(frame, (60, 80), (96, 102), (255, 255, 255), -1)
                elif i >= 22 and (i % 3 == 0):
                    cv2.rectangle(frame, (224, 80), (260, 102), (255, 255, 255), -1)
                writer.write(frame)
            writer.release()

            dual_faces = [
                {"cx": 0.25, "cy": 0.42, "w": 0.16, "h": 0.24, "conf": 0.92, "source": "yunet"},
                {"cx": 0.75, "cy": 0.42, "w": 0.16, "h": 0.24, "conf": 0.92, "source": "yunet"},
            ]

            with (
                patch.object(video_engine, "_build_cv_face_detectors", return_value=(None, [])),
                patch.object(video_engine, "_detect_frame_faces", return_value=dual_faces),
            ):
                kfs = video_engine.detect_dynamic_camera_keyframes(
                    str(vid_path),
                    facecam_position="auto",
                    sample_interval_sec=0.8,
                    min_hold_sec=1.5,
                    switch_delta_pct=15.0,
                )

            self.assertGreaterEqual(len(kfs), 2)
            self.assertEqual(kfs[0]["time"], 0.0)
            self.assertLess(kfs[0]["pan_x"], 30.0)
            self.assertGreater(kfs[-1]["pan_x"], 70.0)

    def test_expanded_hook_templates_render_png(self):
        from PIL import Image
        from backend.video_engine import render_title_overlay_png

        new_templates = [
            "white_card",
            "quote_bright",
            "slide_dynamic",
            "glitch_pop",
            "typewriter_dark",
            "sticky_note",
            "sticker_bold",
            "chat_notif",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            for tpl in new_templates:
                out_png = Path(tmp) / f"hook_{tpl}.png"
                res = render_title_overlay_png(
                    title_text="TERNYATA DIA NOLAK 1 MILIAR",
                    output_png_path=str(out_png),
                    font_name="Outfit",
                    title_font_name="Outfit",
                    title_font_size_px=68,
                    hook_template=tpl,
                    hook_source="Sources: YouTube Podcast",
                    title_y_percent=16.0,
                )
                self.assertEqual(res, str(out_png))
                self.assertTrue(out_png.exists())
                with Image.open(out_png) as im:
                    self.assertEqual(im.size, (1080, 1920))
                    self.assertIsNotNone(im.getbbox())

    def test_hook_banner_ffmpeg_animations(self):
        import subprocess
        from backend.video_engine import render_clip_to_mp4, render_title_overlay_png

        with tempfile.TemporaryDirectory() as tmp:
            src_mp4 = Path(tmp) / "src.mp4"
            subprocess.run(
                [
                    "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=1.2",
                    "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo:d=1.2",
                    "-c:v", "libx264", "-preset", "ultrafast", "-movflags", "+faststart", "-c:a", "aac",
                    "-shortest", str(src_mp4),
                ],
                check=True,
            )
            title_png = Path(tmp) / "title.png"
            render_title_overlay_png(
                title_text="TERNYATA DIA NOLAK 1 MILIAR",
                output_png_path=str(title_png),
                hook_template="slide_dynamic",
            )
            for anim in ("pop", "slide_down", "fade"):
                out_mp4 = Path(tmp) / f"out_{anim}.mp4"
                res = render_clip_to_mp4(
                    video_path=str(src_mp4),
                    output_mp4_path=str(out_mp4),
                    clip_duration=1.2,
                    title_overlay_path=str(title_png),
                    hook_animation=anim,
                    hardware_accel="cpu",
                )
                self.assertEqual(res, str(out_mp4))
                self.assertTrue(out_mp4.exists())
                self.assertGreater(out_mp4.stat().st_size, 1000)

    def test_format_parsed_dict_parses_open_loop_structure_and_hook_reorder(self):
        from backend.routers.analyze import _format_parsed_dict

        raw = {
            "summary": "Ringkasan podcast #edukasi",
            "clips": [
                {
                    "title": "Kenapa Banyak Yang Gagal",
                    "start_time": "01:10",
                    "end_time": "01:55",
                    "hook_reorder_start": "01:45",
                    "hook_reorder_end": "01:48.2",
                    "virality_score": 94,
                    "caption_suggestion": "Realita yang sering terlewat sebelum ambil keputusan. Menurut kamu lebih penting hasil cepat atau proses?",
                    "hashtag_suggestion": "#podcast #belajar",
                    "story_structure": [
                        {"order": 1, "role": "Hook (Klimaks/Pancingan)", "start_time": "01:45", "end_time": "01:48.2", "transcript_excerpt": "Yang bikin hancur justru ini"},
                        {"order": 2, "role": "Konteks & Konflik (Alur Tetapi/Oleh Karena Itu)", "start_time": "01:10", "end_time": "01:44", "transcript_excerpt": "Awalnya semua lancar tetapi..."},
                        {"order": 3, "role": "Resolusi / Jawaban Akhir", "start_time": "01:44", "end_time": "01:55", "transcript_excerpt": "Jadi solusinya..."},
                    ],
                    "visual_instructions": [
                        {"relative_timestamp": "00:00 - 00:05", "action": "Tampilkan judul hook di atas + zoom 105%"},
                        {"relative_timestamp": "00:15", "action": "Potong kamera / B-roll"},
                    ],
                }
            ],
        }
        parsed = _format_parsed_dict(raw, "TestChannel", "id")
        self.assertEqual(len(parsed["clips"]), 1)
        c = parsed["clips"][0]
        self.assertAlmostEqual(c["start_time"], 70.0)
        self.assertAlmostEqual(c["end_time"], 115.0)
        self.assertAlmostEqual(c["hook_reorder_start"], 105.0)
        self.assertAlmostEqual(c["hook_reorder_end"], 108.2)
        self.assertEqual(len(c["story_structure"]), 3)
        self.assertEqual(len(c["visual_instructions"]), 2)

    def test_prepend_climax_hook_segment_concats_real_mp4(self):
        import subprocess
        from backend.video_engine import prepend_climax_hook_segment, get_video_file_metadata

        with tempfile.TemporaryDirectory() as tmp:
            hook_mp4 = Path(tmp) / "hook.mp4"
            main_mp4 = Path(tmp) / "main.mp4"
            out_mp4 = Path(tmp) / "spliced.mp4"
            for p, d in [(hook_mp4, "1.5"), (main_mp4, "2.5")]:
                subprocess.run(
                    [
                        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                        "-f", "lavfi", "-i", f"testsrc=size=640x360:rate=30:duration={d}",
                        "-f", "lavfi", "-i", f"anullsrc=r=44100:cl=stereo:d={d}",
                        "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(p),
                    ],
                    check=True,
                )

            hook_dur = prepend_climax_hook_segment(str(hook_mp4), str(main_mp4), str(out_mp4), hook_transition="none")
            self.assertGreater(hook_dur, 1.3)
            self.assertTrue(out_mp4.exists())
            meta = get_video_file_metadata(str(out_mp4))
            self.assertGreater(meta.get("duration", 0.0), 3.6)

    def test_snap_clip_bounds_steps_back_for_context_and_finishes_punchline(self):
        from backend.routers.analyze import _snap_clip_bounds_to_complete_sentences

        transcript = [
            {"start": 10.0, "end": 13.5, "text": "Banyak orang lupa kenapa usaha bisa bangkrut"},
            {"start": 13.6, "end": 17.0, "text": "karena mereka cuma fokus jualan tanpa hitung margin."},
            {"start": 17.5, "end": 22.0, "text": "Waktu itu omzet tembus ratusan juta,"},
            {"start": 22.2, "end": 27.0, "text": "tetapi cashflow tetap minus setiap bulan karena"},
            {"start": 27.1, "end": 31.8, "text": "biaya iklan lebih besar dari profit bersih."},
            {"start": 33.2, "end": 37.0, "text": "Topik berikutnya tentang properti."},
        ]
        # AI roughly sliced mid-context at 14.0 -> 26.0 (dangling on "karena")
        s, e = _snap_clip_bounds_to_complete_sentences(14.0, 26.0, transcript, video_duration=60.0)
        # Must step back cleanly to opening thought at ~9.82s and finish punchline at ~32.05s
        self.assertLess(s, 10.5)
        self.assertGreaterEqual(e, 31.8)
        self.assertLess(e, 33.2)

    def test_video_motion_zoompan_and_hook_xfade_transition(self):
        import subprocess
        from backend.video_engine import build_ffmpeg_filtergraph, prepend_climax_hook_segment

        fg, _ = build_ffmpeg_filtergraph(
            aspect_ratio="9:16",
            background_style="black",
            video_motion="slow_zoom_in",
            clip_duration=20.0,
        )
        self.assertIn("zoompan=z='1+0.08*min(1,on/600)'", fg)
        self.assertIn("s=1080x1920:fps=30", fg)

        fg_punch, _ = build_ffmpeg_filtergraph(
            aspect_ratio="9:16",
            background_style="black",
            video_motion="hook_punch_zoom",
            clip_duration=20.0,
        )
        self.assertIn("if(lt(on,105)", fg_punch)

        with tempfile.TemporaryDirectory() as tmp:
            hook_mp4 = Path(tmp) / "hook.mp4"
            main_mp4 = Path(tmp) / "main.mp4"
            out_mp4 = Path(tmp) / "tx_spliced.mp4"
            for p, d in [(hook_mp4, "1.6"), (main_mp4, "2.4")]:
                subprocess.run(
                    [
                        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                        "-f", "lavfi", "-i", f"testsrc=size=640x360:rate=30:duration={d}",
                        "-f", "lavfi", "-i", f"anullsrc=r=44100:cl=stereo:d={d}",
                        "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(p),
                    ],
                    check=True,
                )

            effective_offset = prepend_climax_hook_segment(
                str(hook_mp4),
                str(main_mp4),
                str(out_mp4),
                hook_transition="fadewhite",
                transition_duration=0.3,
            )
            self.assertGreater(effective_offset, 1.1)
            self.assertLess(effective_offset, 1.6)
            self.assertTrue(out_mp4.exists())
            self.assertGreater(out_mp4.stat().st_size, 1000)


if __name__ == "__main__":
    unittest.main()
