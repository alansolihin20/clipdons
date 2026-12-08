export interface HeatmapPoint {
  start_time: number;
  end_time: number;
  value: number;
}

export interface TranscriptLine {
  start: number;
  end: number;
  text: string;
  engagement?: number;
}

export interface SubtitleWord {
  word: string;
  start: number;
  end: number;
}

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
  words?: SubtitleWord[];
}

export interface FramingKeyframe {
  time: number;
  pan_x: number;
}

export interface ClipStoryStage {
  order: number;
  role: string;
  start_time: number;
  end_time: number;
  transcript_excerpt?: string;
}

export interface ClipVisualDirective {
  relative_timestamp: string;
  action: string;
}

export interface ViralClip {
  goal_id?: string;
  replay_start?: number;
  replay_end?: number;
  goal_time?: number;
  replay_included?: boolean;
  detection_evidence?: string;
  title: string;
  start_time: number;
  end_time: number;
  hook_time?: number;
  hook_reorder_start?: number | null;
  hook_reorder_end?: number | null;
  virality_score: number;
  key_quotes: string[];
  transcript: string;
  custom_subtitles?: SubtitleCue[];
  subtitles_translated_to?: string;
  framing_keyframes?: FramingKeyframe[];
  title_suggestion?: string;
  caption_suggestion?: string;
  hashtag_suggestion?: string;
  hook_variations?: string[];
  story_structure?: ClipStoryStage[];
  visual_instructions?: ClipVisualDirective[];
}

export interface FootballHighlight {
  title: string;
  duration: number;
  segments: ViralClip[];
}

export interface AnalyzeResponse {
  football_highlights?: FootballHighlight[];
  football_versions?: 1 | 2;
  analysis_mode?: 'regular' | 'football' | 'gaming';
  video_id: string;
  title: string;
  duration: number;
  heatmap: HeatmapPoint[];
  summary: string;
  clips: ViralClip[];
  transcript?: TranscriptLine[];
  model?: string;
  video_url?: string;
  source_type?: 'youtube' | 'upload' | 'gdrive';
}

export type AspectRatioOption = '9:16' | '1:1' | '4:3' | '16:9' | '16:9_landscape';
export type BackgroundStyle = 'black' | 'blurred';
export type CaptionStyle = 
  | 'viral_pop' 
  | 'beast_punch' 
  | 'cyber_violet' 
  | 'fire_red' 
  | 'electric_cyan' 
  | 'golden_aura' 
  | 'clean_minimal' 
  | 'none';
export type CaptionFont = 
  | 'Outfit' 
  | 'Montserrat' 
  | 'Inter' 
  | 'Impact' 
  | 'Bebas Neue' 
  | 'Anton' 
  | 'Poppins' 
  | 'Arial Black'
  | 'Luckiest Guy'
  | 'Oswald'
  | 'Rubik'
  | 'Kanit'
  | 'Changa One'
  | 'Comic Neue'
  | (string & {});

export type SubtitleAnimationOption = 
  | 'editorial_kinetic'
  | 'viral_big_small'
  | 'hormozi_slam'
  | 'kinetic_wave'
  | 'punch_contrast'
  | 'subtle_pop'
  | 'slide_up'
  | 'color_jump'
  | 'box_highlight'
  | 'underline'
  | 'glow_pulse'
  | 'fade_in'
  | 'karaoke_pop'
  | 'static';
export type TitlePosition = 'auto' | 'safe_zone' | 'middle' | 'none';
export type TitleDurationOption = 'entire' | '5s' | '10s';
export type SubtitlePositionMode = 'bottom' | 'center';
export type HookTemplateOption =
  | 'classic'
  | 'yellow_highlight'
  | 'red_ribbon'
  | 'emerald_data'
  | 'breaking_ticker'
  | 'podcast_quote'
  | 'paper_note'
  | 'clean_dark'
  | 'news_red'
  | 'gaming_purple'
  | 'neon_cyan'
  | 'gold_box'
  | 'white_card'
  | 'quote_bright'
  | 'slide_dynamic'
  | 'glitch_pop'
  | 'typewriter_dark'
  | 'sticky_note'
  | 'sticker_bold'
  | 'chat_notif';
export type HookAnimationOption =
  | 'none'
  | 'pop'
  | 'slide_down'
  | 'slide_up'
  | 'slide_right'
  | 'fade'
  | 'bounce'
  | 'zoom';
export type HookHighlightLineOption = 'auto' | '1' | '2' | '3' | 'none';
export type HookVisualPresetOption = 'none' | 'glass_pill' | 'editorial_bar' | 'lower_third' | 'focus_frame' | 'kinetic_tag' | 'cinema_matte';
export type VideoMotionOption = 'none' | 'slow_zoom_in' | 'slow_zoom_out' | 'hook_punch_zoom' | 'dynamic_pulse';
export type HookTransitionOption = 'fadewhite' | 'zoomin' | 'smoothleft' | 'hblur' | 'fadeblack' | 'fade' | 'none';
export type VideoFilterOption = 'none' | 'vivid' | 'cinematic' | 'warm' | 'cool' | 'contrast' | 'noir' | 'retro';
export type StreamerPreset = 'none' | 'split_top_cam' | 'split_broll' | 'split_dual' | 'pip_corner';
export type FacecamPosition = 'auto' | 'manual' | 'bottom_right' | 'top_right' | 'bottom_left' | 'top_left' | 'center' | 'left' | 'right';
export type FontSizeOption = 'small' | 'medium' | 'big' | 'custom';
export type TextCaseOption = 'uppercase' | 'capitalize' | 'lowercase';
export type HardwareAccelOption = 'auto' | 'nvenc' | 'amf' | 'qsv' | 'cpu' | 'browser_wasm';

export interface FontItem {
  name: string;
  is_custom: boolean;
  filename?: string | null;
  url?: string | null;
}

export interface HardwareAccelInfo {
  status: string;
  active_default: string;
  recommended: string;
  support: {
    nvenc: boolean;
    amf: boolean;
    qsv: boolean;
    cpu: boolean;
    recommended: string;
  };
  options: Array<{
    id: HardwareAccelOption;
    label: string;
    sub: string;
    available: boolean;
  }>;
}

export interface RenderSettings {
  footballVersions?: 1 | 2;
  renderEngine?: 'server' | 'client';
  aspectRatio: AspectRatioOption;
  backgroundStyle: BackgroundStyle;
  enableFaceTracking: boolean;
  streamerPreset: StreamerPreset;
  facecamPosition?: FacecamPosition;
  facecamPanX?: number;
  facecamPanY?: number;
  facecamZoom?: number;
  brollEnabled?: boolean;
  brollFilePath?: string;
  brollFileName?: string;
  brollVideoUrl?: string;
  titleText?: string;
  titlePrefix?: string;
  titleSuffix?: string;
  fileNamePrefix?: string;
  fileNameSuffix?: string;
  titlePosition: TitlePosition;
  titleDuration?: TitleDurationOption;
  titleFont?: CaptionFont;
  titleFontSize?: FontSizeOption;
  titleFontSizePx?: number;
  titleTextCase?: TextCaseOption;
  subtitlesEnabled?: boolean;
  captionStyle: CaptionStyle;
  captionFont: CaptionFont;
  fontSize: FontSizeOption;
  fontSizePx?: number;
  textCase: TextCaseOption;
  subtitleAnimation?: SubtitleAnimationOption;
  subtitleLanguage?: 'id' | 'en';
  subtitleTranslateTo?: string;
  subtitlePrimaryColor?: string;
  subtitleHighlightColor?: string;
  subtitleOutlineColor?: string;
  subtitleOutlineWidth?: number;
  titleYPercent?: number;
  subtitleXPercent?: number;
  subtitleYPercent?: number;
  subtitlePositionMode?: SubtitlePositionMode;
  subtitleCenterYPercent?: number;
  hookTemplate?: HookTemplateOption;
  hookAnimation?: HookAnimationOption;
  hookKicker?: string;
  hookSource?: string;
  hookHighlightLine?: HookHighlightLineOption;
  hookVisualPreset?: HookVisualPresetOption;
  hookVisualColor?: string;
  enableHookReorder?: boolean;
  hookTransition?: HookTransitionOption;
  hookTransitionDuration?: number;
  videoMotion?: VideoMotionOption;
  videoFilter?: VideoFilterOption;
  videoFilterIntensity?: number;
  selectedClips: ViralClip[];
  // Background Music
  bgmEnabled?: boolean;
  bgmFilePath?: string;
  bgmFileName?: string;
  bgmVolume?: number; // 0 to 100%
  bgmStartOffset?: number; // seconds from start of audio track
  // Hook SFX
  hookSfxEnabled?: boolean;
  hookSfxFilePath?: string;
  hookSfxFileName?: string;
  hookSfxVolume?: number; // 0 to 150%
  // Raw Audio / Voice Boost
  originalAudioVolume?: number; // 0 to 200%
  // Watermark
  watermarkEnabled?: boolean;
  watermarkType?: 'image' | 'text';
  watermarkFilePath?: string;
  watermarkUrl?: string;
  watermarkText?: string;
  watermarkSize?: number; // 5 to 50%
  watermarkOpacity?: number; // 10 to 100%
  watermarkX?: number; // 0 to 100%
  watermarkY?: number; // 0 to 100%
  // End-Card CTA Poster (Clipper Outro)
  ctaEnabled?: boolean;
  ctaPosterFilePath?: string;
  ctaPosterUrl?: string;
  ctaDuration?: number; // seconds (1 - 6s)
  ctaText?: string;
  // Hardware Acceleration / Video Encoder
  hardwareAccel?: HardwareAccelOption;
  // Multi-Segment Merged Highlight Video
  renderMode?: 'separate' | 'merged';
  compilationTitle?: string;
}

export interface RenderClipStatus {
  clip_index: number;
  title: string;
  base_title?: string;
  status: 'pending' | 'downloading' | 'transcribing' | 'tracking' | 'rendering' | 'completed' | 'error';
  progress_percent: number;
  download_url?: string;
  error_message?: string;
  error?: string;
}

export interface BatchRenderProgress {
  batch_id: string;
  total_clips: number;
  current_clip_index: number;
  overall_status: 'running' | 'completed' | 'error';
  zip_url?: string;
  error_message?: string;
  warning_message?: string;
  clips: RenderClipStatus[];
}
