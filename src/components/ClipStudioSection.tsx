import { Icon } from './Icon';
import { highlightDuration, highlightPosition, highlightSeek } from '../utils/highlightTimeline';
import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useLanguage } from '../locales';
import { resilientFetch } from '../utils/api';
import { getStoredCookies, hasStoredCookies } from '../utils/cookieUtils';
import { detectFaceClientSide } from '../utils/clientFaceDetector';
import type {
  ViralClip,
  TranscriptLine,
  SubtitleCue,
  FramingKeyframe,
  FootballHighlight,
  RenderSettings,
  AspectRatioOption,
  BackgroundStyle,
  CaptionStyle,
  CaptionFont,
  SubtitleAnimationOption,
  TitlePosition,
  StreamerPreset,
  FacecamPosition,
  FontSizeOption,
  TextCaseOption,
  TitleDurationOption,
  SubtitlePositionMode,
  HookTemplateOption,
  HookAnimationOption,
  HookHighlightLineOption,
  HookVisualPresetOption,
  VideoMotionOption,
  HookTransitionOption,
  VideoFilterOption,
  BatchRenderProgress,
  HardwareAccelOption,
  HardwareAccelInfo,
  FontItem,
} from '../types';

interface ClipStudioSectionProps {
  analysisMode?: 'regular' | 'football' | 'gaming';
  defaultFacecamPosition?: FacecamPosition;
  footballVersions?: 1 | 2;
  footballHighlights?: FootballHighlight[];
  videoUrl: string;
  videoId: string;
  transcript?: TranscriptLine[];
  transcriptLanguage?: 'id' | 'en';
  allClips: ViralClip[];
  markedClips: ViralClip[];
  activeClip: ViralClip | null;
  onStartRender: (settings: RenderSettings) => void;
  isRendering: boolean;
  onToggleMarkClip?: (clip: ViralClip) => void;
  onToggleAllClips?: (forceSelect?: boolean) => void;
  batchProgress?: BatchRenderProgress | null;
  onDismissProgress?: () => void;
  onRetryClip?: (clipIndex?: number) => void;
  onOpenCookiesModal?: () => void;
}

function getFriendlyErrorMessage(rawMsg: string): string {
  if (!rawMsg) return 'Rendering failed unexpectedly.';
  const lower = rawMsg.toLowerCase();
  if (lower.includes("moov atom not found")) {
    return 'Download interrupted by internet lag ("moov atom not found"). The video stream was cut off before finishing. Click " Retry" to re-download.';
  }
  if (lower.includes("bot verification") || lower.includes("sign in") || lower.includes("confirm you're not a bot")) {
    return 'YouTube requires cookies verification. Click the  Cookies Manager button in the top navbar to save your YouTube cookies.';
  }
  if (lower.includes("rendering timed out") || (lower.includes("timed out") && lower.includes("rendering"))) {
    return 'Video rendering timed out due to duration/complexity. Click " Retry" or switch to Universal CPU encoder in Studio Settings.';
  }
  if (lower.includes("timed out") || lower.includes("timeout")) {
    return 'Video download timed out due to slow/laggy internet connection. Click " Retry" to try downloading again.';
  }
  if (lower.includes("hardware encoder") || (lower.includes("ffmpeg") && (lower.includes("nvenc") || lower.includes("amf") || lower.includes("qsv")))) {
    return 'GPU hardware encoder failed. Please switch Video Encoder to "Universal CPU (libx264)" in Studio Settings.';
  }
  if (lower.includes("no space left") || lower.includes("disk full") || lower.includes("out of disk")) {
    return 'Disk storage is full. Please click " Clear Temp" to free up storage space.';
  }
  if (lower.includes("whisper") || lower.includes("transcribe")) {
    return 'Word transcription failed. Check your audio track or switch subtitle style to none.';
  }
  if (lower.includes("ffmpeg") || lower.includes("filter_complex")) {
    return 'FFmpeg video rendering failed during composition. Check error details below.';
  }
  return rawMsg.length > 140 ? rawMsg.slice(0, 140) + '...' : rawMsg;
}

const ClipRenderErrorBox: React.FC<{ errorMessage: string; t: any; onRetry?: () => void }> = ({ errorMessage, t, onRetry }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(errorMessage);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const friendly = getFriendlyErrorMessage(errorMessage);

  return (
    <div
      style={{
        marginTop: '0.4rem',
        padding: '0.55rem 0.75rem',
        background: "rgba(56, 189, 248, 0.08)",
        border: "1px solid rgba(56, 189, 248, 0.18)",
        borderRadius: '7px',
        fontSize: '0.72rem',
        color: "#c53b3b",
        display: 'flex',
        flexDirection: 'column',
        gap: '0.35rem',
        lineHeight: 1.4,
        wordBreak: 'break-word',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.6rem' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.4rem' }}>
          <span style={{ fontSize: '0.9rem', flexShrink: 0 }}><Icon name="warning" /></span>
          <span style={{ fontWeight: 600, color: "#c53b3b" }}>{friendly}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexShrink: 0 }}>
          {onRetry && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRetry();
              }}
              style={{
                background: "var(--bg-surface-hover)",
                border: '1px solid rgba(245, 158, 11, 0.6)',
                borderRadius: '4px',
                color: "var(--text-primary)",
                fontSize: '0.65rem',
                padding: '2px 8px',
                cursor: 'pointer',
                fontWeight: 700,
                transition: 'all 0.2s ease',
                boxShadow: "none",
              }}
              title="Retry rendering this clip"
            >
              {t.studio.retryClipBtn || ' Retry'}
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            style={{
              background: copied ? 'rgba(16, 185, 129, 0.2)' : "rgba(255, 255, 255, 0.06)",
              border: `1px solid ${copied ? 'rgba(16, 185, 129, 0.4)' : "rgba(255, 255, 255, 0.09)"}`,
              borderRadius: '4px',
              color: copied ? "#18865b" : "var(--text-primary)",
              fontSize: '0.65rem',
              padding: '2px 7px',
              cursor: 'pointer',
              fontWeight: 600,
              transition: 'all 0.2s ease',
            }}
            title="Copy full error details"
          >
            {copied ? (t.studio.copiedErrorBtn || '✓ Copied!') : (t.studio.copyErrorBtn || ' Copy')}
          </button>
        </div>
      </div>

      <details style={{ fontSize: '0.67rem', color: "var(--text-primary)", marginTop: '0.15rem' }}>
        <summary style={{ cursor: 'pointer', color: "var(--text-primary)", userSelect: 'none', fontWeight: 500 }}>
          {t.studio.errorDetails || 'Technical Log Details'}
        </summary>
        <pre
          style={{
            margin: '0.35rem 0 0 0',
            padding: '0.4rem 0.55rem',
            background: "var(--bg-inset)",
            border: "1px solid rgba(56, 189, 248, 0.18)",
            borderRadius: '4px',
            color: "#c53b3b",
            fontSize: '0.65rem',
            fontFamily: 'Consolas, Monaco, monospace',
            whiteSpace: 'pre-wrap',
            maxHeight: '130px',
            overflowY: 'auto',
          }}
        >
          {errorMessage}
        </pre>
      </details>
    </div>
  );
};

export const STUDIO_PREFS_KEY = 'cheat_clip_studio_preferences';

export interface StudioPreferences {
  aspectRatio?: AspectRatioOption;
  backgroundStyle?: BackgroundStyle;
  enableFaceTracking?: boolean;
  streamerPreset?: StreamerPreset;
  facecamPosition?: FacecamPosition;
  facecamPanX?: number;
  manualFramingPercent?: number;
  facecamPanY?: number;
  facecamZoom?: number;
  titlePosition?: TitlePosition;
  captionStyle?: CaptionStyle;
  captionFont?: CaptionFont;
  titleFont?: CaptionFont;
  fontSize?: FontSizeOption;
  fontSizePx?: number;
  titleFontSize?: FontSizeOption;
  titleFontSizePx?: number;
  textCase?: TextCaseOption;
  titleTextCase?: TextCaseOption;
  subtitlePositionMode?: SubtitlePositionMode;
  subtitleAnimation?: SubtitleAnimationOption;
  subtitleTranslateTo?: string;
  subtitlePrimaryColor?: string;
  subtitleHighlightColor?: string;
  subtitleOutlineColor?: string;
  subtitleOutlineWidth?: number;
  titleDuration?: TitleDurationOption;
  originalAudioVolume?: number;
  hardwareAccel?: HardwareAccelOption;
  titleYPercent?: number;
  subtitleXPercent?: number;
  subtitleYPercent?: number;
  subtitleCenterYPercent?: number;
  isCustomTitleY?: boolean;
  hookTemplate?: HookTemplateOption;
  hookAnimation?: HookAnimationOption;
  hookKicker?: string;
  hookSource?: string;
  hookHighlightLine?: HookHighlightLineOption;
  hookVisualPreset?: HookVisualPresetOption;
  hookVisualColor?: string;
  enableHookReorder?: boolean;
  hookTransition?: HookTransitionOption;
  videoMotion?: VideoMotionOption;
  videoFilter?: VideoFilterOption;
  videoFilterIntensity?: number;
  bgmVolume?: number;
  hookSfxVolume?: number;
  renderMode?: 'separate' | 'merged';
  fileNamePrefix?: string;
  fileNameSuffix?: string;
  titlePrefix?: string;
  titleSuffix?: string;
  watermarkEnabled?: boolean;
  watermarkType?: 'image' | 'text';
  watermarkImageFileName?: string;
  watermarkImageFilePath?: string;
  watermarkImageUrl?: string;
  watermarkText?: string;
  watermarkSize?: number;
  watermarkOpacity?: number;
  watermarkX?: number;
  watermarkY?: number;
  ctaEnabled?: boolean;
  ctaPosterFilePath?: string;
  ctaPosterUrl?: string;
  ctaDuration?: number;
  ctaText?: string;
}

export interface VideoLayoutTemplate {
  id: string;
  name: string;
  icon: string;
  desc: string;
  isCustom?: boolean;
  config: Partial<StudioPreferences>;
}

export const CUSTOM_TEMPLATES_STORAGE_KEY = 'cheat_clip_custom_layout_templates';

export const BUILTIN_LAYOUT_TEMPLATES: VideoLayoutTemplate[] = [
  {
    id: 'podcast_blur_logo',
    name: 'Podcast Blur BG',
    icon: '🎙️',
    desc: 'Video 16:9 utuh di tengah + blur, anti geser & logo atas',
    config: {
      aspectRatio: '16:9',
      backgroundStyle: 'blurred',
      streamerPreset: 'none',
      enableFaceTracking: false,
      titlePosition: 'auto',
      subtitlePositionMode: 'bottom',
      watermarkEnabled: true,
      watermarkX: 50,
      watermarkY: 6,
      watermarkSize: 16,
    },
  },
  {
    id: 'shorts_face',
    name: 'Face 9:16 AI',
    icon: '📱',
    desc: 'Potret penuh layar dengan pelacakan wajah pembicara',
    config: {
      aspectRatio: '9:16',
      backgroundStyle: 'black',
      streamerPreset: 'none',
      enableFaceTracking: true,
      titlePosition: 'auto',
      subtitlePositionMode: 'bottom',
      watermarkEnabled: true,
      watermarkX: 50,
      watermarkY: 6,
      watermarkSize: 16,
    },
  },
  {
    id: 'podcast_split_2',
    name: 'Podcast Dual Split',
    icon: '👥',
    desc: '2 pembicara atas-bawah penuh (kiri di atas, kanan di bawah)',
    config: {
      aspectRatio: '9:16',
      backgroundStyle: 'black',
      streamerPreset: 'split_dual',
      enableFaceTracking: false,
      titlePosition: 'auto',
      subtitlePositionMode: 'center',
      subtitleCenterYPercent: 50,
      watermarkEnabled: true,
      watermarkX: 50,
      watermarkY: 5,
      watermarkSize: 15,
    },
  },
  {
    id: 'split_gaming',
    name: 'Gaming Split Cam',
    icon: '🎮',
    desc: 'Webcam streamer atas + gameplay penuh di bawah',
    config: {
      aspectRatio: '9:16',
      streamerPreset: 'split_top_cam',
      facecamPosition: 'bottom_right',
      facecamPanX: 86,
      facecamPanY: 82,
      facecamZoom: 2.8,
      watermarkEnabled: true,
      watermarkX: 84,
      watermarkY: 6,
      watermarkSize: 15,
    },
  },
  {
    id: 'reaction_pip',
    name: 'Reaction PiP',
    icon: '📺',
    desc: 'Konten utama 16:9 blur + facecam kotak mengambang',
    config: {
      aspectRatio: '16:9',
      backgroundStyle: 'blurred',
      streamerPreset: 'pip_corner',
      watermarkEnabled: true,
      watermarkX: 50,
      watermarkY: 6,
      watermarkSize: 16,
    },
  },
  {
    id: 'split_broll',
    name: 'Viral B-Roll Split',
    icon: '🎬',
    desc: 'Pembicara atas + footage B-Roll / gameplay bawah',
    config: {
      aspectRatio: '9:16',
      streamerPreset: 'split_broll',
      watermarkEnabled: true,
      watermarkX: 50,
      watermarkY: 6,
      watermarkSize: 16,
    },
  },
  {
    id: 'square_feed',
    name: 'Square 1:1',
    icon: '⬛',
    desc: 'Format kotak 1:1 IG/FB/LinkedIn + blur ambien',
    config: {
      aspectRatio: '1:1',
      backgroundStyle: 'blurred',
      streamerPreset: 'none',
      watermarkEnabled: true,
      watermarkX: 50,
      watermarkY: 6,
      watermarkSize: 16,
    },
  },
  {
    id: 'landscape_hd',
    name: 'Landscape 16:9',
    icon: '🖥️',
    desc: 'Full HD horizontal 1920×1080 YouTube standar',
    config: {
      aspectRatio: '16:9_landscape',
      streamerPreset: 'none',
      watermarkEnabled: true,
      watermarkX: 90,
      watermarkY: 8,
      watermarkSize: 12,
    },
  },
];

export const DEFAULT_STUDIO_PREFS: Required<StudioPreferences> = {
  aspectRatio: '9:16',
  backgroundStyle: 'black',
  enableFaceTracking: true,
  streamerPreset: 'none',
  facecamPosition: 'auto',
  facecamPanX: 14,
  manualFramingPercent: 50,
  facecamPanY: 82,
  facecamZoom: 2.8,
  titlePosition: 'auto',
  captionStyle: 'viral_pop',
  captionFont: 'Outfit',
  titleFont: 'Outfit',
  fontSize: 'medium',
  fontSizePx: 75,
  titleFontSize: 'medium',
  titleFontSizePx: 75,
  textCase: 'uppercase',
  titleTextCase: 'uppercase',
  subtitlePositionMode: 'bottom',
  subtitleAnimation: 'editorial_kinetic',
  subtitleTranslateTo: 'none',
  subtitlePrimaryColor: '#ffffff',
  subtitleHighlightColor: '#FFE600',
  subtitleOutlineColor: '#000000',
  subtitleOutlineWidth: 3.5,
  titleDuration: 'entire',
  originalAudioVolume: 100,
  hardwareAccel: 'auto',
  titleYPercent: 17,
  subtitleXPercent: 50,
  subtitleYPercent: 21,
  subtitleCenterYPercent: 50,
  isCustomTitleY: false,
  hookTemplate: 'classic',
  hookAnimation: 'none',
  hookKicker: '',
  hookSource: '',
  hookHighlightLine: 'auto' as HookHighlightLineOption,
  hookVisualPreset: 'none',
  hookVisualColor: '#A855F7',
  enableHookReorder: true,
  hookTransition: 'fadewhite',
  videoMotion: 'none',
  videoFilter: 'none',
  videoFilterIntensity: 80,
  bgmVolume: 25,
  hookSfxVolume: 100,
  renderMode: 'separate',
  fileNamePrefix: '',
  fileNameSuffix: '',
  titlePrefix: '',
  titleSuffix: '',
  watermarkEnabled: true,
  watermarkType: 'image',
  watermarkImageFileName: 'donsclips_logo.png',
  watermarkImageFilePath: 'donsclips_logo.png',
  watermarkImageUrl: '/donsclips-logo.png',
  watermarkText: '',
  watermarkSize: 16,
  watermarkOpacity: 92,
  watermarkX: 50,
  watermarkY: 6,
  ctaEnabled: false,
  ctaPosterFilePath: '',
  ctaPosterUrl: '',
  ctaDuration: 2.5,
  ctaText: 'Follow & Cek Link di Bio!',
};

interface HookBannerVisualSpec {
  id: HookTemplateOption;
  label: string;
  tag?: string;
  family: 'floating' | 'card' | 'ribbon';
  btnBg: string;
  btnColor: string;
  btnBorder: string;
  cardBg?: string;
  cardBorder?: string;
  textColor: string;
  ribbonBg?: string;
  ribbonColor?: string;
  defaultKicker?: string;
  kickerBg?: string;
  kickerColor?: string;
  sourceColor?: string;
  accentBar?: string;
  isLight?: boolean;
}

const HOOK_BANNER_SPECS: HookBannerVisualSpec[] = [
  {
    id: 'classic',
    label: 'Putih Bersih',
    family: 'floating',
    btnBg: 'rgba(255,255,255,0.08)',
    btnColor: '#fff',
    btnBorder: 'rgba(255,255,255,0.2)',
    textColor: '#ffffff',
  },
  {
    id: 'yellow_highlight',
    label: 'Stabilo Kuning',
    tag: 'HOT',
    family: 'ribbon',
    btnBg: 'linear-gradient(90deg, #111827 55%, #facc15 55%)',
    btnColor: '#ffffff',
    btnBorder: '#facc15',
    cardBg: 'rgba(10, 14, 23, 0.58)',
    cardBorder: 'none',
    textColor: '#ffffff',
    ribbonBg: '#facc15',
    ribbonColor: '#111827',
    kickerBg: '#facc15',
    kickerColor: '#111827',
    sourceColor: '#f1f5f9',
  },
  {
    id: 'red_ribbon',
    label: 'Sorot Merah',
    tag: 'VIRAL',
    family: 'ribbon',
    btnBg: 'linear-gradient(90deg, #0f172a 55%, #ef4444 55%)',
    btnColor: '#ffffff',
    btnBorder: '#ef4444',
    cardBg: 'rgba(15, 23, 42, 0.63)',
    cardBorder: 'none',
    textColor: '#ffffff',
    ribbonBg: '#ef4444',
    ribbonColor: '#ffffff',
    kickerBg: '#ef4444',
    kickerColor: '#ffffff',
    sourceColor: '#f8fafc',
  },
  {
    id: 'emerald_data',
    label: 'Fakta Hijau',
    tag: 'INFO',
    family: 'ribbon',
    btnBg: 'linear-gradient(90deg, #022c22 55%, #10b981 55%)',
    btnColor: '#ecfdf5',
    btnBorder: '#10b981',
    cardBg: 'rgba(2, 44, 34, 0.80)',
    cardBorder: 'none',
    textColor: '#ffffff',
    ribbonBg: '#10b981',
    ribbonColor: '#022c22',
    kickerBg: '#10b981',
    kickerColor: '#022c22',
    sourceColor: '#d1fae5',
  },
  {
    id: 'breaking_ticker',
    label: 'Breaking News',
    tag: 'NEWS',
    family: 'card',
    btnBg: 'linear-gradient(90deg, #dc2626 28%, #0f172a 28%)',
    btnColor: '#ffffff',
    btnBorder: '#ef4444',
    cardBg: 'linear-gradient(180deg, rgba(15,23,42,0.94) 0%, rgba(30,41,59,0.94) 100%)',
    cardBorder: '1.5px solid rgba(239, 68, 68, 0.92)',
    textColor: '#ffffff',
    defaultKicker: 'BREAKING NEWS',
    kickerBg: '#dc2626',
    kickerColor: '#ffffff',
    sourceColor: '#e2e8f0',
    accentBar: '#ef4444',
  },
  {
    id: 'podcast_quote',
    label: 'Podcast Quote',
    tag: 'KLIP',
    family: 'card',
    btnBg: 'linear-gradient(90deg, #f59e0b 14%, #111827 14%)',
    btnColor: '#fef3c7',
    btnBorder: '#f59e0b',
    cardBg: 'linear-gradient(180deg, rgba(15,23,42,0.92) 0%, rgba(17,24,39,0.92) 100%)',
    cardBorder: '1px solid rgba(255,255,255,0.28)',
    textColor: '#f8fafc',
    defaultKicker: 'PODCAST CLIP',
    kickerBg: '#f59e0b',
    kickerColor: '#111827',
    sourceColor: '#fde68a',
    accentBar: '#f59e0b',
  },
  {
    id: 'paper_note',
    label: 'Kartu Artikel',
    tag: 'CLEAN',
    family: 'card',
    btnBg: '#f8fafc',
    btnColor: '#0f172a',
    btnBorder: '#94a3b8',
    cardBg: 'linear-gradient(180deg, rgba(248,250,252,0.96) 0%, rgba(241,245,249,0.96) 100%)',
    cardBorder: '1.5px solid #cbd5e1',
    textColor: '#0f172a',
    ribbonBg: '#fde047',
    ribbonColor: '#0f172a',
    kickerBg: '#2563eb',
    kickerColor: '#ffffff',
    sourceColor: '#475569',
    isLight: true,
  },
  {
    id: 'clean_dark',
    label: 'Dark Pill',
    family: 'card',
    btnBg: 'rgba(15,23,42,0.9)',
    btnColor: '#f8fafc',
    btnBorder: 'rgba(255,255,255,0.25)',
    cardBg: 'rgba(15, 23, 42, 0.88)',
    cardBorder: '1px solid rgba(255,255,255,0.28)',
    textColor: '#ffffff',
    kickerBg: '#38bdf8',
    kickerColor: '#0f172a',
    sourceColor: '#cbd5e1',
  },
  {
    id: 'gaming_purple',
    label: 'Gaming Box Ungu',
    family: 'card',
    btnBg: 'linear-gradient(90deg, #0f172a, #9333ea)',
    btnColor: '#fff',
    btnBorder: '#c084fc',
    cardBg: 'linear-gradient(180deg, rgba(15,23,42,0.92) 0%, rgba(147,51,234,0.92) 100%)',
    cardBorder: '1px solid rgba(255,255,255,0.3)',
    textColor: '#ffffff',
    kickerBg: '#c084fc',
    kickerColor: '#0f172a',
    sourceColor: '#e9d5ff',
  },
  {
    id: 'news_red',
    label: 'Merah Solid',
    family: 'card',
    btnBg: 'linear-gradient(90deg, #dc2626, #991b1b)',
    btnColor: '#fff',
    btnBorder: '#fca5a5',
    cardBg: 'linear-gradient(180deg, rgba(220,38,38,0.93) 0%, rgba(185,28,28,0.93) 100%)',
    cardBorder: '1px solid rgba(255,255,255,0.32)',
    textColor: '#ffffff',
    kickerBg: '#ffffff',
    kickerColor: '#b91c1c',
    sourceColor: '#fee2e2',
  },
  {
    id: 'neon_cyan',
    label: 'Neon Cyan',
    family: 'card',
    btnBg: '#082f49',
    btnColor: '#67e8f9',
    btnBorder: '#22d3ee',
    cardBg: 'rgba(8, 47, 73, 0.92)',
    cardBorder: '1.5px solid #22d3ee',
    textColor: '#67e8f9',
    kickerBg: '#22d3ee',
    kickerColor: '#082f49',
    sourceColor: '#a5f3fc',
  },
  {
    id: 'gold_box',
    label: 'Gold Highlight',
    family: 'card',
    btnBg: 'linear-gradient(90deg, #111827, #d97706)',
    btnColor: '#fef08a',
    btnBorder: '#fbbf24',
    cardBg: 'linear-gradient(180deg, rgba(17,24,39,0.93) 0%, rgba(180,83,9,0.93) 100%)',
    cardBorder: '1px solid rgba(251,191,36,0.7)',
    textColor: '#fef08a',
    kickerBg: '#fbbf24',
    kickerColor: '#111827',
    sourceColor: '#fef3c7',
  },
  {
    id: 'white_card',
    label: 'Kartu Putih',
    tag: 'CLEAN',
    family: 'card',
    btnBg: '#ffffff',
    btnColor: '#0f172a',
    btnBorder: '#e2e8f0',
    cardBg: 'linear-gradient(180deg, rgba(255,255,255,0.98) 0%, rgba(248,250,252,0.98) 100%)',
    cardBorder: '1.5px solid #e2e8f0',
    textColor: '#0f172a',
    kickerBg: '#0f172a',
    kickerColor: '#ffffff',
    sourceColor: '#475569',
    isLight: true,
  },
  {
    id: 'quote_bright',
    label: 'Kutipan Terang',
    tag: 'KLIP',
    family: 'card',
    btnBg: 'linear-gradient(90deg, #facc15 16%, #111827 16%)',
    btnColor: '#ffffff',
    btnBorder: '#facc15',
    cardBg: 'linear-gradient(180deg, rgba(17,24,39,0.94) 0%, rgba(30,41,59,0.94) 100%)',
    cardBorder: '1.5px solid rgba(250, 204, 21, 0.78)',
    textColor: '#ffffff',
    defaultKicker: '❝ KUTIPAN',
    kickerBg: '#facc15',
    kickerColor: '#111827',
    sourceColor: '#fde047',
    accentBar: '#facc15',
  },
  {
    id: 'slide_dynamic',
    label: 'Slide Dinamis',
    tag: 'HOT',
    family: 'ribbon',
    btnBg: 'linear-gradient(90deg, #facc15 50%, #0f172a 50%)',
    btnColor: '#ffffff',
    btnBorder: '#facc15',
    cardBg: 'rgba(15, 23, 42, 0.86)',
    cardBorder: 'none',
    textColor: '#ffffff',
    ribbonBg: '#facc15',
    ribbonColor: '#0f172a',
    kickerBg: '#facc15',
    kickerColor: '#0f172a',
    sourceColor: '#e2e8f0',
  },
  {
    id: 'glitch_pop',
    label: 'Glitch Neon',
    tag: 'VIRAL',
    family: 'card',
    btnBg: 'linear-gradient(90deg, #22d3ee, #ffffff, #f43f5e)',
    btnColor: '#0f172a',
    btnBorder: '#22d3ee',
    cardBg: 'linear-gradient(180deg, rgba(255,255,255,0.97) 0%, rgba(248,250,252,0.97) 100%)',
    cardBorder: '2px solid #22d3ee',
    textColor: '#0f172a',
    kickerBg: '#f43f5e',
    kickerColor: '#ffffff',
    sourceColor: '#334155',
    accentBar: '#f43f5e',
    isLight: true,
  },
  {
    id: 'typewriter_dark',
    label: 'Ketik Sorot',
    tag: 'NEW',
    family: 'card',
    btnBg: '#0f172a',
    btnColor: '#ffffff',
    btnBorder: '#94a3b8',
    cardBg: 'linear-gradient(180deg, rgba(15,23,42,0.95) 0%, rgba(2,6,23,0.95) 100%)',
    cardBorder: '1.5px solid rgba(148,163,184,0.55)',
    textColor: '#ffffff',
    ribbonBg: '#facc15',
    ribbonColor: '#0f172a',
    kickerBg: '#38bdf8',
    kickerColor: '#0f172a',
    sourceColor: '#cbd5e1',
  },
  {
    id: 'sticky_note',
    label: 'Catatan Kuning',
    tag: 'NOTE',
    family: 'card',
    btnBg: '#fde047',
    btnColor: '#0f172a',
    btnBorder: '#eab308',
    cardBg: 'linear-gradient(180deg, rgba(254,240,138,0.97) 0%, rgba(253,224,71,0.97) 100%)',
    cardBorder: '1.5px solid #eab308',
    textColor: '#0f172a',
    kickerBg: '#0f172a',
    kickerColor: '#fef08a',
    sourceColor: '#334155',
    accentBar: '#ef4444',
    isLight: true,
  },
  {
    id: 'sticker_bold',
    label: 'Stiker Putih',
    tag: 'POP',
    family: 'card',
    btnBg: '#ffffff',
    btnColor: '#0f172a',
    btnBorder: '#0f172a',
    cardBg: 'linear-gradient(180deg, rgba(255,255,255,0.99) 0%, rgba(241,245,249,0.99) 100%)',
    cardBorder: '2.5px solid #0f172a',
    textColor: '#0f172a',
    ribbonBg: '#f43f5e',
    ribbonColor: '#ffffff',
    kickerBg: '#facc15',
    kickerColor: '#0f172a',
    sourceColor: '#334155',
    isLight: true,
  },
  {
    id: 'chat_notif',
    label: 'Notif Chat',
    tag: 'CHAT',
    family: 'card',
    btnBg: '#f1f5f9',
    btnColor: '#0f172a',
    btnBorder: '#22c55e',
    cardBg: 'linear-gradient(180deg, rgba(241,245,249,0.96) 0%, rgba(226,232,240,0.96) 100%)',
    cardBorder: '1.5px solid #cbd5e1',
    textColor: '#0f172a',
    defaultKicker: '💬 PESAN BARU',
    kickerBg: '#22c55e',
    kickerColor: '#ffffff',
    sourceColor: '#475569',
    accentBar: '#22c55e',
    isLight: true,
  },
];

function getHookBannerSpec(id: HookTemplateOption | string): HookBannerVisualSpec {
  return HOOK_BANNER_SPECS.find(s => s.id === id) || HOOK_BANNER_SPECS[0];
}

function resolveHookHighlightLineIdx(lineCount: number, mode: HookHighlightLineOption = 'auto'): number | null {
  if (lineCount <= 0 || mode === 'none') return null;
  if (mode === '1' || mode === '2' || mode === '3') {
    return Math.min(lineCount - 1, Math.max(0, Number(mode) - 1));
  }
  if (lineCount >= 3) return Math.floor(lineCount / 2);
  if (lineCount === 2) return 1;
  return 0;
}

export function getFacecamConfig(
  pos: FacecamPosition,
  box?: { cx?: number; cy?: number; found?: boolean } | null,
  panX?: number,
  panY?: number,
  zoom?: number
) {
  if (panX !== undefined && panY !== undefined) {
    return { origin: `${panX}% ${panY}%`, zoom: zoom !== undefined ? zoom : 2.8 };
  }
  switch (pos) {
    case 'bottom_right':
      return { origin: '86% 82%', zoom: 2.8 };
    case 'bottom_left':
      return { origin: '14% 82%', zoom: 2.8 };
    case 'top_right':
      return { origin: '86% 18%', zoom: 2.8 };
    case 'top_left':
      return { origin: '14% 18%', zoom: 2.8 };
    case 'center':
      return { origin: '50% 35%', zoom: 2.3 };
    case 'auto':
    default:
      if (box && box.found && box.cx !== undefined && box.cy !== undefined) {
        return { origin: `${Math.round(box.cx * 100)}% ${Math.round(box.cy * 100)}%`, zoom: 2.8 };
      }
      return { origin: '14% 82%', zoom: 2.8 };
  }
}

export function getFacecamVideoStyle(panX: number, panY: number, zoom: number): React.CSSProperties {
  const z = Math.max(1.0, Math.min(5.0, zoom));
  const px = Math.max(0, Math.min(100, panX)) / 100;
  const py = Math.max(0, Math.min(100, panY)) / 100;

  // The 9:16 layout top webcam box is 1080x1040 (~1.03846).
  // Source video is 16:9 (~1.77778).
  const wRatio = z * (16 / 9) / (1080 / 1040);
  const hRatio = z;

  // Center crop at (px, py) matching FFmpeg cam_x / cam_y pixel-for-pixel:
  const leftPct = Math.min(0, Math.max(100 - wRatio * 100, 50 - px * wRatio * 100));
  const topPct = Math.min(0, Math.max(100 - hRatio * 100, 50 - py * hRatio * 100));

  return {
    position: 'absolute',
    width: `${(wRatio * 100).toFixed(2)}%`,
    height: `${(hRatio * 100).toFixed(2)}%`,
    left: `${leftPct.toFixed(2)}%`,
    top: `${topPct.toFixed(2)}%`,
    border: 'none',
    pointerEvents: 'none',
    transition: 'left 0.1s ease-out, top 0.1s ease-out, width 0.1s ease-out, height 0.1s ease-out',
  };
}

function getSavedStudioPreferences(): Partial<StudioPreferences> {
  try {
    const raw = localStorage.getItem(STUDIO_PREFS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Partial<StudioPreferences>;
  } catch (e) {
    console.warn('Failed to parse studio preferences from localStorage:', e);
    return {};
  }
}

export const ClipStudioSection: React.FC<ClipStudioSectionProps> = ({
  analysisMode,
  defaultFacecamPosition,
  videoUrl,
  videoId,
  transcript,
  transcriptLanguage = 'id',
  allClips,
  markedClips,
  activeClip,
  onStartRender,
  isRendering,
  onToggleMarkClip,
  onToggleAllClips,
  batchProgress,
  onDismissProgress,
  onRetryClip,
  onOpenCookiesModal,
  footballVersions,
  footballHighlights = [],
}) => {
  const { t, language } = useLanguage();
  const isYouTube = !videoId?.startsWith('upload_') && !videoId?.startsWith('gdrive_') && !videoUrl?.includes('/api/video');
  const [hasCookies, setHasCookies] = useState<boolean>(() => hasStoredCookies());

  useEffect(() => {
    const handleCookieChange = () => setHasCookies(hasStoredCookies());
    window.addEventListener('storage', handleCookieChange);
    window.addEventListener('cheatclip_cookies_updated', handleCookieChange);
    return () => {
      window.removeEventListener('storage', handleCookieChange);
      window.removeEventListener('cheatclip_cookies_updated', handleCookieChange);
    };
  }, []);

  // Directly reflect marked clips (supports selecting 0 clips)
  const [regularSelectedClips, setSelectedClips] = useState<ViralClip[]>(markedClips);
  const selectedClips = footballVersions ? allClips : regularSelectedClips;
  const [footballPreviewIndex, setFootballPreviewIndex] = useState(0);
  const [previewClipIndex, setPreviewClipIndex] = useState<number>(0);

  const [aspectRatio, setAspectRatio] = useState<AspectRatioOption>(() => getSavedStudioPreferences().aspectRatio ?? DEFAULT_STUDIO_PREFS.aspectRatio);
  const [backgroundStyle, setBackgroundStyle] = useState<BackgroundStyle>(() => getSavedStudioPreferences().backgroundStyle ?? DEFAULT_STUDIO_PREFS.backgroundStyle);
  const [enableFaceTracking, setEnableFaceTracking] = useState<boolean>(() => getSavedStudioPreferences().enableFaceTracking ?? DEFAULT_STUDIO_PREFS.enableFaceTracking);
  const [streamerPreset, setStreamerPreset] = useState<StreamerPreset>(() => {
    if (analysisMode === 'gaming') return 'split_top_cam';
    return getSavedStudioPreferences().streamerPreset ?? DEFAULT_STUDIO_PREFS.streamerPreset;
  });
  const [facecamPosition, setFacecamPosition] = useState<FacecamPosition>(() => {
    if (analysisMode === 'gaming' && defaultFacecamPosition) return defaultFacecamPosition;
    return getSavedStudioPreferences().facecamPosition ?? DEFAULT_STUDIO_PREFS.facecamPosition;
  });
  const [facecamPanX, setFacecamPanX] = useState<number>(() => {
    const saved = getSavedStudioPreferences().facecamPanX;
    if (saved !== undefined) return saved;
    const pos = analysisMode === 'gaming' && defaultFacecamPosition ? defaultFacecamPosition : (getSavedStudioPreferences().facecamPosition ?? 'bottom_left');
    return pos === 'bottom_right' || pos === 'top_right' ? 86 : (pos === 'center' ? 50 : 14);
  });
  const [facecamPanY, setFacecamPanY] = useState<number>(() => {
    const saved = getSavedStudioPreferences().facecamPanY;
    if (saved !== undefined) return saved;
    const pos = analysisMode === 'gaming' && defaultFacecamPosition ? defaultFacecamPosition : (getSavedStudioPreferences().facecamPosition ?? 'bottom_left');
    return pos === 'top_left' || pos === 'top_right' ? 18 : (pos === 'center' ? 35 : 82);
  });
  const [facecamZoom, setFacecamZoom] = useState<number>(() => getSavedStudioPreferences().facecamZoom ?? 2.8);
  const [manualFramingPercent, setManualFramingPercent] = useState<number>(() => getSavedStudioPreferences().manualFramingPercent ?? 50);

  const handleSelectFacecamPreset = (pos: FacecamPosition) => {
    setFacecamPosition(pos);
    if (pos === 'bottom_left') {
      setFacecamPanX(14);
      setFacecamPanY(82);
      setFacecamZoom(2.8);
    } else if (pos === 'bottom_right') {
      setFacecamPanX(86);
      setFacecamPanY(82);
      setFacecamZoom(2.8);
    } else if (pos === 'top_left') {
      setFacecamPanX(14);
      setFacecamPanY(18);
      setFacecamZoom(2.8);
    } else if (pos === 'top_right') {
      setFacecamPanX(86);
      setFacecamPanY(18);
      setFacecamZoom(2.8);
    } else if (pos === 'center') {
      setFacecamPanX(50);
      setFacecamPanY(35);
      setFacecamZoom(2.3);
    } else if (pos === 'auto') {
      if (faceBox && faceBox.found && faceBox.cx !== undefined && faceBox.cy !== undefined) {
        setFacecamPanX(Math.round(faceBox.cx * 100));
        setFacecamPanY(Math.round(faceBox.cy * 100));
      } else {
        setFacecamPanX(14);
        setFacecamPanY(82);
      }
      setFacecamZoom(2.8);
    }
  };
  const [titlePrefix, setTitlePrefix] = useState<string>(() => getSavedStudioPreferences().titlePrefix ?? DEFAULT_STUDIO_PREFS.titlePrefix);
  const [titleSuffix, setTitleSuffix] = useState<string>(() => getSavedStudioPreferences().titleSuffix ?? DEFAULT_STUDIO_PREFS.titleSuffix);
  const [customClipTitles, setCustomClipTitles] = useState<Record<string, string>>({});
  const [clipFramingKeyframesMap, setClipFramingKeyframesMap] = useState<Record<string, FramingKeyframe[]>>({});
  const [timelineZoom, setTimelineZoom] = useState<number>(1);
  const [isScrubbingTimeline, setIsScrubbingTimeline] = useState<boolean>(false);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const timelineTrackCanvasRef = useRef<HTMLDivElement | null>(null);
  const [clipSubtitlesMap, setClipSubtitlesMap] = useState<Record<string, {
    cues: SubtitleCue[];
    originalCues?: SubtitleCue[];
    translatedTo?: string;
    source: 'whisper' | 'transcript' | 'edited';
    loading?: boolean;
    error?: string;
  }>>({});
  const [subtitleTranslateTo, setSubtitleTranslateTo] = useState<string>(
    () => getSavedStudioPreferences().subtitleTranslateTo ?? DEFAULT_STUDIO_PREFS.subtitleTranslateTo ?? 'none'
  );
  const [isTranslatingSubs, setIsTranslatingSubs] = useState<boolean>(false);
  const [customClipCaptions, setCustomClipCaptions] = useState<Record<string, string>>({});
  const [customClipHashtags, setCustomClipHashtags] = useState<Record<string, string>>({});
  const [studioCopyToast, setStudioCopyToast] = useState<string>('');
  const handleCopyStudioText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setStudioCopyToast(`✓ ${label} disalin!`);
      window.setTimeout(() => setStudioCopyToast(''), 2200);
    } catch {
      setStudioCopyToast(`Gagal menyalin ${label}`);
      window.setTimeout(() => setStudioCopyToast(''), 2200);
    }
  };
  const autoRequestedSubKeysRef = useRef<Set<string>>(new Set());
  const subtitleEditorCardRef = useRef<HTMLDivElement | null>(null);
  const [regularTitlePosition, setTitlePosition] = useState<TitlePosition>(() => getSavedStudioPreferences().titlePosition ?? DEFAULT_STUDIO_PREFS.titlePosition);
  const titlePosition = footballVersions ? 'none' : regularTitlePosition;
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle>(() => getSavedStudioPreferences().captionStyle ?? DEFAULT_STUDIO_PREFS.captionStyle);
  const [lastActiveCaptionStyle, setLastActiveCaptionStyle] = useState<CaptionStyle>(() => {
    const cap = getSavedStudioPreferences().captionStyle ?? DEFAULT_STUDIO_PREFS.captionStyle;
    return cap !== 'none' ? cap : 'viral_pop';
  });
  const [captionFont, setCaptionFont] = useState<CaptionFont>(() => getSavedStudioPreferences().captionFont ?? DEFAULT_STUDIO_PREFS.captionFont);
  const [titleFont, setTitleFont] = useState<CaptionFont>(() => getSavedStudioPreferences().titleFont ?? DEFAULT_STUDIO_PREFS.titleFont);
  const [fontSize, setFontSize] = useState<FontSizeOption>(() => getSavedStudioPreferences().fontSize ?? DEFAULT_STUDIO_PREFS.fontSize);
  const [fontSizePx, setFontSizePx] = useState<number>(() => getSavedStudioPreferences().fontSizePx ?? DEFAULT_STUDIO_PREFS.fontSizePx);
  const [titleFontSize, setTitleFontSize] = useState<FontSizeOption>(() => getSavedStudioPreferences().titleFontSize ?? DEFAULT_STUDIO_PREFS.titleFontSize);
  const [titleFontSizePx, setTitleFontSizePx] = useState<number>(() => getSavedStudioPreferences().titleFontSizePx ?? DEFAULT_STUDIO_PREFS.titleFontSizePx);
  const [textCase, setTextCase] = useState<TextCaseOption>(() => getSavedStudioPreferences().textCase ?? DEFAULT_STUDIO_PREFS.textCase);
  const [titleTextCase, setTitleTextCase] = useState<TextCaseOption>(() => getSavedStudioPreferences().titleTextCase ?? DEFAULT_STUDIO_PREFS.titleTextCase);
  const [subtitleAnimation, setSubtitleAnimation] = useState<SubtitleAnimationOption>(
    () => getSavedStudioPreferences().subtitleAnimation ?? DEFAULT_STUDIO_PREFS.subtitleAnimation
  );
  const [subtitlePrimaryColor, setSubtitlePrimaryColor] = useState<string>(
    () => getSavedStudioPreferences().subtitlePrimaryColor ?? DEFAULT_STUDIO_PREFS.subtitlePrimaryColor
  );
  const [subtitleHighlightColor, setSubtitleHighlightColor] = useState<string>(
    () => getSavedStudioPreferences().subtitleHighlightColor ?? DEFAULT_STUDIO_PREFS.subtitleHighlightColor
  );
  const [subtitleOutlineColor, setSubtitleOutlineColor] = useState<string>(
    () => getSavedStudioPreferences().subtitleOutlineColor ?? DEFAULT_STUDIO_PREFS.subtitleOutlineColor
  );
  const [subtitleOutlineWidth, setSubtitleOutlineWidth] = useState<number>(
    () => getSavedStudioPreferences().subtitleOutlineWidth ?? DEFAULT_STUDIO_PREFS.subtitleOutlineWidth
  );

  // Multi-Segment Merged Render Mode
  const [regularRenderMode, setRenderMode] = useState<'separate' | 'merged'>(() => getSavedStudioPreferences().renderMode ?? DEFAULT_STUDIO_PREFS.renderMode);
  const renderMode = footballVersions ? 'merged' : regularRenderMode;
  const [compilationTitle, setCompilationTitle] = useState<string>('');
  const [studioCategory, setStudioCategory] = useState<'hook' | 'caption' | 'layout' | 'visual' | 'export' | 'all'>('hook');
  const [hookTemplate, setHookTemplate] = useState<HookTemplateOption>(() => getSavedStudioPreferences().hookTemplate ?? DEFAULT_STUDIO_PREFS.hookTemplate);
  const [hookAnimation, setHookAnimation] = useState<HookAnimationOption>(() => getSavedStudioPreferences().hookAnimation ?? DEFAULT_STUDIO_PREFS.hookAnimation);
  const [hookAnimPreviewNonce, setHookAnimPreviewNonce] = useState<number>(0);
  const [hookKicker, setHookKicker] = useState<string>(() => getSavedStudioPreferences().hookKicker ?? DEFAULT_STUDIO_PREFS.hookKicker);
  const [hookSource, setHookSource] = useState<string>(() => getSavedStudioPreferences().hookSource ?? DEFAULT_STUDIO_PREFS.hookSource);
  const [hookHighlightLine, setHookHighlightLine] = useState<HookHighlightLineOption>(() => getSavedStudioPreferences().hookHighlightLine ?? DEFAULT_STUDIO_PREFS.hookHighlightLine);
  const [hookVisualPreset, setHookVisualPreset] = useState<HookVisualPresetOption>(() => getSavedStudioPreferences().hookVisualPreset ?? DEFAULT_STUDIO_PREFS.hookVisualPreset);
  const [hookVisualColor, setHookVisualColor] = useState<string>(() => getSavedStudioPreferences().hookVisualColor ?? DEFAULT_STUDIO_PREFS.hookVisualColor);
  const [hookVisualCategory, setHookVisualCategory] = useState<'all' | 'komik' | 'berita' | 'bersih'>('all');
  const [videoFilter, setVideoFilter] = useState<VideoFilterOption>(() => getSavedStudioPreferences().videoFilter ?? DEFAULT_STUDIO_PREFS.videoFilter);
  const [videoFilterIntensity, setVideoFilterIntensity] = useState<number>(() => getSavedStudioPreferences().videoFilterIntensity ?? DEFAULT_STUDIO_PREFS.videoFilterIntensity);
  const [applyAllToast, setApplyAllToast] = useState<string>('');
  const [draggingOverlay, setDraggingOverlay] = useState<'title' | 'subtitle' | 'watermark' | null>(null);
  const [showSafeZone, setShowSafeZone] = useState<'off' | 'tiktok' | 'reels' | 'shorts'>('off');
  const [hookTemplateFilter, setHookTemplateFilter] = useState<'all' | 'popular'>('all');
  const [isAutoDetectingCamera, setIsAutoDetectingCamera] = useState<boolean>(false);
  const [autoCameraStatus, setAutoCameraStatus] = useState<string>('');
  const [enableHookReorder, setEnableHookReorder] = useState<boolean>(true);
  const [hookTransition, setHookTransition] = useState<HookTransitionOption>(() => getSavedStudioPreferences().hookTransition ?? DEFAULT_STUDIO_PREFS.hookTransition);
  const [videoMotion, setVideoMotion] = useState<VideoMotionOption>(() => getSavedStudioPreferences().videoMotion ?? DEFAULT_STUDIO_PREFS.videoMotion);
  const [customHookReorderMap, setCustomHookReorderMap] = useState<Record<string, { start: number; end: number }>>({});
  const [hookPreviewPhase, setHookPreviewPhase] = useState<'idle' | 'opening' | 'transition'>('idle');
  const hookFlowPreviewRef = useRef<{ active: boolean; hookEnd: number; clipStart: number; txFired: boolean }>({
    active: false,
    hookEnd: 0,
    clipStart: 0,
    txFired: false,
  });

  const [customLayoutTemplates, setCustomLayoutTemplates] = useState<VideoLayoutTemplate[]>(() => {
    try {
      const raw = localStorage.getItem(CUSTOM_TEMPLATES_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [activeTemplateId, setActiveTemplateId] = useState<string>('');
  const [isAddingTemplate, setIsAddingTemplate] = useState<boolean>(false);
  const [newTemplateName, setNewTemplateName] = useState<string>('');

  const persistCustomTemplates = (templates: VideoLayoutTemplate[]) => {
    setCustomLayoutTemplates(templates);
    try {
      localStorage.setItem(CUSTOM_TEMPLATES_STORAGE_KEY, JSON.stringify(templates));
    } catch (e) {
      console.warn('Failed to save custom layout templates:', e);
    }
  };

  const handleApplyLayoutTemplate = (tpl: VideoLayoutTemplate) => {
    const cfg = tpl.config;
    const nextRatio = cfg.aspectRatio ?? aspectRatio;
    const nextPreset = cfg.streamerPreset ?? 'none';
    setStreamerPreset(nextPreset);
    setAspectRatio(nextRatio);
    if (cfg.backgroundStyle) setBackgroundStyle(cfg.backgroundStyle);
    if (cfg.enableFaceTracking !== undefined) setEnableFaceTracking(cfg.enableFaceTracking);
    if (cfg.facecamPosition) setFacecamPosition(cfg.facecamPosition);
    if (cfg.facecamPanX !== undefined) setFacecamPanX(cfg.facecamPanX);
    if (cfg.manualFramingPercent !== undefined) setManualFramingPercent(cfg.manualFramingPercent);
    if (cfg.facecamPanY !== undefined) setFacecamPanY(cfg.facecamPanY);
    if (cfg.facecamZoom !== undefined) setFacecamZoom(cfg.facecamZoom);
    if (nextPreset === 'split_broll') setBrollEnabled(true);

    const defaults = getDefaultPositions(nextRatio, titleLineCount, nextPreset);
    setTitleYPercent(cfg.titleYPercent ?? defaults.titleY);
    setSubtitleXPercent(cfg.subtitleXPercent ?? 50);
    setSubtitleYPercent(cfg.subtitleYPercent ?? defaults.subtitleY);
    setSubtitleCenterYPercent(cfg.subtitleCenterYPercent ?? defaults.subCenterY);
    setIsCustomTitleY(cfg.titleYPercent !== undefined);

    if (cfg.titlePosition) setTitlePosition(cfg.titlePosition);
    if (cfg.subtitlePositionMode) setSubtitlePositionMode(cfg.subtitlePositionMode);
    if (cfg.captionStyle) setCaptionStyle(cfg.captionStyle);
    if (cfg.captionFont) setCaptionFont(cfg.captionFont);
    if (cfg.subtitleAnimation) setSubtitleAnimation(cfg.subtitleAnimation);
    if (cfg.hookTemplate) setHookTemplate(cfg.hookTemplate);
    if (cfg.hookAnimation) setHookAnimation(cfg.hookAnimation);
    if (cfg.hookKicker !== undefined) setHookKicker(cfg.hookKicker);
    if (cfg.hookSource !== undefined) setHookSource(cfg.hookSource);
    if (cfg.hookHighlightLine) setHookHighlightLine(cfg.hookHighlightLine);
    if (cfg.hookVisualPreset) setHookVisualPreset(cfg.hookVisualPreset);
    if (cfg.hookVisualColor) setHookVisualColor(cfg.hookVisualColor);
    if (cfg.videoFilter) setVideoFilter(cfg.videoFilter);
    if (cfg.videoFilterIntensity !== undefined) setVideoFilterIntensity(cfg.videoFilterIntensity);
    if (cfg.watermarkEnabled !== undefined) setWatermarkEnabled(cfg.watermarkEnabled);
    if (cfg.watermarkSize !== undefined) setWatermarkSize(cfg.watermarkSize);
    if (cfg.watermarkX !== undefined) setWatermarkX(cfg.watermarkX);
    if (cfg.watermarkY !== undefined) setWatermarkY(cfg.watermarkY);
    if (cfg.watermarkOpacity !== undefined) setWatermarkOpacity(cfg.watermarkOpacity);

    setActiveTemplateId(tpl.id);
    setStudioCategory('layout');
  };

  const handleSaveCustomTemplate = () => {
    const cleanName = newTemplateName.trim();
    if (!cleanName) return;
    const newTpl: VideoLayoutTemplate = {
      id: `custom_${Date.now()}`,
      name: cleanName,
      icon: '⭐',
      desc: `${aspectRatio} · ${streamerPreset === 'none' ? backgroundStyle : streamerPreset}`,
      isCustom: true,
      config: {
        aspectRatio,
        backgroundStyle,
        enableFaceTracking,
        streamerPreset,
        facecamPosition,
        facecamPanX,
        manualFramingPercent,
        facecamPanY,
        facecamZoom,
        titlePosition: regularTitlePosition,
        titleYPercent: safeTitleY,
        subtitlePositionMode,
        subtitleXPercent,
        subtitleYPercent: safeSubtitleY,
        subtitleCenterYPercent: safeSubCenterY,
        captionStyle,
        captionFont,
        subtitleAnimation,
        hookTemplate,
        hookAnimation,
        hookKicker,
        hookSource,
        hookHighlightLine,
        hookVisualPreset,
        hookVisualColor,
        videoFilter,
        videoFilterIntensity,
        watermarkEnabled,
        watermarkSize,
        watermarkOpacity,
        watermarkX,
        watermarkY,
      },
    };
    const next = [...customLayoutTemplates, newTpl];
    persistCustomTemplates(next);
    setActiveTemplateId(newTpl.id);
    setNewTemplateName('');
    setIsAddingTemplate(false);
  };

  const handleDeleteCustomTemplate = (id: string) => {
    const next = customLayoutTemplates.filter(t => t.id !== id);
    persistCustomTemplates(next);
    if (activeTemplateId === id) setActiveTemplateId('');
  };

  // Custom Font Library State
  const [availableFonts, setAvailableFonts] = useState<FontItem[]>([
    { name: 'Outfit', is_custom: false },
    { name: 'Montserrat', is_custom: false },
    { name: 'Inter', is_custom: false },
    { name: 'Impact', is_custom: false },
    { name: 'Bebas Neue', is_custom: false },
    { name: 'Anton', is_custom: false },
    { name: 'Poppins', is_custom: false },
    { name: 'Arial Black', is_custom: false },
  ]);
  const [isUploadingFont, setIsUploadingFont] = useState<boolean>(false);
  const [isTitleFontDragging, setIsTitleFontDragging] = useState<boolean>(false);
  const [isSubFontDragging, setIsSubFontDragging] = useState<boolean>(false);
  const titleFontInputRef = useRef<HTMLInputElement | null>(null);
  const subtitleFontInputRef = useRef<HTMLInputElement | null>(null);
  const [fileNamePrefix, setFileNamePrefix] = useState<string>(() => getSavedStudioPreferences().fileNamePrefix ?? DEFAULT_STUDIO_PREFS.fileNamePrefix);
  const [fileNameSuffix, setFileNameSuffix] = useState<string>(() => getSavedStudioPreferences().fileNameSuffix ?? DEFAULT_STUDIO_PREFS.fileNameSuffix);

  // Manual Up/Down & Left/Right positioning for All Formats
  const [titleYPercent, setTitleYPercent] = useState<number>(() => getSavedStudioPreferences().titleYPercent ?? DEFAULT_STUDIO_PREFS.titleYPercent);
  const [subtitleXPercent, setSubtitleXPercent] = useState<number>(() => getSavedStudioPreferences().subtitleXPercent ?? DEFAULT_STUDIO_PREFS.subtitleXPercent);
  const [subtitleYPercent, setSubtitleYPercent] = useState<number>(() => getSavedStudioPreferences().subtitleYPercent ?? DEFAULT_STUDIO_PREFS.subtitleYPercent);
  const [subtitlePositionMode, setSubtitlePositionMode] = useState<SubtitlePositionMode>(() => getSavedStudioPreferences().subtitlePositionMode ?? DEFAULT_STUDIO_PREFS.subtitlePositionMode);
  const [subtitleCenterYPercent, setSubtitleCenterYPercent] = useState<number>(() => getSavedStudioPreferences().subtitleCenterYPercent ?? DEFAULT_STUDIO_PREFS.subtitleCenterYPercent);
  const [isCustomTitleY, setIsCustomTitleY] = useState<boolean>(() => getSavedStudioPreferences().isCustomTitleY ?? DEFAULT_STUDIO_PREFS.isCustomTitleY);
  const [titleDuration, setTitleDuration] = useState<TitleDurationOption>(() => getSavedStudioPreferences().titleDuration ?? DEFAULT_STUDIO_PREFS.titleDuration);

  // Original Voice Audio Boost (0% - 200%, default 100%)
  const [originalAudioVolume, setOriginalAudioVolume] = useState<number>(() => getSavedStudioPreferences().originalAudioVolume ?? DEFAULT_STUDIO_PREFS.originalAudioVolume);

  // Background Music (BGM) state
  const [bgmEnabled, setBgmEnabled] = useState<boolean>(false);
  const [bgmFileName, setBgmFileName] = useState<string>('');
  const [bgmFilePath, setBgmFilePath] = useState<string>('');
  const [bgmAudioUrl, setBgmAudioUrl] = useState<string>('');
  const [bgmVolume, setBgmVolume] = useState<number>(() => getSavedStudioPreferences().bgmVolume ?? DEFAULT_STUDIO_PREFS.bgmVolume);
  const [bgmDuration, setBgmDuration] = useState<number>(0);
  const [bgmStartOffset, setBgmStartOffset] = useState<number>(0);
  const [isBgmPlaying, setIsBgmPlaying] = useState<boolean>(false);
  const [isUploadingBgm, setIsUploadingBgm] = useState<boolean>(false);
  const [isBgmDragging, setIsBgmDragging] = useState<boolean>(false);
  const bgmAudioRef = useRef<HTMLAudioElement | null>(null);

  // Hook Sound Effect (SFX) state
  const [hookSfxFileName, setHookSfxFileName] = useState<string>('');
  const [hookSfxFilePath, setHookSfxFilePath] = useState<string>('');
  const [hookSfxAudioUrl, setHookSfxAudioUrl] = useState<string>('');
  const [hookSfxVolume, setHookSfxVolume] = useState<number>(() => getSavedStudioPreferences().hookSfxVolume ?? DEFAULT_STUDIO_PREFS.hookSfxVolume);
  const [isHookSfxPlaying, setIsHookSfxPlaying] = useState<boolean>(false);
  const [isUploadingHookSfx, setIsUploadingHookSfx] = useState<boolean>(false);
  const [isHookSfxDragging, setIsHookSfxDragging] = useState<boolean>(false);
  const hookSfxAudioRef = useRef<HTMLAudioElement | null>(null);

  // Watermark state & default configs (defaults to transparent DonsClips.png small above video)
  const [watermarkEnabled, setWatermarkEnabled] = useState<boolean>(() => getSavedStudioPreferences().watermarkEnabled ?? DEFAULT_STUDIO_PREFS.watermarkEnabled);
  const [watermarkType, setWatermarkType] = useState<'image' | 'text'>(() => getSavedStudioPreferences().watermarkType ?? DEFAULT_STUDIO_PREFS.watermarkType);
  const [watermarkImageFileName, setWatermarkImageFileName] = useState<string>(() => getSavedStudioPreferences().watermarkImageFileName ?? DEFAULT_STUDIO_PREFS.watermarkImageFileName);
  const [watermarkImageFilePath, setWatermarkImageFilePath] = useState<string>(() => getSavedStudioPreferences().watermarkImageFilePath ?? DEFAULT_STUDIO_PREFS.watermarkImageFilePath);
  const [watermarkImageUrl, setWatermarkImageUrl] = useState<string>(() => getSavedStudioPreferences().watermarkImageUrl ?? DEFAULT_STUDIO_PREFS.watermarkImageUrl);
  const [watermarkText, setWatermarkText] = useState<string>(() => getSavedStudioPreferences().watermarkText ?? DEFAULT_STUDIO_PREFS.watermarkText);
  const [watermarkSize, setWatermarkSize] = useState<number>(() => getSavedStudioPreferences().watermarkSize ?? DEFAULT_STUDIO_PREFS.watermarkSize);
  const [watermarkOpacity, setWatermarkOpacity] = useState<number>(() => getSavedStudioPreferences().watermarkOpacity ?? DEFAULT_STUDIO_PREFS.watermarkOpacity);
  const [watermarkX, setWatermarkX] = useState<number>(() => getSavedStudioPreferences().watermarkX ?? DEFAULT_STUDIO_PREFS.watermarkX);
  const [watermarkY, setWatermarkY] = useState<number>(() => getSavedStudioPreferences().watermarkY ?? DEFAULT_STUDIO_PREFS.watermarkY);
  const [isUploadingWatermark, setIsUploadingWatermark] = useState<boolean>(false);
  const [isWatermarkDragging, setIsWatermarkDragging] = useState<boolean>(false);
  const watermarkSwapInputRef = useRef<HTMLInputElement | null>(null);
  const [ctaEnabled, setCtaEnabled] = useState<boolean>(() => getSavedStudioPreferences().ctaEnabled ?? DEFAULT_STUDIO_PREFS.ctaEnabled);
  const [ctaPosterFilePath, setCtaPosterFilePath] = useState<string>(() => getSavedStudioPreferences().ctaPosterFilePath ?? DEFAULT_STUDIO_PREFS.ctaPosterFilePath);
  const [ctaPosterUrl, setCtaPosterUrl] = useState<string>(() => getSavedStudioPreferences().ctaPosterUrl ?? DEFAULT_STUDIO_PREFS.ctaPosterUrl);
  const [ctaDuration, setCtaDuration] = useState<number>(() => getSavedStudioPreferences().ctaDuration ?? DEFAULT_STUDIO_PREFS.ctaDuration);
  const [ctaText, setCtaText] = useState<string>(() => getSavedStudioPreferences().ctaText ?? DEFAULT_STUDIO_PREFS.ctaText);
  const [isUploadingCta, setIsUploadingCta] = useState<boolean>(false);
  const [showCtaPreview, setShowCtaPreview] = useState<boolean>(false);
  const phoneContainerRef = useRef<HTMLDivElement | null>(null);

  // Viral B-Roll / Gameplay Split Video State
  const [brollEnabled, setBrollEnabled] = useState<boolean>(false);
  const [brollFileName, setBrollFileName] = useState<string>('');
  const [brollFilePath, setBrollFilePath] = useState<string>('');
  const [brollVideoUrl, setBrollVideoUrl] = useState<string>('');
  const [isUploadingBroll, setIsUploadingBroll] = useState<boolean>(false);
  const [isBrollDragging, setIsBrollDragging] = useState<boolean>(false);

  // Hardware acceleration / Video Encoder state
  const [hardwareAccel, setHardwareAccel] = useState<HardwareAccelOption>(() => getSavedStudioPreferences().hardwareAccel ?? DEFAULT_STUDIO_PREFS.hardwareAccel);
  const [hardwareInfo, setHardwareInfo] = useState<HardwareAccelInfo | null>(null);

  useEffect(() => {
    const fetchHardwareSupport = async () => {
      try {
        const res = await resilientFetch('/api/hardware-accel', { maxRetries: 4, retryDelay: 1000, silent: true });
        if (res.ok) {
          const data: HardwareAccelInfo = await res.json();
          setHardwareInfo(data);
        }
      } catch {
        // Backend offline or loading
      }
    };
    fetchHardwareSupport();
  }, []);

  const loadCustomFontFace = (name: string, url: string) => {
    try {
      const font = new FontFace(name, `url(${url})`);
      font.load().then(loaded => {
        (document.fonts as Set<FontFace>).add(loaded);
      }).catch(err => console.warn(`Font '${name}' load error:`, err));
    } catch (e) {
      console.warn('FontFace API error:', e);
    }
  };

  useEffect(() => {
    const fetchAvailableFonts = async () => {
      try {
        const res = await resilientFetch('/api/fonts', { maxRetries: 3, retryDelay: 1000, silent: true });
        if (res.ok) {
          const data = await res.json();
          if (data.success && Array.isArray(data.fonts)) {
            setAvailableFonts(data.fonts);
            data.fonts.forEach((f: FontItem) => {
              if (f.url) loadCustomFontFace(f.name, f.url);
            });
          }
        }
      } catch {
        // Fallback to built-in fonts
      }
    };
    fetchAvailableFonts();
  }, []);

  const handleUploadFont = async (file: File, target: 'title' | 'subtitle') => {
    if (!file) return;
    setIsUploadingFont(true);
    const formData = new FormData();
    formData.append('file', file);
    try {
      const res = await resilientFetch('/api/upload-font', {
        method: 'POST',
        body: formData,
      });
      const data = await res.json();
      if (data.success && data.font_name) {
        if (data.url) loadCustomFontFace(data.font_name, data.url);
        setAvailableFonts(prev => {
          if (!prev.some(f => f.name.toLowerCase() === data.font_name.toLowerCase())) {
            return [...prev, { name: data.font_name, is_custom: true, filename: data.filename, url: data.url }];
          }
          return prev;
        });
        if (target === 'title') {
          setTitleFont(data.font_name);
        } else {
          setCaptionFont(data.font_name);
        }
      }
    } catch (err) {
      console.error('Failed to upload custom font:', err);
    } finally {
      setIsUploadingFont(false);
    }
  };

  // Playable video player state
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [isMuted, setIsMuted] = useState<boolean>(true);
  const [isLooping, setIsLooping] = useState<boolean>(true);
  const [playerReady, setPlayerReady] = useState<boolean>(false);

  // Face & object detection tracking state
  const [faceBox, setFaceBox] = useState<{ cx: number; cy: number; w: number; h: number; found: boolean; type?: string }>({
    cx: 0.5,
    cy: 0.35,
    w: 0.25,
    h: 0.25,
    found: false,
  });

  const previewPlayerRef = useRef<any>(null);
  const directVideoRef = useRef<HTMLVideoElement | null>(null);
  const ambientVideoRef = useRef<HTMLVideoElement | null>(null);
  const facecamVideoRef = useRef<HTMLVideoElement | null>(null);
  const facecamBgVideoRef = useRef<HTMLVideoElement | null>(null);
  const facecamIframeRef = useRef<HTMLIFrameElement | null>(null);
  const trackingTimerRef = useRef<number | null>(null);

  const syncFacecamIframe = (action: 'play' | 'pause' | 'seek', val?: number) => {
    if (!facecamIframeRef.current || !facecamIframeRef.current.contentWindow) return;
    try {
      if (action === 'play') {
        facecamIframeRef.current.contentWindow.postMessage(
          JSON.stringify({ event: 'command', func: 'playVideo', args: '' }),
          '*'
        );
      } else if (action === 'pause') {
        facecamIframeRef.current.contentWindow.postMessage(
          JSON.stringify({ event: 'command', func: 'pauseVideo', args: '' }),
          '*'
        );
      } else if (action === 'seek' && typeof val === 'number') {
        facecamIframeRef.current.contentWindow.postMessage(
          JSON.stringify({ event: 'command', func: 'seekTo', args: [val, true] }),
          '*'
        );
      }
    } catch (e) {}
  };

  // Keep selectedClips in sync if markedClips updates from outside (including 0 clips)
  useEffect(() => {
    setSelectedClips(markedClips);
  }, [markedClips]);

  // Sync active clip from external selection into preview
  useEffect(() => {
    if (activeClip && !footballVersions) {
      const idx = allClips.findIndex(
        c => c.start_time === activeClip.start_time && c.end_time === activeClip.end_time
      );
      if (idx !== -1) {
        setPreviewClipIndex(idx);
      }
    }
  }, [activeClip, allClips, footballVersions]);

  const previewSegments = footballVersions ? (footballHighlights[footballPreviewIndex]?.segments || []) : allClips;
  const currentPreviewClip = previewSegments[previewClipIndex] || previewSegments[0] || null;
  const currentClipKey = currentPreviewClip ? `${currentPreviewClip.start_time}_${currentPreviewClip.end_time}` : '';
  const clipStart = currentPreviewClip ? currentPreviewClip.start_time : 0;
  const clipEnd = currentPreviewClip ? currentPreviewClip.end_time : 60;
  const clipDuration = Math.max(1, clipEnd - clipStart);
  const previewDuration = footballVersions ? highlightDuration(previewSegments) : clipDuration;
  const previewPosition = footballVersions ? highlightPosition(previewSegments, previewClipIndex, currentTime) : Math.max(0, currentTime - clipStart);

  const activeClipKeyframes = useMemo(() => {
    if (footballVersions || !currentClipKey) return [];
    const list = clipFramingKeyframesMap[currentClipKey] || [];
    return [...list].sort((a, b) => a.time - b.time);
  }, [clipFramingKeyframesMap, currentClipKey, footballVersions]);

  const handleSeekClipRelative = (relSec: number) => {
    if (!currentPreviewClip) return;
    const clampedRel = Math.max(0, Math.min(clipDuration, relSec));
    const absTime = clipStart + clampedRel;
    setCurrentTime(absTime);
    previewPlayerRef.current?.seekTo?.(absTime, true);
    if (directVideoRef.current) {
      directVideoRef.current.currentTime = absTime;
    }
    if (ambientVideoRef.current) ambientVideoRef.current.currentTime = absTime;
    if (facecamVideoRef.current) facecamVideoRef.current.currentTime = absTime;
    if (facecamBgVideoRef.current) facecamBgVideoRef.current.currentTime = absTime;
  };

  const handleAddOrUpdateCameraCut = (targetTimeSec?: number, targetPanX?: number) => {
    if (!currentClipKey || !currentPreviewClip) return;
    const relTime = Number(Math.max(0, Math.min(Math.max(0, clipDuration - 0.1), targetTimeSec ?? previewPosition)).toFixed(1));
    const panPct = Math.round(Math.max(0, Math.min(100, targetPanX ?? (facecamPosition === 'manual' ? manualFramingPercent : previewCropPercent))));
    setClipFramingKeyframesMap(prev => {
      const existing = [...(prev[currentClipKey] || [])].sort((a, b) => a.time - b.time);
      // Seed 0.0s baseline with current framing when user drops their first mid-clip cut
      if (existing.length === 0 && relTime >= 0.3) {
        existing.push({ time: 0, pan_x: baseCropPercent });
      }
      const matchIdx = existing.findIndex(k => Math.abs(k.time - relTime) <= 0.35);
      if (matchIdx >= 0) {
        existing[matchIdx] = { time: existing[matchIdx].time, pan_x: panPct };
      } else {
        existing.push({ time: relTime, pan_x: panPct });
      }
      existing.sort((a, b) => a.time - b.time);
      return { ...prev, [currentClipKey]: existing };
    });
  };

  const handleCleanCloseCameraCuts = () => {
    if (!currentClipKey) return;
    setClipFramingKeyframesMap(prev => {
      const sorted = [...(prev[currentClipKey] || [])].sort((a, b) => a.time - b.time);
      if (sorted.length <= 1) return prev;
      const cleaned: FramingKeyframe[] = [];
      for (const kf of sorted) {
        if (cleaned.length === 0) {
          cleaned.push(kf);
        } else {
          const last = cleaned[cleaned.length - 1];
          if (kf.time - last.time < 0.5) {
            cleaned[cleaned.length - 1] = {
              time: last.time,
              pan_x: kf.pan_x,
            };
          } else {
            cleaned.push(kf);
          }
        }
      }
      return { ...prev, [currentClipKey]: cleaned };
    });
  };

  const handleDeleteCameraCut = (kfTime: number) => {
    if (!currentClipKey) return;
    setClipFramingKeyframesMap(prev => {
      const filtered = (prev[currentClipKey] || []).filter(k => Math.abs(k.time - kfTime) > 0.01);
      if (filtered.length === 0) {
        const next = { ...prev };
        delete next[currentClipKey];
        return next;
      }
      return { ...prev, [currentClipKey]: filtered };
    });
  };

  const handleClearCameraCuts = () => {
    if (!currentClipKey) return;
    setAutoCameraStatus('');
    setClipFramingKeyframesMap(prev => {
      const next = { ...prev };
      delete next[currentClipKey];
      return next;
    });
  };

  const handleAutoDetectCameraCuts = async () => {
    if (!currentClipKey || !currentPreviewClip || !videoId || isAutoDetectingCamera) return;
    setIsAutoDetectingCamera(true);
    setAutoCameraStatus('');
    try {
      const params = new URLSearchParams({
        video_id: videoId,
        start_time: String(currentPreviewClip.start_time),
        end_time: String(currentPreviewClip.end_time),
        streamer_preset: streamerPreset || 'none',
      });
      if (videoUrl) params.set('video_url', videoUrl);
      const storedCookies = getStoredCookies();
      if (storedCookies) params.set('cookies', storedCookies);

      const res = await fetch(`/api/auto-camera-cuts?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const kfs: FramingKeyframe[] = Array.isArray(data?.keyframes)
        ? data.keyframes
            .map((k: any) => ({
              time: Number(Number(k.time || 0).toFixed(2)),
              pan_x: Math.round(Math.max(0, Math.min(100, Number(k.pan_x ?? 50)))),
            }))
            .sort((a: FramingKeyframe, b: FramingKeyframe) => a.time - b.time)
        : [];

      if (kfs.length >= 2) {
        setFacecamPosition('manual');
        setEnableFaceTracking(true);
        setManualFramingPercent(kfs[0].pan_x);
        setClipFramingKeyframesMap(prev => ({ ...prev, [currentClipKey]: kfs }));
        setAutoCameraStatus(`✅ ${kfs.length} titik pembicara otomatis terpasang di V1`);
      } else if (kfs.length === 1) {
        setFacecamPosition('manual');
        setManualFramingPercent(kfs[0].pan_x);
        setClipFramingKeyframesMap(prev => ({ ...prev, [currentClipKey]: kfs }));
        setAutoCameraStatus(`🎯 1 fokus pembicara stabil terdeteksi (${kfs[0].pan_x}%)`);
      } else {
        setAutoCameraStatus('ℹ️ Wajah pembicara tunggal/tetap — pakai mode Auto standar.');
      }
    } catch (err) {
      console.warn('Auto camera detection failed:', err);
      setAutoCameraStatus('⚠️ Video belum siap di-cache — Render atau putar dulu untuk deteksi.');
    } finally {
      setIsAutoDetectingCamera(false);
    }
  };

  // Drag-to-scrub support along the zoomed Multi-Track Timeline ruler & V1 track
  useEffect(() => {
    if (!isScrubbingTimeline) return;
    const seekFromClientX = (clientX: number) => {
      const canvas = timelineTrackCanvasRef.current;
      if (!canvas || footballVersions || previewDuration <= 0) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      handleSeekClipRelative(pct * previewDuration);
    };
    const onMove = (ev: PointerEvent) => seekFromClientX(ev.clientX);
    const onUp = () => setIsScrubbingTimeline(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [isScrubbingTimeline, footballVersions, previewDuration, clipStart]);

  // Center the timeline viewport around the active playhead when zoom level changes
  const handleSetTimelineZoom = (nextZoom: number) => {
    setTimelineZoom(nextZoom);
    requestAnimationFrame(() => {
      const scroller = timelineScrollRef.current;
      if (!scroller || previewDuration <= 0) return;
      const canvasW = scroller.clientWidth * nextZoom;
      const playheadX = (previewPosition / previewDuration) * canvasW;
      scroller.scrollLeft = Math.max(0, playheadX - scroller.clientWidth / 2);
    });
  };

  // Seed quick fallback cues from timestamped transcript lines while Whisper runs
  const buildFallbackCuesForClip = (clip: ViralClip): SubtitleCue[] => {
    if (!transcript || transcript.length === 0) return [];
    const sT = clip.start_time;
    const eT = clip.end_time;
    const rawWords: Array<{ word: string; start: number; end: number }> = [];
    for (const line of transcript) {
      const txt = (line.text || '').trim();
      if (!txt) continue;
      const ls = Number(line.start || 0);
      const le = Number(line.end || ls + 2);
      if (le < sT - 0.2 || ls > eT + 0.2) continue;
      const relS = Math.max(0, ls - sT);
      const relE = Math.max(relS + 0.2, Math.min(eT - sT, le - sT));
      const parts = txt.split(/\s+/).filter(Boolean);
      if (!parts.length) continue;
      const wDur = Math.max(0.12, (relE - relS) / parts.length);
      parts.forEach((w, idx) => {
        rawWords.push({
          word: w,
          start: Number((relS + idx * wDur).toFixed(3)),
          end: Number((relS + (idx + 1) * wDur).toFixed(3)),
        });
      });
    }
    const cues: SubtitleCue[] = [];
    let chunk: typeof rawWords = [];
    let chars = 0;
    for (const w of rawWords) {
      const gap = chunk.length ? w.start - chunk[chunk.length - 1].end >= 0.38 : false;
      const sentEnd = chunk.length ? /[.?!]$/.test(chunk[chunk.length - 1].word) : false;
      if (chunk.length >= 3 || gap || sentEnd || (chunk.length > 0 && chars + w.word.length > 22)) {
        cues.push({
          start: chunk[0].start,
          end: Math.max(chunk[0].start + 0.3, chunk[chunk.length - 1].end),
          text: chunk.map(x => x.word).join(' '),
          words: chunk,
        });
        chunk = [w];
        chars = w.word.length;
      } else {
        chunk.push(w);
        chars += w.word.length + 1;
      }
    }
    if (chunk.length) {
      cues.push({
        start: chunk[0].start,
        end: Math.max(chunk[0].start + 0.3, chunk[chunk.length - 1].end),
        text: chunk.map(x => x.word).join(' '),
        words: chunk,
      });
    }
    return cues;
  };

  const handleLoadWhisperSubtitles = async (clip: ViralClip, forceOverwrite = false) => {
    const key = `${clip.start_time}_${clip.end_time}`;
    setClipSubtitlesMap(prev => ({
      ...prev,
      [key]: {
        cues: prev[key]?.cues || buildFallbackCuesForClip(clip),
        source: prev[key]?.source || 'transcript',
        loading: true,
        error: undefined,
      },
    }));

    const effectiveVideoUrl = (videoUrl && !videoUrl.startsWith('blob:'))
      ? videoUrl
      : (videoId?.startsWith('upload_') || videoId?.startsWith('gdrive_'))
        ? `/api/video/${videoId}`
        : `https://www.youtube.com/watch?v=${videoId}`;

    try {
      const userCookies = getStoredCookies();
      const resp = await resilientFetch('/api/clip-subtitles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          video_url: effectiveVideoUrl,
          video_id: videoId,
          start_time: clip.start_time,
          end_time: clip.end_time,
          cookies: userCookies || undefined,
          language: transcriptLanguage || 'id',
          fallback_transcript: transcript,
        }),
      });
      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.detail || 'Gagal mengekstrak subtitle audio.');
      }
      const data = await resp.json();
      const fetchedCues: SubtitleCue[] = Array.isArray(data?.cues) ? data.cues : [];
      setClipSubtitlesMap(prev => {
        const existing = prev[key];
        if (!forceOverwrite && existing?.source === 'edited') {
          return { ...prev, [key]: { ...existing, loading: false } };
        }
        return {
          ...prev,
          [key]: {
            cues: fetchedCues,
            source: 'whisper',
            loading: false,
            error: undefined,
          },
        };
      });
    } catch (err: any) {
      setClipSubtitlesMap(prev => {
        const existing = prev[key];
        return {
          ...prev,
          [key]: {
            cues: existing?.cues || buildFallbackCuesForClip(clip),
            source: existing?.source || 'transcript',
            loading: false,
            error: err?.message || 'Gagal memuat subtitle Whisper',
          },
        };
      });
    }
  };

  useEffect(() => {
    if (footballVersions || !currentPreviewClip || !currentClipKey) return;
    if (!videoId && !videoUrl) return;
    setClipSubtitlesMap(prev => {
      if (prev[currentClipKey]) return prev;
      const seeded = buildFallbackCuesForClip(currentPreviewClip);
      if (seeded.length === 0) return prev;
      return {
        ...prev,
        [currentClipKey]: { cues: seeded, source: 'transcript', loading: false },
      };
    });
    if (!autoRequestedSubKeysRef.current.has(currentClipKey)) {
      autoRequestedSubKeysRef.current.add(currentClipKey);
      void handleLoadWhisperSubtitles(currentPreviewClip, false);
    }
  }, [currentClipKey, videoId, videoUrl, footballVersions]);

  const activeSubtitleEntry = currentClipKey ? clipSubtitlesMap[currentClipKey] : undefined;
  const activeSubtitleCues = activeSubtitleEntry?.cues || [];

  const handleUpdateCueText = (cueIdx: number, nextText: string) => {
    if (!currentClipKey) return;
    setClipSubtitlesMap(prev => {
      const entry = prev[currentClipKey];
      if (!entry) return prev;
      const updated = entry.cues.map((c, idx) =>
        idx === cueIdx ? { ...c, text: nextText, words: undefined } : c
      );
      return {
        ...prev,
        [currentClipKey]: { ...entry, cues: updated, source: 'edited' },
      };
    });
  };

  const handleDeleteCue = (cueIdx: number) => {
    if (!currentClipKey) return;
    setClipSubtitlesMap(prev => {
      const entry = prev[currentClipKey];
      if (!entry) return prev;
      return {
        ...prev,
        [currentClipKey]: {
          ...entry,
          cues: entry.cues.filter((_, idx) => idx !== cueIdx),
          source: 'edited',
        },
      };
    });
  };

  const handleAddCue = () => {
    if (!currentClipKey) return;
    setClipSubtitlesMap(prev => {
      const existing = prev[currentClipKey]?.cues || [];
      const lastEnd = existing.length ? existing[existing.length - 1].end : Math.max(0, previewPosition);
      const nextStart = Number(Math.min(Math.max(0, clipDuration - 0.5), lastEnd).toFixed(2));
      const nextEnd = Number(Math.min(clipDuration, nextStart + 1.5).toFixed(2));
      const nextCue: SubtitleCue = { start: nextStart, end: Math.max(nextStart + 0.3, nextEnd), text: 'teks baru' };
      return {
        ...prev,
        [currentClipKey]: {
          ...prev[currentClipKey],
          cues: [...existing, nextCue],
          source: 'edited',
          loading: false,
        },
      };
    });
  };

  const handleTranslateActiveSubtitle = async (targetLang: string) => {
    setSubtitleTranslateTo(targetLang);
    if (!currentClipKey) return;
    const entry = clipSubtitlesMap[currentClipKey];
    if (!entry) return;

    if (!targetLang || targetLang === 'none') {
      if (entry.originalCues && entry.originalCues.length > 0) {
        setClipSubtitlesMap(prev => ({
          ...prev,
          [currentClipKey]: {
            ...entry,
            cues: entry.originalCues!,
            translatedTo: undefined,
            error: undefined,
          },
        }));
      }
      return;
    }

    const baseCues = entry.originalCues && entry.originalCues.length > 0 ? entry.originalCues : entry.cues;
    if (!baseCues.length) return;

    setIsTranslatingSubs(true);
    try {
      const resp = await resilientFetch('/api/translate-subtitles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cues: baseCues,
          target_language: targetLang,
          source_language: 'auto',
        }),
      });
      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.detail || 'Gagal menerjemahkan subtitle.');
      }
      const data = await resp.json();
      const translatedCues: SubtitleCue[] = Array.isArray(data?.cues) ? data.cues : baseCues;
      setClipSubtitlesMap(prev => {
        const cur = prev[currentClipKey];
        if (!cur) return prev;
        return {
          ...prev,
          [currentClipKey]: {
            ...cur,
            originalCues: cur.originalCues || cur.cues,
            cues: translatedCues,
            translatedTo: targetLang,
            source: 'edited',
            error: undefined,
          },
        };
      });
    } catch (err: any) {
      setClipSubtitlesMap(prev => {
        const cur = prev[currentClipKey];
        if (!cur) return prev;
        return {
          ...prev,
          [currentClipKey]: {
            ...cur,
            error: err?.message || 'Gagal menerjemahkan subtitle.',
          },
        };
      });
    } finally {
      setIsTranslatingSubs(false);
    }
  };

  const activePreviewCue = useMemo(() => {
    if (!activeSubtitleCues.length) return null;
    const match = activeSubtitleCues.find(c => previewPosition >= c.start && previewPosition <= c.end);
    if (match) return match;
    if (!isPlaying) {
      return activeSubtitleCues.find(c => c.end >= previewPosition) ?? activeSubtitleCues[activeSubtitleCues.length - 1];
    }
    return null;
  }, [activeSubtitleCues, previewPosition, isPlaying]);

const EDITORIAL_STOP_WORDS = new Set([
  'yang', 'di', 'ke', 'dari', 'dan', 'atau', 'itu', 'ini', 'kita', 'kami',
  'mereka', 'aku', 'gue', 'lu', 'saya', 'dia', 'nya', 'sebagai', 'hanya',
  'cuma', 'karena', 'padahal', 'adalah', 'untuk', 'dengan', 'akan', 'bisa',
  'sudah', 'belum', 'lagi', 'the', 'a', 'an', 'is', 'are', 'was', 'were',
  'to', 'of', 'and', 'in', 'on', 'for', 'with', 'that', 'this', 'it', 'we',
  'they', 'as', 'only', 'just', 'but', 'not', 'so', 'if', 'at', 'by',
]);

type EditorialWordRole = 'kicker' | 'hero' | 'connector' | 'body';

function classifyEditorialCueLayout(rawWords: string[]): { roles: EditorialWordRole[]; heroIdx: number; kickerEnd: number } {
  const n = rawWords.length;
  if (n === 0) return { roles: [], heroIdx: 0, kickerEnd: 0 };

  const cleaned = rawWords.map(w => w.replace(/[^0-9A-Za-zÀ-ÿ]/g, '').toLowerCase());
  const isConn = cleaned.map(c => EDITORIAL_STOP_WORDS.has(c) || c.length <= 2);

  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < n; i++) {
    let score = cleaned[i].length;
    if (!isConn[i]) score += 6;
    if (i >= 1 && i <= Math.max(1, n - 1)) score += 1.2;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  let kickerEnd = 0;
  if (n >= 3 && (bestIdx === 1 || bestIdx === 2)) {
    const kickerChars = rawWords.slice(0, bestIdx).reduce((acc, w) => acc + w.length, 0);
    if (kickerChars <= 15) kickerEnd = bestIdx;
  }

  const roles: EditorialWordRole[] = rawWords.map((_, i) => {
    if (i === bestIdx) return 'hero';
    if (kickerEnd > 0 && i < kickerEnd) return 'kicker';
    if (isConn[i]) return 'connector';
    return 'body';
  });

  return { roles, heroIdx: bestIdx, kickerEnd };
}

  const activePreviewWords = useMemo(() => {
    if (!activePreviewCue) return [];
    const tokens = activePreviewCue.text.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    const cueDur = Math.max(0.2, activePreviewCue.end - activePreviewCue.start);
    const hasExactWords = Array.isArray(activePreviewCue.words) && activePreviewCue.words.length === tokens.length;
    let activeIdx = 0;
    if (hasExactWords && activePreviewCue.words) {
      for (let i = 0; i < activePreviewCue.words.length; i++) {
        if (previewPosition >= activePreviewCue.words[i].start) {
          activeIdx = i;
        }
      }
    } else {
      const frac = Math.max(0, Math.min(0.999, (previewPosition - activePreviewCue.start) / cueDur));
      activeIdx = Math.floor(frac * tokens.length);
    }
    return tokens.map((word, idx) => ({ word, isActive: idx === activeIdx }));
  }, [activePreviewCue, previewPosition]);
  const pendingSeekRef = useRef<number | null>(null);
  const playbackRef = useRef({ segments: previewSegments, index: previewClipIndex, looping: isLooping, football: !!footballVersions });
  playbackRef.current = { segments: previewSegments, index: previewClipIndex, looping: isLooping, football: !!footballVersions };

  const advancePreview = (time: number, ended = false) => {
    const state = playbackRef.current;
    const segment = state.segments[state.index];
    if (!state.football || !segment || (!ended && time < segment.end_time)) return false;
    const next = state.index + 1 < state.segments.length ? state.index + 1 : (state.looping ? 0 : -1);
    if (next < 0) {
      previewPlayerRef.current?.pauseVideo?.();
      directVideoRef.current?.pause();
      setIsPlaying(false);
      return true;
    }
    const nextTime = state.segments[next].start_time;
    setPreviewClipIndex(next);
    setCurrentTime(nextTime);
    previewPlayerRef.current?.seekTo?.(nextTime, true);
    previewPlayerRef.current?.playVideo?.();
    if (directVideoRef.current) { directVideoRef.current.currentTime = nextTime; directVideoRef.current.play().catch(() => {}); }
    return true;
  };

  // Fetch face/object detection coordinates
  useEffect(() => {
    if (!videoId) return;
    let isMounted = true;
    const fetchFace = async () => {
      try {
        // For local uploaded files (blob: URL or upload_ ID), run client-side detection directly
        if (videoUrl?.startsWith('blob:') || videoId.startsWith('upload_')) {
          const clientBox = await detectFaceClientSide(directVideoRef.current, facecamPosition, streamerPreset);
          if (clientBox && isMounted) {
            setFaceBox(clientBox);
            return;
          }
        }

        const userCookies = getStoredCookies();
        const cookiesParam = userCookies ? `&cookies=${encodeURIComponent(userCookies)}` : '';
        const res = await fetch(`/api/detect-face?video_id=${encodeURIComponent(videoId)}&timestamp=${clipStart}&video_url=${encodeURIComponent(videoUrl || '')}&facecam_position=${encodeURIComponent(facecamPosition)}&streamer_preset=${encodeURIComponent(streamerPreset)}${cookiesParam}`);
        if (res.ok && isMounted) {
          const data = await res.json();
          if (data && typeof data.cx === 'number') {
            setFaceBox(data);
          }
        }
      } catch (err) {
        console.warn('Face detection fetch failed:', err);
      }
    };
    fetchFace();
    return () => { isMounted = false; };
  }, [videoId, previewClipIndex, clipStart, videoUrl, facecamPosition, streamerPreset]);

  // Calculate baseline horizontal crop percentage (0 = leftmost edge, 50 = center, 100 = rightmost edge)
  const baseCropPercent = useMemo(() => {
    if (streamerPreset !== 'none') {
      return 50;
    }
    if (facecamPosition === 'manual') {
      return Math.round(Math.max(0, Math.min(100, manualFramingPercent)));
    }
    if (facecamPosition === 'left') return 25;
    if (facecamPosition === 'right') return 75;
    if (facecamPosition === 'center') return 50;
    if (!enableFaceTracking) {
      return Math.round(Math.max(0, Math.min(100, manualFramingPercent)));
    }
    if (faceBox && faceBox.found && typeof faceBox.cx === 'number') {
      let safeCx = faceBox.cx;
      if (0.46 <= safeCx && safeCx <= 0.54) {
        safeCx = 0.50;
      }
      safeCx = Math.max(0.15, Math.min(0.85, safeCx));
      if (aspectRatio === '9:16') {
        const cropRatio = Math.max(0.0, Math.min(1.0, (safeCx - 0.158) / 0.684));
        return Math.round(cropRatio * 100);
      } else if (aspectRatio === '1:1') {
        const cropRatio = Math.max(0.0, Math.min(1.0, (safeCx - 0.281) / 0.438));
        return Math.round(cropRatio * 100);
      } else if (aspectRatio === '4:3') {
        const cropRatio = Math.max(0.0, Math.min(1.0, (safeCx - 0.375) / 0.25));
        return Math.round(cropRatio * 100);
      } else {
        return Math.round(safeCx * 100);
      }
    }
    return 50;
  }, [enableFaceTracking, aspectRatio, streamerPreset, facecamPosition, manualFramingPercent, faceBox]);

  const closeCutClusterCount = useMemo(() => {
    let count = 0;
    for (let i = 1; i < activeClipKeyframes.length; i++) {
      if (activeClipKeyframes[i].time - activeClipKeyframes[i - 1].time < 0.5) count += 1;
    }
    return count;
  }, [activeClipKeyframes]);

  // Trigger a single crisp React update at the exact frame playback crosses a camera-cut boundary
  // (avoids 60fps React state spam and avoids imperative DOM style fighting React's objectPosition)
  useEffect(() => {
    if (!isPlaying || streamerPreset !== 'none' || aspectRatio === '16:9' || aspectRatio === '16:9_landscape' || activeClipKeyframes.length === 0) return;
    let rafId = 0;
    let lastKfIdx = -1;
    const syncFrameCutBoundary = () => {
      const vid = directVideoRef.current;
      if (vid && !vid.paused) {
        const relT = Math.max(0, vid.currentTime - clipStart);
        let currKfIdx = 0;
        for (let i = 0; i < activeClipKeyframes.length; i++) {
          if (activeClipKeyframes[i].time <= relT + 0.015) {
            currKfIdx = i;
          } else {
            break;
          }
        }
        if (lastKfIdx !== -1 && currKfIdx !== lastKfIdx) {
          setCurrentTime(vid.currentTime);
        }
        lastKfIdx = currKfIdx;
      }
      rafId = window.requestAnimationFrame(syncFrameCutBoundary);
    };
    rafId = window.requestAnimationFrame(syncFrameCutBoundary);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, streamerPreset, aspectRatio, activeClipKeyframes, clipStart]);

  // Active preview crop switches dynamically in real time when per-clip camera-cut keyframes exist
  const previewCropPercent = useMemo(() => {
    if (streamerPreset !== 'none') return 50;
    if (activeClipKeyframes.length > 0) {
      let currentKf = activeClipKeyframes[0];
      for (const kf of activeClipKeyframes) {
        if (kf.time <= previewPosition + 0.015) {
          currentKf = kf;
        } else {
          break;
        }
      }
      return Math.round(Math.max(0, Math.min(100, currentKf.pan_x)));
    }
    return baseCropPercent;
  }, [streamerPreset, activeClipKeyframes, previewPosition, baseCropPercent]);

  // Helper duration formatter
  const formatDuration = (seconds: number) => {
    const s = Math.max(0, Math.floor(seconds));
    const m = Math.floor(s / 60);
    const remS = s % 60;
    return `${m}:${remS < 10 ? '0' : ''}${remS}`;
  };

  // Initialize YouTube player or HTML5 direct video
  const initPreviewPlayer = () => {
    if (!videoId && !videoUrl) return;

    const isDirect = Boolean(videoUrl && (videoUrl.endsWith('.mp4') || videoUrl.endsWith('.webm') || videoUrl.endsWith('.mov') || videoUrl.endsWith('.mkv') || videoUrl.includes('/api/video') || videoUrl.startsWith('blob:') || videoId?.startsWith('upload_') || videoId?.startsWith('gdrive_')));
    if (isDirect) {
      setPlayerReady(true);
      setCurrentTime(clipStart);
      return;
    }

    if (window.YT && window.YT.Player) {
      const container = document.getElementById('studio-preview-yt-container');
      if (!container) return;

      if (previewPlayerRef.current) {
        try {
          previewPlayerRef.current.destroy();
        } catch (e) {}
        previewPlayerRef.current = null;
      }

      container.innerHTML = '<div id="studio-yt-iframe-slot"></div>';

      try {
        const startSec = Math.floor(clipStart);
        previewPlayerRef.current = new window.YT.Player('studio-yt-iframe-slot', {
          videoId: videoId,
          playerVars: {
            autoplay: 0,
            controls: 0,
            modestbranding: 1,
            rel: 0,
            disablekb: 1,
            fs: 0,
            playsinline: 1,
            enablejsapi: 1,
            iv_load_policy: 3,
            cc_load_policy: 0,
            autohide: 1,
            start: startSec,
            origin: window.location.origin,
          },
          events: {
            onReady: (event: any) => {
              setPlayerReady(true);
              try {
                event.target.mute();
                setIsMuted(true);
                if (typeof event.target.unloadModule === 'function') {
                  event.target.unloadModule('captions');
                  event.target.unloadModule('cc');
                }
                event.target.seekTo(clipStart, true);
                setCurrentTime(clipStart);
              } catch (e) {}
            },
            onStateChange: (event: any) => {
              if (event.data === 0 && advancePreview(Infinity, true)) return;
              if (event.data === 1) {
                // PLAYING
                setIsPlaying(true);
                startTracking();
              } else {
                setIsPlaying(false);
                stopTracking();
                if (event.data === 0 && isLooping && currentPreviewClip) {
                  try {
                    previewPlayerRef.current.seekTo(clipStart, true);
                    previewPlayerRef.current.playVideo();
                  } catch (e) {}
                }
              }
            },
          },
        });
      } catch (err) {
        console.error('Error instantiating studio player:', err);
      }
    } else {
      if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
        const tag = document.createElement('script');
        tag.src = 'https://www.youtube.com/iframe_api';
        document.body.appendChild(tag);
      }
      setTimeout(initPreviewPlayer, 300);
    }
  };

  const handleStartHookFlowPreview = (hrStart: number, hrEnd: number) => {
    if (!currentPreviewClip) return;
    hookFlowPreviewRef.current = {
      active: true,
      hookEnd: hrEnd,
      clipStart: currentPreviewClip.start_time,
      txFired: false,
    };
    setHookPreviewPhase('opening');
    setCurrentTime(hrStart);
    if (previewPlayerRef.current && typeof previewPlayerRef.current.seekTo === 'function') {
      previewPlayerRef.current.seekTo(hrStart, true);
      previewPlayerRef.current.playVideo?.();
    } else if (directVideoRef.current) {
      directVideoRef.current.currentTime = hrStart;
      if (ambientVideoRef.current) ambientVideoRef.current.currentTime = hrStart;
      if (facecamVideoRef.current) facecamVideoRef.current.currentTime = hrStart;
      if (facecamBgVideoRef.current) facecamBgVideoRef.current.currentTime = hrStart;
      directVideoRef.current.play().catch(() => {});
    }
    setIsPlaying(true);
    startTracking();
  };

  const startTracking = () => {
    stopTracking();
    trackingTimerRef.current = window.setInterval(() => {
      try {
        const checkHookFlow = (t: number): boolean => {
          const flow = hookFlowPreviewRef.current;
          if (!flow.active) return false;
          if (!flow.txFired && t >= flow.hookEnd - 0.30) {
            flow.txFired = true;
            setHookPreviewPhase('transition');
          }
          if (t >= flow.hookEnd) {
            flow.active = false;
            window.setTimeout(() => setHookPreviewPhase('idle'), 260);
            if (previewPlayerRef.current && typeof previewPlayerRef.current.seekTo === 'function') {
              previewPlayerRef.current.seekTo(flow.clipStart, true);
            } else if (directVideoRef.current) {
              directVideoRef.current.currentTime = flow.clipStart;
              if (ambientVideoRef.current) ambientVideoRef.current.currentTime = flow.clipStart;
              if (facecamVideoRef.current) facecamVideoRef.current.currentTime = flow.clipStart;
              if (facecamBgVideoRef.current) facecamBgVideoRef.current.currentTime = flow.clipStart;
            }
            setCurrentTime(flow.clipStart);
            return true;
          }
          return false;
        };
        if (previewPlayerRef.current && typeof previewPlayerRef.current.getCurrentTime === 'function') {
          const iframe = document.getElementById('studio-yt-iframe-slot');
          if (iframe && iframe.parentElement) {
            const t = previewPlayerRef.current.getCurrentTime();
            if (typeof t === 'number' && !isNaN(t)) {
              setCurrentTime(t);
              if (checkHookFlow(t)) return;
              if (advancePreview(t)) return;
              if (!playbackRef.current.football && currentPreviewClip && t >= currentPreviewClip.end_time) {
                if (isLooping) {
                  previewPlayerRef.current.seekTo(currentPreviewClip.start_time, true);
                } else {
                  previewPlayerRef.current.pauseVideo();
                }
              }
            }
          }
        } else if (directVideoRef.current) {
          const t = directVideoRef.current.currentTime;
          if (typeof t === 'number' && !isNaN(t)) {
            setCurrentTime(t);
            if (checkHookFlow(t)) return;
            if (ambientVideoRef.current && Math.abs(ambientVideoRef.current.currentTime - t) > 0.3) {
              ambientVideoRef.current.currentTime = t;
            }
            if (facecamVideoRef.current && Math.abs(facecamVideoRef.current.currentTime - t) > 0.3) {
              facecamVideoRef.current.currentTime = t;
            }
            if (facecamBgVideoRef.current && Math.abs(facecamBgVideoRef.current.currentTime - t) > 0.3) {
              facecamBgVideoRef.current.currentTime = t;
            }
            if (advancePreview(t)) return;
            if (!playbackRef.current.football && currentPreviewClip && t >= currentPreviewClip.end_time) {
              if (isLooping) {
                directVideoRef.current.currentTime = currentPreviewClip.start_time;
                if (ambientVideoRef.current) ambientVideoRef.current.currentTime = currentPreviewClip.start_time;
                if (facecamVideoRef.current) facecamVideoRef.current.currentTime = currentPreviewClip.start_time;
                if (facecamBgVideoRef.current) facecamBgVideoRef.current.currentTime = currentPreviewClip.start_time;
              } else {
                directVideoRef.current.pause();
                if (ambientVideoRef.current) ambientVideoRef.current.pause();
                if (facecamVideoRef.current) facecamVideoRef.current.pause();
                if (facecamBgVideoRef.current) facecamBgVideoRef.current.pause();
                setIsPlaying(false);
              }
            }
          }
        }
      } catch (e) {}
    }, 80);
  };

  const stopTracking = () => {
    if (trackingTimerRef.current !== null) {
      clearInterval(trackingTimerRef.current);
      trackingTimerRef.current = null;
    }
  };

  useEffect(() => {
    initPreviewPlayer();
    return () => {
      stopTracking();
      if (previewPlayerRef.current) {
        try {
          previewPlayerRef.current.destroy();
        } catch (e) {}
        previewPlayerRef.current = null;
      }
    };
  }, [videoId, footballVersions ? 0 : previewClipIndex]);

  // When previewClipIndex changes, seek player to new clip start
  useEffect(() => {
    const target = pendingSeekRef.current ?? clipStart;
    pendingSeekRef.current = null;
    setCurrentTime(target);
    if (previewPlayerRef.current && typeof previewPlayerRef.current.seekTo === 'function') {
      try {
        previewPlayerRef.current.seekTo(target, true);
      } catch (e) {}
    } else if (directVideoRef.current) {
      directVideoRef.current.currentTime = target;
      if (ambientVideoRef.current) ambientVideoRef.current.currentTime = target;
    }
  }, [previewClipIndex, clipStart, footballPreviewIndex]);

  useEffect(() => {
    if (isPlaying) {
      syncFacecamIframe('play');
    } else {
      syncFacecamIframe('pause');
    }
  }, [isPlaying]);

  useEffect(() => {
    syncFacecamIframe('seek', clipStart);
    if (!isPlaying) {
      syncFacecamIframe('pause');
    }
  }, [previewClipIndex, clipStart]);

  const togglePlayPause = () => {
    if (footballVersions && !isPlaying && previewClipIndex === previewSegments.length - 1 && currentTime >= clipEnd) {
      handleHighlightSeek(0);
      previewPlayerRef.current?.playVideo?.();
      syncFacecamIframe('play');
      directVideoRef.current?.play().catch(() => {});
      return;
    }
    if (previewPlayerRef.current) {
      try {
        if (isPlaying) {
          previewPlayerRef.current.pauseVideo();
          syncFacecamIframe('pause');
        } else {
          if (currentPreviewClip && (currentTime >= currentPreviewClip.end_time || currentTime < currentPreviewClip.start_time)) {
            previewPlayerRef.current.seekTo(currentPreviewClip.start_time, true);
            syncFacecamIframe('seek', currentPreviewClip.start_time);
          }
          previewPlayerRef.current.playVideo();
          syncFacecamIframe('play');
        }
      } catch (e) {}
    } else if (directVideoRef.current) {
      if (isPlaying) {
        directVideoRef.current.pause();
        if (ambientVideoRef.current) ambientVideoRef.current.pause();
        if (facecamVideoRef.current) facecamVideoRef.current.pause();
        if (facecamBgVideoRef.current) facecamBgVideoRef.current.pause();
        setIsPlaying(false);
      } else {
        if (currentPreviewClip && (currentTime >= currentPreviewClip.end_time || currentTime < currentPreviewClip.start_time)) {
          directVideoRef.current.currentTime = currentPreviewClip.start_time;
          if (ambientVideoRef.current) ambientVideoRef.current.currentTime = currentPreviewClip.start_time;
          if (facecamVideoRef.current) facecamVideoRef.current.currentTime = currentPreviewClip.start_time;
          if (facecamBgVideoRef.current) facecamBgVideoRef.current.currentTime = currentPreviewClip.start_time;
        }
        directVideoRef.current.play();
        if (ambientVideoRef.current) ambientVideoRef.current.play().catch(() => {});
        if (facecamVideoRef.current) facecamVideoRef.current.play().catch(() => {});
        if (facecamBgVideoRef.current) facecamBgVideoRef.current.play().catch(() => {});
        setIsPlaying(true);
        startTracking();
      }
    }
  };

  const handleSeek = (newTime: number) => {
    setCurrentTime(newTime);
    syncFacecamIframe('seek', newTime);
    if (previewPlayerRef.current && typeof previewPlayerRef.current.seekTo === 'function') {
      try {
        previewPlayerRef.current.seekTo(newTime, true);
      } catch (e) {}
    } else if (directVideoRef.current) {
      directVideoRef.current.currentTime = newTime;
      if (ambientVideoRef.current) ambientVideoRef.current.currentTime = newTime;
      if (facecamVideoRef.current) facecamVideoRef.current.currentTime = newTime;
      if (facecamBgVideoRef.current) facecamBgVideoRef.current.currentTime = newTime;
    }
  };

  const handleHighlightSeek = (time: number) => {
    if (!footballVersions) { handleSeek(time); return; }
    const target = highlightSeek(previewSegments, time);
    if (target.index !== previewClipIndex) pendingSeekRef.current = target.time;
    setPreviewClipIndex(target.index);
    handleSeek(target.time);
  };

  const handleRestart = () => {
    syncFacecamIframe('seek', clipStart);
    if (footballVersions) {
      handleHighlightSeek(0);
      previewPlayerRef.current?.playVideo?.();
      syncFacecamIframe('play');
      directVideoRef.current?.play().catch(() => {});
      return;
    }
    setCurrentTime(clipStart);
    if (previewPlayerRef.current && typeof previewPlayerRef.current.seekTo === 'function') {
      try {
        previewPlayerRef.current.seekTo(clipStart, true);
        previewPlayerRef.current.playVideo();
        syncFacecamIframe('play');
      } catch (e) {}
    } else if (directVideoRef.current) {
      directVideoRef.current.currentTime = clipStart;
      directVideoRef.current.play();
      setIsPlaying(true);
      startTracking();
    }
  };

  const toggleMute = () => {
    if (previewPlayerRef.current) {
      try {
        if (isMuted) {
          previewPlayerRef.current.unMute();
          setIsMuted(false);
        } else {
          previewPlayerRef.current.mute();
          setIsMuted(true);
        }
      } catch (e) {}
    } else if (directVideoRef.current) {
      directVideoRef.current.muted = !isMuted;
      setIsMuted(!isMuted);
    }
  };

  const toggleClip = (clip: ViralClip) => {
    if (onToggleMarkClip) {
      onToggleMarkClip(clip);
    }
    const exists = selectedClips.some(
      c => c.start_time === clip.start_time && c.end_time === clip.end_time
    );
    if (exists) {
      setSelectedClips(
        selectedClips.filter(c => !(c.start_time === clip.start_time && c.end_time === clip.end_time))
      );
    } else {
      setSelectedClips([...selectedClips, clip]);
    }
  };

  const handleToggleAllClips = () => {
    const isAllSelected = allClips.length > 0 && selectedClips.length === allClips.length;
    if (onToggleAllClips) {
      onToggleAllClips(!isAllSelected);
    } else {
      if (isAllSelected) {
        setSelectedClips([]);
      } else {
        setSelectedClips([...allClips]);
      }
    }
  };

  const handleMoveClipUp = (index: number) => {
    if (index <= 0) return;
    setSelectedClips(prev => {
      const next = [...prev];
      const temp = next[index - 1];
      next[index - 1] = next[index];
      next[index] = temp;
      return next;
    });
  };

  const handleMoveClipDown = (index: number) => {
    if (index >= selectedClips.length - 1) return;
    setSelectedClips(prev => {
      const next = [...prev];
      const temp = next[index + 1];
      next[index + 1] = next[index];
      next[index] = temp;
      return next;
    });
  };

  const totalSelectedDuration = useMemo(() => {
    if (footballVersions) return footballHighlights[footballPreviewIndex]?.duration || 0;
    return Math.round(selectedClips.reduce((acc, c) => acc + (c.end_time - c.start_time), 0));
  }, [selectedClips, footballVersions, footballHighlights, footballPreviewIndex]);

  // Background Music handlers
  const uploadBgmFile = async (file: File) => {
    if (!file) return;
    setIsUploadingBgm(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch('/api/upload-bgm', {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to upload background music');
      }
      const data = await res.json();
      setBgmFileName(data.filename || file.name);
      setBgmFilePath(data.file_path);
      setBgmAudioUrl(data.url);
      setBgmEnabled(true);
    } catch (err) {
      console.error('BGM upload error:', err);
      alert('Failed to upload background music file. Please try an MP3, WAV, or M4A file.');
    } finally {
      setIsUploadingBgm(false);
    }
  };

  // Viral B-Roll Upload Handler
  const uploadBrollFile = async (file: File) => {
    if (!file) return;
    setIsUploadingBroll(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch('/api/upload-broll', {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to upload B-Roll video');
      }
      const data = await res.json();
      setBrollFileName(data.filename || file.name);
      setBrollFilePath(data.file_path);
      setBrollVideoUrl(data.url);
      setBrollEnabled(true);
      setStreamerPreset('split_broll');
    } catch (err: any) {
      console.error('B-Roll upload error:', err);
      alert('Gagal mengunggah video B-Roll. Pastikan file berformat MP4, MOV, atau WebM.');
    } finally {
      setIsUploadingBroll(false);
    }
  };

  const handleBgmUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) uploadBgmFile(file);
    e.target.value = '';
  };

  const handleBgmLoadedMetadata = () => {
    if (bgmAudioRef.current) {
      const dur = bgmAudioRef.current.duration;
      if (dur && !isNaN(dur)) {
        setBgmDuration(dur);
      }
    }
  };

  const handleBgmStartOffsetChange = (newOffset: number) => {
    setBgmStartOffset(newOffset);
    if (bgmAudioRef.current) {
      bgmAudioRef.current.currentTime = newOffset;
    }
  };

  const handleRemoveBgm = () => {
    if (bgmAudioRef.current) {
      bgmAudioRef.current.pause();
    }
    setIsBgmPlaying(false);
    setBgmEnabled(false);
    setBgmFileName('');
    setBgmFilePath('');
    setBgmAudioUrl('');
    setBgmDuration(0);
    setBgmStartOffset(0);
  };

  const toggleBgmPlayback = () => {
    if (!bgmAudioRef.current) return;
    if (isBgmPlaying) {
      bgmAudioRef.current.pause();
      setIsBgmPlaying(false);
    } else {
      bgmAudioRef.current.currentTime = bgmStartOffset;
      bgmAudioRef.current.volume = Math.max(0, Math.min(1, bgmVolume / 100));
      bgmAudioRef.current.play().then(() => setIsBgmPlaying(true)).catch(console.error);
    }
  };

  useEffect(() => {
    if (bgmAudioRef.current) {
      bgmAudioRef.current.volume = Math.max(0, Math.min(1, bgmVolume / 100));
    }
  }, [bgmVolume]);

  // Hook SFX handlers
  const uploadHookSfxFile = async (file: File) => {
    if (!file) return;
    setIsUploadingHookSfx(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch('/api/upload-sfx', {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to upload hook sound effect');
      }
      const data = await res.json();
      setHookSfxFileName(data.filename || file.name);
      setHookSfxFilePath(data.file_path);
      setHookSfxAudioUrl(data.url);
    } catch (err) {
      console.error('SFX upload error:', err);
      alert('Failed to upload sound effect file. Please try an MP3, WAV, or M4A file.');
    } finally {
      setIsUploadingHookSfx(false);
    }
  };

  const handleHookSfxUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) uploadHookSfxFile(file);
    e.target.value = '';
  };

  const handleRemoveHookSfx = () => {
    if (hookSfxAudioRef.current) {
      hookSfxAudioRef.current.pause();
    }
    setIsHookSfxPlaying(false);
    setHookSfxFileName('');
    setHookSfxFilePath('');
    setHookSfxAudioUrl('');
  };

  const toggleHookSfxPlayback = () => {
    if (!hookSfxAudioRef.current) return;
    if (isHookSfxPlaying) {
      hookSfxAudioRef.current.pause();
      setIsHookSfxPlaying(false);
    } else {
      hookSfxAudioRef.current.currentTime = 0;
      hookSfxAudioRef.current.volume = Math.max(0, Math.min(1, hookSfxVolume / 100));
      hookSfxAudioRef.current.play().then(() => setIsHookSfxPlaying(true)).catch(console.error);
    }
  };

  useEffect(() => {
    if (hookSfxAudioRef.current) {
      hookSfxAudioRef.current.volume = Math.max(0, Math.min(1, hookSfxVolume / 100));
    }
  }, [hookSfxVolume]);

  // Watermark handlers
  const uploadWatermarkFile = async (file: File) => {
    if (!file) return;
    setIsUploadingWatermark(true);
    let localUrl = '';
    try {
      localUrl = URL.createObjectURL(file);
      setWatermarkImageUrl(localUrl);
      setWatermarkImageFileName(file.name);

      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch('/api/upload-watermark', {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to upload watermark');
      }
      const data = await res.json();
      setWatermarkImageFilePath(data.file_path);
      setWatermarkImageFileName(data.filename || file.name);
      setWatermarkImageUrl(data.url || localUrl);
      setWatermarkEnabled(true);
    } catch (err) {
      console.error('Watermark upload error:', err);
      const msg = err instanceof Error ? err.message : 'Failed to upload watermark image.';
      alert(msg);
      if (localUrl) {
        try { URL.revokeObjectURL(localUrl); } catch { /* ignore */ }
      }
      setWatermarkImageFilePath('');
      setWatermarkImageUrl('');
      setWatermarkImageFileName('');
    } finally {
      setIsUploadingWatermark(false);
    }
  };

  const handleWatermarkUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) uploadWatermarkFile(file);
    e.target.value = '';
  };

  const uploadCtaPosterFile = async (file: File) => {
    if (!file) return;
    setIsUploadingCta(true);
    let localUrl = '';
    try {
      localUrl = URL.createObjectURL(file);
      setCtaPosterUrl(localUrl);
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch('/api/upload-cta-poster', {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || 'Failed to upload CTA poster');
      }
      const data = await res.json();
      setCtaPosterFilePath(data.file_path);
      setCtaPosterUrl(data.url || localUrl);
      setCtaEnabled(true);
    } catch (err) {
      console.error('CTA poster upload error:', err);
      alert(err instanceof Error ? err.message : 'Gagal upload CTA Poster.');
      if (localUrl) {
        try { URL.revokeObjectURL(localUrl); } catch { /* ignore */ }
      }
      setCtaPosterFilePath('');
      setCtaPosterUrl('');
    } finally {
      setIsUploadingCta(false);
    }
  };

  const handleRemoveWatermarkImage = () => {
    setWatermarkImageFileName('');
    setWatermarkImageFilePath('');
    setWatermarkImageUrl('');
  };

  const getDefaultWatermarkConfig = (type: 'image' | 'text') => {
    if (type === 'image') {
      return {
        size: 20,
        opacity: 80,
        x: 88,
        y: 8,
      };
    } else {
      return {
        size: 20,
        opacity: 80,
        x: 50,
        y: 92,
      };
    }
  };

  const handleSelectWatermarkType = (type: 'image' | 'text') => {
    setWatermarkType(type);
    const defaults = getDefaultWatermarkConfig(type);
    setWatermarkSize(defaults.size);
    setWatermarkOpacity(defaults.opacity);
    setWatermarkX(defaults.x);
    setWatermarkY(defaults.y);
    if (type === 'text' && !watermarkText.trim()) {
      setWatermarkText('@channel');
    }
  };

  const handleResetWatermark = () => {
    const defaults = getDefaultWatermarkConfig(watermarkType);
    setWatermarkSize(defaults.size);
    setWatermarkOpacity(defaults.opacity);
    setWatermarkX(defaults.x);
    setWatermarkY(defaults.y);
    if (watermarkType === 'text' && !watermarkText.trim()) {
      setWatermarkText('@channel');
    }
  };

  const applyWatermarkPreset = (preset: 'tl' | 'tc' | 'tr' | 'c' | 'bl' | 'bc' | 'br') => {
    const halfW = Math.round(watermarkSize / 2);
    const leftX = Math.max(4, Math.min(50, halfW + 2));
    const rightX = Math.min(96, Math.max(50, 100 - halfW - 2));
    const topY = 8;
    const bottomY = 92;

    switch (preset) {
      case 'tl':
        setWatermarkX(leftX);
        setWatermarkY(topY);
        break;
      case 'tc':
        setWatermarkX(50);
        setWatermarkY(topY);
        break;
      case 'tr':
        setWatermarkX(rightX);
        setWatermarkY(topY);
        break;
      case 'c':
        setWatermarkX(50);
        setWatermarkY(50);
        break;
      case 'bl':
        setWatermarkX(leftX);
        setWatermarkY(bottomY);
        break;
      case 'bc':
        setWatermarkX(50);
        setWatermarkY(bottomY);
        break;
      case 'br':
        setWatermarkX(rightX);
        setWatermarkY(bottomY);
        break;
    }
  };

  const applyLetterCase = (text: string, style: TextCaseOption): string => {
    if (style === 'uppercase') return text.toUpperCase();
    if (style === 'lowercase') return text.toLowerCase();
    return text.toLowerCase().replace(/(?:^|\s|\b)\w/g, c => c.toUpperCase());
  };

  /**
   * Intelligently wraps title across 1, 2, 3, or up to 4 balanced lines,
   * matching backend video_engine.wrap_title_smart logic.
   */
  const formatTitleSmart = (
    rawText: string,
    style: TextCaseOption,
    sizePreset: FontSizeOption = titleFontSize
  ): { formatted: string; lineCount: number } => {
    const raw = rawText.trim();
    if (!raw) return { formatted: '', lineCount: 1 };

    const cased = applyLetterCase(raw, style);

    // Preserve manual line breaks if user typed them
    if (cased.includes('\n')) {
      const manualLines = cased
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean);
      return {
        formatted: manualLines.join('\n'),
        lineCount: Math.max(1, manualLines.length),
      };
    }

    const words = cased.split(/\s+/).filter(Boolean);
    const maxSingleLen = sizePreset === 'small' ? 24 : sizePreset === 'big' ? 13 : 19;
    if (words.length <= 1 || cased.length <= maxSingleLen) {
      return { formatted: cased, lineCount: 1 };
    }

    const totalLen = cased.length;
    const targetLines = Math.min(4, Math.max(2, Math.ceil(totalLen / maxSingleLen)));

    const targetPerLine = totalLen / targetLines;
    const lines: string[] = [];
    let currentLine: string[] = [];
    let currentLen = 0;

    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const remainingWords = words.length - i;
      const remainingLines = targetLines - lines.length;

      if (
        remainingLines > 1 &&
        currentLine.length > 0 &&
        (currentLen + w.length > targetPerLine * 1.15 || remainingWords <= remainingLines - 1)
      ) {
        lines.push(currentLine.join(' '));
        currentLine = [w];
        currentLen = w.length;
      } else {
        currentLine.push(w);
        currentLen += w.length + 1;
      }
    }

    if (currentLine.length > 0) {
      lines.push(currentLine.join(' '));
    }

    return { formatted: lines.join('\n'), lineCount: Math.max(1, lines.length) };
  };

  /**
   * Safe defaults for each aspect ratio and line count:
   * Guarantees title & subtitle NEVER touch or overlap content boxes.
   */
  /**
   * Snug defaults for each aspect ratio, line count, and streamer preset:
   * Keeps title and subtitle CLOSE to the video content without touching.
   */
  const getDefaultPositions = (
    ratio: AspectRatioOption,
    lines: number,
    preset: StreamerPreset = streamerPreset
  ): { titleY: number; subtitleY: number; subCenterY: number } => {
    if (preset === 'split_top_cam' || preset === 'split_broll' || preset === 'split_dual') {
      return {
        titleY: lines >= 3 ? 3.5 : 4.5,
        subtitleY: (preset === 'split_broll' || preset === 'split_dual') ? 19.0 : (ratio === '4:3' ? 10.0 : 18.0),
        subCenterY: (preset === 'split_broll' || preset === 'split_dual') ? 48 : 50,
      };
    }
    if (ratio === '16:9_landscape') {
      return {
        titleY: lines >= 3 ? 5.5 : lines === 2 ? 6.5 : 8.0,
        subtitleY: 10.0,
        subCenterY: 50,
      };
    }
    if (ratio === '1:1') {
      return {
        titleY: lines >= 3 ? 11.5 : lines === 2 ? 13.5 : 17.0,
        subtitleY: 20.0,
        subCenterY: 50,
      };
    }
    if (ratio === '4:3') {
      return {
        titleY: lines >= 3 ? 17.3 : lines === 2 ? 19.3 : 23.6,
        subtitleY: 25.0,
        subCenterY: 50,
      };
    }
    if (ratio === '16:9') {
      return {
        titleY: lines >= 3 ? 22.6 : lines === 2 ? 24.5 : 28.8,
        subtitleY: 30.0,
        subCenterY: 50,
      };
    }
    // 9:16 Fullscreen
    return {
      titleY: lines >= 3 ? 12.0 : lines === 2 ? 14.5 : 17.0,
      subtitleY: 21.0,
      subCenterY: 50,
    };
  };

  /**
   * Flexible positioning bounds allowing top, middle, or bottom placement across all layouts.
   */
  const getMaxPositions = (
    _ratio: AspectRatioOption,
    _lines: number,
    _preset: StreamerPreset = streamerPreset
  ) => {
    return {
      maxTitleY: 85.0,
      maxSubY: 88.0,
    };
  };

  const getCenterBounds = (_ratio: AspectRatioOption) => {
    return { min: 10, max: 90 };
  };

  // Preview framing dimensions (adapts dynamically for True Landscape vs Vertical)
  const isLandscape = aspectRatio === '16:9_landscape';
  const phoneWidth = 340;
  const phoneHeight = isLandscape ? 191 : 604;

  const currentCustomTitle = currentClipKey ? customClipTitles[currentClipKey] : undefined;

  const baseClipHookTitle = (
    currentCustomTitle !== undefined && currentCustomTitle.trim() !== ''
      ? currentCustomTitle
      : (currentPreviewClip?.title_suggestion || currentPreviewClip?.title || 'YOUR VIRAL HOOK TITLE')
  );

  const activeTitle = `${titlePrefix}${baseClipHookTitle}${titleSuffix}`;

  const sampleRawTitle = baseClipHookTitle;
  const sampleCleanTitle = sampleRawTitle.replace(/[\\/*?:"<>|]/g, '').trim() || 'Viral_Clip_1';

  const { formatted: formattedTitle, lineCount: titleLineCount } = formatTitleSmart(
    activeTitle,
    titleTextCase,
    titleFontSize
  );

  const { maxTitleY, maxSubY } = getMaxPositions(aspectRatio, titleLineCount, streamerPreset);
  const { min: minCenterY, max: maxCenterY } = getCenterBounds(aspectRatio);

  // Safe clamped values for preview rendering
  const safeTitleY = Math.min(titleYPercent, maxTitleY);
  const safeSubtitleY = Math.min(subtitleYPercent, maxSubY);
  const safeSubCenterY = Math.max(minCenterY, Math.min(subtitleCenterYPercent, maxCenterY));

  // If user hasn't explicitly customized positions, auto-keep optimal default for ratio & lines
  useEffect(() => {
    if (!isCustomTitleY) {
      const defaults = getDefaultPositions(aspectRatio, titleLineCount, streamerPreset);
      setTitleYPercent(defaults.titleY);
    }
  }, [aspectRatio, titleLineCount, streamerPreset, isCustomTitleY]);

  const handleSelectAspectRatio = (newRatio: AspectRatioOption) => {
    setAspectRatio(newRatio);
    const defaults = getDefaultPositions(newRatio, titleLineCount, streamerPreset);
    setTitleYPercent(defaults.titleY);
    setSubtitleYPercent(defaults.subtitleY);
    setSubtitleCenterYPercent(defaults.subCenterY);
    setIsCustomTitleY(false);
  };

  const handleResetTitlePosition = () => {
    const defaults = getDefaultPositions(aspectRatio, titleLineCount, streamerPreset);
    setTitleYPercent(defaults.titleY);
    setIsCustomTitleY(false);
  };

  const handleResetSubtitlePosition = () => {
    const defaults = getDefaultPositions(aspectRatio, titleLineCount, streamerPreset);
    setSubtitleXPercent(50);
    setSubtitleYPercent(defaults.subtitleY);
    setSubtitleCenterYPercent(defaults.subCenterY);
  };

  // Interactive direct drag on phone preview (Title Y, Subtitle X/Y, Watermark X/Y)
  useEffect(() => {
    if (!draggingOverlay) return;
    const onMove = (e: PointerEvent) => {
      const box = phoneContainerRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const pctX = Math.max(4, Math.min(96, ((e.clientX - rect.left) / rect.width) * 100));
      const pctYFromTop = Math.max(3, Math.min(97, ((e.clientY - rect.top) / rect.height) * 100));
      const pctYFromBottom = Math.max(5, Math.min(maxSubY, 100 - pctYFromTop));

      if (draggingOverlay === 'title') {
        setTitleYPercent(Math.round(Math.max(3, Math.min(maxTitleY, pctYFromTop))));
        setIsCustomTitleY(true);
      } else if (draggingOverlay === 'subtitle') {
        const clampedX = Math.max(10, Math.min(90, Math.round(pctX)));
        // Snap lightly toward dead-center horizontal if close
        setSubtitleXPercent(Math.abs(clampedX - 50) <= 3 ? 50 : clampedX);
        if (subtitlePositionMode === 'center') {
          setSubtitleCenterYPercent(Math.round(Math.max(minCenterY, Math.min(maxCenterY, pctYFromTop))));
        } else {
          setSubtitleYPercent(Math.round(pctYFromBottom));
        }
      } else if (draggingOverlay === 'watermark') {
        const clampedWx = Math.round(pctX);
        setWatermarkX(Math.abs(clampedWx - 50) <= 3 ? 50 : clampedWx);
        setWatermarkY(Math.round(pctYFromTop));
      }
    };
    const onUp = () => setDraggingOverlay(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [draggingOverlay, subtitlePositionMode, maxTitleY, maxSubY, minCenterY, maxCenterY]);

  const getPreviewCssFilter = (filterId: VideoFilterOption, intensity: number): string | undefined => {
    const s = Math.max(0, Math.min(1, (intensity ?? 80) / 100));
    if (filterId === 'none' || s <= 0.01) return undefined;
    if (filterId === 'vivid') return `saturate(${(1 + 0.25 * s).toFixed(2)}) contrast(${(1 + 0.08 * s).toFixed(2)})`;
    if (filterId === 'cinematic') return `contrast(${(1 + 0.12 * s).toFixed(2)}) saturate(${(1 - 0.12 * s).toFixed(2)}) sepia(${(0.10 * s).toFixed(2)})`;
    if (filterId === 'warm') return `saturate(${(1 + 0.14 * s).toFixed(2)}) sepia(${(0.18 * s).toFixed(2)}) hue-rotate(${(-4 * s).toFixed(1)}deg)`;
    if (filterId === 'cool') return `saturate(${(1 + 0.06 * s).toFixed(2)}) hue-rotate(${(8 * s).toFixed(1)}deg)`;
    if (filterId === 'contrast') return `contrast(${(1 + 0.16 * s).toFixed(2)}) saturate(${(1 + 0.05 * s).toFixed(2)})`;
    if (filterId === 'noir') return `grayscale(${(0.95 * s).toFixed(2)}) contrast(${(1 + 0.18 * s).toFixed(2)})`;
    if (filterId === 'retro') return `sepia(${(0.24 * s).toFixed(2)}) saturate(${(1 - 0.20 * s).toFixed(2)}) contrast(${(1 - 0.04 * s).toFixed(2)})`;
    return undefined;
  };

  // Automatically persist studio customization preferences to localStorage
  useEffect(() => {
    const prefs: StudioPreferences = {
      aspectRatio,
      backgroundStyle,
      enableFaceTracking,
      streamerPreset,
      facecamPosition,
      facecamPanX,
      manualFramingPercent,
      facecamPanY,
      facecamZoom,
      titlePosition: regularTitlePosition,
      captionStyle,
      captionFont,
      titleFont,
      fontSize,
      fontSizePx,
      titleFontSize,
      titleFontSizePx,
      textCase,
      titleTextCase,
      subtitlePositionMode,
      subtitleAnimation,
      subtitleTranslateTo,
      subtitlePrimaryColor,
      subtitleHighlightColor,
      subtitleOutlineColor,
      subtitleOutlineWidth,
      titleDuration,
      originalAudioVolume,
      hardwareAccel,
      titleYPercent,
      subtitleXPercent,
      subtitleYPercent,
      subtitleCenterYPercent,
      isCustomTitleY,
      hookTemplate,
      hookAnimation,
      hookKicker,
      hookSource,
      hookHighlightLine,
      hookVisualPreset,
      hookVisualColor,
      enableHookReorder,
      hookTransition,
      videoMotion,
      videoFilter,
      videoFilterIntensity,
      bgmVolume,
      hookSfxVolume,
      renderMode: regularRenderMode,
      fileNamePrefix,
      fileNameSuffix,
      titlePrefix,
      titleSuffix,
      watermarkEnabled,
      watermarkType,
      watermarkImageFileName,
      watermarkImageFilePath,
      watermarkImageUrl: watermarkImageUrl.startsWith('blob:') ? DEFAULT_STUDIO_PREFS.watermarkImageUrl : watermarkImageUrl,
      watermarkText,
      watermarkSize,
      watermarkOpacity,
      watermarkX,
      watermarkY,
      ctaEnabled,
      ctaPosterFilePath,
      ctaPosterUrl: ctaPosterUrl.startsWith('blob:') ? '' : ctaPosterUrl,
      ctaDuration,
      ctaText,
    };
    try {
      localStorage.setItem(STUDIO_PREFS_KEY, JSON.stringify(prefs));
    } catch (e) {
      console.warn('Failed to persist studio preferences to localStorage:', e);
    }
  }, [
    aspectRatio,
    backgroundStyle,
    enableFaceTracking,
    streamerPreset,
    facecamPosition,
    facecamPanX,
    manualFramingPercent,
    facecamPanY,
    facecamZoom,
    regularTitlePosition,
    captionStyle,
    captionFont,
    titleFont,
    fontSize,
    fontSizePx,
    titleFontSize,
    titleFontSizePx,
    textCase,
    titleTextCase,
    subtitlePositionMode,
    subtitleAnimation,
    subtitleTranslateTo,
    subtitlePrimaryColor,
    subtitleHighlightColor,
    subtitleOutlineColor,
    subtitleOutlineWidth,
    titleDuration,
    originalAudioVolume,
    hardwareAccel,
    titleYPercent,
    subtitleXPercent,
    subtitleYPercent,
    subtitleCenterYPercent,
    isCustomTitleY,
    hookTemplate,
    hookAnimation,
    hookKicker,
    hookSource,
    hookHighlightLine,
    hookVisualPreset,
    hookVisualColor,
    videoFilter,
    videoFilterIntensity,
    bgmVolume,
    hookSfxVolume,
    regularRenderMode,
    fileNamePrefix,
    fileNameSuffix,
    titlePrefix,
    titleSuffix,
    watermarkEnabled,
    watermarkType,
    watermarkImageFileName,
    watermarkImageFilePath,
    watermarkImageUrl,
    watermarkText,
    watermarkSize,
    watermarkOpacity,
    watermarkX,
    watermarkY,
    ctaEnabled,
    ctaPosterFilePath,
    ctaPosterUrl,
    ctaDuration,
    ctaText,
  ]);

  const handleResetToDefaults = () => {
    setAspectRatio(DEFAULT_STUDIO_PREFS.aspectRatio);
    setBackgroundStyle(DEFAULT_STUDIO_PREFS.backgroundStyle);
    setEnableFaceTracking(DEFAULT_STUDIO_PREFS.enableFaceTracking);
    setStreamerPreset(DEFAULT_STUDIO_PREFS.streamerPreset);
    setFacecamPosition(DEFAULT_STUDIO_PREFS.facecamPosition);
    setFacecamPanX(DEFAULT_STUDIO_PREFS.facecamPanX);
    setFacecamPanY(DEFAULT_STUDIO_PREFS.facecamPanY);
    setFacecamZoom(DEFAULT_STUDIO_PREFS.facecamZoom);
    setTitlePosition(DEFAULT_STUDIO_PREFS.titlePosition);
    setCaptionStyle(DEFAULT_STUDIO_PREFS.captionStyle);
    setLastActiveCaptionStyle(DEFAULT_STUDIO_PREFS.captionStyle);
    setCaptionFont(DEFAULT_STUDIO_PREFS.captionFont);
    setTitleFont(DEFAULT_STUDIO_PREFS.titleFont);
    setFontSize(DEFAULT_STUDIO_PREFS.fontSize);
    setFontSizePx(DEFAULT_STUDIO_PREFS.fontSizePx);
    setTitleFontSize(DEFAULT_STUDIO_PREFS.titleFontSize);
    setTitleFontSizePx(DEFAULT_STUDIO_PREFS.titleFontSizePx);
    setTextCase(DEFAULT_STUDIO_PREFS.textCase);
    setTitleTextCase(DEFAULT_STUDIO_PREFS.titleTextCase);
    setSubtitlePositionMode(DEFAULT_STUDIO_PREFS.subtitlePositionMode);
    setSubtitleAnimation(DEFAULT_STUDIO_PREFS.subtitleAnimation);
    setSubtitleTranslateTo(DEFAULT_STUDIO_PREFS.subtitleTranslateTo || 'none');
    setSubtitlePrimaryColor(DEFAULT_STUDIO_PREFS.subtitlePrimaryColor);
    setSubtitleHighlightColor(DEFAULT_STUDIO_PREFS.subtitleHighlightColor);
    setSubtitleOutlineColor(DEFAULT_STUDIO_PREFS.subtitleOutlineColor);
    setSubtitleOutlineWidth(DEFAULT_STUDIO_PREFS.subtitleOutlineWidth);
    setTitleDuration(DEFAULT_STUDIO_PREFS.titleDuration);
    setOriginalAudioVolume(DEFAULT_STUDIO_PREFS.originalAudioVolume);
    setHardwareAccel(DEFAULT_STUDIO_PREFS.hardwareAccel);
    setTitleYPercent(DEFAULT_STUDIO_PREFS.titleYPercent);
    setSubtitleXPercent(DEFAULT_STUDIO_PREFS.subtitleXPercent);
    setSubtitleYPercent(DEFAULT_STUDIO_PREFS.subtitleYPercent);
    setSubtitleCenterYPercent(DEFAULT_STUDIO_PREFS.subtitleCenterYPercent);
    setIsCustomTitleY(DEFAULT_STUDIO_PREFS.isCustomTitleY);
    setHookTemplate(DEFAULT_STUDIO_PREFS.hookTemplate);
    setHookAnimation(DEFAULT_STUDIO_PREFS.hookAnimation);
    setHookKicker(DEFAULT_STUDIO_PREFS.hookKicker);
    setHookSource(DEFAULT_STUDIO_PREFS.hookSource);
    setHookHighlightLine(DEFAULT_STUDIO_PREFS.hookHighlightLine);
    setHookVisualPreset(DEFAULT_STUDIO_PREFS.hookVisualPreset);
    setHookVisualColor(DEFAULT_STUDIO_PREFS.hookVisualColor);
    setVideoFilter(DEFAULT_STUDIO_PREFS.videoFilter);
    setVideoFilterIntensity(DEFAULT_STUDIO_PREFS.videoFilterIntensity);
    setBgmVolume(DEFAULT_STUDIO_PREFS.bgmVolume);
    setHookSfxVolume(DEFAULT_STUDIO_PREFS.hookSfxVolume);
    setRenderMode(DEFAULT_STUDIO_PREFS.renderMode);
    setFileNamePrefix(DEFAULT_STUDIO_PREFS.fileNamePrefix);
    setFileNameSuffix(DEFAULT_STUDIO_PREFS.fileNameSuffix);
    setTitlePrefix(DEFAULT_STUDIO_PREFS.titlePrefix);
    setTitleSuffix(DEFAULT_STUDIO_PREFS.titleSuffix);
    setWatermarkEnabled(DEFAULT_STUDIO_PREFS.watermarkEnabled);
    setWatermarkType(DEFAULT_STUDIO_PREFS.watermarkType);
    setWatermarkImageFileName(DEFAULT_STUDIO_PREFS.watermarkImageFileName);
    setWatermarkImageFilePath(DEFAULT_STUDIO_PREFS.watermarkImageFilePath);
    setWatermarkImageUrl(DEFAULT_STUDIO_PREFS.watermarkImageUrl);
    setWatermarkText(DEFAULT_STUDIO_PREFS.watermarkText);
    setWatermarkSize(DEFAULT_STUDIO_PREFS.watermarkSize);
    setWatermarkOpacity(DEFAULT_STUDIO_PREFS.watermarkOpacity);
    setWatermarkX(DEFAULT_STUDIO_PREFS.watermarkX);
    setWatermarkY(DEFAULT_STUDIO_PREFS.watermarkY);
    setCtaEnabled(DEFAULT_STUDIO_PREFS.ctaEnabled);
    setCtaPosterFilePath(DEFAULT_STUDIO_PREFS.ctaPosterFilePath);
    setCtaPosterUrl(DEFAULT_STUDIO_PREFS.ctaPosterUrl);
    setCtaDuration(DEFAULT_STUDIO_PREFS.ctaDuration);
    setCtaText(DEFAULT_STUDIO_PREFS.ctaText);
    setShowCtaPreview(false);
    setActiveTemplateId('');
    handleResetTitlePosition();
    handleResetSubtitlePosition();
    try {
      localStorage.removeItem(STUDIO_PREFS_KEY);
    } catch (e) {
      console.warn('Failed to clear studio preferences from localStorage:', e);
    }
  };

  const handleLaunch = () => {
    const enrichedSelectedClips = selectedClips.map(c => {
      const key = `${c.start_time}_${c.end_time}`;
      const custom = customClipTitles[key];
      const subEntry = clipSubtitlesMap[key];
      const hasVerifiedCustomSubs = Boolean(
        subEntry &&
        (subEntry.source === 'whisper' || subEntry.source === 'edited') &&
        subEntry.cues.length > 0
      );
      const isCurrentClip = currentPreviewClip && currentPreviewClip.start_time === c.start_time && currentPreviewClip.end_time === c.end_time;
      const effectiveTitle = (custom !== undefined && custom.trim())
        ? custom.trim()
        : (isCurrentClip && activeTitle && activeTitle.trim())
          ? activeTitle.trim()
          : (c.title_suggestion || c.title);
      const kfEntry = clipFramingKeyframesMap[key];
      const customHr = customHookReorderMap[key];
      return {
        ...c,
        title: effectiveTitle,
        title_suggestion: effectiveTitle,
        custom_title: effectiveTitle,
        custom_subtitles: hasVerifiedCustomSubs ? subEntry!.cues : undefined,
        subtitles_translated_to: subEntry?.translatedTo,
        framing_keyframes: kfEntry && kfEntry.length > 0 ? kfEntry : c.framing_keyframes,
        hook_reorder_start: customHr ? customHr.start : c.hook_reorder_start,
        hook_reorder_end: customHr ? customHr.end : c.hook_reorder_end,
      };
    });

    onStartRender({
      aspectRatio,
      backgroundStyle,
      enableFaceTracking,
      streamerPreset,
      facecamPosition: streamerPreset === 'none' && !enableFaceTracking && facecamPosition === 'auto' ? 'manual' : facecamPosition,
      facecamPanX: streamerPreset === 'none' && (facecamPosition === 'manual' || !enableFaceTracking) ? manualFramingPercent : facecamPanX,
      facecamPanY,
      facecamZoom,
      brollEnabled: streamerPreset === 'split_broll' || brollEnabled,
      brollFilePath: brollFilePath || undefined,
      brollFileName: brollFileName || undefined,
      brollVideoUrl: brollVideoUrl || undefined,
      titleText: enrichedSelectedClips.length === 1 ? activeTitle : undefined,
      titlePrefix,
      titleSuffix,
      fileNamePrefix,
      fileNameSuffix,
      titlePosition,
      titleDuration,
      titleFont,
      titleFontSize,
      titleFontSizePx,
      titleTextCase,
      subtitlesEnabled: captionStyle !== 'none',
      captionStyle,
      captionFont,
      fontSize,
      fontSizePx,
      textCase,
      subtitleAnimation,
      subtitleLanguage: transcriptLanguage || 'id',
      subtitleTranslateTo: subtitleTranslateTo !== 'none' ? subtitleTranslateTo : undefined,
      subtitlePrimaryColor,
      subtitleHighlightColor,
      subtitleOutlineColor,
      subtitleOutlineWidth,
      titleYPercent: safeTitleY,
      subtitleXPercent,
      subtitleYPercent: safeSubtitleY,
      subtitlePositionMode,
      subtitleCenterYPercent: safeSubCenterY,
      hookTemplate,
      hookAnimation,
      hookKicker,
      hookSource,
      hookHighlightLine,
      hookVisualPreset,
      hookVisualColor,
      enableHookReorder,
      hookTransition,
      videoMotion,
      videoFilter,
      videoFilterIntensity,
      selectedClips: enrichedSelectedClips,
      // Background Music
      bgmEnabled: !!bgmFilePath,
      bgmFilePath,
      bgmFileName,
      bgmVolume,
      bgmStartOffset,
      // Hook SFX
      hookSfxEnabled: !!hookSfxFilePath,
      hookSfxFilePath,
      hookSfxFileName,
      hookSfxVolume,
      // Watermark
      watermarkEnabled,
      watermarkType,
      watermarkFilePath: watermarkImageFilePath,
      watermarkUrl: watermarkImageUrl,
      watermarkText,
      watermarkSize,
      watermarkOpacity,
      watermarkX,
      watermarkY,
      // End-Card CTA Poster
      ctaEnabled,
      ctaPosterFilePath,
      ctaPosterUrl,
      ctaDuration,
      ctaText,
      // Original Voice Audio Boost
      originalAudioVolume,
      // Hardware Acceleration / Video Encoder
      hardwareAccel,
      renderEngine: !footballVersions && hardwareAccel === 'browser_wasm' ? 'client' : 'server',
      // Multi-Segment Merged Highlight Video
      footballVersions,
      renderMode,
      compilationTitle: compilationTitle.trim() || undefined,
    });
  };

  const isDirectVideo = Boolean(
    videoUrl &&
    (videoUrl.endsWith('.mp4') ||
     videoUrl.endsWith('.webm') ||
     videoUrl.endsWith('.mov') ||
     videoUrl.endsWith('.mkv') ||
     videoUrl.includes('/api/video') ||
     videoUrl.startsWith('blob:') ||
     videoId?.startsWith('upload_') ||
     videoId?.startsWith('gdrive_'))
  );

  return (
    <section id="clip-studio-section" className="clip-studio-page-section glass-panel">
      {/* Fancy Glowing Section Header */}
      <div className="studio-section-header">
        <div className="studio-header-left">
          <div className="studio-icon-glow"><Icon name="video" /></div>
          <div>
            <div className="studio-title-badge-row">
              <h2 className="studio-main-heading">{t.studio.heading}</h2>
              <span className="pro-badge glowing-badge">PRO</span>
            </div>
            <p className="studio-subtext">
              {t.studio.subtext}
            </p>
          </div>
        </div>

        <div className="studio-header-actions" style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={handleResetToDefaults}
            className="studio-reset-defaults-btn"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.4rem',
              padding: '0.4rem 0.85rem',
              borderRadius: '8px',
              fontSize: '0.75rem',
              fontWeight: 600,
              background: "rgba(255, 255, 255, 0.06)",
              border: "1px solid rgba(255, 255, 255, 0.09)",
              color: "var(--text-primary)",
              cursor: 'pointer',
              transition: 'all 0.2s ease',
            }}
            onMouseEnter={e => {
              e.currentTarget.style.color = '#f87171';
              e.currentTarget.style.borderColor = 'rgba(248, 113, 113, 0.4)';
              e.currentTarget.style.background = 'rgba(239, 68, 68, 0.1)';
            }}
            onMouseLeave={e => {
              e.currentTarget.style.color = '#94a3b8';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.12)';
              e.currentTarget.style.background = 'rgba(255, 255, 255, 0.05)';
            }}
            title={t.studio.resetToDefaultsTooltip || 'Reset all settings to default values'}
          >
            <span>↺</span>
            <span>{t.studio.resetToDefaults || 'Reset to Defaults'}</span>
          </button>

          {footballVersions && <div className="preview-clip-picker-bar">
            <label htmlFor="football-preview-version">{language === 'id' ? 'Preview video hasil' : 'Output preview'}</label>
            {footballHighlights.length > 1 ? <select id="football-preview-version" className="preview-clip-select" value={footballPreviewIndex}
              onChange={event => { previewPlayerRef.current?.pauseVideo?.(); directVideoRef.current?.pause(); setPreviewClipIndex(0); setFootballPreviewIndex(Number(event.target.value)); }}>
              {footballHighlights.map((plan, index) => <option key={index} value={index}>{plan.title} · {formatDuration(plan.duration)}</option>)}
            </select> : <span>{footballHighlights[0]?.title} · {formatDuration(previewDuration)}</span>}
          </div>}
          {/* Clip preview switcher */}
          {!footballVersions && allClips.length > 1 && (
            <div className="preview-clip-picker-bar">
              <span className="preview-picker-label">{t.studio.previewClip}</span>
              <select
                className="preview-clip-select"
                value={previewClipIndex}
                onChange={e => setPreviewClipIndex(Number(e.target.value))}
              >
                {allClips.map((clip, idx) => {
                  const clipKey = `${clip.start_time}_${clip.end_time}`;
                  const custom = customClipTitles[clipKey];
                  const displayT = (custom !== undefined && custom.trim()) ? custom.trim() : (clip.title_suggestion || clip.title);
                  return (
                    <option key={idx} value={idx}>
                      #{idx + 1}: {displayT} ({Math.round(clip.end_time - clip.start_time)}s)
                    </option>
                  );
                })}
              </select>
            </div>
          )}

          {/* Terapkan ke Semua + Top Bar Quick Export CTA */}
          <button
            type="button"
            onClick={() => {
              // Apply active clip's edited title cleanly across selected clips if user edited prefix/settings, persist prefs
              setApplyAllToast(language === 'id' ? '✓ Pengaturan Hook, Caption, Layout & Filter diterapkan ke semua klip' : '✓ Applied to all clips');
              setTimeout(() => setApplyAllToast(''), 2600);
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.35rem',
              padding: '0.45rem 0.9rem',
              borderRadius: '8px',
              fontSize: '0.78rem',
              fontWeight: 600,
              background: 'rgba(255, 255, 255, 0.08)',
              border: '1px solid rgba(255, 255, 255, 0.16)',
              color: '#f8fafc',
              cursor: 'pointer',
              transition: 'all 0.18s ease',
            }}
            title={language === 'id' ? 'Terapkan template, font, caption, hook, layout & filter ke semua klip' : 'Apply current settings to all clips'}
          >
            <span>✨</span>
            <span>{language === 'id' ? 'Terapkan ke semua' : 'Apply to all'}</span>
          </button>

          {applyAllToast && (
            <span style={{ fontSize: '0.74rem', color: '#4ade80', fontWeight: 600 }}>
              {applyAllToast}
            </span>
          )}

          <button
            type="button"
            onClick={handleLaunch}
            disabled={isRendering || batchProgress?.overall_status === 'running' || selectedClips.length === 0}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.45rem',
              padding: '0.45rem 1.15rem',
              borderRadius: '8px',
              fontSize: '0.8rem',
              fontWeight: 700,
              background: 'linear-gradient(135deg, #00e5c8 0%, #38bdf8 100%)',
              border: '1px solid rgba(255, 255, 255, 0.32)',
              color: '#061014',
              cursor: isRendering || batchProgress?.overall_status === 'running' || selectedClips.length === 0 ? 'not-allowed' : 'pointer',
              boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.45), 0 6px 20px rgba(0, 229, 200, 0.32)',
              transition: 'all 0.18s ease',
            }}
          >
            <span>{isRendering || batchProgress?.overall_status === 'running' ? '⏳' : '🚀'}</span>
            <span>{isRendering || batchProgress?.overall_status === 'running' ? (t.studio.renderingInProgressBadge || 'Rendering...') : (language === 'id' ? `Ekspor (${selectedClips.length} Klip)` : `Export (${selectedClips.length})`)}</span>
          </button>
        </div>
      </div>

      {/* Template Layout Video Bar & Category Tabs Header */}
      <div className="studio-nav-header">
        {/* Built-in & Custom Video Layout Templates */}
        <div className="quick-presets-bar" style={{ flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center' }}>
          <span className="quick-presets-label">
            🎬 {language === 'id' ? 'Template Layout Video' : 'Video Layout Templates'}:
          </span>
          {BUILTIN_LAYOUT_TEMPLATES.map(tpl => (
            <button
              key={tpl.id}
              type="button"
              className={`quick-preset-chip ${activeTemplateId === tpl.id ? 'active' : ''}`}
              onClick={() => handleApplyLayoutTemplate(tpl)}
              title={tpl.desc}
            >
              <span>{tpl.icon}</span>
              <span>{tpl.name}</span>
            </button>
          ))}

          {customLayoutTemplates.map(tpl => (
            <div key={tpl.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.15rem' }}>
              <button
                type="button"
                className={`quick-preset-chip ${activeTemplateId === tpl.id ? 'active' : ''}`}
                onClick={() => handleApplyLayoutTemplate(tpl)}
                title={tpl.desc}
                style={{ borderColor: 'rgba(250, 204, 21, 0.35)' }}
              >
                <span>{tpl.icon}</span>
                <span>{tpl.name}</span>
              </button>
              <button
                type="button"
                onClick={() => handleDeleteCustomTemplate(tpl.id)}
                title={language === 'id' ? 'Hapus template kustom' : 'Delete custom template'}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: '#f87171',
                  fontSize: '0.72rem',
                  cursor: 'pointer',
                  padding: '0.15rem 0.25rem',
                }}
              >
                ✕
              </button>
            </div>
          ))}

          {!isAddingTemplate ? (
            <button
              type="button"
              className="quick-preset-chip"
              onClick={() => setIsAddingTemplate(true)}
              style={{
                borderStyle: 'dashed',
                borderColor: 'rgba(56, 189, 248, 0.45)',
                color: '#38bdf8',
              }}
              title={language === 'id' ? 'Simpan pengaturan layout & logo saat ini menjadi template baru' : 'Save current layout & logo settings as a template'}
            >
              <span>＋</span>
              <span>{language === 'id' ? 'Simpan Layout Jadi Template' : 'Save Layout Template'}</span>
            </button>
          ) : (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', background: 'rgba(15, 23, 42, 0.85)', padding: '0.2rem 0.45rem', borderRadius: '8px', border: '1px solid rgba(56, 189, 248, 0.45)' }}>
              <input
                type="text"
                className="studio-text-input"
                placeholder={language === 'id' ? 'Nama template...' : 'Template name...'}
                value={newTemplateName}
                onChange={e => setNewTemplateName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') handleSaveCustomTemplate();
                  if (e.key === 'Escape') {
                    setIsAddingTemplate(false);
                    setNewTemplateName('');
                  }
                }}
                autoFocus
                style={{ width: '130px', fontSize: '0.75rem', padding: '0.2rem 0.4rem' }}
              />
              <button
                type="button"
                className="pill-btn active"
                onClick={handleSaveCustomTemplate}
                style={{ fontSize: '0.72rem', padding: '0.2rem 0.5rem' }}
              >
                {language === 'id' ? 'Simpan' : 'Save'}
              </button>
              <button
                type="button"
                className="pill-btn"
                onClick={() => {
                  setIsAddingTemplate(false);
                  setNewTemplateName('');
                }}
                style={{ fontSize: '0.72rem', padding: '0.2rem 0.4rem' }}
              >
                ✕
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Main Studio Grid: Dedicated Obsidian Monitor (Left) + Unified Tabbed Inspector (Right) + Full Timeline (Bottom Row) */}
      <div className="studio-workspace-grid">
        {/* Category Navigation Tabs (Docked at top of Right Inspector, matching KlipAja / CapCut 4212a5de) */}
        <div className="studio-category-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={studioCategory === 'hook'}
            className={`studio-category-tab studio-tab-col ${studioCategory === 'hook' ? 'active' : ''}`}
            onClick={() => setStudioCategory('hook')}
          >
            <span className="tab-icon">🎯</span>
            <span className="tab-text-stack">
              <span className="tab-label">{language === 'id' ? 'Judul & Hook' : 'Hook & Caption'}</span>
              <span className="tab-sub">{language === 'id' ? 'teks, gaya, tag' : 'title, style, tags'}</span>
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={studioCategory === 'caption'}
            className={`studio-category-tab studio-tab-col ${studioCategory === 'caption' ? 'active' : ''}`}
            onClick={() => setStudioCategory('caption')}
          >
            <span className="studio-tab-new-dot" />
            <span className="tab-icon">💬</span>
            <span className="tab-text-stack">
              <span className="tab-label">{language === 'id' ? 'Subtitle' : 'Subtitles'}</span>
              <span className="tab-sub">{language === 'id' ? 'gaya, animasi, terjemah' : 'style, kinetic, translate'}</span>
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={studioCategory === 'layout'}
            className={`studio-category-tab studio-tab-col ${studioCategory === 'layout' ? 'active' : ''}`}
            onClick={() => setStudioCategory('layout')}
          >
            <span className="tab-icon">📐</span>
            <span className="tab-text-stack">
              <span className="tab-label">{language === 'id' ? 'Video & Kamera' : 'Video & Cam'}</span>
              <span className="tab-sub">{language === 'id' ? 'layar, sorotan, logo' : 'frame, focus, logo'}</span>
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={studioCategory === 'visual'}
            className={`studio-category-tab studio-tab-col ${studioCategory === 'visual' ? 'active' : ''}`}
            onClick={() => setStudioCategory('visual')}
          >
            <span className="tab-icon">✨</span>
            <span className="tab-text-stack">
              <span className="tab-label">{language === 'id' ? 'Grafik & Filter' : 'FX & B-Roll'}</span>
              <span className="tab-sub">{language === 'id' ? 'intro, tone, b-roll' : 'intro, tone, b-roll'}</span>
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={studioCategory === 'export'}
            className={`studio-category-tab studio-tab-col ${studioCategory === 'export' ? 'active' : ''}`}
            onClick={() => setStudioCategory('export')}
          >
            <span className="tab-icon">🚀</span>
            <span className="tab-text-stack">
              <span className="tab-label">{language === 'id' ? 'Audio & Ekspor' : 'Audio & Export'}</span>
              <span className="tab-sub">{language === 'id' ? 'musik, cta, file' : 'audio, cta, file'}</span>
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={studioCategory === 'all'}
            className={`studio-category-tab studio-tab-col ${studioCategory === 'all' ? 'active' : ''}`}
            onClick={() => setStudioCategory('all')}
          >
            <span className="tab-icon">📋</span>
            <span className="tab-text-stack">
              <span className="tab-label">{language === 'id' ? 'Semua' : 'All'}</span>
              <span className="tab-sub">{language === 'id' ? 'lihat penuh' : 'full view'}</span>
            </span>
          </button>
        </div>

        {/* Right Inspector Controls Column */}
        <div className="studio-controls-pane">
          {/* CATEGORY: VISUAL, FILTER & B-ROLL (Hook Visual) */}
          {(studioCategory === 'visual' || studioCategory === 'all') && (
            <details className="studio-card-group" open>
              <summary className="group-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                  <span className="group-title">✨ Hook visual</span>
                  <span style={{ fontSize: '0.66rem', fontWeight: 700, padding: '0.12rem 0.45rem', borderRadius: '999px', background: 'rgba(56, 189, 248, 0.2)', color: '#38bdf8' }}>BARU</span>
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 500 }}>
                    ±1,6 dtk di awal klip, suara tetap jalan
                  </span>
                </div>
              </summary>

              {/* Filter Category Pills */}
              <div className="toggle-pill-group" style={{ marginTop: '0.65rem', flexWrap: 'wrap' }}>
                {[
                  { id: 'all', label: 'Semua 7' },
                  { id: 'komik', label: 'Glass & Kapsul' },
                  { id: 'berita', label: 'Editorial & Broadcast' },
                  { id: 'bersih', label: 'Frame & Cinema' },
                ].map(cat => (
                  <button
                    key={cat.id}
                    type="button"
                    className={`pill-btn ${hookVisualCategory === cat.id ? 'active' : ''}`}
                    onClick={() => setHookVisualCategory(cat.id as 'all' | 'komik' | 'berita' | 'bersih')}
                    style={{ fontSize: '0.73rem' }}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>

              {/* Modern Minimal Hook Visual Cards Grid */}
              <div className="hook-visual-cards-grid">
                {[
                  { id: 'none', name: 'Tanpa Intro', cat: 'bersih', bg: 'linear-gradient(135deg, #0f172a, #1e293b)', tag: 'BERSIH' },
                  { id: 'glass_pill', name: 'Glass Capsule', cat: 'komik', bg: 'linear-gradient(135deg, #1e293b, #0f172a)', tag: '● HIGHLIGHT' },
                  { id: 'kinetic_tag', name: 'Studio Pill', cat: 'komik', bg: 'linear-gradient(135deg, #0f172a, #172554)', tag: '▶ INTRO' },
                  { id: 'editorial_bar', name: 'Accent Line', cat: 'berita', bg: 'linear-gradient(135deg, #111827, #1f2937)', tag: '▎ KLIP' },
                  { id: 'lower_third', name: 'Broadcast Slim', cat: 'berita', bg: 'linear-gradient(135deg, #0c111d, #1e293b)', tag: 'CLIP' },
                  { id: 'focus_frame', name: 'Micro Brackets', cat: 'bersih', bg: 'linear-gradient(135deg, #090d16, #18181b)', tag: '⌜ 00:01 ⌟' },
                  { id: 'cinema_matte', name: 'Cinema Clean', cat: 'bersih', bg: 'linear-gradient(135deg, #09090b, #27272a)', tag: '━━ 00:00' },
                ]
                  .filter(item => hookVisualCategory === 'all' || item.cat === hookVisualCategory)
                  .map(item => (
                    <button
                      key={item.id}
                      type="button"
                      className={`hook-visual-card ${hookVisualPreset === item.id ? 'active' : ''}`}
                      onClick={() => setHookVisualPreset(item.id as HookVisualPresetOption)}
                    >
                      <div
                        className="hook-visual-thumb"
                        style={{
                          background: item.bg,
                          color: '#f8fafc',
                          border: item.id !== 'none' ? `1px solid ${hookVisualColor}88` : '1px dashed rgba(255,255,255,0.2)',
                          boxShadow: item.id !== 'none' ? `inset 0 0 18px ${hookVisualColor}22` : undefined,
                        }}
                      >
                        <span style={{ fontSize: '0.62rem', opacity: 0.9, letterSpacing: '0.06em', color: item.id === 'none' ? '#94a3b8' : hookVisualColor }}>{item.tag}</span>
                        <span style={{ fontSize: '0.72rem', marginTop: '0.25rem' }}>{hookVisualPreset === item.id ? '✓ Dipakai' : item.name}</span>
                      </div>
                      <span style={{ fontSize: '0.74rem', fontWeight: 600 }}>{item.name}</span>
                    </button>
                  ))}
              </div>

              {/* Color Swatches */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.85rem' }}>
                <span style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-secondary)' }}>Warna Aksen:</span>
                {[
                  { label: 'Ungu', hex: '#A855F7' },
                  { label: 'Merah', hex: '#EF4444' },
                  { label: 'Biru', hex: '#38BDF8' },
                  { label: 'Kuning', hex: '#FACC15' },
                  { label: 'Hijau', hex: '#22C55E' },
                  { label: 'Gelap', hex: '#0F172A' },
                ].map(sw => (
                  <button
                    key={sw.hex}
                    type="button"
                    className={`pill-btn ${hookVisualColor.toLowerCase() === sw.hex.toLowerCase() ? 'active' : ''}`}
                    onClick={() => setHookVisualColor(sw.hex)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.73rem', padding: '0.25rem 0.55rem' }}
                  >
                    <span style={{ width: 10, height: 10, borderRadius: '50%', background: sw.hex, display: 'inline-block', border: '1px solid rgba(255,255,255,0.4)' }} />
                    <span>{sw.label}</span>
                  </button>
                ))}
              </div>
            </details>
          )}

          {/* CATEGORY: B-ROLL */}
          {(studioCategory === 'visual' || studioCategory === 'all') && (
            <details className="studio-card-group" open>
              <summary className="group-header">
                <span className="group-title">🎞️ B-roll & Gameplay Split</span>
                <span className="group-badge">{streamerPreset === 'split_broll' ? 'Aktif' : 'Opsional'}</span>
              </summary>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem', gap: '0.5rem', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                  Tampilkan video B-roll / Gameplay loop di bagian bawah klip (layar terpisah atas-bawah):
                </span>
                <button
                  type="button"
                  className={`pill-btn ${streamerPreset === 'split_broll' ? 'active' : ''}`}
                  onClick={() => {
                    if (streamerPreset === 'split_broll') {
                      setStreamerPreset('none');
                      setBrollEnabled(false);
                    } else {
                      setStreamerPreset('split_broll');
                      setBrollEnabled(true);
                      const defaults = getDefaultPositions(aspectRatio, titleLineCount, 'split_broll');
                      setTitleYPercent(defaults.titleY);
                      setSubtitleYPercent(defaults.subtitleY);
                    }
                  }}
                >
                  {streamerPreset === 'split_broll' ? '✓ Mode Split B-Roll Aktif' : 'Aktifkan Split B-Roll'}
                </button>
              </div>
              <label
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.35rem',
                  padding: '1rem',
                  border: '2px dashed rgba(56, 189, 248, 0.4)',
                  borderRadius: '10px',
                  background: isBrollDragging ? 'rgba(56, 189, 248, 0.15)' : 'rgba(15, 23, 42, 0.55)',
                  cursor: 'pointer',
                  textAlign: 'center',
                }}
                onDragOver={(e) => { e.preventDefault(); setIsBrollDragging(true); }}
                onDragLeave={(e) => { e.preventDefault(); setIsBrollDragging(false); }}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsBrollDragging(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) uploadBrollFile(file);
                }}
              >
                <input
                  type="file"
                  accept=".mp4,.mov,.webm,video/*"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) uploadBrollFile(file);
                    e.target.value = '';
                  }}
                  style={{ display: 'none' }}
                  disabled={isUploadingBroll}
                />
                <span style={{ fontSize: '1.4rem' }}>{isUploadingBroll ? '⏳' : brollFileName ? '🎬' : '📁'}</span>
                <span style={{ fontSize: '0.82rem', fontWeight: 600 }}>
                  {isUploadingBroll ? 'Mengunggah Video B-Roll...' : brollFileName ? `Terpasang: ${brollFileName} (Klik untuk ganti)` : 'Klik atau Drag Video Gameplay / B-Roll'}
                </span>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                  Mendukung MP4, MOV, WebM (Subway Surfers, Minecraft, GTA V, ASMR)
                </span>
              </label>
            </details>
          )}

          {/* CATEGORY: FILTER */}
          {(studioCategory === 'visual' || studioCategory === 'all') && (
            <details className="studio-card-group" open>
              <summary className="group-header">
                <span className="group-title">🎨 Filter Warna & Tone Video</span>
                <span className="group-badge">{videoFilter === 'none' ? 'Asli' : `${videoFilter.toUpperCase()} (${videoFilterIntensity}%)`}</span>
              </summary>
              <div className="filter-cards-grid">
                {[
                  { id: 'none', name: 'Normal / Asli', css: 'none' },
                  { id: 'vivid', name: 'Vivid Cerah', css: 'saturate(1.45) contrast(1.14)' },
                  { id: 'cinematic', name: 'Sinematik', css: 'contrast(1.18) saturate(0.85) sepia(0.14)' },
                  { id: 'warm', name: 'Warm Sunset', css: 'saturate(1.18) sepia(0.24)' },
                  { id: 'cool', name: 'Cool Tech', css: 'saturate(1.08) hue-rotate(10deg)' },
                  { id: 'contrast', name: 'High Contrast', css: 'contrast(1.35) saturate(1.1)' },
                  { id: 'noir', name: 'Noir B&W', css: 'grayscale(0.95) contrast(1.28)' },
                  { id: 'retro', name: 'Retro VHS', css: 'sepia(0.32) saturate(0.78)' },
                ].map(flt => (
                  <button
                    key={flt.id}
                    type="button"
                    className={`filter-preset-card ${videoFilter === flt.id ? 'active' : ''}`}
                    onClick={() => setVideoFilter(flt.id as VideoFilterOption)}
                  >
                    <div className="filter-swatch-preview" style={{ filter: flt.css }}>
                      {flt.id === 'none' ? 'ASLI' : 'TONE'}
                    </div>
                    <span style={{ fontSize: '0.74rem', fontWeight: 600 }}>{flt.name}</span>
                  </button>
                ))}
              </div>
              {videoFilter !== 'none' && (
                <div style={{ marginTop: '0.85rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', marginBottom: '0.25rem' }}>
                    <span>Intensitas Filter:</span>
                    <span className="badge">{videoFilterIntensity}%</span>
                  </div>
                  <input
                    type="range"
                    min={10}
                    max={100}
                    step={5}
                    value={videoFilterIntensity}
                    onChange={e => setVideoFilterIntensity(Number(e.target.value))}
                    className="position-slider"
                  />
                </div>
              )}
            </details>
          )}

          {/* CATEGORY: CAMERA MOTION EFFECT */}
          {(studioCategory === 'visual' || studioCategory === 'all') && (
            <details className="studio-card-group" open>
              <summary className="group-header">
                <span className="group-title">🎥 Efek Motion Kamera (Gerak Dinamis)</span>
                <span className="group-badge">{videoMotion === 'none' ? 'Statis' : videoMotion.replace(/_/g, ' ').toUpperCase()}</span>
              </summary>
              <p style={{ fontSize: '0.73rem', color: 'var(--editor-text-secondary)', margin: '0 0 0.65rem 0', lineHeight: 1.4 }}>
                Tambahkan pergerakan zoom kamera sinematik pada klip tanpa mengganggu ketajaman judul &amp; subtitle.
              </p>
              <div className="filter-cards-grid">
                {[
                  { id: 'none', name: 'Statis / Asli', badge: 'FLAT' },
                  { id: 'slow_zoom_in', name: 'Slow Zoom-In 108%', badge: '🔍 IN' },
                  { id: 'slow_zoom_out', name: 'Slow Zoom-Out', badge: '🔎 OUT' },
                  { id: 'hook_punch_zoom', name: 'Punch Awal → Stabil', badge: '💥 PUNCH' },
                  { id: 'dynamic_pulse', name: 'Napas Kamera Hidup', badge: '🌊 PULSE' },
                ].map(mot => (
                  <button
                    key={mot.id}
                    type="button"
                    className={`filter-preset-card ${videoMotion === mot.id ? 'active' : ''}`}
                    onClick={() => setVideoMotion(mot.id as VideoMotionOption)}
                  >
                    <div className="filter-swatch-preview" style={{ fontSize: '0.68rem', fontWeight: 800, color: videoMotion === mot.id ? '#38bdf8' : '#cbd5e1' }}>
                      {mot.badge}
                    </div>
                    <span style={{ fontSize: '0.73rem', fontWeight: 600 }}>{mot.name}</span>
                  </button>
                ))}
              </div>
            </details>
          )}
          {/* CATEGORY: LAYOUT & KAMERA */}
          {(studioCategory === 'layout' || studioCategory === 'all') && (
            <>
              {/* 1. Canvas & Inner Aspect Ratio */}
              <details className="studio-card-group" open>
            <summary className="group-header">
              <span className="group-title">{t.studio.canvasTitle}</span>
              <span className="group-badge">{t.studio.canvasBadge}</span>
            </summary>

            <div className="aspect-options-grid">
              <button
                type="button"
                className={`aspect-card-btn ${aspectRatio === '9:16' ? 'active' : ''}`}
                onClick={() => handleSelectAspectRatio('9:16')}
              >
                <div className="aspect-icon-box ratio-916"></div>
                <span className="aspect-name">{t.studio.ratio916}</span>
                <span className="aspect-sub">{t.studio.ratio916Sub}</span>
              </button>

              <button
                type="button"
                className={`aspect-card-btn ${aspectRatio === '1:1' ? 'active' : ''}`}
                onClick={() => handleSelectAspectRatio('1:1')}
              >
                <div className="aspect-icon-box ratio-11"></div>
                <span className="aspect-name">{t.studio.ratio11}</span>
                <span className="aspect-sub">{t.studio.ratio11Sub}</span>
              </button>

              <button
                type="button"
                className={`aspect-card-btn ${aspectRatio === '4:3' ? 'active' : ''}`}
                onClick={() => handleSelectAspectRatio('4:3')}
              >
                <div className="aspect-icon-box ratio-43"></div>
                <span className="aspect-name">{t.studio.ratio43}</span>
                <span className="aspect-sub">{t.studio.ratio43Sub}</span>
              </button>

              <button
                type="button"
                className={`aspect-card-btn ${aspectRatio === '16:9' ? 'active' : ''}`}
                onClick={() => {
                  handleSelectAspectRatio('16:9');
                  setBackgroundStyle('blurred');
                }}
              >
                <div className="aspect-icon-box ratio-169"></div>
                <span className="aspect-name">{t.studio.ratio169}</span>
                <span className="aspect-sub">{t.studio.ratio169Sub}</span>
              </button>

              <button
                type="button"
                className={`aspect-card-btn ${aspectRatio === '16:9_landscape' ? 'active' : ''}`}
                onClick={() => handleSelectAspectRatio('16:9_landscape')}
              >
                <div className="aspect-icon-box ratio-169landscape"></div>
                <span className="aspect-name">{t.studio.ratio169Landscape || '16:9 Landscape'}</span>
                <span className="aspect-sub">{t.studio.ratio169LandscapeSub || 'True 1920×1080'}</span>
              </button>
            </div>

            {/* Background Style when bars are active */}
            {aspectRatio !== '9:16' && aspectRatio !== '16:9_landscape' && (
              <div className="studio-sub-toggle" style={{ marginTop: '0.75rem' }}>
                <span className="sub-toggle-label">{t.studio.marginBackdrop}</span>
                <div className="toggle-pill-group">
                  <button
                    type="button"
                    className={`pill-btn ${backgroundStyle === 'black' ? 'active' : ''}`}
                    onClick={() => setBackgroundStyle('black')}
                  >
                    {t.studio.blackBars}
                  </button>
                  <button
                    type="button"
                    className={`pill-btn ${backgroundStyle === 'blurred' ? 'active' : ''}`}
                    onClick={() => setBackgroundStyle('blurred')}
                  >
                    {t.studio.blurredVideo}
                  </button>
                </div>
              </div>
            )}

            {/* AI Active Speaker & Object Centering */}
            <div style={{ marginTop: '0.85rem' }}>
              <div className="studio-checkbox-row" style={{ display: 'flex', alignItems: 'flex-start', gap: '0.45rem', fontSize: '0.78rem' }}>
                <input
                  type="checkbox"
                  id="faceTrackingSec"
                  checked={enableFaceTracking}
                  onChange={e => setEnableFaceTracking(e.target.checked)}
                  style={{ width: '14px', height: '14px', cursor: 'pointer', marginTop: '2px', accentColor: 'var(--primary)' }}
                />
                <label htmlFor="faceTrackingSec" style={{ cursor: 'pointer', color: 'var(--text-secondary)', fontWeight: 400, fontSize: '0.78rem', lineHeight: 1.45 }}>
                  <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{t.studio.faceTracking}</span>{' '}
                  <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{t.studio.faceTrackingDesc}</span>
                </label>
              </div>

              {streamerPreset === 'none' && aspectRatio !== '16:9' && aspectRatio !== '16:9_landscape' && (
                <div className="horizontal-framing-selector" style={{ marginTop: '0.65rem', paddingLeft: '1.6rem' }}>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.4rem', display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <span>{t.studio.horizontalFramingLabel || 'Horizontal Framing / Focal Point:'}</span>
                    {enableFaceTracking && faceBox?.found && facecamPosition === 'auto' && (
                      <span style={{
                        fontSize: '0.7rem',
                        padding: '0.15rem 0.5rem',
                        borderRadius: '4px',
                        background: faceBox.type === 'salient_object' ? "rgba(56, 189, 248, 0.15)" : 'rgba(34, 197, 94, 0.15)',
                        color: faceBox.type === 'salient_object' ? "var(--primary)" : "#18865b",
                        border: `1px solid ${faceBox.type === 'salient_object' ? "rgba(56, 189, 248, 0.18)" : 'rgba(34, 197, 94, 0.3)'}`,
                        fontWeight: 600
                      }}>
                        {faceBox.type === 'salient_object' ? ' AI Object Focus' : ' AI Face Focus'}
                      </span>
                    )}
                    {(facecamPosition === 'manual' || !enableFaceTracking) && (
                      <span style={{
                        fontSize: '0.7rem',
                        padding: '0.15rem 0.5rem',
                        borderRadius: '4px',
                        background: 'rgba(250, 204, 21, 0.15)',
                        color: '#facc15',
                        border: '1px solid rgba(250, 204, 21, 0.35)',
                        fontWeight: 700
                      }}>
                        ✋ Manual ({previewCropPercent}%)
                      </span>
                    )}
                  </div>
                  <div className="pill-group framing-pills" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                    {[
                      { id: 'auto', label: t.studio.framingAuto || 'AI Auto', pct: null },
                      { id: 'manual_edge_l', label: 'Tepi Kiri (0%)', pct: 0 },
                      { id: 'left', label: 'Kiri (25%)', pct: 25 },
                      { id: 'center', label: 'Tengah (50%)', pct: 50 },
                      { id: 'right', label: 'Kanan (75%)', pct: 75 },
                      { id: 'manual_edge_r', label: 'Tepi Kanan (100%)', pct: 100 },
                    ].map(opt => {
                      const isActive = opt.id === 'manual_edge_l'
                        ? facecamPosition === 'manual' && Math.round(manualFramingPercent) === 0
                        : opt.id === 'manual_edge_r'
                        ? facecamPosition === 'manual' && Math.round(manualFramingPercent) === 100
                        : facecamPosition === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          className={`pill-btn ${isActive ? 'active' : ''}`}
                          style={{ fontSize: '0.73rem', padding: '0.28rem 0.58rem' }}
                          onClick={() => {
                            if (opt.id === 'manual_edge_l' || opt.id === 'manual_edge_r') {
                              setFacecamPosition('manual');
                              setManualFramingPercent(opt.pct ?? 0);
                            } else {
                              setFacecamPosition(opt.id as FacecamPosition);
                              if (opt.pct !== null) {
                                setManualFramingPercent(opt.pct);
                              }
                            }
                          }}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>

                  {/* Manual Horizontal Pan Slider (0% = Left Edge, 50% = Center, 100% = Right Edge) */}
                  <div style={{ marginTop: '0.55rem', background: 'rgba(15, 23, 42, 0.45)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', padding: '0.5rem 0.65rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                      <span style={{ fontSize: '0.72rem', fontWeight: 600, color: '#e2e8f0' }}>
                        ↔️ Geser Framing Manual (Kiri – Kanan)
                      </span>
                      <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#38bdf8' }}>
                        {previewCropPercent}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max="100"
                      step="1"
                      value={facecamPosition === 'manual' ? manualFramingPercent : previewCropPercent}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setFacecamPosition('manual');
                        setManualFramingPercent(val);
                      }}
                      className="position-slider"
                      style={{ width: '100%' }}
                    />
                    <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '0.28rem', lineHeight: 1.35 }}>
                      Pembicara pindah-pindah Kiri ↔ Tengah ↔ Kanan di 1 klip? Putar ke detik pembicara baru lalu klik <strong>✂️ Potong &amp; Pindah Kamera</strong> pada bar timeline di bawah preview! Atau gunakan <strong>Podcast Dual Split</strong> / <strong>Blur BG 9:16</strong>.
                    </div>
                  </div>
                </div>
              )}
            </div>
          </details>

          {/* 3. Streamer Facecam Presets */}
          <details className="studio-card-group" open={streamerPreset !== 'none' || undefined}>
            <summary className="group-header">
              <span className="group-title">{t.studio.streamerTitle}</span>
              {streamerPreset === 'split_top_cam' && (
                <span className="badge-preset-active" style={{ marginLeft: 'auto', marginRight: '0.5rem', fontSize: '0.68rem', background: '#16a34a', color: '#fff', padding: '0.15rem 0.5rem', borderRadius: '4px', fontWeight: 600 }}>
                  🎮 AKTIF: ATAS WEBCAM / BAWAH GAME
                </span>
              )}
            </summary>
            <div className="streamer-presets-row">
              <button
                type="button"
                className={`streamer-btn ${streamerPreset === 'none' ? 'active' : ''}`}
                onClick={() => {
                  setStreamerPreset('none');
                  const defaults = getDefaultPositions(aspectRatio, titleLineCount, 'none');
                  setTitleYPercent(defaults.titleY);
                  setSubtitleYPercent(defaults.subtitleY);
                  setIsCustomTitleY(false);
                }}
              >
                {t.studio.streamerNone}
              </button>
              <button
                type="button"
                className={`streamer-btn ${streamerPreset === 'split_top_cam' ? 'active' : ''}`}
                onClick={() => {
                  setStreamerPreset('split_top_cam');
                  const defaults = getDefaultPositions(aspectRatio, titleLineCount, 'split_top_cam');
                  setTitleYPercent(defaults.titleY);
                  setSubtitleYPercent(defaults.subtitleY);
                  setIsCustomTitleY(false);
                }}
              >
                {t.studio.streamerSplit}
              </button>
              <button
                type="button"
                className={`streamer-btn ${streamerPreset === 'pip_corner' ? 'active' : ''}`}
                onClick={() => {
                  setStreamerPreset('pip_corner');
                  const defaults = getDefaultPositions(aspectRatio, titleLineCount, 'pip_corner');
                  setTitleYPercent(defaults.titleY);
                  setSubtitleYPercent(defaults.subtitleY);
                  setIsCustomTitleY(false);
                }}
              >
                {t.studio.streamerPip}
              </button>
              <button
                type="button"
                className={`streamer-btn ${streamerPreset === 'split_dual' ? 'active' : ''}`}
                onClick={() => {
                  setStreamerPreset('split_dual');
                  handleSelectAspectRatio('9:16');
                  const defaults = getDefaultPositions('9:16', titleLineCount, 'split_dual');
                  setTitleYPercent(defaults.titleY);
                  setSubtitleYPercent(defaults.subtitleY);
                  setIsCustomTitleY(false);
                }}
              >
                👥 Split 2 Pembicara
              </button>
              <button
                type="button"
                className={`streamer-btn ${streamerPreset === 'split_broll' ? 'active' : ''}`}
                onClick={() => {
                  setStreamerPreset('split_broll');
                  setBrollEnabled(true);
                  const defaults = getDefaultPositions(aspectRatio, titleLineCount, 'split_broll');
                  setTitleYPercent(defaults.titleY);
                  setSubtitleYPercent(defaults.subtitleY);
                  setIsCustomTitleY(false);
                }}
              >
                🎮 Viral Gameplay Split
              </button>
            </div>

            {streamerPreset === 'split_top_cam' && (
              <div style={{ marginTop: '0.85rem', background: 'rgba(34, 197, 94, 0.08)', border: '1px solid rgba(34, 197, 94, 0.25)', borderRadius: '8px', padding: '0.65rem 0.85rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 600, fontSize: '0.82rem', color: '#16a34a' }}>
                  <span>🎮</span>
                  <span>Mode Gaming Streamer Aktif</span>
                </div>
                <p style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', margin: '0.35rem 0 0 0', lineHeight: 1.45 }}>
                  Bagian <strong>atas</strong> otomatis memotong Webcam Streamer (1080×810), dan bagian <strong>bawah</strong> menampilkan Layar Gameplay (1080×1110).
                  Pilih sudut letak webcam streamer di video asli di bawah ini agar pemotongan AI 100% presisi:
                </p>
              </div>
            )}

            {streamerPreset === 'split_broll' && (
              <div style={{ marginTop: '0.85rem', background: 'rgba(56, 189, 248, 0.05)', border: '1px solid rgba(56, 189, 248, 0.25)', borderRadius: '8px', padding: '0.75rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 600, fontSize: '0.82rem', color: '#0284c7' }}>
                    <span>🎮</span>
                    <span>Video Gameplay / B-Roll (Bagian Bawah):</span>
                  </div>
                  {brollFileName && (
                    <span style={{ fontSize: '0.72rem', background: 'rgba(34, 197, 94, 0.15)', color: '#16a34a', padding: '0.15rem 0.45rem', borderRadius: '4px', fontWeight: 600 }}>
                      ✓ Terpasang
                    </span>
                  )}
                </div>

                {brollFileName ? (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: 'rgba(255, 255, 255, 0.8)', padding: '0.5rem 0.75rem', borderRadius: '6px', border: '1px solid rgba(0,0,0,0.06)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', overflow: 'hidden' }}>
                      <span style={{ fontSize: '1rem' }}>🎬</span>
                      <span style={{ fontSize: '0.78rem', fontWeight: 500, textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap', maxWidth: '240px' }}>
                        {brollFileName}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setBrollFileName('');
                        setBrollFilePath('');
                        setBrollVideoUrl('');
                        setBrollEnabled(false);
                      }}
                      style={{ background: 'none', border: 'none', color: '#ef4444', fontSize: '0.75rem', cursor: 'pointer', fontWeight: 600 }}
                    >
                      Hapus
                    </button>
                  </div>
                ) : (
                  <label
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '0.35rem',
                      padding: '1rem',
                      border: '2px dashed rgba(56, 189, 248, 0.4)',
                      borderRadius: '8px',
                      background: isBrollDragging ? 'rgba(56, 189, 248, 0.15)' : 'rgba(255, 255, 255, 0.4)',
                      cursor: 'pointer',
                      transition: 'all 0.2s ease',
                      textAlign: 'center'
                    }}
                    onDragOver={(e) => { e.preventDefault(); setIsBrollDragging(true); }}
                    onDragLeave={(e) => { e.preventDefault(); setIsBrollDragging(false); }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setIsBrollDragging(false);
                      const file = e.dataTransfer.files?.[0];
                      if (file) uploadBrollFile(file);
                    }}
                  >
                    <input
                      type="file"
                      accept=".mp4,.mov,.webm,video/*"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) uploadBrollFile(file);
                        e.target.value = '';
                      }}
                      style={{ display: 'none' }}
                      disabled={isUploadingBroll}
                    />
                    <span style={{ fontSize: '1.4rem' }}>{isUploadingBroll ? '⏳' : '📁'}</span>
                    <span style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                      {isUploadingBroll ? 'Mengunggah Video B-Roll...' : 'Klik atau Drag Video Gameplay / B-Roll'}
                    </span>
                    <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)' }}>
                      Mendukung MP4, MOV, WebM (Subway Surfers, GTA V ramp, Minecraft, ASMR)
                    </span>
                  </label>
                )}
                <p style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', marginTop: '0.45rem', margin: '0.45rem 0 0 0' }}>
                  💡 Video di bagian bawah akan otomatis diloop & disinkronkan secara mulus dengan durasi klip.
                </p>
              </div>
            )}

            {(streamerPreset === 'split_top_cam' || streamerPreset === 'pip_corner') && (
              <div className="streamer-facecam-position-wrap" style={{ marginTop: '0.85rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.45rem' }}>
                  <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t.studio.facecamPositionLabel || 'Facecam Position in Source:'}
                  </span>
                  <span style={{ fontSize: '0.72rem', color: "var(--primary)", background: "rgba(56, 189, 248, 0.12)", border: "1px solid rgba(56, 189, 248, 0.18)", padding: '0.1rem 0.45rem', borderRadius: '4px' }}>
                    {facecamPosition === 'auto' ? 'AI AUTO-DETECT' : facecamPosition.toUpperCase().replace('_', '-')}
                  </span>
                </div>
                <div className="toggle-pill-group" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                  {[
                    { id: 'auto', label: t.studio.facecamAuto || 'Auto (AI Detect)' },
                    { id: 'bottom_right', label: t.studio.facecamBottomRight || 'Bottom-Right' },
                    { id: 'top_right', label: t.studio.facecamTopRight || 'Top-Right' },
                    { id: 'bottom_left', label: t.studio.facecamBottomLeft || 'Bottom-Left' },
                    { id: 'top_left', label: t.studio.facecamTopLeft || 'Top-Left' },
                    { id: 'center', label: t.studio.facecamCenter || 'Center' },
                  ].map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`pill-btn ${facecamPosition === opt.id ? 'active' : ''}`}
                      onClick={() => handleSelectFacecamPreset(opt.id as FacecamPosition)}
                      style={{ fontSize: '0.74rem', padding: '0.25rem 0.6rem' }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {/* Interactive Fine-Tuning: Pan X, Pan Y, and Zoom Sliders */}
                <div style={{
                  marginTop: '0.75rem',
                  padding: '0.75rem 0.85rem',
                  background: 'rgba(255, 255, 255, 0.03)',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                  borderRadius: '8px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.65rem'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                      <span>🎛️</span> Geser & Zoom Webcam (Presisi)
                    </span>
                    <button
                      type="button"
                      onClick={() => handleSelectFacecamPreset(facecamPosition)}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--text-muted, #888)',
                        fontSize: '0.70rem',
                        cursor: 'pointer',
                        textDecoration: 'underline'
                      }}
                      title="Reset slider ke posisi preset"
                    >
                      Reset Sudut
                    </button>
                  </div>

                  {/* Pan X Slider */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', marginBottom: '0.25rem', color: 'var(--text-secondary)' }}>
                      <span>↔️ Geser Horizontal (Kiri ⇄ Kanan)</span>
                      <span style={{ fontWeight: 600, color: 'var(--primary)', fontFamily: 'monospace' }}>{facecamPanX}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={facecamPanX}
                      onChange={(e) => setFacecamPanX(Number(e.target.value))}
                      style={{ width: '100%', accentColor: 'var(--primary)' }}
                    />
                  </div>

                  {/* Pan Y Slider */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', marginBottom: '0.25rem', color: 'var(--text-secondary)' }}>
                      <span>↕️ Geser Vertikal (Atas ↕️ Bawah)</span>
                      <span style={{ fontWeight: 600, color: 'var(--primary)', fontFamily: 'monospace' }}>{facecamPanY}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={facecamPanY}
                      onChange={(e) => setFacecamPanY(Number(e.target.value))}
                      style={{ width: '100%', accentColor: 'var(--primary)' }}
                    />
                  </div>

                  {/* Zoom Slider */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', marginBottom: '0.25rem', color: 'var(--text-secondary)' }}>
                      <span>🔍 Perbesar / Perkecil (Zoom)</span>
                      <span style={{ fontWeight: 600, color: 'var(--primary)', fontFamily: 'monospace' }}>{facecamZoom.toFixed(1)}x</span>
                    </div>
                    <input
                      type="range"
                      min={1.0}
                      max={4.5}
                      step={0.1}
                      value={facecamZoom}
                      onChange={(e) => setFacecamZoom(Number(e.target.value))}
                      style={{ width: '100%', accentColor: 'var(--primary)' }}
                    />
                  </div>
                </div>

                <p style={{ fontSize: '0.72rem', color: "var(--text-muted, var(--text-primary))", marginTop: '0.45rem', margin: '0.45rem 0 0 0' }}>
                  {t.studio.facecamHint || '💡 Tip: Gunakan slider di atas untuk menggeser posisi kamera agar kepala streamer pas di tengah.'}
                </p>
              </div>
            )}
          </details>

            </>
          )}

          {/* CATEGORY: HOOK, CAPTION & TITLE TYPOGRAPHY */}
          {(studioCategory === 'hook' || studioCategory === 'all') && (
            <>
              {/* Caption, Hashtag & Viral Hook Quick Copy Card */}
              {currentPreviewClip && !footballVersions && (() => {
                const activeCap = customClipCaptions[currentClipKey] ?? currentPreviewClip.caption_suggestion ?? '';
                const activeTags = (customClipHashtags[currentClipKey] ?? currentPreviewClip.hashtag_suggestion ?? '').toLowerCase();
                const combinedReady = activeTags && !activeCap.toLowerCase().includes(activeTags)
                  ? `${activeCap}\n\n${activeTags}`
                  : activeCap;
                return (
                  <details className="studio-card-group" open>
                    <summary className="group-header">
                      <span className="group-title">📋 Caption, Hashtag &amp; Hook Siap Upload</span>
                      <span className="group-badge success-badge">
                        {studioCopyToast || `Klip #${previewClipIndex + 1}`}
                      </span>
                    </summary>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem', marginTop: '0.45rem' }}>
                      {currentPreviewClip.hook_variations && currentPreviewClip.hook_variations.length > 0 && (
                        <div style={{ background: 'rgba(56, 189, 248, 0.06)', border: '1px solid rgba(56, 189, 248, 0.22)', borderRadius: '8px', padding: '0.5rem 0.65rem' }}>
                          <div style={{ fontSize: '0.73rem', fontWeight: 700, color: '#7dd3fc', marginBottom: '0.35rem' }}>
                            🎣 3 Ide Hook Pembuka Viral (Klik untuk pakai jadi Judul Spanduk):
                          </div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                            {currentPreviewClip.hook_variations.map((hk, idx) => (
                              <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', justifyContent: 'space-between' }}>
                                <span style={{ fontSize: '0.75rem', color: '#e2e8f0', flex: 1 }}>
                                  {idx === 0 ? '🧐' : idx === 1 ? '⚡' : '📖'} &ldquo;{hk}&rdquo;
                                </span>
                                <button
                                  type="button"
                                  className="pill-btn"
                                  onClick={() => {
                                    if (!currentClipKey) return;
                                    setCustomClipTitles(prev => ({ ...prev, [currentClipKey]: hk }));
                                  }}
                                  style={{ fontSize: '0.68rem', padding: '0.16rem 0.45rem', whiteSpace: 'nowrap' }}
                                >
                                  ✨ Pakai Judul
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Viral Scene Opening Cut + Transition to Conversation + Open-Loop Arc */}
                      {(() => {
                        const customHr = customHookReorderMap[currentClipKey];
                        const effHrStart = customHr ? customHr.start : currentPreviewClip.hook_reorder_start;
                        const effHrEnd = customHr ? customHr.end : currentPreviewClip.hook_reorder_end;
                        const hasHrRange = effHrStart !== null && effHrStart !== undefined && effHrEnd !== null && effHrEnd !== undefined;
                        const suggestedStart = previewPosition >= 2.0
                          ? Number((clipStart + previewPosition).toFixed(1))
                          : Number((clipStart + Math.max(2.5, Math.min(clipDuration - 3.5, clipDuration * 0.55))).toFixed(1));
                        const suggestedEnd = Number(Math.min(clipEnd, suggestedStart + 3.2).toFixed(1));
                        return (
                          <div style={{ background: 'rgba(250, 204, 21, 0.06)', border: '1px solid rgba(250, 204, 21, 0.24)', borderRadius: '8px', padding: '0.6rem 0.7rem', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.35rem' }}>
                              <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#fde047' }}>
                                🎬 Cut Scene Viral Pembuka → Transisi ke Obrolan
                              </span>
                              {hasHrRange ? (
                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.68rem', fontWeight: 700, color: '#fef08a', cursor: 'pointer', background: 'rgba(250, 204, 21, 0.14)', padding: '0.16rem 0.48rem', borderRadius: '6px' }}>
                                  <input
                                    type="checkbox"
                                    checked={enableHookReorder}
                                    onChange={(e) => setEnableHookReorder(e.target.checked)}
                                    style={{ accentColor: '#facc15', width: '13px', height: '13px', margin: 0, cursor: 'pointer' }}
                                  />
                                  <span>
                                    ⚡ Aktif ({Math.floor(effHrStart! / 60)}:{String(Math.floor(effHrStart! % 60)).padStart(2, '0')}–{Math.floor(effHrEnd! / 60)}:{String(Math.floor(effHrEnd! % 60)).padStart(2, '0')})
                                  </span>
                                </label>
                              ) : (
                                <span style={{ fontSize: '0.66rem', color: '#94a3b8', fontWeight: 600 }}>
                                  Belum ada cut pembuka — klik tombol kuning di bawah
                                </span>
                              )}
                            </div>

                            <div style={{ fontSize: '0.67rem', color: '#cbd5e1', lineHeight: 1.4 }}>
                              Cara pakai: <strong>(1)</strong> Geser video ke detik klimaks/seru lalu klik <strong>Ambil 3d</strong> → <strong>(2)</strong> Pilih efek <strong>Transisi</strong> &amp; <strong>Motion</strong> → <strong>(3)</strong> Klik <strong>Uji Pratinjau</strong> atau langsung <strong>Render MP4</strong>.
                            </div>

                            {/* One-click cut from Playhead + Live Test Preview + Reset */}
                            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.38rem' }}>
                              <button
                                type="button"
                                className="pill-btn"
                                onClick={() => {
                                  if (!currentClipKey) return;
                                  setCustomHookReorderMap(prev => ({
                                    ...prev,
                                    [currentClipKey]: { start: suggestedStart, end: suggestedEnd },
                                  }));
                                  setEnableHookReorder(true);
                                  handleStartHookFlowPreview(suggestedStart, suggestedEnd);
                                }}
                                style={{ fontSize: '0.68rem', padding: '0.24rem 0.58rem', background: 'rgba(250, 204, 21, 0.18)', borderColor: 'rgba(250, 204, 21, 0.5)', color: '#fef08a', fontWeight: 700 }}
                              >
                                {previewPosition >= 2.0
                                  ? `✂️ Ambil 3d dari Playhead (${previewPosition.toFixed(1)}d) Jadi Opening`
                                  : `✂️ Auto-Ambil Scene Klimaks (${(suggestedStart - clipStart).toFixed(1)}d) Jadi Opening`}
                              </button>

                              {hasHrRange && enableHookReorder && (
                                <button
                                  type="button"
                                  className="pill-btn"
                                  onClick={() => handleStartHookFlowPreview(effHrStart!, effHrEnd!)}
                                  style={{ fontSize: '0.68rem', padding: '0.24rem 0.55rem', background: 'rgba(56, 189, 248, 0.18)', borderColor: 'rgba(56, 189, 248, 0.5)', color: '#7dd3fc', fontWeight: 700 }}
                                >
                                  ▶ Uji Opening + Transisi
                                </button>
                              )}

                              {customHr && (
                                <button
                                  type="button"
                                  className="pill-btn"
                                  onClick={() => {
                                    hookFlowPreviewRef.current.active = false;
                                    setHookPreviewPhase('idle');
                                    setCustomHookReorderMap(prev => {
                                      const next = { ...prev };
                                      delete next[currentClipKey];
                                      return next;
                                    });
                                  }}
                                  style={{ fontSize: '0.67rem', padding: '0.2rem 0.45rem' }}
                                >
                                  ↺ Reset
                                </button>
                              )}
                            </div>

                            {/* Transition Picker — Always Visible so User Knows Where It Lives */}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', marginTop: '0.1rem' }}>
                              <span style={{ fontSize: '0.69rem', fontWeight: 600, color: '#93c5fd' }}>
                                ✨ Efek Transisi Pembuka → Obrolan:
                              </span>
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.32rem' }}>
                                {[
                                  { id: 'fadewhite', label: '⚡ Flash Putih' },
                                  { id: 'zoomin', label: '🔍 Zoom Whip' },
                                  { id: 'smoothleft', label: '💨 Slide Halus' },
                                  { id: 'hblur', label: '🌀 Blur Whip' },
                                  { id: 'fade', label: '✨ Crossfade' },
                                  { id: 'fadeblack', label: '🎬 Fade Gelap' },
                                  { id: 'none', label: '✂️ Hard Cut' },
                                ].map(tx => (
                                  <button
                                    key={tx.id}
                                    type="button"
                                    className={`pill-btn ${hookTransition === tx.id ? 'active' : ''}`}
                                    onClick={() => setHookTransition(tx.id as HookTransitionOption)}
                                    style={{ fontSize: '0.67rem', padding: '0.18rem 0.48rem' }}
                                  >
                                    {tx.label}
                                  </button>
                                ))}
                              </div>
                            </div>

                            {/* Quick Motion Picker inside Hook/Story card */}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.28rem', borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: '0.32rem' }}>
                              <span style={{ fontSize: '0.69rem', fontWeight: 600, color: '#7dd3fc' }}>
                                🎥 Efek Motion Video Klip:
                              </span>
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem' }}>
                                {[
                                  { id: 'none', label: 'Statis' },
                                  { id: 'slow_zoom_in', label: '🔍 Zoom-In 108%' },
                                  { id: 'hook_punch_zoom', label: '💥 Punch Awal' },
                                  { id: 'dynamic_pulse', label: '🌊 Napas Kamera' },
                                  { id: 'slow_zoom_out', label: '🔎 Zoom-Out' },
                                ].map(m => (
                                  <button
                                    key={m.id}
                                    type="button"
                                    className={`pill-btn ${videoMotion === m.id ? 'active' : ''}`}
                                    onClick={() => setVideoMotion(m.id as VideoMotionOption)}
                                    style={{ fontSize: '0.66rem', padding: '0.16rem 0.44rem' }}
                                  >
                                    {m.label}
                                  </button>
                                ))}
                              </div>
                            </div>

                            {currentPreviewClip.story_structure?.map((st, sIdx) => (
                              <div key={sIdx} style={{ fontSize: '0.71rem', color: '#e2e8f0', background: 'rgba(15, 23, 42, 0.5)', borderRadius: '6px', padding: '0.3rem 0.48rem' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, color: '#93c5fd' }}>
                                  <span>{st.order}. {st.role}</span>
                                  <span>
                                    {Math.floor(st.start_time / 60)}:{String(Math.floor(st.start_time % 60)).padStart(2, '0')} –{' '}
                                    {Math.floor(st.end_time / 60)}:{String(Math.floor(st.end_time % 60)).padStart(2, '0')}
                                  </span>
                                </div>
                                {st.transcript_excerpt && (
                                  <div style={{ color: '#cbd5e1', marginTop: '0.1rem', fontStyle: 'italic' }}>&ldquo;{st.transcript_excerpt}&rdquo;</div>
                                )}
                              </div>
                            ))}
                            {currentPreviewClip.visual_instructions && currentPreviewClip.visual_instructions.length > 0 && (
                              <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: '0.32rem', display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                                <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#7dd3fc' }}>🎨 Instruksi Visual Editor AI:</span>
                                {currentPreviewClip.visual_instructions.map((vi, vIdx) => (
                                  <div key={vIdx} style={{ fontSize: '0.69rem', color: '#cbd5e1' }}>
                                    <strong style={{ color: '#38bdf8' }}>{vi.relative_timestamp}:</strong> {vi.action}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.2rem' }}>
                          <label style={{ fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                            Caption Sosial Media (TikTok / Reels / Shorts):
                          </label>
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => handleCopyStudioText(activeCap, 'Caption')}
                            style={{ fontSize: '0.68rem', padding: '0.14rem 0.45rem' }}
                          >
                            📋 Salin Caption
                          </button>
                        </div>
                        <textarea
                          rows={2}
                          className="studio-text-input"
                          value={activeCap}
                          onChange={(e) => {
                            if (!currentClipKey) return;
                            setCustomClipCaptions(prev => ({ ...prev, [currentClipKey]: e.target.value }));
                          }}
                          placeholder="Tulis atau edit caption siap posting..."
                          style={{ width: '100%', fontSize: '0.79rem', padding: '0.45rem 0.6rem', resize: 'vertical' }}
                        />
                      </div>

                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.2rem' }}>
                          <label style={{ fontSize: '0.74rem', fontWeight: 600, color: '#7dd3fc' }}>
                            🏷️ Hashtag Viral (Huruf Kecil):
                          </label>
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => handleCopyStudioText(activeTags, 'Hashtag')}
                            style={{ fontSize: '0.68rem', padding: '0.14rem 0.45rem' }}
                          >
                            🏷️ Salin Hashtag
                          </button>
                        </div>
                        <input
                          type="text"
                          className="studio-text-input"
                          value={activeTags}
                          onChange={(e) => {
                            if (!currentClipKey) return;
                            setCustomClipHashtags(prev => ({ ...prev, [currentClipKey]: e.target.value.toLowerCase() }));
                          }}
                          placeholder="#fyp #reels #shorts #viral #podcast"
                          style={{ width: '100%', fontSize: '0.78rem', padding: '0.38rem 0.6rem', color: '#7dd3fc' }}
                        />
                      </div>

                      <button
                        type="button"
                        className="glowing-btn"
                        onClick={() => handleCopyStudioText(combinedReady, 'Caption & Hashtag')}
                        style={{ padding: '0.45rem 0.75rem', fontSize: '0.78rem', borderRadius: '8px', width: '100%', boxShadow: 'none' }}
                      >
                        🚀 Salin Caption &amp; Hashtag Siap Upload
                      </button>
                    </div>
                  </details>
                );
              })()}

              {/* 4. Title / Hook Banner */}
              {!footballVersions && (<details className="studio-card-group" open>
            <summary className="group-header">
              <span className="group-title">{t.studio.titleBannerTitle}</span>
              <span className="group-badge">
                {t.studio.customYBadge(safeTitleY)}
              </span>
            </summary>

            {/* Visual Hook Banner Thumbnail Card Grid (d7ab3a91 reference style) */}
            <div style={{ marginBottom: '0.95rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.55rem' }}>
                <span style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--editor-text)' }}>
                  ✨ Gaya Spanduk Judul ({HOOK_BANNER_SPECS.length} Desain)
                </span>
                <div style={{ display: 'inline-flex', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', padding: '2px' }}>
                  <button
                    type="button"
                    onClick={() => setHookTemplateFilter('all')}
                    className={`pill-btn ${hookTemplateFilter === 'all' ? 'active' : ''}`}
                    style={{ fontSize: '0.68rem', padding: '0.18rem 0.55rem', borderRadius: '6px' }}
                  >
                    Semua ({HOOK_BANNER_SPECS.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setHookTemplateFilter('popular')}
                    className={`pill-btn ${hookTemplateFilter === 'popular' ? 'active' : ''}`}
                    style={{ fontSize: '0.68rem', padding: '0.18rem 0.55rem', borderRadius: '6px' }}
                  >
                    🔥 Populer
                  </button>
                </div>
              </div>

              <div className="hook-template-visual-grid">
                {HOOK_BANNER_SPECS.filter(tpl => hookTemplateFilter === 'all' || Boolean(tpl.tag)).map(tpl => {
                  const isActive = hookTemplate === tpl.id;
                  const sampleLine1 = tpl.defaultKicker ? tpl.defaultKicker : 'Ternyata ini';
                  const sampleLine2 = 'RAHASIA VIRALNYA';
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      className={`hook-style-thumb-card ${isActive ? 'active' : ''}`}
                      onClick={() => setHookTemplate(tpl.id)}
                      title={tpl.label}
                    >
                      <div className="hook-style-thumb-stage">
                        {tpl.tag && (
                          <span className="hook-style-corner-tag">{tpl.tag}</span>
                        )}
                        <div
                          className="hook-style-mini-banner"
                          style={{
                            background: tpl.cardBg || 'transparent',
                            border: tpl.cardBorder && tpl.cardBorder !== 'none' ? tpl.cardBorder : 'none',
                            borderLeft: tpl.accentBar ? `3px solid ${tpl.accentBar}` : undefined,
                          }}
                        >
                          {tpl.kickerBg && (
                            <span
                              style={{
                                fontSize: '6.5px',
                                fontWeight: 800,
                                padding: '1px 4px',
                                borderRadius: '3px',
                                background: tpl.kickerBg,
                                color: tpl.kickerColor || '#111827',
                                letterSpacing: '0.03em',
                              }}
                            >
                              {sampleLine1}
                            </span>
                          )}
                          <span
                            style={{
                              fontSize: '8.5px',
                              fontWeight: 900,
                              lineHeight: 1.15,
                              color: tpl.textColor,
                              textShadow: tpl.isLight || tpl.cardBg ? 'none' : '0 1px 2px rgba(0,0,0,0.9)',
                            }}
                          >
                            TERNYATA DIA
                          </span>
                          <span
                            style={{
                              fontSize: '8.5px',
                              fontWeight: 900,
                              lineHeight: 1.15,
                              padding: tpl.ribbonBg ? '1px 5px' : '0',
                              borderRadius: '3px',
                              background: tpl.ribbonBg || 'transparent',
                              color: tpl.ribbonBg ? (tpl.ribbonColor || '#111827') : tpl.textColor,
                              textShadow: tpl.ribbonBg || tpl.isLight ? 'none' : '0 1px 2px rgba(0,0,0,0.9)',
                            }}
                          >
                            {sampleLine2}
                          </span>
                        </div>
                      </div>
                      <span className="hook-style-thumb-label">
                        {isActive ? `✓ ${tpl.label}` : tpl.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Hook Banner Entry Animation Picker */}
            <div
              style={{
                background: 'rgba(15, 23, 42, 0.5)',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '10px',
                padding: '0.6rem 0.75rem',
                marginBottom: '0.85rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.45rem' }}>
                <span style={{ fontSize: '0.76rem', fontWeight: 700, color: '#e2e8f0' }}>
                  🎞️ Animasi Masuk Spanduk Judul
                </span>
                {hookAnimation !== 'none' && (
                  <button
                    type="button"
                    onClick={() => setHookAnimPreviewNonce(n => n + 1)}
                    style={{
                      fontSize: '0.68rem',
                      padding: '0.16rem 0.48rem',
                      borderRadius: '6px',
                      background: 'rgba(56, 189, 248, 0.16)',
                      color: '#7dd3fc',
                      border: '1px solid rgba(56, 189, 248, 0.35)',
                      cursor: 'pointer',
                      fontWeight: 600,
                    }}
                  >
                    ▶ Putar Ulang
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                {(
                  [
                    { id: 'none', label: 'Tanpa' },
                    { id: 'pop', label: '✨ Pop Bounce' },
                    { id: 'slide_down', label: '⬇️ Slide Turun' },
                    { id: 'slide_up', label: '⬆️ Slide Naik' },
                    { id: 'slide_right', label: '➡️ Geser Masuk' },
                    { id: 'fade', label: '🌫️ Fade Halus' },
                    { id: 'bounce', label: '🏀 Pantul' },
                    { id: 'zoom', label: '🔍 Zoom Masuk' },
                  ] as const
                ).map(anim => {
                  const active = hookAnimation === anim.id;
                  return (
                    <button
                      key={anim.id}
                      type="button"
                      onClick={() => {
                        setHookAnimation(anim.id);
                        setHookAnimPreviewNonce(n => n + 1);
                      }}
                      className={`pill-btn ${active ? 'active' : ''}`}
                      style={{ fontSize: '0.71rem', padding: '0.26rem 0.6rem', borderRadius: '7px' }}
                    >
                      {anim.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Informative Kicker Tag, Source Attribution & Highlight Line Controls */}
            <div
              style={{
                background: 'rgba(15, 23, 42, 0.5)',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '10px',
                padding: '0.65rem 0.75rem',
                marginBottom: '0.85rem',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.55rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.76rem', fontWeight: 700, color: '#e2e8f0' }}>
                  📌 Info Tambahan Spanduk (Opsional)
                </span>
                {(hookKicker || hookSource) && (
                  <button
                    type="button"
                    onClick={() => {
                      setHookKicker('');
                      setHookSource('');
                    }}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#94a3b8',
                      fontSize: '0.7rem',
                      cursor: 'pointer',
                      textDecoration: 'underline',
                      padding: 0,
                    }}
                  >
                    Bersihkan Info
                  </button>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.7rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>
                    Tag / Kicker Atas:
                  </label>
                  <input
                    type="text"
                    className="studio-text-input"
                    style={{ width: '100%', boxSizing: 'border-box', fontSize: '0.76rem', padding: '0.35rem 0.55rem' }}
                    placeholder="Contoh: BREAKING, INFO AI"
                    value={hookKicker}
                    onChange={e => setHookKicker(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.7rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>
                    Sumber / Keterangan Bawah:
                  </label>
                  <input
                    type="text"
                    className="studio-text-input"
                    style={{ width: '100%', boxSizing: 'border-box', fontSize: '0.76rem', padding: '0.35rem 0.55rem' }}
                    placeholder="Sources: Youtube (Channel)"
                    value={hookSource}
                    onChange={e => setHookSource(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem', alignItems: 'center' }}>
                <span style={{ fontSize: '0.68rem', color: '#94a3b8' }}>Tag cepat:</span>
                {['BREAKING NEWS', 'FAKTA VIRAL', 'INFO AI', 'PODCAST CLIP', 'RAHASIA'].map(chip => (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => setHookKicker(hookKicker === chip ? '' : chip)}
                    style={{
                      fontSize: '0.66rem',
                      padding: '0.14rem 0.42rem',
                      borderRadius: '5px',
                      background: hookKicker === chip ? '#38bdf8' : 'rgba(255,255,255,0.08)',
                      color: hookKicker === chip ? '#0f172a' : '#cbd5e1',
                      border: '1px solid rgba(255,255,255,0.12)',
                      cursor: 'pointer',
                      fontWeight: 600,
                    }}
                  >
                    {chip}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setHookSource(hookSource ? '' : 'Sources: YouTube Podcast')}
                  style={{
                    fontSize: '0.66rem',
                    padding: '0.14rem 0.42rem',
                    borderRadius: '5px',
                    background: hookSource ? '#facc15' : 'rgba(255,255,255,0.08)',
                    color: hookSource ? '#111827' : '#cbd5e1',
                    border: '1px solid rgba(255,255,255,0.12)',
                    cursor: 'pointer',
                    fontWeight: 600,
                  }}
                >
                  + Sources: YouTube
                </button>
              </div>

              {getHookBannerSpec(hookTemplate).ribbonBg && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.4rem', flexWrap: 'wrap', paddingTop: '0.15rem' }}>
                  <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', fontWeight: 600 }}>
                    Baris yang Disorot (Stabilo):
                  </span>
                  <div style={{ display: 'flex', gap: '0.28rem' }}>
                    {(
                      [
                        { id: 'auto', label: 'Otomatis' },
                        { id: '1', label: 'Baris 1' },
                        { id: '2', label: 'Baris 2' },
                        { id: '3', label: 'Baris 3' },
                        { id: 'none', label: 'Tanpa' },
                      ] as const
                    ).map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setHookHighlightLine(opt.id)}
                        style={{
                          fontSize: '0.68rem',
                          padding: '0.16rem 0.44rem',
                          borderRadius: '6px',
                          background: hookHighlightLine === opt.id ? '#facc15' : 'rgba(255,255,255,0.08)',
                          color: hookHighlightLine === opt.id ? '#111827' : '#cbd5e1',
                          border: '1px solid rgba(255,255,255,0.15)',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Visibility Selector */}
            <div className="title-inputs-row" style={{ alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.65rem' }}>
              <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                {t.studio.titleVisibilityLabel || "Title Display:"}
              </span>
              <select
                className="studio-select"
                value={titlePosition}
                onChange={e => setTitlePosition(e.target.value as TitlePosition)}
                style={{ minWidth: '130px' }}
              >
                <option value="auto">{t.studio.titleVisible}</option>
                <option value="none">{t.studio.titleDisabled}</option>
              </select>
            </div>

            {titlePosition === 'none' && (
              <div className="subtitles-disabled-notice-box" style={{ marginBottom: '0.75rem' }}>
                <span><Icon name="info" />{t.studio.titleDisabledNotice || "Headline hook & title banner are disabled. Live preview and final export will have no hook banner."}</span>
              </div>
            )}

            {/* Prefix & Suffix Controls */}
            {titlePosition !== 'none' && (
              <>
                {/* Active Clip Title Customizer */}
                <div className="hook-clip-title-input-wrap" style={{ marginBottom: '0.75rem', width: '100%' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                    <label className="hook-input-label" style={{ margin: 0, fontWeight: 500, fontSize: '0.8rem', color: 'var(--text-secondary)' }}><Icon name="type" />{t.studio.clipTitleEditLabel || "Hook Title (Active Clip):"}
                    </label>
                    {currentCustomTitle !== undefined && currentCustomTitle.trim() !== '' && currentCustomTitle !== (currentPreviewClip?.title_suggestion || currentPreviewClip?.title) && (
                      <button
                        type="button"
                        className="reset-title-link-btn"
                        onClick={() => {
                          setCustomClipTitles(prev => {
                            const next = { ...prev };
                            delete next[currentClipKey];
                            return next;
                          });
                        }}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: "var(--primary, var(--primary))",
                          fontSize: '0.74rem',
                          fontWeight: 500,
                          cursor: 'pointer',
                          padding: 0,
                          textDecoration: 'underline'
                        }}
                      >
                        ↺ {t.studio.resetToAiTitle || "Reset to AI Title"}
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    className="studio-text-input"
                    style={{ width: '100%', boxSizing: 'border-box' }}
                    placeholder={currentPreviewClip?.title_suggestion || currentPreviewClip?.title || t.studio.titlePlaceholder}
                    value={currentCustomTitle !== undefined ? currentCustomTitle : (currentPreviewClip?.title_suggestion || currentPreviewClip?.title || '')}
                    onChange={e => {
                      const val = e.target.value;
                      setCustomClipTitles(prev => ({
                        ...prev,
                        [currentClipKey]: val
                      }));
                    }}
                  />
                </div>

                <div className="hook-prefix-suffix-grid">
                  <div className="hook-input-col">
                    <label className="hook-input-label">{t.studio.titlePrefixLabel}</label>
                    <input
                      type="text"
                      className="studio-text-input"
                      placeholder={t.studio.titlePrefixPlaceholder}
                      value={titlePrefix}
                      onChange={e => setTitlePrefix(e.target.value)}
                    />
                  </div>
                  <div className="hook-input-col">
                    <label className="hook-input-label">{t.studio.titleSuffixLabel}</label>
                    <input
                      type="text"
                      className="studio-text-input"
                      placeholder={t.studio.titleSuffixPlaceholder}
                      value={titleSuffix}
                      onChange={e => setTitleSuffix(e.target.value)}
                    />
                  </div>
                </div>

                {/* Combined Banner Preview Info */}
                <div className="hook-banner-preview-box">
                  <div className="hook-base-badge">
                    <span className="badge-tag"><Icon name="bookmark" />{t.studio.titleBaseHookBadge}:</span>
                    <span className="badge-text" title={baseClipHookTitle}>{baseClipHookTitle}</span>
                  </div>
                  <div className="hook-combined-result">
                    <span className="combined-label"><Icon name="type" />{t.studio.titleFullPreview}</span>
                    <span className="combined-text">
                      {titlePrefix && <span className="pfx-highlight">{titlePrefix}</span>}
                      <span className="base-highlight">{baseClipHookTitle}</span>
                      {titleSuffix && <span className="sfx-highlight">{titleSuffix}</span>}
                    </span>
                  </div>
                </div>

                {/* Batch Helper Note */}
                <div style={{ marginTop: '0.5rem', fontSize: '0.74rem', color: "var(--text-muted, var(--text-primary))", lineHeight: 1.4 }}>
                  {t.studio.batchTitleNote}
                </div>

                {/* Title Duration Option */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.75rem' }}>
                  <span className="sub-toggle-label">{t.studio.titleDurationLabel}</span>
                  <div className="toggle-pill-group">
                    <button
                      type="button"
                      className={`pill-btn ${titleDuration === 'entire' ? 'active' : ''}`}
                      onClick={() => setTitleDuration('entire')}
                    >
                      {t.studio.durationEntire}
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${titleDuration === '5s' ? 'active' : ''}`}
                      onClick={() => setTitleDuration('5s')}
                    >
                      {t.studio.duration5s}
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${titleDuration === '10s' ? 'active' : ''}`}
                      onClick={() => setTitleDuration('10s')}
                    >
                      {t.studio.duration10s}
                    </button>
                  </div>
                </div>

                {/* Title Font Family with Dedicated Dropzone */}
                <div className="studio-font-section">
                  <div className="font-section-header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                      <span className="sub-toggle-label" style={{ margin: 0, fontWeight: 600, color: 'var(--text-secondary)' }}><Icon name="type" />{t.studio.titleFontFamily || "Title Font Family"}
                      </span>
                      <span className="badge" style={{ fontSize: '0.68rem', padding: '0.1rem 0.45rem', opacity: 0.85 }}>
                        {titleFont}
                      </span>
                    </div>
                  </div>

                  {/* Title Font Pills List */}
                  <div className="toggle-pill-group" style={{ flexWrap: 'wrap', width: '100%' }}>
                    {availableFonts.map(font => (
                      <button
                        key={`title-font-${font.name}`}
                        type="button"
                        className={`pill-btn ${titleFont === font.name ? 'active' : ''}`}
                        onClick={() => setTitleFont(font.name)}
                        style={{ fontFamily: font.name, fontSize: '0.78rem' }}
                      >
                        {font.name}
                        {font.is_custom && <span style={{ marginLeft: '4px', fontSize: '0.62rem', opacity: 0.85, color: "#916100" }}>★</span>}
                      </button>
                    ))}
                  </div>

                  {/* Title Font Drag & Drop Dropzone */}
                  <div
                    className={`font-dropzone ${isTitleFontDragging ? 'drag-over' : ''}`}
                    onClick={() => titleFontInputRef.current?.click()}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setIsTitleFontDragging(true);
                    }}
                    onDragLeave={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setIsTitleFontDragging(false);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setIsTitleFontDragging(false);
                      const file = e.dataTransfer.files?.[0];
                      if (file) handleUploadFont(file, 'title');
                    }}
                    title="Drag and drop or click to upload custom font file (.ttf, .otf, .woff, .woff2)"
                  >
                    <input
                      ref={titleFontInputRef}
                      type="file"
                      accept=".ttf,.otf,.woff,.woff2"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) handleUploadFont(file, 'title');
                        e.target.value = '';
                      }}
                      disabled={isUploadingFont}
                    />
                    <span className="font-dropzone-icon">
                      {isUploadingFont ? "…" : isTitleFontDragging ? "Drop file" : "Choose file"}
                    </span>
                    <div className="font-dropzone-text">
                      <span className="font-dropzone-title">
                        {isUploadingFont ? (t.studio.uploadingFont || 'Uploading font...') : (t.studio.dropFontHint || 'Upload Custom Font (.ttf, .otf, .woff, .woff2)')}
                      </span>
                      <span className="font-dropzone-desc">
                        {t.studio.dropFontSub || 'Drag & drop font file here or click to browse'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Title Text Size Option with Uncapped Manual Pixel Input */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.75rem' }}>
                  <span className="sub-toggle-label">{t.studio.titleFontSize || "Title Text Size:"}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <div className="toggle-pill-group">
                      <button
                        type="button"
                        className={`pill-btn ${titleFontSize === 'small' ? 'active' : ''}`}
                        onClick={() => {
                          setTitleFontSize('small');
                          setTitleFontSizePx(50);
                        }}
                      >
                        {t.studio.sizeSmall} (50px)
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${titleFontSize === 'medium' ? 'active' : ''}`}
                        onClick={() => {
                          setTitleFontSize('medium');
                          setTitleFontSizePx(75);
                        }}
                      >
                        {t.studio.sizeMedium} (75px)
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${titleFontSize === 'big' ? 'active' : ''}`}
                        onClick={() => {
                          setTitleFontSize('big');
                          setTitleFontSizePx(100);
                        }}
                      >
                        {t.studio.sizeBig} (100px)
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${titleFontSize === 'custom' ? 'active' : ''}`}
                        onClick={() => setTitleFontSize('custom')}
                      >
                        {t.studio.sizeCustom || 'Custom'}
                      </button>
                    </div>
                    {/* Manual Numeric PX Input (Unlimited, 1 - 1000px) */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                      <input
                        type="number"
                        min="1"
                        max="1000"
                        step="1"
                        value={titleFontSizePx || ''}
                        placeholder="px"
                        onChange={(e) => {
                          const raw = e.target.value;
                          if (raw === '') {
                            setTitleFontSizePx(0);
                            setTitleFontSize('custom');
                            return;
                          }
                          const num = parseInt(raw, 10);
                          const val = isNaN(num) ? 0 : Math.max(1, Math.min(1000, num));
                          setTitleFontSizePx(val);
                          setTitleFontSize('custom');
                        }}
                        className="studio-text-input"
                        style={{
                          width: '72px',
                          padding: '0.22rem 0.45rem',
                          fontSize: '0.78rem',
                          textAlign: 'center',
                          borderRadius: '6px',
                          border: titleFontSize === 'custom' ? "1px solid var(--primary, var(--primary))" : "1px solid rgba(255, 255, 255, 0.09)",
                        }}
                        title="Enter custom title font size in pixels (px, 1 - 1000)"
                      />
                      <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: 600 }}>px</span>
                    </div>
                  </div>
                </div>

                {/* Title Letter Style Option */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.75rem' }}>
                  <span className="sub-toggle-label">{t.studio.titleLetterStyle || "Title Letter Style:"}</span>
                  <div className="toggle-pill-group">
                    <button
                      type="button"
                      className={`pill-btn ${titleTextCase === 'uppercase' ? 'active' : ''}`}
                      onClick={() => setTitleTextCase('uppercase')}
                    >
                      {t.studio.letterCaps}
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${titleTextCase === 'capitalize' ? 'active' : ''}`}
                      onClick={() => setTitleTextCase('capitalize')}
                    >
                      {t.studio.letterTitle}
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${titleTextCase === 'lowercase' ? 'active' : ''}`}
                      onClick={() => setTitleTextCase('lowercase')}
                    >
                      {t.studio.letterLower}
                    </button>
                  </div>
                </div>

                {/* Title Vertical Position Controls */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.85rem', flexDirection: 'column', alignItems: 'stretch' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem' }}>
                    <span className="sub-toggle-label" style={{ margin: 0 }}>
                      {t.studio.titleYLabel || " Title Vertical Position:"}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <span className="badge" style={{ fontSize: '0.74rem', padding: '0.15rem 0.45rem' }}>
                        {t.studio.titleYVal(safeTitleY, titleLineCount >= 3)}
                      </span>
                      <button
                        type="button"
                        className="reset-btn"
                        onClick={handleResetTitlePosition}
                        title={t.studio.resetPositionTooltip}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.4rem', border: "1px solid rgba(255, 255, 255, 0.09)", background: 'transparent', color: 'var(--text-muted)', borderRadius: '4px', cursor: 'pointer' }}
                      >
                        {t.studio.resetPosition}
                      </button>
                    </div>
                  </div>
                  <input
                    type="range"
                    min="3"
                    max={maxTitleY}
                    step="1"
                    value={safeTitleY}
                    onChange={(e) => {
                      setTitleYPercent(Number(e.target.value));
                      setIsCustomTitleY(true);
                    }}
                    className="position-slider"
                  />
                  <div className="quick-presets-row" style={{ display: 'flex', gap: '0.4rem', marginTop: '0.45rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className={`pill-btn ${safeTitleY === 12 ? 'active' : ''}`}
                      onClick={() => {
                        setTitleYPercent(12);
                        setIsCustomTitleY(true);
                      }}
                      style={{ fontSize: '0.72rem', padding: '0.18rem 0.5rem' }}
                    >
                      Di Atas (12%)
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${safeTitleY === 46 ? 'active' : ''}`}
                      onClick={() => {
                        setTitleYPercent(46);
                        setIsCustomTitleY(true);
                      }}
                      style={{ fontSize: '0.72rem', padding: '0.18rem 0.5rem' }}
                    >
                      Di Tengah (46%)
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${safeTitleY === 70 ? 'active' : ''}`}
                      onClick={() => {
                        setTitleYPercent(70);
                        setIsCustomTitleY(true);
                      }}
                      style={{ fontSize: '0.72rem', padding: '0.18rem 0.5rem' }}
                    >
                      Di Bawah (70%)
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${!isCustomTitleY ? 'active' : ''}`}
                      onClick={handleResetTitlePosition}
                      style={{ fontSize: '0.72rem', padding: '0.18rem 0.5rem' }}
                    >
                      {t.studio.quickDefault(`${getDefaultPositions(aspectRatio, titleLineCount, streamerPreset).titleY}%`)}
                    </button>
                  </div>
                </div>
              </>
            )}
          </details>)}
            </>
          )}

          {/* CATEGORY: CAPTION & SUBTITLE */}
          {(studioCategory === 'caption' || studioCategory === 'all') && (
            <>
              {/* 5. Subtitle Style & Font */}
              <details className="studio-card-group" open>
            <summary className="group-header">
              <span className="group-title">{t.studio.subtitlesTitle}</span>
              <span className="group-badge success-badge">{t.studio.strictlyOneLine}</span>
            </summary>

            {/* Subtitle Visibility Selector */}
            <div className="title-inputs-row" style={{ alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.65rem' }}>
              <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                {t.studio.subtitlesVisibilityLabel}
              </span>
              <select
                className="studio-select"
                value={captionStyle !== 'none' ? 'visible' : 'disabled'}
                onChange={e => {
                  const isVis = e.target.value === 'visible';
                  if (isVis) {
                    setCaptionStyle(lastActiveCaptionStyle !== 'none' ? lastActiveCaptionStyle : 'viral_pop');
                  } else {
                    if (captionStyle !== 'none') {
                      setLastActiveCaptionStyle(captionStyle);
                    }
                    setCaptionStyle('none');
                  }
                }}
                style={{ minWidth: '130px' }}
              >
                <option value="visible">{t.studio.subtitlesVisible}</option>
                <option value="disabled">{t.studio.subtitlesDisabled}</option>
              </select>
            </div>

            {captionStyle === 'none' && (
              <div className="subtitles-disabled-notice-box" style={{ marginBottom: '0.75rem' }}>
                <span><Icon name="info" />{t.studio.subtitlesDisabledNotice}</span>
              </div>
            )}

            <div className={`caption-styles-grid ${captionStyle === 'none' ? 'subtitles-dimmed' : ''}`}>
              <button
                type="button"
                className={`caption-style-card viral-pop ${captionStyle === 'viral_pop' ? 'active' : ''}`}
                onClick={() => {
                  setCaptionStyle('viral_pop');
                  setLastActiveCaptionStyle('viral_pop');
                  setSubtitleHighlightColor('#FFE600');
                  setSubtitlePrimaryColor('#FFFFFF');
                  setSubtitleOutlineColor('#000000');
                  setSubtitleOutlineWidth(4);
                  setSubtitleAnimation('karaoke_pop');
                }}
              >
                <div className="caption-preview-text">
                  VIRAL <span className="pop-yellow">POP</span>
                </div>
                <span className="caption-style-sub">{t.studio.styleViralPopSub}</span>
              </button>

              <button
                type="button"
                className={`caption-style-card beast-punch ${captionStyle === 'beast_punch' ? 'active' : ''}`}
                onClick={() => {
                  setCaptionStyle('beast_punch');
                  setLastActiveCaptionStyle('beast_punch');
                  setSubtitleHighlightColor('#00FF66');
                  setSubtitlePrimaryColor('#FFFFFF');
                  setSubtitleOutlineColor('#000000');
                  setSubtitleOutlineWidth(4);
                  setSubtitleAnimation('karaoke_pop');
                }}
              >
                <div className="caption-preview-text">
                  BEAST <span className="pop-green">PUNCH</span>
                </div>
                <span className="caption-style-sub">{t.studio.styleBeastPunchSub}</span>
              </button>

              <button
                type="button"
                className={`caption-style-card cyber-violet ${captionStyle === 'cyber_violet' ? 'active' : ''}`}
                onClick={() => {
                  setCaptionStyle('cyber_violet');
                  setLastActiveCaptionStyle('cyber_violet');
                  setSubtitleHighlightColor('#D946EF');
                  setSubtitlePrimaryColor('#FFFFFF');
                  setSubtitleOutlineColor('#1E1B4B');
                  setSubtitleOutlineWidth(4);
                  setSubtitleAnimation('glow_pulse');
                }}
              >
                <div className="caption-preview-text">
                  CYBER <span className="pop-violet">VIOLET</span>
                </div>
                <span className="caption-style-sub">{t.studio.styleCyberVioletSub}</span>
              </button>

              <button
                type="button"
                className={`caption-style-card fire-red ${captionStyle === 'fire_red' ? 'active' : ''}`}
                onClick={() => {
                  setCaptionStyle('fire_red');
                  setLastActiveCaptionStyle('fire_red');
                  setSubtitleHighlightColor('#FF2E2E');
                  setSubtitlePrimaryColor('#FFFFFF');
                  setSubtitleOutlineColor('#000000');
                  setSubtitleOutlineWidth(4);
                  setSubtitleAnimation('color_jump');
                }}
              >
                <div className="caption-preview-text">
                  FIRE <span className="pop-red">CRIMSON</span>
                </div>
                <span className="caption-style-sub">{t.studio.styleFireRedSub}</span>
              </button>

              <button
                type="button"
                className={`caption-style-card electric-cyan ${captionStyle === 'electric_cyan' ? 'active' : ''}`}
                onClick={() => {
                  setCaptionStyle('electric_cyan');
                  setLastActiveCaptionStyle('electric_cyan');
                  setSubtitleHighlightColor('#00F0FF');
                  setSubtitlePrimaryColor('#FFFFFF');
                  setSubtitleOutlineColor('#000000');
                  setSubtitleOutlineWidth(4);
                  setSubtitleAnimation('box_highlight');
                }}
              >
                <div className="caption-preview-text">
                  ELECTRIC <span className="pop-cyan">CYAN</span>
                </div>
                <span className="caption-style-sub">{t.studio.styleElectricCyanSub}</span>
              </button>

              <button
                type="button"
                className={`caption-style-card golden-aura ${captionStyle === 'golden_aura' ? 'active' : ''}`}
                onClick={() => {
                  setCaptionStyle('golden_aura');
                  setLastActiveCaptionStyle('golden_aura');
                  setSubtitleHighlightColor('#FFB800');
                  setSubtitlePrimaryColor('#FFFFFF');
                  setSubtitleOutlineColor('#3B0764');
                  setSubtitleOutlineWidth(4);
                  setSubtitleAnimation('glow_pulse');
                }}
              >
                <div className="caption-preview-text">
                  GOLDEN <span className="pop-gold">AURA</span>
                </div>
                <span className="caption-style-sub">{t.studio.styleGoldenAuraSub}</span>
              </button>

              <button
                type="button"
                className={`caption-style-card clean-minimal ${captionStyle === 'clean_minimal' ? 'active' : ''}`}
                onClick={() => {
                  setCaptionStyle('clean_minimal');
                  setLastActiveCaptionStyle('clean_minimal');
                  setSubtitleHighlightColor('#FFFFFF');
                  setSubtitlePrimaryColor('#F1F5F9');
                  setSubtitleOutlineColor('#000000');
                  setSubtitleOutlineWidth(2);
                  setSubtitleAnimation('static');
                }}
              >
                <div className="caption-preview-text">
                  <span className="minimal-pill">{t.studio.styleCleanMinimal}</span>
                </div>
                <span className="caption-style-sub">{t.studio.styleCleanMinimalSub}</span>
              </button>

              <button
                type="button"
                className={`caption-style-card none ${captionStyle === 'none' ? 'active' : ''}`}
                onClick={() => setCaptionStyle('none')}
              >
                <div className="caption-preview-text">{t.studio.styleNone}</div>
                <span className="caption-style-sub">{t.studio.styleNoneSub}</span>
              </button>
            </div>

            {captionStyle !== 'none' && (
              <>
                {/* Subtitle Translate Quick Bar (Live Preview & Batch Render) */}
                <div
                  className="studio-sub-toggle"
                  style={{
                    marginTop: '0.85rem',
                    background: 'rgba(14, 165, 233, 0.08)',
                    border: '1px solid rgba(56, 189, 248, 0.28)',
                    borderRadius: '10px',
                    padding: '0.65rem 0.75rem',
                    flexDirection: 'column',
                    alignItems: 'stretch',
                    gap: '0.45rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <span className="sub-toggle-label" style={{ margin: 0, color: '#7dd3fc' }}>
                      🌐 {language === 'id' ? 'Translate Subtitle Otomatis:' : 'Auto-Translate Subtitles:'}
                    </span>
                    <span className="badge" style={{ fontSize: '0.68rem', padding: '0.12rem 0.45rem' }}>
                      {isTranslatingSubs
                        ? '⏳ Menerjemahkan...'
                        : subtitleTranslateTo !== 'none'
                          ? `Aktif: ${subtitleTranslateTo.toUpperCase()}`
                          : 'Bahasa Asli'}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <select
                      className="studio-select"
                      value={subtitleTranslateTo}
                      disabled={isTranslatingSubs}
                      onChange={(e) => void handleTranslateActiveSubtitle(e.target.value)}
                      style={{ flex: 1, minWidth: '170px', fontSize: '0.78rem' }}
                    >
                      <option value="none">🌐 Asli (Tanpa Translate)</option>
                      <option value="id">🇮🇩 Bahasa Indonesia</option>
                      <option value="en">🇺🇸 English</option>
                      <option value="ms">🇲🇾 Bahasa Melayu</option>
                      <option value="ja">🇯🇵 Bahasa Jepang (日本語)</option>
                      <option value="ko">🇰🇷 Bahasa Korea (한국어)</option>
                      <option value="ar">🇸🇦 Bahasa Arab (العربية)</option>
                      <option value="zh-cn">🇨🇳 Mandarin (中文)</option>
                      <option value="es">🇪🇸 Spanyol (Español)</option>
                    </select>
                    <button
                      type="button"
                      className="pill-btn active"
                      disabled={isTranslatingSubs || subtitleTranslateTo === 'none'}
                      onClick={() => void handleTranslateActiveSubtitle(subtitleTranslateTo)}
                      style={{ fontSize: '0.74rem', padding: '0.32rem 0.65rem', whiteSpace: 'nowrap' }}
                    >
                      {isTranslatingSubs ? '⏳...' : '🌐 Translate Sekarang'}
                    </button>
                  </div>
                  <span style={{ fontSize: '0.69rem', color: 'var(--text-muted)' }}>
                    💡 Mengubah teks preview secara instan sekaligus menerjemahkan semua klip saat render batch. Pilih &ldquo;Asli&rdquo; kapan saja untuk kembali.
                  </span>
                </div>

                {/* Subtitle Animation Selection Grid */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.85rem' }}>
                  <span className="sub-toggle-label">{t.studio.subtitleAnimationTitle || 'Word Animation Style:'}</span>
                  <div className="subtitle-anim-grid">
                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'editorial_kinetic' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('editorial_kinetic')}
                    >
                      <span className="anim-preview-badge pop-yellow">★ REFERENSI</span>
                      <span className="anim-title">🎬 Editorial Besar-Kecil</span>
                      <span className="anim-desc">Kata muncul bertahap + ukuran kecil-besar bertumpuk &amp; glow halus</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'viral_big_small' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('viral_big_small')}
                    >
                      <span className="anim-preview-badge pop-yellow">BESAR-KECIL</span>
                      <span className="anim-title">💥 Besar-Kecil Viral</span>
                      <span className="anim-desc">Kata aktif besar (1.36x), kata lain kecil — khas Reels viral</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'hormozi_slam' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('hormozi_slam')}
                    >
                      <span className="anim-preview-badge pop-red">SLAM</span>
                      <span className="anim-title">🔥 Hormozi Slam</span>
                      <span className="anim-desc">Hentakan super besar (1.44x) + miring dinamis</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'kinetic_wave' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('kinetic_wave')}
                    >
                      <span className="anim-preview-badge pop-cyan">WAVE SIZE</span>
                      <span className="anim-title">⚡ Ombak Besar-Kecil</span>
                      <span className="anim-desc">Alur ukuran besar–sedang–kecil mengikuti tempo bicara</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'punch_contrast' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('punch_contrast')}
                    >
                      <span className="anim-preview-badge pop-green">CONTRAST</span>
                      <span className="anim-title">🎯 Kontras Ekstrem</span>
                      <span className="anim-desc">Tegas: kata fokus besar (1.36x), kata sekitar kecil (0.80x)</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'subtle_pop' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('subtle_pop')}
                    >
                      <span className="anim-preview-badge pop-cyan">POP</span>
                      <span className="anim-title">{t.studio.animSubtlePop || '⚡ Pop Halus'}</span>
                      <span className="anim-desc">Minimalis & elegan (1.08x) — tampilan kreator pro</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'slide_up' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('slide_up')}
                    >
                      <span className="anim-preview-badge pop-green">FLOAT</span>
                      <span className="anim-title">{t.studio.animSlideUp || '🔼 Slide Up'}</span>
                      <span className="anim-desc">Naik lembut 3px saat kata aktif diucapkan</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'color_jump' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('color_jump')}
                    >
                      <span className="anim-preview-badge pop-red">HORMOZI</span>
                      <span className="anim-title">{t.studio.animColorJump || '🎯 Color Switch'}</span>
                      <span className="anim-desc">Tanpa gerakan sama sekali, hanya ganti warna</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'underline' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('underline')}
                    >
                      <span className="anim-preview-badge pop-yellow">BAR</span>
                      <span className="anim-title">{t.studio.animUnderline || '➖ Underline Bar'}</span>
                      <span className="anim-desc">Garis bawah neon aktif di bawah kata</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'box_highlight' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('box_highlight')}
                    >
                      <span className="anim-preview-badge pop-cyan">BOX</span>
                      <span className="anim-title">{t.studio.animMarkerBox || '🏷️ Marker Box'}</span>
                      <span className="anim-desc">Highlighter marker rounded khas OpusClip</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'glow_pulse' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('glow_pulse')}
                    >
                      <span className="anim-preview-badge pop-violet">GLOW</span>
                      <span className="anim-title">{t.studio.animNeonGlow || '✨ Ambient Glow'}</span>
                      <span className="anim-desc">Pendar cahaya neon halus dan lembut</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'fade_in' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('fade_in')}
                    >
                      <span className="anim-preview-badge pop-green">WAVE</span>
                      <span className="anim-title">{t.studio.animSmoothWave || '🌊 Smooth Wave'}</span>
                      <span className="anim-desc">Transisi alpha halus per kata yang diucapkan</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'karaoke_pop' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('karaoke_pop')}
                    >
                      <span className="anim-preview-badge pop-yellow">BOUNCE</span>
                      <span className="anim-title">{t.studio.animBouncePop || '🎈 Dynamic Pop'}</span>
                      <span className="anim-desc">Pantulan dinamis diperhalus (1.10x)</span>
                    </button>

                    <button
                      type="button"
                      className={`subtitle-anim-card ${subtitleAnimation === 'static' ? 'active' : ''}`}
                      onClick={() => setSubtitleAnimation('static')}
                    >
                      <span className="anim-preview-badge" style={{ background: 'rgba(255,255,255,0.15)', color: '#fff' }}>CLEAN</span>
                      <span className="anim-title">{t.studio.animStatic || '📄 Statis'}</span>
                      <span className="anim-desc">Teks bersih statis tanpa animasi</span>
                    </button>
                  </div>
                </div>

                {/* Subtitle Colors & Stroke Customizer */}
                <div className="subtitle-color-panel">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#f1f5f9' }}>
                      {t.studio.subtitleColorsTitle || 'Typography Colors & Outline (Stroke):'}
                    </span>
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={() => {
                        setSubtitleHighlightColor('#FFE600');
                        setSubtitlePrimaryColor('#FFFFFF');
                        setSubtitleOutlineColor('#000000');
                        setSubtitleOutlineWidth(4);
                      }}
                      style={{ fontSize: '0.68rem', padding: '0.15rem 0.45rem' }}
                    >
                      Reset Colors
                    </button>
                  </div>

                  {/* 1. Highlight Word Color */}
                  <div className="color-picker-row">
                    <span className="color-picker-label">
                      <span style={{ width: 10, height: 10, borderRadius: '50%', background: subtitleHighlightColor, display: 'inline-block' }}></span>
                      {t.studio.highlightWordColor || 'Highlight Word Color:'}
                    </span>
                    <div className="color-picker-controls">
                      <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                        {['#FFE600', '#00FF66', '#D946EF', '#FF2E2E', '#00F0FF', '#FFB800', '#FB923C', '#FFFFFF'].map(c => (
                          <button
                            key={`swatch-hi-${c}`}
                            type="button"
                            className={`quick-swatch-chip ${subtitleHighlightColor.toLowerCase() === c.toLowerCase() ? 'active' : ''}`}
                            style={{ background: c }}
                            onClick={() => setSubtitleHighlightColor(c)}
                            title={c}
                          />
                        ))}
                      </div>
                      <input
                        type="color"
                        className="native-color-input"
                        value={subtitleHighlightColor}
                        onChange={e => setSubtitleHighlightColor(e.target.value)}
                        title="Pick custom highlight color"
                      />
                      <input
                        type="text"
                        className="hex-text-input"
                        value={subtitleHighlightColor}
                        onChange={e => setSubtitleHighlightColor(e.target.value)}
                      />
                    </div>
                  </div>

                  {/* 2. Primary Text Color */}
                  <div className="color-picker-row">
                    <span className="color-picker-label">
                      <span style={{ width: 10, height: 10, borderRadius: '50%', background: subtitlePrimaryColor, display: 'inline-block' }}></span>
                      {t.studio.primaryTextColor || 'Primary Text Color:'}
                    </span>
                    <div className="color-picker-controls">
                      <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                        {['#FFFFFF', '#F1F5F9', '#FEF08A', '#BBF7D0', '#BAE6FD'].map(c => (
                          <button
                            key={`swatch-pri-${c}`}
                            type="button"
                            className={`quick-swatch-chip ${subtitlePrimaryColor.toLowerCase() === c.toLowerCase() ? 'active' : ''}`}
                            style={{ background: c }}
                            onClick={() => setSubtitlePrimaryColor(c)}
                            title={c}
                          />
                        ))}
                      </div>
                      <input
                        type="color"
                        className="native-color-input"
                        value={subtitlePrimaryColor}
                        onChange={e => setSubtitlePrimaryColor(e.target.value)}
                        title="Pick custom primary text color"
                      />
                      <input
                        type="text"
                        className="hex-text-input"
                        value={subtitlePrimaryColor}
                        onChange={e => setSubtitlePrimaryColor(e.target.value)}
                      />
                    </div>
                  </div>

                  {/* 3. Outline / Stroke Color */}
                  <div className="color-picker-row">
                    <span className="color-picker-label">
                      <span style={{ width: 10, height: 10, borderRadius: '50%', background: subtitleOutlineColor, display: 'inline-block' }}></span>
                      {t.studio.outlineStrokeColor || 'Outline / Stroke Color:'}
                    </span>
                    <div className="color-picker-controls">
                      <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                        {['#000000', '#1E1B4B', '#1F2937', '#3B0764', '#022C22'].map(c => (
                          <button
                            key={`swatch-out-${c}`}
                            type="button"
                            className={`quick-swatch-chip ${subtitleOutlineColor.toLowerCase() === c.toLowerCase() ? 'active' : ''}`}
                            style={{ background: c }}
                            onClick={() => setSubtitleOutlineColor(c)}
                            title={c}
                          />
                        ))}
                      </div>
                      <input
                        type="color"
                        className="native-color-input"
                        value={subtitleOutlineColor}
                        onChange={e => setSubtitleOutlineColor(e.target.value)}
                        title="Pick custom stroke outline color"
                      />
                      <input
                        type="text"
                        className="hex-text-input"
                        value={subtitleOutlineColor}
                        onChange={e => setSubtitleOutlineColor(e.target.value)}
                      />
                    </div>
                  </div>

                  {/* 4. Outline Thickness (0px - 10px) */}
                  <div className="color-picker-row">
                    <span className="color-picker-label">
                      {t.studio.outlineStrokeWidth || 'Outline Thickness:'}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flex: 1, maxWidth: '240px', justifyContent: 'flex-end' }}>
                      <input
                        type="range"
                        min="0"
                        max="10"
                        step="1"
                        value={subtitleOutlineWidth}
                        onChange={e => setSubtitleOutlineWidth(parseInt(e.target.value, 10) || 0)}
                        style={{ flex: 1, accentColor: '#38bdf8' }}
                      />
                      <span className="badge" style={{ minWidth: '42px', textAlign: 'center', fontSize: '0.74rem' }}>
                        {subtitleOutlineWidth}px
                      </span>
                    </div>
                  </div>
                </div>

                {/* Subtitle Font Family with Dedicated Dropzone */}
                <div className="studio-font-section">
                  <div className="font-section-header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                      <span className="sub-toggle-label" style={{ margin: 0, fontWeight: 600, color: 'var(--text-secondary)' }}><Icon name="type" />{t.studio.fontFamily}
                      </span>
                      <span className="badge" style={{ fontSize: '0.68rem', padding: '0.1rem 0.45rem', opacity: 0.85 }}>
                        {captionFont}
                      </span>
                    </div>
                  </div>

                  {/* Subtitle Font Pills List */}
                  <div className="toggle-pill-group" style={{ flexWrap: 'wrap', width: '100%' }}>
                    {availableFonts.map(font => (
                      <button
                        key={`sub-font-${font.name}`}
                        type="button"
                        className={`pill-btn ${captionFont === font.name ? 'active' : ''}`}
                        onClick={() => setCaptionFont(font.name)}
                        style={{ fontFamily: font.name, fontSize: '0.78rem' }}
                      >
                        {font.name}
                        {font.is_custom && <span style={{ marginLeft: '4px', fontSize: '0.62rem', opacity: 0.85, color: "#916100" }}>★</span>}
                      </button>
                    ))}
                  </div>

                  {/* Subtitle Font Drag & Drop Dropzone */}
                  <div
                    className={`font-dropzone ${isSubFontDragging ? 'drag-over' : ''}`}
                    onClick={() => subtitleFontInputRef.current?.click()}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setIsSubFontDragging(true);
                    }}
                    onDragLeave={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setIsSubFontDragging(false);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setIsSubFontDragging(false);
                      const file = e.dataTransfer.files?.[0];
                      if (file) handleUploadFont(file, 'subtitle');
                    }}
                    title="Drag and drop or click to upload custom font file (.ttf, .otf, .woff, .woff2)"
                  >
                    <input
                      ref={subtitleFontInputRef}
                      type="file"
                      accept=".ttf,.otf,.woff,.woff2"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) handleUploadFont(file, 'subtitle');
                        e.target.value = '';
                      }}
                      disabled={isUploadingFont}
                    />
                    <span className="font-dropzone-icon">
                      {isUploadingFont ? "…" : isSubFontDragging ? "Drop file" : "Choose file"}
                    </span>
                    <div className="font-dropzone-text">
                      <span className="font-dropzone-title">
                        {isUploadingFont ? (t.studio.uploadingFont || 'Uploading font...') : (t.studio.dropFontHint || 'Upload Custom Font (.ttf, .otf, .woff, .woff2)')}
                      </span>
                      <span className="font-dropzone-desc">
                        {t.studio.dropFontSub || 'Drag & drop font file here or click to browse'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Subtitle Font Size Presets & Uncapped Manual PX Input */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.75rem' }}>
                  <span className="sub-toggle-label">{t.studio.fontSize}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <div className="toggle-pill-group">
                      <button
                        type="button"
                        className={`pill-btn ${fontSize === 'small' ? 'active' : ''}`}
                        onClick={() => {
                          setFontSize('small');
                          setFontSizePx(55);
                        }}
                      >
                        {t.studio.sizeSmall} (55px)
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${fontSize === 'medium' ? 'active' : ''}`}
                        onClick={() => {
                          setFontSize('medium');
                          setFontSizePx(75);
                        }}
                      >
                        {t.studio.sizeMedium} (75px)
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${fontSize === 'big' ? 'active' : ''}`}
                        onClick={() => {
                          setFontSize('big');
                          setFontSizePx(95);
                        }}
                      >
                        {t.studio.sizeBig} (95px)
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${fontSize === 'custom' ? 'active' : ''}`}
                        onClick={() => setFontSize('custom')}
                      >
                        {t.studio.sizeCustom || 'Custom'}
                      </button>
                    </div>
                    {/* Manual Numeric PX Input (Unlimited, 1 - 1000px) */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                      <input
                        type="number"
                        min="1"
                        max="1000"
                        step="1"
                        value={fontSizePx || ''}
                        placeholder="px"
                        onChange={(e) => {
                          const raw = e.target.value;
                          if (raw === '') {
                            setFontSizePx(0);
                            setFontSize('custom');
                            return;
                          }
                          const num = parseInt(raw, 10);
                          const val = isNaN(num) ? 0 : Math.max(1, Math.min(1000, num));
                          setFontSizePx(val);
                          setFontSize('custom');
                        }}
                        className="studio-text-input"
                        style={{
                          width: '72px',
                          padding: '0.22rem 0.45rem',
                          fontSize: '0.78rem',
                          textAlign: 'center',
                          borderRadius: '6px',
                          border: fontSize === 'custom' ? "1px solid var(--primary, var(--primary))" : "1px solid rgba(255, 255, 255, 0.09)",
                        }}
                        title="Enter custom subtitle font size in pixels (px, 1 - 1000)"
                      />
                      <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: 600 }}>px</span>
                    </div>
                  </div>
                </div>

                {/* Text Letter Style Presets */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.75rem' }}>
                  <span className="sub-toggle-label">{t.studio.letterStyle}</span>
                  <div className="toggle-pill-group">
                    <button
                      type="button"
                      className={`pill-btn ${textCase === 'uppercase' ? 'active' : ''}`}
                      onClick={() => setTextCase('uppercase')}
                    >
                      {t.studio.letterCaps}
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${textCase === 'capitalize' ? 'active' : ''}`}
                      onClick={() => setTextCase('capitalize')}
                    >
                      {t.studio.letterTitle}
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${textCase === 'lowercase' ? 'active' : ''}`}
                      onClick={() => setTextCase('lowercase')}
                    >
                      {t.studio.letterLower}
                    </button>
                  </div>
                </div>

                {/* Subtitle Placement & Vertical Position */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.85rem' }}>
                  <span className="sub-toggle-label">{t.studio.subPlacement}</span>
                  <div className="toggle-pill-group">
                    <button
                      type="button"
                      className={`pill-btn ${subtitlePositionMode === 'bottom' ? 'active' : ''}`}
                      onClick={() => setSubtitlePositionMode('bottom')}
                    >
                      {t.studio.subBottom}
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${subtitlePositionMode === 'center' ? 'active' : ''}`}
                      onClick={() => setSubtitlePositionMode('center')}
                    >
                      {t.studio.subCenter}
                    </button>
                  </div>
                </div>

                {subtitlePositionMode === 'bottom' ? (
                  <div className="studio-sub-toggle" style={{ marginTop: '0.75rem', flexDirection: 'column', alignItems: 'stretch' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem' }}>
                      <span className="sub-toggle-label" style={{ margin: 0 }}>
                        {t.studio.subYBottomLabel || " Subtitle Bottom Position:"}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <span className="badge" style={{ fontSize: '0.74rem', padding: '0.15rem 0.45rem' }}>
                          {t.studio.subYBottomVal(safeSubtitleY)}
                        </span>
                        <button
                          type="button"
                          className="reset-btn"
                          onClick={handleResetSubtitlePosition}
                          title={t.studio.resetPositionTooltip}
                          style={{ fontSize: '0.72rem', padding: '0.15rem 0.4rem', border: "1px solid rgba(255, 255, 255, 0.09)", background: 'transparent', color: 'var(--text-muted)', borderRadius: '4px', cursor: 'pointer' }}
                        >
                          {t.studio.resetPosition}
                        </button>
                      </div>
                    </div>
                    <input
                      type="range"
                      min="5"
                      max={maxSubY}
                      step="1"
                      value={safeSubtitleY}
                      onChange={(e) => setSubtitleYPercent(Number(e.target.value))}
                      className="position-slider"
                    />
                    <div className="quick-presets-row" style={{ display: 'flex', gap: '0.4rem', marginTop: '0.4rem', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`pill-btn ${safeSubtitleY === 12 ? 'active' : ''}`}
                        onClick={() => setSubtitleYPercent(12)}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}
                      >
                        {t.studio.quickLow(12)}
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${safeSubtitleY === getDefaultPositions(aspectRatio, titleLineCount, streamerPreset).subtitleY ? 'active' : ''}`}
                        onClick={handleResetSubtitlePosition}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}
                      >
                        {t.studio.quickSnugDefault(`${getDefaultPositions(aspectRatio, titleLineCount, streamerPreset).subtitleY}%`)}
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${safeSubtitleY === 32 ? 'active' : ''}`}
                        onClick={() => setSubtitleYPercent(32)}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}
                      >
                        {t.studio.quickMid(32)}
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${safeSubtitleY === 42 ? 'active' : ''}`}
                        onClick={() => setSubtitleYPercent(42)}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}
                      >
                        {t.studio.quickHigh ? t.studio.quickHigh(42) : `High (42%)`}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="studio-sub-toggle" style={{ marginTop: '0.75rem', flexDirection: 'column', alignItems: 'stretch' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem' }}>
                      <span className="sub-toggle-label" style={{ margin: 0 }}>
                        {t.studio.subYCenterLabel || " Subtitle Center Vertical Position:"}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <span className="badge" style={{ fontSize: '0.74rem', padding: '0.15rem 0.45rem' }}>
                          {t.studio.subYCenterVal(
                            safeSubCenterY,
                            safeSubCenterY === 50
                              ? t.studio.posDeadCenter
                              : safeSubCenterY < 50
                              ? t.studio.posUpper
                              : t.studio.posLower
                          )}
                        </span>
                        <button
                          type="button"
                          className="reset-btn"
                          onClick={handleResetSubtitlePosition}
                          title={t.studio.resetPositionTooltip}
                          style={{ fontSize: '0.72rem', padding: '0.15rem 0.4rem', border: "1px solid rgba(255, 255, 255, 0.09)", background: 'transparent', color: 'var(--text-muted)', borderRadius: '4px', cursor: 'pointer' }}
                        >
                          {t.studio.resetPosition}
                        </button>
                      </div>
                    </div>
                    <input
                      type="range"
                      min={minCenterY}
                      max={maxCenterY}
                      step="1"
                      value={safeSubCenterY}
                      onChange={(e) => setSubtitleCenterYPercent(Number(e.target.value))}
                      className="position-slider"
                    />
                    <div className="quick-presets-row" style={{ display: 'flex', gap: '0.4rem', marginTop: '0.4rem', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`pill-btn ${safeSubCenterY === Math.max(minCenterY, 40) ? 'active' : ''}`}
                        onClick={() => setSubtitleCenterYPercent(Math.max(minCenterY, 40))}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}
                      >
                        {t.studio.quickUpper(Math.max(minCenterY, 40))}
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${safeSubCenterY === 50 ? 'active' : ''}`}
                        onClick={() => setSubtitleCenterYPercent(50)}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}
                      >
                        {t.studio.quickDeadCenter(50)}
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${safeSubCenterY === Math.min(maxCenterY, 60) ? 'active' : ''}`}
                        onClick={() => setSubtitleCenterYPercent(Math.min(maxCenterY, 60))}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}
                      >
                        {t.studio.quickLower(Math.min(maxCenterY, 60))}
                      </button>
                    </div>
                  </div>
                )}
                {/* Subtitle Horizontal X Position + Direct Preview Drag Hint */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.75rem', flexDirection: 'column', alignItems: 'stretch' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                    <span className="sub-toggle-label" style={{ margin: 0 }}>
                      ↔️ Posisi Horizontal (Kiri ⇄ Kanan):
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                      <span className="badge" style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}>
                        {subtitleXPercent === 50 ? 'Tengah (50%)' : `${subtitleXPercent}%`}
                      </span>
                      <button
                        type="button"
                        className="reset-btn"
                        onClick={() => setSubtitleXPercent(50)}
                        style={{ fontSize: '0.72rem', padding: '0.15rem 0.4rem', border: "1px solid rgba(255, 255, 255, 0.09)", background: 'transparent', color: 'var(--text-muted)', borderRadius: '4px', cursor: 'pointer' }}
                      >
                        Tengah
                      </button>
                    </div>
                  </div>
                  <input
                    type="range"
                    min="10"
                    max="90"
                    step="1"
                    value={subtitleXPercent}
                    onChange={(e) => setSubtitleXPercent(Number(e.target.value))}
                    className="position-slider"
                  />
                  <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                    💡 Anda juga bisa menggeser teks subtitle & judul langsung di layar preview kanan.
                  </span>
                </div>

                {/* Quick Pre-Render Subtitle Status & Shortcut to Live Cue Editor */}
                <div className="studio-sub-toggle" style={{ marginTop: '0.85rem', flexDirection: 'column', alignItems: 'stretch', background: 'rgba(15, 23, 42, 0.55)', padding: '0.65rem', borderRadius: '8px', border: '1px solid rgba(56, 189, 248, 0.2)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span className="sub-toggle-label" style={{ margin: 0, fontWeight: 700 }}>
                      🎙️ {language === 'id' ? 'Subtitle Klip Aktif (Sebelum Render):' : 'Active Clip Subtitles (Pre-Render):'}
                    </span>
                    <span className="badge" style={{ fontSize: '0.7rem', padding: '0.15rem 0.45rem' }}>
                      {activeSubtitleEntry?.loading
                        ? (language === 'id' ? 'Memindai audio...' : 'Scanning audio...')
                        : activeSubtitleEntry?.source === 'edited'
                          ? (language === 'id' ? `✏️ ${activeSubtitleCues.length} baris diedit` : `✏️ ${activeSubtitleCues.length} cues edited`)
                          : activeSubtitleEntry?.source === 'whisper'
                            ? (language === 'id' ? `✨ Whisper AI (${activeSubtitleCues.length} baris)` : `✨ Whisper AI (${activeSubtitleCues.length} cues)`)
                            : (language === 'id' ? `${activeSubtitleCues.length} baris` : `${activeSubtitleCues.length} cues`)}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={Boolean(activeSubtitleEntry?.loading) || !currentPreviewClip}
                      onClick={() => currentPreviewClip && handleLoadWhisperSubtitles(currentPreviewClip, true)}
                      style={{ fontSize: '0.74rem', padding: '0.28rem 0.6rem' }}
                    >
                      {activeSubtitleEntry?.loading
                        ? (language === 'id' ? '⏳ Sedang Memindai Audio...' : '⏳ Scanning Audio...')
                        : (language === 'id' ? '🎙️ Scan Ulang Audio (Whisper AI)' : '🎙️ Re-Scan Audio (Whisper AI)')}
                    </button>
                    <button
                      type="button"
                      className="pill-btn active"
                      onClick={() => subtitleEditorCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                      style={{ fontSize: '0.74rem', padding: '0.28rem 0.6rem' }}
                    >
                      ✏️ {language === 'id' ? 'Lihat & Edit Kata Subtitle →' : 'View & Edit Subtitle Words →'}
                    </button>
                  </div>
                </div>
              </>
            )}
          </details>

            </>
          )}

          {/* CATEGORY: AUDIO & EKSPOR */}
          {(studioCategory === 'export' || studioCategory === 'all') && (
            <>
              {/* 6. Background Music (BGM) */}
              <details className="studio-card-group" open={studioCategory === 'export' || undefined}>
            <summary className="group-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                <span className="group-title">{t.studio.bgmTitle}</span>
                {bgmFilePath && (
                  <label style={{ display: 'inline-flex', alignItems: 'center', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={bgmEnabled}
                      onChange={e => setBgmEnabled(e.target.checked)}
                      style={{ accentColor: 'var(--primary)', width: '16px', height: '16px', cursor: 'pointer' }}
                    />
                  </label>
                )}
              </div>
              <span className="group-badge" style={{ color: bgmEnabled && bgmFilePath ? "#18865b" : 'var(--text-muted)' }}>
                {bgmEnabled && bgmFilePath ? t.studio.bgmActiveBadge : t.studio.bgmOptionalBadge}
              </span>
            </summary>

            <div className="bgm-control-card">
              {!bgmFilePath ? (
                <label
                  className={`bgm-dropzone ${isBgmDragging ? 'drag-over' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsBgmDragging(true);
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsBgmDragging(false);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsBgmDragging(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file) uploadBgmFile(file);
                  }}
                >
                  <input
                    type="file"
                    accept=".mp3,.wav,.m4a,.aac,.ogg,.flac,audio/*"
                    onChange={handleBgmUpload}
                    style={{ display: 'none' }}
                    disabled={isUploadingBgm}
                  />
                  <div className="dropzone-icon">{isUploadingBgm ? "…" : isBgmDragging ? "Drop file" : "Choose music"}</div>
                  <div className="dropzone-text">
                    <span className="dropzone-main-text">
                      {isUploadingBgm ? 'Uploading Audio...' : isBgmDragging ? t.studio.bgmDropActive : t.studio.bgmUploadMain}
                    </span>
                    <span className="dropzone-sub-text">{t.studio.bgmUploadSub}</span>
                  </div>
                </label>
              ) : (
                <div className="bgm-active-file-row">
                  <div className="bgm-info">
                    <span className="bgm-icon"><Icon name="audio" /></span>
                    <div className="bgm-details">
                      <span className="bgm-filename" title={bgmFileName}>{bgmFileName}</span>
                      <span className="bgm-status-tag">{t.studio.bgmReadyTag}</span>
                    </div>
                  </div>
                  <div className="bgm-actions">
                    {bgmAudioUrl && (
                      <button
                        type="button"
                        className="bgm-preview-btn"
                        onClick={toggleBgmPlayback}
                        title={isBgmPlaying ? t.studio.bgmPause : t.studio.bgmPlay}
                      >
                        <Icon name={isBgmPlaying ? 'pause' : 'play'} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="bgm-remove-btn"
                      onClick={handleRemoveBgm}
                      title={t.studio.bgmRemoveTooltip}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              )}

              {/* Volume Slider & Quick Presets */}
              {bgmFilePath && (
                <div className="slider-control-item" style={{ marginTop: '0.9rem' }}>
                  <div className="slider-label-row">
                    <span className="slider-label">{t.studio.bgmVolumeLabel}</span>
                    <div className="slider-input-badge-wrap">
                      <input
                        type="number"
                        className="slider-number-input"
                        min={0}
                        max={100}
                        value={bgmVolume}
                        onChange={e => setBgmVolume(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
                      />
                      <span className="slider-input-unit">%</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    className="studio-slider"
                    min="0"
                    max="100"
                    step="1"
                    value={bgmVolume}
                    onChange={e => setBgmVolume(Number(e.target.value))}
                  />
                  <div className="slider-quick-buttons">
                    <button type="button" onClick={() => setBgmVolume(10)}>10%</button>
                    <button type="button" onClick={() => setBgmVolume(20)}>20% (Default)</button>
                    <button type="button" onClick={() => setBgmVolume(35)}>35%</button>
                    <button type="button" onClick={() => setBgmVolume(50)}>50%</button>
                    <button type="button" onClick={() => setBgmVolume(80)}>80%</button>
                  </div>
                  {/* BGM Start Offset Selector */}
                  <div className="slider-control-item" style={{ marginTop: '0.85rem' }}>
                    <div className="slider-label-row">
                      <span className="slider-label">{t.studio.bgmStartOffsetLabel}</span>
                      <span className="slider-val-badge">
                        {formatDuration(bgmStartOffset)} {bgmDuration > 0 ? `/ ${formatDuration(bgmDuration)}` : ''}
                      </span>
                    </div>
                    <input
                      type="range"
                      className="studio-slider"
                      min="0"
                      max={bgmDuration > 0 ? Math.floor(bgmDuration) : 180}
                      step="0.5"
                      value={bgmStartOffset}
                      onChange={e => handleBgmStartOffsetChange(Number(e.target.value))}
                    />
                    <div className="slider-quick-buttons" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginTop: '0.35rem' }}>
                      <button type="button" onClick={() => handleBgmStartOffsetChange(0)}>{t.studio.bgmStartFromBeginning}</button>
                      {bgmDuration > 0 ? (
                        <>
                          {bgmDuration > 15 && <button type="button" onClick={() => handleBgmStartOffsetChange(15)}>0:15</button>}
                          {bgmDuration > 30 && <button type="button" onClick={() => handleBgmStartOffsetChange(30)}>0:30</button>}
                          {bgmDuration > 45 && <button type="button" onClick={() => handleBgmStartOffsetChange(45)}>0:45</button>}
                          {bgmDuration > 60 && <button type="button" onClick={() => handleBgmStartOffsetChange(60)}>1:00</button>}
                          {bgmDuration > 90 && <button type="button" onClick={() => handleBgmStartOffsetChange(90)}>1:30</button>}
                        </>
                      ) : (
                        <>
                          <button type="button" onClick={() => handleBgmStartOffsetChange(15)}>0:15</button>
                          <button type="button" onClick={() => handleBgmStartOffsetChange(30)}>0:30</button>
                          <button type="button" onClick={() => handleBgmStartOffsetChange(60)}>1:00</button>
                        </>
                      )}
                    </div>
                    <p className="bgm-hint-text" style={{ marginTop: '0.35rem' }}>
                      {t.studio.bgmStartOffsetHint}
                    </p>
                  </div>

                  <p className="bgm-hint-text">{t.studio.bgmHint}</p>
                </div>
              )}
            </div>
          </details>

          {/* 6. Hook Sound Effect (SFX) */}
          <details className="studio-card-group" open={studioCategory === 'export' || undefined}>
            <summary className="group-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="group-title">{t.studio.hookSfxTitle}</span>
              <span className="group-badge" style={{ color: hookSfxFilePath ? "#18865b" : 'var(--text-muted)', fontWeight: 500 }}>
                {hookSfxFilePath ? t.studio.hookSfxActiveBadge : t.studio.bgmOptionalBadge}
              </span>
            </summary>

            <div className="group-content" style={{ marginTop: '0.6rem' }}>
              {!hookSfxFilePath ? (
                <label
                  className={`bgm-dropzone ${isHookSfxDragging ? 'drag-over' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsHookSfxDragging(true);
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsHookSfxDragging(false);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsHookSfxDragging(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file) uploadHookSfxFile(file);
                  }}
                >
                  <input
                    type="file"
                    accept="audio/mp3,audio/wav,audio/m4a,audio/aac,audio/ogg,audio/flac,audio/mpeg,audio/*"
                    onChange={handleHookSfxUpload}
                    style={{ display: 'none' }}
                    disabled={isUploadingHookSfx}
                  />
                  <div className="dropzone-icon">{isUploadingHookSfx ? "…" : isHookSfxDragging ? "Drop file" : ""}</div>
                  <div className="dropzone-text">
                    <span className="dropzone-main-text">
                      {isUploadingHookSfx ? 'Uploading SFX...' : isHookSfxDragging ? t.studio.hookSfxDropActive : t.studio.hookSfxUploadMain}
                    </span>
                    <span className="dropzone-sub-text">{t.studio.hookSfxUploadSub}</span>
                  </div>
                </label>
              ) : (
                <div className="bgm-active-file-row">
                  <div className="bgm-info">
                    <span className="bgm-icon"><Icon name="info" /></span>
                    <div className="bgm-details">
                      <span className="bgm-filename" title={hookSfxFileName}>{hookSfxFileName}</span>
                      <span className="bgm-status-tag" style={{ background: 'rgba(234, 179, 8, 0.15)', color: "var(--text-primary)", borderColor: 'rgba(234, 179, 8, 0.3)' }}>
                        {t.studio.hookSfxFirstFrameBadge}
                      </span>
                    </div>
                  </div>
                  <div className="bgm-actions">
                    {hookSfxAudioUrl && (
                      <button
                        type="button"
                        className="bgm-preview-btn"
                        onClick={toggleHookSfxPlayback}
                        title={isHookSfxPlaying ? t.studio.hookSfxPause : t.studio.hookSfxPlay}
                      >
                        <Icon name={isHookSfxPlaying ? 'pause' : 'play'} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="bgm-remove-btn"
                      onClick={handleRemoveHookSfx}
                      title={t.studio.hookSfxRemoveTooltip}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              )}

              {/* Volume Slider & Presets for SFX */}
              {hookSfxFilePath && (
                <div className="slider-control-item" style={{ marginTop: '0.9rem' }}>
                  <div className="slider-label-row">
                    <span className="slider-label">{t.studio.hookSfxVolumeLabel}</span>
                    <div className="slider-input-badge-wrap">
                      <input
                        type="number"
                        className="slider-number-input"
                        min={0}
                        max={150}
                        value={hookSfxVolume}
                        onChange={e => setHookSfxVolume(Math.max(0, Math.min(150, Number(e.target.value) || 0)))}
                      />
                      <span className="slider-input-unit">%</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    className="studio-slider"
                    min="0"
                    max="150"
                    step="5"
                    value={hookSfxVolume}
                    onChange={e => setHookSfxVolume(Number(e.target.value))}
                  />
                  <div className="slider-quick-buttons">
                    <button type="button" onClick={() => setHookSfxVolume(50)}>50%</button>
                    <button type="button" onClick={() => setHookSfxVolume(80)}>80%</button>
                    <button type="button" onClick={() => setHookSfxVolume(100)}>100% (Default)</button>
                    <button type="button" onClick={() => setHookSfxVolume(125)}>125% (Punchy)</button>
                  </div>
                  <p className="bgm-hint-text">{t.studio.hookSfxHint}</p>
                </div>
              )}
            </div>
          </details>

          {/* 7. Original Clip Voice Audio Boost */}
          <details className="studio-card-group" open={studioCategory === 'export' || undefined}>
            <summary className="group-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                <span className="group-title">{t.studio.rawAudioTitle}</span>
                <span className={`status-pill ${originalAudioVolume > 100 ? 'pill-active' : ''}`} style={{ fontSize: '0.68rem', padding: '0.15rem 0.5rem' }}>
                  {originalAudioVolume > 100 ? ` Boosted (${originalAudioVolume}%)` : `${originalAudioVolume}% Volume`}
                </span>
              </div>
            </summary>

            <div className="group-content" style={{ marginTop: '0.6rem' }}>
              <div className="slider-control-item">
                <div className="slider-label-row">
                  <span className="slider-label">{t.studio.rawAudioVolumeLabel}</span>
                  <div className="slider-input-badge-wrap">
                    <input
                      type="number"
                      className="slider-number-input"
                      min={0}
                      max={200}
                      step={5}
                      value={originalAudioVolume}
                      onChange={e => setOriginalAudioVolume(Math.max(0, Math.min(200, Number(e.target.value) || 0)))}
                    />
                    <span className="slider-input-unit">%</span>
                  </div>
                </div>
                <input
                  type="range"
                  className="studio-slider"
                  min="0"
                  max="200"
                  step="5"
                  value={originalAudioVolume}
                  onChange={e => setOriginalAudioVolume(Number(e.target.value))}
                />
                <div className="slider-quick-buttons">
                  <button type="button" onClick={() => setOriginalAudioVolume(50)}>50%</button>
                  <button type="button" onClick={() => setOriginalAudioVolume(80)}>80%</button>
                  <button type="button" onClick={() => setOriginalAudioVolume(100)}>100% (Normal)</button>
                  <button type="button" onClick={() => setOriginalAudioVolume(125)}>125%</button>
                  <button type="button" onClick={() => setOriginalAudioVolume(150)}>150% (Punchy)</button>
                  <button type="button" onClick={() => setOriginalAudioVolume(200)}>200% (Max Boost)</button>
                </div>
                <p className="bgm-hint-text">{t.studio.rawAudioVolumeHint}</p>
              </div>
            </div>
          </details>

            </>
          )}

          {/* CATEGORY: LOGO & WATERMARK (di Tab Layout) */}
          {(studioCategory === 'layout' || studioCategory === 'all') && (
            <>
              {/* 8. Video Watermark Branding */}
          <details className="studio-card-group" open={watermarkEnabled || undefined} style={!watermarkEnabled ? { padding: '1rem 1.4rem' } : undefined}>
            <summary className="group-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: watermarkEnabled ? '0.85rem' : 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                <span className="group-title" style={{ margin: 0 }}>{t.studio.watermarkTitle}</span>
                <label style={{ display: 'inline-flex', alignItems: 'center', cursor: 'pointer', margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={watermarkEnabled}
                    onChange={e => setWatermarkEnabled(e.target.checked)}
                    style={{ accentColor: 'var(--primary)', width: '15px', height: '15px', cursor: 'pointer', margin: 0 }}
                  />
                </label>
                <span className={`status-pill ${watermarkEnabled ? 'pill-active' : ''}`} style={{ fontSize: '0.68rem', padding: '0.15rem 0.5rem', fontWeight: 500 }}>
                  {watermarkEnabled ? t.studio.watermarkBadgeEnabled : t.studio.watermarkBadgeDisabled}
                </span>
              </div>
            </summary>

            {watermarkEnabled && (
              <div className="group-content" style={{ marginTop: '0.6rem' }}>
                {/* Type Selection + Quick Restore Default DonsClips Logo */}
                <div className="watermark-type-toggle" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.6rem', marginBottom: '0.75rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                    <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontWeight: 600 }}>{t.studio.watermarkTypeLabel}</span>
                    <div className="toggle-pill-group">
                      <button
                        type="button"
                        className={`pill-btn ${watermarkType === 'image' ? 'active' : ''}`}
                        onClick={() => handleSelectWatermarkType('image')}
                      >
                        {t.studio.watermarkTypeImage}
                      </button>
                      <button
                        type="button"
                        className={`pill-btn ${watermarkType === 'text' ? 'active' : ''}`}
                        onClick={() => handleSelectWatermarkType('text')}
                      >
                        {t.studio.watermarkTypeText}
                      </button>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => {
                      setWatermarkEnabled(true);
                      setWatermarkType('image');
                      setWatermarkImageFileName('donsclips_logo.png');
                      setWatermarkImageFilePath('donsclips_logo.png');
                      setWatermarkImageUrl('/donsclips-logo.png');
                      setWatermarkSize(16);
                      setWatermarkOpacity(92);
                      setWatermarkX(50);
                      setWatermarkY(6);
                    }}
                    style={{ fontSize: '0.72rem', padding: '0.22rem 0.55rem', borderColor: 'rgba(250, 204, 21, 0.35)', color: '#fbbf24' }}
                  >
                    🏷️ {language === 'id' ? 'Logo DonsClips (PNG)' : 'Use DonsClips PNG Logo'}
                  </button>
                </div>

                {/* Quick Logo Placement Pills */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginBottom: '0.75rem', alignItems: 'center' }}>
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginRight: '0.25rem' }}>
                    {language === 'id' ? 'Posisi Cepat:' : 'Quick Position:'}
                  </span>
                  {[
                    { label: language === 'id' ? '⬆ Atas Tengah (Kecil)' : '⬆ Top Center (Small)', x: 50, y: 6, sz: 16 },
                    { label: language === 'id' ? '↖ Atas Kiri' : '↖ Top Left', x: 14, y: 6, sz: 15 },
                    { label: language === 'id' ? '↗ Atas Kanan' : '↗ Top Right', x: 86, y: 6, sz: 15 },
                    { label: language === 'id' ? '⬇ Bawah Tengah' : '⬇ Bottom Center', x: 50, y: 93, sz: 15 },
                  ].map(pos => (
                    <button
                      key={pos.label}
                      type="button"
                      className={`pill-btn ${watermarkX === pos.x && watermarkY === pos.y ? 'active' : ''}`}
                      style={{ fontSize: '0.7rem', padding: '0.18rem 0.5rem' }}
                      onClick={() => {
                        setWatermarkX(pos.x);
                        setWatermarkY(pos.y);
                        setWatermarkSize(pos.sz);
                      }}
                    >
                      {pos.label}
                    </button>
                  ))}
                </div>

                {watermarkType === 'image' ? (
                  <div className="watermark-upload-area">
                    {!watermarkImageUrl ? (
                      <label
                        className={`bgm-dropzone ${isWatermarkDragging ? 'drag-over' : ''}`}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setIsWatermarkDragging(true);
                        }}
                        onDragLeave={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setIsWatermarkDragging(false);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setIsWatermarkDragging(false);
                          const file = e.dataTransfer.files?.[0];
                          if (file) uploadWatermarkFile(file);
                        }}
                      >
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/svg+xml,image/*"
                          onChange={handleWatermarkUpload}
                          style={{ display: 'none' }}
                          disabled={isUploadingWatermark}
                        />
                        <div className="dropzone-icon">{isUploadingWatermark ? "…" : isWatermarkDragging ? "Drop file" : "Choose image"}</div>
                        <div className="dropzone-text">
                          <span className="dropzone-main-text">
                            {isUploadingWatermark ? 'Uploading Watermark...' : isWatermarkDragging ? t.studio.watermarkDropActive : t.studio.watermarkUploadMain}
                          </span>
                          <span className="dropzone-sub-text">{t.studio.watermarkUploadSub}</span>
                        </div>
                      </label>
                    ) : (
                      <div className="bgm-active-file-row">
                        <div className="bgm-info">
                          <img
                            src={watermarkImageUrl}
                            alt="Logo"
                            style={{ width: '28px', height: '28px', objectFit: 'contain', borderRadius: '4px', background: "rgba(255, 255, 255, 0.06)" }}
                          />
                          <div className="bgm-details">
                            <span className="bgm-filename" title={watermarkImageFileName}>{watermarkImageFileName}</span>
                            <span className="bgm-status-tag">
                              {watermarkImageFileName === 'donsclips_logo.png'
                                ? (language === 'id' ? 'Logo Default (DonsClips)' : 'Default DonsClips Logo')
                                : (language === 'id' ? 'Logo Custom Aktif' : 'Custom Logo Active')}
                            </span>
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                          <input
                            ref={watermarkSwapInputRef}
                            type="file"
                            accept="image/png,image/jpeg,image/webp,image/svg+xml,image/*"
                            onChange={handleWatermarkUpload}
                            style={{ display: 'none' }}
                            disabled={isUploadingWatermark}
                          />
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => watermarkSwapInputRef.current?.click()}
                            disabled={isUploadingWatermark}
                            style={{ fontSize: '0.72rem', padding: '0.22rem 0.55rem' }}
                            title={language === 'id' ? 'Unggah & pakai logo lain (PNG/JPG/WebP)' : 'Upload custom logo'}
                          >
                            {isUploadingWatermark ? '⏳' : '🔄'} {language === 'id' ? 'Ganti Logo Lain' : 'Custom Logo'}
                          </button>
                          <button
                            type="button"
                            className="bgm-remove-btn"
                            onClick={handleRemoveWatermarkImage}
                            title={t.studio.watermarkRemoveTooltip}
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="watermark-text-wrap" style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                    <input
                      type="text"
                      className="studio-title-input"
                      placeholder={t.studio.watermarkTextPlaceholder}
                      value={watermarkText}
                      onChange={e => setWatermarkText(e.target.value)}
                      style={{ fontSize: '0.85rem', padding: '0.55rem 0.8rem' }}
                    />
                  </div>
                )}

                {/* Sliders: Size (up to 500%), Opacity, Horizontal X, Vertical Y */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem', marginTop: '0.4rem' }}>
                  {/* Size (0% - 500%) */}
                  <div className="slider-control-item">
                    <div className="slider-label-row">
                      <span className="slider-label">{t.studio.watermarkSizeLabel}</span>
                      <div className="slider-input-badge-wrap">
                        <input
                          type="number"
                          className="slider-number-input"
                          min={0}
                          max={500}
                          value={watermarkSize}
                          onChange={e => setWatermarkSize(Math.max(0, Math.min(500, Number(e.target.value) || 0)))}
                        />
                        <span className="slider-input-unit">%</span>
                      </div>
                    </div>
                    <input
                      type="range"
                      className="studio-slider"
                      min="0"
                      max="500"
                      step="1"
                      value={watermarkSize}
                      onChange={e => setWatermarkSize(Number(e.target.value))}
                    />
                    <div className="slider-quick-buttons" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginTop: '0.35rem' }}>
                      {[10, 25, 50, 100, 200, 350, 500].map(sz => (
                        <button
                          key={sz}
                          type="button"
                          className={`quick-sz-btn ${watermarkSize === sz ? 'active' : ''}`}
                          style={{
                            padding: '0.2rem 0.5rem',
                            fontSize: '0.72rem',
                            borderRadius: '4px',
                            background: watermarkSize === sz ? 'var(--primary)' : "rgba(255, 255, 255, 0.06)",
                            color: watermarkSize === sz ? "var(--text-primary)" : 'var(--text-muted)',
                            border: "1px solid rgba(255, 255, 255, 0.06)",
                            cursor: 'pointer',
                          }}
                          onClick={() => setWatermarkSize(sz)}
                        >
                          {sz}%
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Opacity */}
                  <div className="slider-control-item">
                    <div className="slider-label-row">
                      <span className="slider-label">{t.studio.watermarkOpacityLabel}</span>
                      <div className="slider-input-badge-wrap">
                        <input
                          type="number"
                          className="slider-number-input"
                          min={10}
                          max={100}
                          value={watermarkOpacity}
                          onChange={e => setWatermarkOpacity(Math.max(10, Math.min(100, Number(e.target.value) || 10)))}
                        />
                        <span className="slider-input-unit">%</span>
                      </div>
                    </div>
                    <input
                      type="range"
                      className="studio-slider"
                      min="10"
                      max="100"
                      step="5"
                      value={watermarkOpacity}
                      onChange={e => setWatermarkOpacity(Number(e.target.value))}
                    />
                  </div>

                  {/* Horizontal Position X */}
                  <div className="slider-control-item">
                    <div className="slider-label-row">
                      <span className="slider-label">{t.studio.watermarkXLabel}</span>
                      <div className="slider-input-badge-wrap">
                        <input
                          type="number"
                          className="slider-number-input"
                          min={0}
                          max={100}
                          value={watermarkX}
                          onChange={e => setWatermarkX(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
                        />
                        <span className="slider-input-unit">%</span>
                      </div>
                    </div>
                    <input
                      type="range"
                      className="studio-slider"
                      min="0"
                      max="100"
                      step="1"
                      value={watermarkX}
                      onChange={e => setWatermarkX(Number(e.target.value))}
                    />
                  </div>

                  {/* Vertical Position Y */}
                  <div className="slider-control-item">
                    <div className="slider-label-row">
                      <span className="slider-label">{t.studio.watermarkYLabel}</span>
                      <div className="slider-input-badge-wrap">
                        <input
                          type="number"
                          className="slider-number-input"
                          min={0}
                          max={100}
                          value={watermarkY}
                          onChange={e => setWatermarkY(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
                        />
                        <span className="slider-input-unit">%</span>
                      </div>
                    </div>
                    <input
                      type="range"
                      className="studio-slider"
                      min="0"
                      max="100"
                      step="1"
                      value={watermarkY}
                      onChange={e => setWatermarkY(Number(e.target.value))}
                    />
                  </div>

                  {/* Quick Preset Buttons */}
                  <div className="slider-quick-buttons" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginTop: '0.35rem' }}>
                    <button type="button" onClick={() => applyWatermarkPreset('tl')}>{t.studio.watermarkPresetTopLeft}</button>
                    <button type="button" onClick={() => applyWatermarkPreset('tc')}>{t.studio.watermarkPresetTopCenter}</button>
                    <button type="button" onClick={() => applyWatermarkPreset('tr')}>{t.studio.watermarkPresetTopRight}</button>
                    <button type="button" onClick={() => applyWatermarkPreset('c')}>{t.studio.watermarkPresetCenter}</button>
                    <button type="button" onClick={() => applyWatermarkPreset('bl')}>{t.studio.watermarkPresetBottomLeft}</button>
                    <button type="button" onClick={() => applyWatermarkPreset('bc')}>{t.studio.watermarkPresetBottomCenter}</button>
                    <button type="button" onClick={() => applyWatermarkPreset('br')}>{t.studio.watermarkPresetBottomRight}</button>
                  </div>

                  {/* Reset Button */}
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '0.2rem' }}>
                    <button
                      type="button"
                      onClick={handleResetWatermark}
                      style={{
                        background: "rgba(56, 189, 248, 0.15)",
                        color: "#c53b3b",
                        border: "1px solid rgba(56, 189, 248, 0.18)",
                        fontSize: '0.72rem',
                        padding: '0.25rem 0.6rem',
                        borderRadius: '5px',
                        cursor: 'pointer',
                        fontWeight: 600,
                      }}
                    >
                      {t.studio.watermarkResetBtn}
                    </button>
                  </div>

                  <p className="bgm-hint-text">{t.studio.watermarkDragHint}</p>
                </div>
              </div>
            )}
          </details>

          {/* 9. CTA Poster Di Akhir Klip (Syarat Clipper) */}
          <details className="studio-card-group" open={ctaEnabled || undefined} style={!ctaEnabled ? { padding: '1rem 1.4rem' } : undefined}>
            <summary className="group-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: ctaEnabled ? '0.85rem' : 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                <span className="group-title" style={{ margin: 0 }}>📢 CTA Poster Di Akhir (Syarat Clipper)</span>
                <label style={{ display: 'inline-flex', alignItems: 'center', cursor: 'pointer', margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={ctaEnabled}
                    onChange={e => {
                      setCtaEnabled(e.target.checked);
                      if (!e.target.checked) setShowCtaPreview(false);
                    }}
                    style={{ accentColor: 'var(--primary)', width: '15px', height: '15px', cursor: 'pointer', margin: 0 }}
                  />
                </label>
                <span className={`status-pill ${ctaEnabled ? 'pill-active' : ''}`} style={{ fontSize: '0.68rem', padding: '0.15rem 0.5rem', fontWeight: 500 }}>
                  {ctaEnabled ? `Aktif (+${ctaDuration}s di akhir)` : 'Nonaktif'}
                </span>
              </div>
            </summary>

            {ctaEnabled && (
              <div className="group-content" style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                <p style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', margin: 0, lineHeight: 1.45 }}>
                  Menambahkan poster/banner ajakan (Follow, Link di Bio, atau poster syarat program clipper) otomatis di detik terakhir setiap klip hasil render.
                </p>

                {/* Upload CTA Poster Image */}
                <div>
                  {!ctaPosterUrl ? (
                    <label
                      className="bgm-dropzone"
                      style={{ cursor: 'pointer' }}
                    >
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/*"
                        style={{ display: 'none' }}
                        disabled={isUploadingCta}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) uploadCtaPosterFile(f);
                          e.target.value = '';
                        }}
                      />
                      <div className="dropzone-icon">{isUploadingCta ? '⏳' : '🖼️ Upload Poster'}</div>
                      <div className="dropzone-text">
                        <span className="dropzone-main-text">
                          {isUploadingCta ? 'Mengunggah Poster CTA...' : 'Unggah Gambar Poster CTA Akhir (PNG/JPG/WebP)'}
                        </span>
                        <span className="dropzone-sub-text">
                          Jika kosong, sistem otomatis membuat kartu CTA rapi dengan teks & logo Anda
                        </span>
                      </div>
                    </label>
                  ) : (
                    <div className="bgm-active-file-row">
                      <div className="bgm-info">
                        <img
                          src={ctaPosterUrl}
                          alt="CTA Poster"
                          style={{ width: '36px', height: '48px', objectFit: 'cover', borderRadius: '4px', border: '1px solid rgba(255,255,255,0.15)' }}
                        />
                        <div className="bgm-details">
                          <span className="bgm-filename">Poster CTA Custom Terpasang</span>
                          <span className="bgm-status-tag">Otomatis muncul {ctaDuration} detik di akhir video</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="bgm-remove-btn"
                        onClick={() => {
                          setCtaPosterUrl('');
                          setCtaPosterFilePath('');
                        }}
                        title="Hapus poster custom (gunakan kartu teks default)"
                      >
                        ✕
                      </button>
                    </div>
                  )}
                </div>

                {/* Fallback CTA Text if no poster uploaded */}
                <div>
                  <label className="hook-input-label" style={{ display: 'block', marginBottom: '0.35rem' }}>
                    Teks Kartu CTA (jika tidak mengunggah poster gambar):
                  </label>
                  <input
                    type="text"
                    className="studio-text-input"
                    style={{ width: '100%', boxSizing: 'border-box' }}
                    placeholder="Contoh: Follow & Cek Link di Bio!"
                    value={ctaText}
                    onChange={e => setCtaText(e.target.value)}
                  />
                </div>

                {/* CTA Duration Slider + Preview Toggle */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="slider-label">Durasi Tampil Poster di Akhir Video:</span>
                    <span className="badge">{ctaDuration} detik</span>
                  </div>
                  <input
                    type="range"
                    min="1"
                    max="6"
                    step="0.5"
                    value={ctaDuration}
                    onChange={e => setCtaDuration(Number(e.target.value))}
                    className="position-slider"
                  />
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', marginTop: '0.25rem' }}>
                    <div style={{ display: 'flex', gap: '0.35rem' }}>
                      {[1.5, 2.0, 2.5, 3.0, 4.0].map(sec => (
                        <button
                          key={sec}
                          type="button"
                          className={`pill-btn ${ctaDuration === sec ? 'active' : ''}`}
                          onClick={() => setCtaDuration(sec)}
                          style={{ fontSize: '0.72rem', padding: '0.18rem 0.48rem' }}
                        >
                          {sec}s
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className={`pill-btn ${showCtaPreview ? 'active' : ''}`}
                      onClick={() => setShowCtaPreview(prev => !prev)}
                      style={{ fontSize: '0.73rem', padding: '0.24rem 0.6rem' }}
                    >
                      {showCtaPreview ? '👁️ Tutup Preview CTA' : '👁️ Lihat Preview CTA di Layar'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </details>
            </>
          )}

          {(studioCategory === 'export' || studioCategory === 'all') && (
            <>
          {/* 8. Hardware Acceleration & Video Encoder */}
          <details className="studio-card-group">
            <summary className="group-header" style={{ marginBottom: '0.65rem' }}>
              <span className="group-title">{t.studio.hwTitle}</span>
              <span className="group-badge" style={{ fontWeight: 500 }}>
                {hardwareAccel === 'auto'
                  ? (hardwareInfo?.recommended ? hardwareInfo.recommended.toUpperCase() : t.studio.hwDetectedPill)
                  : hardwareAccel.toUpperCase()}
              </span>
            </summary>
            <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '0 0 0.65rem 0', lineHeight: 1.4, fontWeight: 400 }}>
              {t.studio.hwSubtitle}
            </p>

            <div className="hardware-dropdown-container">
              <select
                id="hardware-accel-select"
                className="studio-select"
                value={hardwareAccel}
                onChange={e => setHardwareAccel(e.target.value as HardwareAccelOption)}
                style={{
                  width: '100%',
                  padding: '0.6rem 0.85rem',
                  borderRadius: '10px',
                  fontSize: '0.82rem',
                  background: 'var(--bg-surface-hover)',
                  border: '1px solid var(--border-color)',
                  color: "var(--text-primary)",
                  cursor: 'pointer',
                  fontWeight: 500,
                  outline: 'none',
                }}
              >
                <option value="auto">
                  {t.studio.hwAuto} ({t.studio.hwDetectedPill}
                  {hardwareInfo?.recommended ? `: ${hardwareInfo.recommended.toUpperCase()}` : ''})
                </option>
                <option value="nvenc" disabled={hardwareInfo?.support && !hardwareInfo.support.nvenc}>
                  {t.studio.hwNvenc} ({hardwareInfo?.support?.nvenc ? t.studio.hwSupportedPill : t.studio.hwUnavailablePill})
                </option>
                <option value="amf" disabled={hardwareInfo?.support && !hardwareInfo.support.amf}>
                  {t.studio.hwAmf} ({hardwareInfo?.support?.amf ? t.studio.hwSupportedPill : t.studio.hwUnavailablePill})
                </option>
                <option value="qsv" disabled={hardwareInfo?.support && !hardwareInfo.support.qsv}>
                  {t.studio.hwQsv} ({hardwareInfo?.support?.qsv ? t.studio.hwSupportedPill : t.studio.hwUnavailablePill})
                </option>
                <option value="cpu">
                  {t.studio.hwCpu} ({t.studio.hwSupportedPill})
                </option>
              </select>

              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginTop: '0.45rem', fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 400 }}>
                <span>
                  {hardwareAccel === 'auto'
                    ? (hardwareInfo?.recommended ? `${t.studio.hwAutoDesc} · Recommended: ${hardwareInfo.recommended.toUpperCase()}` : t.studio.hwAutoDesc)
                    : hardwareAccel === 'nvenc'
                    ? t.studio.hwNvencDesc
                    : hardwareAccel === 'amf'
                    ? t.studio.hwAmfDesc
                    : hardwareAccel === 'qsv'
                    ? t.studio.hwQsvDesc
                    : t.studio.hwCpuDesc}
                </span>
              </div>
            </div>
          </details>

          {/* Video File Name Option */}
          <details className="studio-card-group">
            <summary className="group-header">
              <span className="group-title">{t.studio.fileNameTitle}</span>
              <span className="group-badge">{t.studio.fileNameBadge}</span>
            </summary>

            <div className="hook-prefix-suffix-grid">
              <div className="hook-input-col">
                <label className="hook-input-label">{t.studio.fileNamePrefixLabel}</label>
                <input
                  type="text"
                  className="studio-text-input"
                  placeholder={t.studio.fileNamePrefixPlaceholder}
                  value={fileNamePrefix}
                  onChange={e => setFileNamePrefix(e.target.value)}
                />
              </div>
              <div className="hook-input-col">
                <label className="hook-input-label">{t.studio.fileNameSuffixLabel}</label>
                <input
                  type="text"
                  className="studio-text-input"
                  placeholder={t.studio.fileNameSuffixPlaceholder}
                  value={fileNameSuffix}
                  onChange={e => setFileNameSuffix(e.target.value)}
                />
              </div>
            </div>

            {/* Filename Output Example Preview Box */}
            <div className="filename-preview-box">
              <div className="filename-preview-header">
                <span className="filename-preview-label">{t.studio.fileNameExampleLabel}</span>
                <span className="filename-preview-tag">.mp4</span>
              </div>
              <div className="filename-preview-display">
                <span className="fn-icon"><Icon name="type" /></span>
                <span className="fn-text">
                  {fileNamePrefix && <span className="pfx-highlight">{fileNamePrefix.replace(/[\\/*?:"<>|]/g, '')}</span>}
                  <span className="base-highlight">{sampleCleanTitle}</span>
                  {fileNameSuffix && <span className="sfx-highlight">{fileNameSuffix.replace(/[\\/*?:"<>|]/g, '')}</span>}
                  <span className="ext-highlight">.mp4</span>
                </span>
              </div>
              <p className="filename-preview-tip">{t.studio.fileNameTip}</p>
            </div>
          </details>

            </>
          )}

          {/* Batch Clip Hook / Title Customizer (Under Hook Category) */}
          {(studioCategory === 'hook' || studioCategory === 'all') && !footballVersions && (
            <details className="studio-card-group" open={studioCategory === 'hook' || undefined}>
            <summary className="group-header">
              <span className="group-title">{t.studio.batchClipTitlesTitle}</span>
              <span className="group-badge">
                {selectedClips.length} {selectedClips.length === 1 ? t.studio.clipSelectedSingle : t.studio.clipSelectedPlural}
              </span>
            </summary>

            <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '0 0 0.75rem 0', lineHeight: 1.45 }}>
              {t.studio.batchClipTitlesDesc}
            </p>

            {selectedClips.length === 0 ? (
              <div className="batch-titles-empty-box">
                <span><Icon name="info" /></span>
                <span>{t.studio.batchClipTitlesEmpty}</span>
              </div>
            ) : (
              <div className="batch-titles-list">
                {selectedClips.map((clip, i) => {
                  const clipKey = `${clip.start_time}_${clip.end_time}`;
                  const custom = customClipTitles[clipKey];
                  const originalSuggestion = (clip.title_suggestion || clip.title || '').trim();
                  const baseTitle = (custom !== undefined && custom.trim() !== '') ? custom : originalSuggestion;
                  const hasCustomTitle = custom !== undefined && custom.trim() !== '' && custom.trim() !== originalSuggestion;
                  const isCurrentActivePreview = currentPreviewClip && currentPreviewClip.start_time === clip.start_time && currentPreviewClip.end_time === clip.end_time;
                  const originalIndex = allClips.findIndex(c => c.start_time === clip.start_time && c.end_time === clip.end_time);
                  const clipDisplayNum = originalIndex !== -1 ? originalIndex + 1 : i + 1;

                  return (
                    <div
                      key={clipKey}
                      className={`batch-title-card-item ${isCurrentActivePreview ? 'active-preview-border' : ''}`}
                    >
                      <div className="batch-title-card-header">
                        <div className="batch-title-card-left">
                          <span className="batch-title-clip-badge">#{clipDisplayNum}</span>
                          <span className="batch-title-ts"><Icon name="clock" />{Math.floor(clip.start_time / 60)}:{(clip.start_time % 60).toFixed(0).padStart(2, '0')} - {Math.floor(clip.end_time / 60)}:{(clip.end_time % 60).toFixed(0).padStart(2, '0')} ({(clip.end_time - clip.start_time).toFixed(0)}s)
                          </span>
                          {typeof clip.virality_score === 'number' && (
                            <span className="batch-title-score-pill"><Icon name="info" />{clip.virality_score}%</span>
                          )}
                        </div>

                        <div className="batch-title-card-right">
                          {renderMode === 'merged' && (
                            <div className="segment-reorder-group">
                              <button
                                type="button"
                                className="segment-reorder-btn"
                                onClick={() => handleMoveClipUp(i)}
                                disabled={i === 0}
                                title={t.studio.moveSegmentUp}
                              >
                                ▲
                              </button>
                              <button
                                type="button"
                                className="segment-reorder-btn"
                                onClick={() => handleMoveClipDown(i)}
                                disabled={i === selectedClips.length - 1}
                                title={t.studio.moveSegmentDown}
                              >
                                ▼
                              </button>
                            </div>
                          )}
                          {hasCustomTitle && (
                            <button
                              type="button"
                              className="batch-title-reset-btn"
                              onClick={() => {
                                setCustomClipTitles(prev => {
                                  const next = { ...prev };
                                  delete next[clipKey];
                                  return next;
                                });
                              }}
                              title={t.studio.resetToAiTitle}
                            >
                              ↺ {t.studio.resetToAiTitle}
                            </button>
                          )}
                          <button
                            type="button"
                            className={`batch-title-preview-btn ${isCurrentActivePreview ? 'is-active' : ''}`}
                            onClick={() => {
                              if (originalIndex !== -1) {
                                setPreviewClipIndex(originalIndex);
                              }
                            }}
                            title={isCurrentActivePreview ? t.studio.batchClipTitlesActivePreview : t.studio.batchClipTitlesPreviewBtn}
                          >
                            {isCurrentActivePreview ? `● ${t.studio.batchClipTitlesActivePreview}` : t.studio.batchClipTitlesPreviewBtn}
                          </button>
                        </div>
                      </div>

                      <div className="batch-title-input-wrapper">
                        <input
                          type="text"
                          className="batch-title-input"
                          placeholder={originalSuggestion || t.studio.titlePlaceholder}
                          value={custom !== undefined ? custom : (originalSuggestion || '')}
                          onChange={e => {
                            const val = e.target.value;
                            setCustomClipTitles(prev => ({
                              ...prev,
                              [clipKey]: val,
                            }));
                          }}
                        />
                      </div>

                      {(titlePrefix || titleSuffix) && (
                        <div className="batch-title-combined-preview">
                          <span style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>{t.studio.batchClipTitlesCombinedPreview}</span>
                          <span>
                            {titlePrefix && <span className="pfx-highlight">{titlePrefix}</span>}
                            <span className="base-highlight">{baseTitle || 'YOUR VIRAL HOOK TITLE'}</span>
                            {titleSuffix && <span className="sfx-highlight">{titleSuffix}</span>}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </details>)}

          {/* Export Mode & Checklist (Under Export Category) */}
          {(studioCategory === 'export' || studioCategory === 'all') && (
            <>
              {/* Export Mode Switcher */}
              <details className="studio-card-group export-mode-group" open={studioCategory === 'export' || undefined}>
                <summary className="group-header">
                  <span className="group-title"><Icon name="info" />{t.studio.renderModeTitle}</span>
                  {renderMode === 'merged' && (
                    <span className="group-badge" style={{ background: 'rgba(16, 185, 129, 0.15)', color: "#18865b", border: '1px solid rgba(16, 185, 129, 0.3)' }}>
                      {t.studio.compilationSegmentsSummary(selectedClips.length, totalSelectedDuration)}
                    </span>
                  )}
                </summary>

                {footballVersions ? <p style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                  {language === 'id' ? `${allClips.length} gol akan digabung menjadi ${footballVersions} versi highlight: Lengkap${footballVersions === 2 ? ' dan Padat' : ''}. Semua gol disertakan dengan durasi maksimal 3 menit per video. Preview memutar seluruh rangkaian gol secara berurutan.` : `${allClips.length} goals will be combined into ${footballVersions} highlight version(s): Full${footballVersions === 2 ? ' and Compact' : ''}. Every goal is included within three minutes per video. The preview plays all goal segments in sequence.`}
                </p> : <div className="export-mode-switcher">
                  <button
                    type="button"
                    className={`export-mode-btn ${renderMode === 'separate' ? 'active' : ''}`}
                    onClick={() => setRenderMode('separate')}
                  >
                    <div className="mode-btn-content">
                      <span className="mode-btn-title">{t.studio.renderModeSeparate}</span>
                      <span className="mode-btn-desc">{t.studio.renderModeSeparateDesc}</span>
                    </div>
                  </button>

                  <button
                    type="button"
                    className={`export-mode-btn ${renderMode === 'merged' ? 'active' : ''}`}
                    onClick={() => setRenderMode('merged')}
                  >
                    <div className="mode-btn-content">
                      <span className="mode-btn-title">{t.studio.renderModeMerged}</span>
                      <span className="mode-btn-desc">{t.studio.renderModeMergedDesc}</span>
                    </div>
                  </button>
                </div>}

                {/* If Merged mode is selected, show Merged Video File Name input */}
                {renderMode === 'merged' && (
                  <div className="compilation-config-card">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.45rem' }}>
                      <label className="compilation-label" style={{ margin: 0, fontWeight: 500, fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                        <span><Icon name="upload" />{t.studio.compilationHookLabel}</span>
                      </label>
                      <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 400 }}>
                        {t.studio.fileNameBadge || 'Optional'}
                      </span>
                    </div>
                    <input
                      type="text"
                      className="compilation-title-input"
                      placeholder={
                        (() => {
                          if (selectedClips.length === 0) return t.studio.compilationHookPlaceholder;
                          const first = selectedClips[0];
                          const firstKey = `${first.start_time}_${first.end_time}`;
                          const custom = customClipTitles[firstKey];
                          const base = (custom !== undefined && custom.trim()) ? custom.trim() : (first.title_suggestion || first.title || 'Highlight Video');
                          return `${base.trim()} (Merged)`;
                        })()
                      }
                      value={compilationTitle}
                      onChange={e => setCompilationTitle(e.target.value)}
                    />
                    <p style={{ margin: '0.4rem 0 0 0', fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 400, lineHeight: 1.4 }}>
                      {t.studio.compilationFileNameHint}
                    </p>
                  </div>
                )}
              </details>

              {/* Selected Clips Checklist */}
              {!footballVersions && (
                <details className="studio-card-group" open={studioCategory === 'export' || undefined}>
                  <summary className="group-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: '0.5rem' }}>
                    <span className="group-title">
                      {t.studio.batchChecklist(selectedClips.length, allClips.length)}
                    </span>
                    {allClips.length > 0 && (
                      <button
                        type="button"
                        className="studio-checklist-toggle-btn"
                        onClick={handleToggleAllClips}
                        title={selectedClips.length === allClips.length ? t.studio.unmarkAllClips : t.studio.markAllClips}
                        style={{
                          background: selectedClips.length === allClips.length ? "rgba(56, 189, 248, 0.12)" : "rgba(56, 189, 248, 0.15)",
                          border: selectedClips.length === allClips.length ? "1px solid rgba(56, 189, 248, 0.18)" : "1px solid rgba(56, 189, 248, 0.18)",
                          color: selectedClips.length === allClips.length ? "#c53b3b" : "var(--primary, var(--primary))",
                          borderRadius: '6px',
                          padding: '0.22rem 0.55rem',
                          fontSize: '0.72rem',
                          fontWeight: 600,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.3rem',
                          transition: 'all 0.2s ease',
                        }}
                      >
                        {selectedClips.length === allClips.length ? t.studio.unmarkAllClips : t.studio.markAllClips}
                      </button>
                    )}
                  </summary>
                  <div className="batch-clips-list" style={{ maxHeight: '200px', overflowY: 'auto' }}>
                    {allClips.map((clip, i) => {
                      const isSelected = selectedClips.some(
                        c => c.start_time === clip.start_time && c.end_time === clip.end_time
                      );
                      return (
                        <div
                          key={i}
                          className={`batch-clip-item ${isSelected ? 'selected' : ''}`}
                          onClick={() => toggleClip(clip)}
                        >
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => {}} // handled by parent onClick
                          />
                          <div className="batch-clip-info">
                            <span className="batch-clip-title">
                              {(() => {
                                const clipKey = `${clip.start_time}_${clip.end_time}`;
                                const custom = customClipTitles[clipKey];
                                return (custom !== undefined && custom.trim()) ? custom.trim() : (clip.title_suggestion || clip.title);
                              })()}
                            </span>
                            <span className="batch-clip-ts"><Icon name="clock" />{Math.floor(clip.start_time / 60)}:{(clip.start_time % 60).toFixed(0).padStart(2, '0')} -{' '}
                              {Math.floor(clip.end_time / 60)}:{(clip.end_time % 60).toFixed(0).padStart(2, '0')} (
                              {(clip.end_time - clip.start_time).toFixed(0)}s) · Score: {clip.virality_score}%
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </details>
              )}
            </>
          )}
        </div>

        {/* Right Column: Real Video Live Preview */}
        <div className="studio-preview-pane">
          <div className="preview-sticky-wrap">
            <div className="preview-header-bar" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.45rem 0.6rem' }}>
              <span className="preview-title" style={{ fontWeight: 700, fontSize: '0.88rem' }}>{t.studio.livePreview}</span>
              <span
                className="preview-indicator"
                style={{
                  fontSize: '0.72rem',
                  fontWeight: 700,
                  color: isPlaying ? "#18865b" : playerReady ? "var(--primary)" : "var(--text-primary)",
                  background: isPlaying ? 'rgba(16, 185, 129, 0.15)' : playerReady ? "rgba(56, 189, 248, 0.12)" : "rgba(255, 255, 255, 0.06)",
                  border: isPlaying ? '1px solid rgba(16, 185, 129, 0.35)' : playerReady ? "1px solid rgba(56, 189, 248, 0.18)" : "1px solid rgba(255, 255, 255, 0.09)",
                  padding: '0.15rem 0.5rem',
                  borderRadius: '6px',
                }}
              >
                {!playerReady ? t.studio.previewLoading : isPlaying ? t.studio.previewPlaying : t.studio.previewReady}
              </span>
            </div>

            <div className="preview-monitor-stage">
              <div
                ref={phoneContainerRef}
                className={`phone-wireframe-container real-preview-container ${isLandscape ? 'is-landscape' : ''}`}
                style={{ width: `${phoneWidth}px`, height: `${phoneHeight}px` }}
              >
              {/* Background Backdrop (Black or Ambient Blurred) */}
              <div
                className="real-frame-bg-layer"
                style={{ backgroundColor: '#000000' }}
              >
                {backgroundStyle === 'blurred' && aspectRatio !== '9:16' && aspectRatio !== '16:9_landscape' && (
                  <div className="ambient-blur-backdrop" style={{ overflow: 'hidden' }}>
                    {videoUrl && (videoUrl.endsWith('.mp4') || videoUrl.endsWith('.webm') || videoUrl.endsWith('.mov') || videoUrl.endsWith('.mkv') || videoUrl.includes('/api/video') || videoUrl.startsWith('blob:') || videoId?.startsWith('upload_') || videoId?.startsWith('gdrive_')) ? (
                      <video
                        ref={ambientVideoRef}
                        src={videoUrl ? encodeURI(videoUrl) : `/api/video/${encodeURIComponent(videoId || '')}`}
                        playsInline
                        muted
                        onError={(e) => {
                          const vid = e.currentTarget;
                          if (videoUrl?.startsWith('blob:')) {
                            console.warn('Ambient blob video playback error:', e);
                            return;
                          }
                          const fallback = `/api/video/${encodeURIComponent(videoId || '')}`;
                          if (videoId && vid.src !== fallback && !vid.src.endsWith(fallback)) {
                            vid.src = fallback;
                            vid.load();
                          }
                        }}
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'cover',
                          filter: 'blur(20px) brightness(0.8) saturate(1.35)',
                          transform: 'scale(1.2)',
                          pointerEvents: 'none',
                        }}
                      />
                    ) : (
                      <img
                        src={videoId ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : undefined}
                        alt="Ambient Blurred"
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'cover',
                          filter: 'blur(20px) brightness(0.8) saturate(1.35)',
                          transform: 'scale(1.2)',
                          pointerEvents: 'none',
                        }}
                      />
                    )}
                  </div>
                )}

                {/* Content Box with Live Video Player + Realtime Motion Scale Preview */}
                {(() => {
                  let liveMotionScale = 1.0;
                  if (videoMotion === 'slow_zoom_in') {
                    liveMotionScale = 1 + 0.08 * Math.min(1, previewPosition / Math.max(2, previewDuration));
                  } else if (videoMotion === 'slow_zoom_out') {
                    liveMotionScale = 1.08 - 0.08 * Math.min(1, previewPosition / Math.max(2, previewDuration));
                  } else if (videoMotion === 'hook_punch_zoom') {
                    liveMotionScale = previewPosition < 3.5
                      ? 1 + 0.10 * (previewPosition / 3.5)
                      : 1.10 - 0.07 * Math.min(1, (previewPosition - 3.5) / 0.9);
                  } else if (videoMotion === 'dynamic_pulse') {
                    liveMotionScale = 1.035 + 0.025 * Math.sin((2 * Math.PI * previewPosition) / 8.0);
                  }
                  const motionStyle: React.CSSProperties = liveMotionScale !== 1.0
                    ? { transform: `scale(${liveMotionScale.toFixed(4)})`, transformOrigin: 'center center' }
                    : {};
                  return (
                <div
                  className={`wireframe-single-layout ${streamerPreset === 'split_top_cam' || streamerPreset === 'split_broll' || streamerPreset === 'split_dual' ? 'split-active' : ''}`}
                  style={
                    streamerPreset === 'split_top_cam' || streamerPreset === 'split_broll' || streamerPreset === 'split_dual'
                      ? { display: 'flex', flexDirection: 'column', height: '100%', width: '100%', ...motionStyle }
                      : motionStyle
                  }
                >
                  {/* Top Box: Streamer Facecam (split_top_cam) OR Left Speaker (split_dual) */}
                  {(streamerPreset === 'split_top_cam' || streamerPreset === 'split_dual') && (
                    <>
                      <div
                        className={`wireframe-split-cam-box aspect-${aspectRatio.replace(':', '').replace('_', '')}`}
                        style={{
                          width: '100%',
                          height: streamerPreset === 'split_dual' ? '50%' : '52%',
                          flex: streamerPreset === 'split_dual' ? '1 1 50%' : '1 1 52%',
                          position: 'relative',
                          overflow: 'hidden',
                          background: '#070a12',
                          borderRadius: streamerPreset === 'split_dual' ? '0' : '8px 8px 0 0',
                          border: streamerPreset === 'split_dual' ? 'none' : '1.5px solid rgba(56, 189, 248, 0.45)',
                          borderBottom: 'none'
                        }}
                      >
                        {/* Ambient Blurred Background of same video */}
                        {isDirectVideo ? (
                          <video
                            ref={facecamBgVideoRef}
                            src={videoUrl ? encodeURI(videoUrl) : `/api/video/${encodeURIComponent(videoId || '')}`}
                            playsInline
                            muted
                            style={{
                              position: 'absolute',
                              top: '-15%',
                              left: '-15%',
                              width: '130%',
                              height: '130%',
                              objectFit: 'cover',
                              filter: 'blur(16px) brightness(0.55)',
                              pointerEvents: 'none',
                              zIndex: 1
                            }}
                          />
                        ) : (
                          <img
                            src={videoId ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : undefined}
                            alt=""
                            style={{
                              position: 'absolute',
                              top: '-15%',
                              left: '-15%',
                              width: '130%',
                              height: '130%',
                              objectFit: 'cover',
                              filter: 'blur(16px) brightness(0.55)',
                              pointerEvents: 'none',
                              zIndex: 1
                            }}
                          />
                        )}

                        {/* Live Cropped Webcam OR Left Podcast Speaker */}
                        {isDirectVideo ? (
                          <video
                            ref={facecamVideoRef}
                            src={videoUrl ? encodeURI(videoUrl) : `/api/video/${encodeURIComponent(videoId || '')}`}
                            playsInline
                            muted
                            style={
                              streamerPreset === 'split_dual'
                                ? { width: '100%', height: '100%', objectFit: 'cover', objectPosition: '24% 50%', position: 'relative', zIndex: 2 }
                                : { ...getFacecamVideoStyle(facecamPanX, facecamPanY, facecamZoom), objectFit: 'cover', zIndex: 2 }
                            }
                          />
                        ) : (
                          <div style={{ position: 'absolute', width: '100%', height: '100%', overflow: 'hidden', zIndex: 2 }}>
                            {videoId && (
                              <iframe
                                ref={facecamIframeRef}
                                src={`https://www.youtube.com/embed/${videoId}?enablejsapi=1&autoplay=0&mute=1&controls=0&rel=0&playsinline=1&start=${Math.floor(clipStart || 0)}`}
                                style={{
                                  ...getFacecamVideoStyle(
                                    streamerPreset === 'split_dual' ? 24 : facecamPanX,
                                    streamerPreset === 'split_dual' ? 50 : facecamPanY,
                                    streamerPreset === 'split_dual' ? 1.15 : facecamZoom
                                  ),
                                  zIndex: 2,
                                }}
                                allow="autoplay"
                              />
                            )}
                            <img
                              src={videoId ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : undefined}
                              alt={streamerPreset === 'split_dual' ? 'Speaker Left' : 'Webcam Streamer'}
                              style={{
                                ...getFacecamVideoStyle(
                                  streamerPreset === 'split_dual' ? 24 : facecamPanX,
                                  streamerPreset === 'split_dual' ? 50 : facecamPanY,
                                  streamerPreset === 'split_dual' ? 1.15 : facecamZoom
                                ),
                                objectFit: 'cover',
                                zIndex: 1
                              }}
                            />
                          </div>
                        )}

                        {streamerPreset === 'split_top_cam' && (
                          <div className="wireframe-cam-badge" style={{ position: 'absolute', top: '8px', left: '8px', zIndex: 10 }}>
                            <span className="live-dot"></span> 🎮 WEBCAM ({facecamPanX}% {facecamPanY}% • {facecamZoom.toFixed(1)}x)
                          </div>
                        )}
                      </div>
                      <div className="wireframe-split-divider" style={{ width: '100%', height: streamerPreset === 'split_dual' ? '2px' : '3px', margin: 0, zIndex: 10 }}></div>
                    </>
                  )}

                  {/* Content scaled by aspect ratio with real playable video */}
                  <div
                    className={`wireframe-content-box aspect-${aspectRatio.replace(':', '').replace('_', '')} ${streamerPreset === 'split_top_cam' || streamerPreset === 'split_dual' ? 'split-mode' : ''}`}
                    style={
                      streamerPreset === 'split_top_cam'
                        ? { height: '48%', flex: '1 1 48%', width: '100%', borderRadius: '0 0 8px 8px', overflow: 'hidden', position: 'relative' }
                        : streamerPreset === 'split_dual'
                        ? { height: '50%', flex: '1 1 50%', width: '100%', borderRadius: '0', border: 'none', overflow: 'hidden', position: 'relative' }
                        : streamerPreset === 'split_broll'
                        ? { height: '50%', flex: '1 1 50%' }
                        : undefined
                    }
                  >
                    <div className="wireframe-content-inner">
                      {/* HTML5 or YouTube Player slot - ALWAYS STABLY MOUNTED */}
                      {videoUrl && (videoUrl.endsWith('.mp4') || videoUrl.endsWith('.webm') || videoUrl.endsWith('.mov') || videoUrl.endsWith('.mkv') || videoUrl.includes('/api/video') || videoUrl.startsWith('blob:') || videoId?.startsWith('upload_') || videoId?.startsWith('gdrive_')) ? (
                        <video
                          ref={directVideoRef}
                          src={videoUrl ? encodeURI(videoUrl) : `/api/video/${encodeURIComponent(videoId || '')}`}
                          playsInline
                          muted={isMuted}
                          onError={(e) => {
                            const vid = e.currentTarget;
                            if (videoUrl?.startsWith('blob:')) {
                              console.warn('Direct blob video playback error:', e);
                              return;
                            }
                            const fallback = `/api/video/${encodeURIComponent(videoId || '')}`;
                            if (videoId && vid.src !== fallback && !vid.src.endsWith(fallback)) {
                              vid.src = fallback;
                              vid.load();
                            }
                          }}
                          style={{
                            width: '100%',
                            height: '100%',
                            objectFit: streamerPreset === 'split_top_cam' ? 'contain' : (streamerPreset === 'split_dual' ? 'cover' : (isLandscape || aspectRatio === '16:9' ? 'contain' : 'cover')),
                            objectPosition: streamerPreset === 'split_dual' ? '76% 50%' : (streamerPreset === 'split_top_cam' || isLandscape ? 'center center' : `${previewCropPercent}% 50%`),
                            filter: getPreviewCssFilter(videoFilter, videoFilterIntensity),
                            transform: 'translateZ(0)',
                            transition: 'none',
                          }}
                          onPlay={() => {
                            setIsPlaying(true);
                            startTracking();
                            if (ambientVideoRef.current) ambientVideoRef.current.play().catch(() => {});
                            if (facecamVideoRef.current) facecamVideoRef.current.play().catch(() => {});
                            if (facecamBgVideoRef.current) facecamBgVideoRef.current.play().catch(() => {});
                          }}
                          onPause={() => {
                            setIsPlaying(false);
                            stopTracking();
                            if (ambientVideoRef.current) ambientVideoRef.current.pause();
                            if (facecamVideoRef.current) facecamVideoRef.current.pause();
                            if (facecamBgVideoRef.current) facecamBgVideoRef.current.pause();
                          }}
                          onEnded={() => {
                            if (advancePreview(Infinity, true)) return;
                            if (isLooping && currentPreviewClip) {
                              if (directVideoRef.current) {
                                directVideoRef.current.currentTime = currentPreviewClip.start_time;
                                directVideoRef.current.play();
                              }
                              if (ambientVideoRef.current) {
                                ambientVideoRef.current.currentTime = currentPreviewClip.start_time;
                                ambientVideoRef.current.play().catch(() => {});
                              }
                              if (facecamVideoRef.current) {
                                facecamVideoRef.current.currentTime = currentPreviewClip.start_time;
                                facecamVideoRef.current.play().catch(() => {});
                              }
                              if (facecamBgVideoRef.current) {
                                facecamBgVideoRef.current.currentTime = currentPreviewClip.start_time;
                                facecamBgVideoRef.current.play().catch(() => {});
                              }
                            }
                          }}
                        />
                      ) : (
                        <div
                          id="studio-preview-yt-container"
                          className="studio-yt-embed-slot"
                          style={{
                            opacity: playerReady ? 1 : 0,
                            transition: 'opacity 0.25s ease, filter 0.2s ease',
                            filter: getPreviewCssFilter(videoFilter, videoFilterIntensity),
                            ['--preview-crop-pct' as any]: previewCropPercent,
                          }}
                        >
                          <div id="studio-yt-iframe-slot"></div>
                        </div>
                      )}

                      {/* Click overlay to toggle play/pause */}
                      <div
                        className="studio-preview-click-overlay"
                        onClick={togglePlayPause}
                        title={isPlaying ? t.studio.clickToPause : t.studio.clickToPlay}
                      >
                        {!isPlaying && (
                          <div className="preview-play-icon-bubble"><Icon name="play" /></div>
                        )}
                      </div>

                      {/* PIP Corner Box */}
                      {streamerPreset === 'pip_corner' && (
                        <div className="wireframe-pip-box" style={{ zIndex: 12 }}>
                          <div className="wireframe-pip-skeleton">
                            <Icon name="settings" />
                            <span className="pip-skeleton-text">CAM</span>
                          </div>
                          <div className="wireframe-pip-badge"> CAM</div>
                        </div>
                      )}

                      {/* Badge for Split Mode Bottom Feed */}
                      {streamerPreset === 'split_top_cam' && (
                        <div className="wireframe-gameplay-badge">
                           GAMEPLAY ({aspectRatio})
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Bottom B-Roll / Gameplay Box if split_broll */}
                  {streamerPreset === 'split_broll' && (
                    <div style={{ height: '50%', flex: '1 1 50%', background: '#090d16', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative', overflow: 'hidden', borderTop: '2px solid rgba(56, 189, 248, 0.4)' }}>
                      {brollVideoUrl ? (
                        <video src={brollVideoUrl} autoPlay loop muted playsInline style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      ) : (
                        <div style={{ textAlign: 'center', color: '#94a3b8', padding: '0.85rem' }}>
                          <span style={{ fontSize: '1.6rem', display: 'block', marginBottom: '0.2rem' }}>🎮</span>
                          <span style={{ fontSize: '0.74rem', fontWeight: 600, color: '#38bdf8', display: 'block' }}>VIRAL B-ROLL / GAMEPLAY</span>
                          <span style={{ fontSize: '0.64rem', display: 'block', opacity: 0.8 }}>Siap diloop di bagian bawah</span>
                        </div>
                      )}
                      <div className="wireframe-gameplay-badge" style={{ bottom: '8px', right: '8px', top: 'auto' }}>
                        🎮 B-ROLL BOTTOM
                      </div>
                    </div>
                  )}
                </div>
                  );
                })()}

                {/* Live 1.6s Hook Visual Intro Preview (Modern & Subtle) */}
                {hookVisualPreset !== 'none' && (previewPosition <= 1.65 || studioCategory === 'visual') && (
                  <div
                    style={{
                      position: 'absolute',
                      inset: 0,
                      zIndex: 21,
                      pointerEvents: 'none',
                      boxSizing: 'border-box',
                    }}
                  >
                    {hookVisualPreset === 'focus_frame' && (
                      <>
                        <div style={{ position: 'absolute', top: 14, left: 14, width: 22, height: 22, borderTop: `2px solid ${hookVisualColor}`, borderLeft: `2px solid ${hookVisualColor}` }} />
                        <div style={{ position: 'absolute', top: 14, right: 14, width: 22, height: 22, borderTop: `2px solid ${hookVisualColor}`, borderRight: `2px solid ${hookVisualColor}` }} />
                        <div style={{ position: 'absolute', bottom: 14, left: 14, width: 22, height: 22, borderBottom: `2px solid ${hookVisualColor}`, borderLeft: `2px solid ${hookVisualColor}` }} />
                        <div style={{ position: 'absolute', bottom: 14, right: 14, width: 22, height: 22, borderBottom: `2px solid ${hookVisualColor}`, borderRight: `2px solid ${hookVisualColor}` }} />
                        <span style={{ position: 'absolute', top: 20, left: 22, display: 'inline-flex', alignItems: 'center', gap: 5, background: 'rgba(15,23,42,0.72)', backdropFilter: 'blur(6px)', borderRadius: 999, padding: '2px 8px', fontSize: '0.62rem', fontWeight: 700, color: '#f8fafc' }}>
                          <span style={{ width: 6, height: 6, borderRadius: '50%', background: hookVisualColor }} />
                          00:01
                        </span>
                      </>
                    )}
                    {hookVisualPreset === 'cinema_matte' && (
                      <>
                        <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 8, background: 'rgba(10,10,14,0.88)', borderBottom: `1px solid ${hookVisualColor}88` }} />
                        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 8, background: 'rgba(10,10,14,0.88)' }} />
                        <span style={{ position: 'absolute', top: 14, left: 16, fontSize: '0.62rem', fontWeight: 600, color: 'rgba(248,250,252,0.82)', letterSpacing: '0.06em' }}>00:00 • INTRO</span>
                      </>
                    )}
                    {hookVisualPreset === 'editorial_bar' && (
                      <div style={{ position: 'absolute', left: 18, right: 18, bottom: '22%', background: 'rgba(10, 15, 28, 0.78)', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 10, padding: '7px 12px 7px 14px', borderLeft: `3px solid ${hookVisualColor}` }}>
                        <div style={{ fontSize: '0.56rem', fontWeight: 700, color: hookVisualColor, letterSpacing: '0.08em' }}>KLIP PILIHAN</div>
                        <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#f8fafc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{activeTitle.slice(0, 30)}</div>
                      </div>
                    )}
                    {hookVisualPreset === 'lower_third' && (
                      <div style={{ position: 'absolute', left: 16, right: 16, bottom: '20%', background: 'rgba(12, 17, 29, 0.8)', backdropFilter: 'blur(8px)', border: `1px solid ${hookVisualColor}66`, borderRadius: 10, padding: '6px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ background: hookVisualColor, color: '#fff', fontSize: '0.56rem', fontWeight: 700, padding: '2px 7px', borderRadius: 6 }}>CLIP</span>
                        <span style={{ color: '#f1f5f9', fontSize: '0.7rem', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{activeTitle.slice(0, 26)}</span>
                      </div>
                    )}
                    {(hookVisualPreset === 'glass_pill' || hookVisualPreset === 'kinetic_tag') && (
                      <div style={{ marginTop: '11%', textAlign: 'center', padding: '0 14px' }}>
                        <span style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          background: 'rgba(15, 23, 42, 0.76)',
                          backdropFilter: 'blur(8px)',
                          color: '#f8fafc',
                          border: hookVisualPreset === 'kinetic_tag' ? `1px solid ${hookVisualColor}` : '1px solid rgba(255,255,255,0.18)',
                          borderRadius: hookVisualPreset === 'glass_pill' ? 999 : 10,
                          padding: '4px 12px',
                          fontSize: '0.68rem',
                          fontWeight: 700,
                          letterSpacing: '0.04em',
                          boxShadow: '0 4px 14px rgba(0,0,0,0.35)',
                        }}>
                          <span style={{ width: 6, height: 6, borderRadius: '50%', background: hookVisualColor }} />
                          {hookVisualPreset === 'glass_pill' ? 'HIGHLIGHT' : activeTitle.slice(0, 24)}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {/* Live End-Card CTA Poster Preview Overlay (when user clicks Lihat Preview CTA) */}
                {ctaEnabled && showCtaPreview && (
                  <div
                    style={{
                      position: 'absolute',
                      inset: 0,
                      zIndex: 35,
                      background: '#080c16',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      padding: '16px',
                      textAlign: 'center',
                    }}
                  >
                    {ctaPosterUrl ? (
                      <img
                        src={ctaPosterUrl}
                        alt="CTA Poster Preview"
                        style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: 8 }}
                      />
                    ) : (
                      <div style={{ width: '88%', background: '#0f172a', border: '1.5px solid rgba(56, 189, 248, 0.7)', borderRadius: 16, padding: '20px 14px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
                        {watermarkImageUrl && (
                          <img src={watermarkImageUrl} alt="Logo" style={{ width: 52, height: 'auto', objectFit: 'contain' }} />
                        )}
                        <div style={{ fontSize: '0.92rem', fontWeight: 800, color: '#fff', lineHeight: 1.25 }}>
                          {ctaText || 'Follow & Cek Link di Bio!'}
                        </div>
                        <span style={{ fontSize: '0.62rem', fontWeight: 700, color: '#38bdf8', letterSpacing: '0.06em' }}>
                          TERIMA KASIH SUDAH MENONTON
                        </span>
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowCtaPreview(false)}
                      style={{ position: 'absolute', top: 10, right: 10, background: 'rgba(15,23,42,0.85)', color: '#fff', border: '1px solid rgba(255,255,255,0.2)', borderRadius: 999, padding: '3px 9px', fontSize: '0.66rem', cursor: 'pointer' }}
                    >
                      ✕ Tutup CTA ({ctaDuration}s)
                    </button>
                  </div>
                )}

                {/* Title Overlay with Direct Drag Y Position, Informative Hook Banner & Scaled Font */}
                {titlePosition !== 'none' && (() => {
                  const bannerSpec = getHookBannerSpec(hookTemplate);
                  const scale = isLandscape ? (phoneWidth / 1920) : (phoneWidth / 1080);
                  const titleScaledPx = Math.max(4, Math.round(titleFontSizePx * scale));
                  const previewLines = formattedTitle
                    .split('\n')
                    .map(l => l.trim())
                    .filter(Boolean);
                  const hlIdx = bannerSpec.ribbonBg
                    ? resolveHookHighlightLineIdx(previewLines.length, hookHighlightLine)
                    : null;
                  const effectiveKicker = hookKicker.trim() || bannerSpec.defaultKicker || '';
                  const effectiveSource = hookSource.trim();
                  const metaKickerPx = Math.max(5, Math.round(titleScaledPx * 0.40));
                  const metaSourcePx = Math.max(5, Math.round(titleScaledPx * 0.36));
                  const isBoxed = bannerSpec.family === 'card' || bannerSpec.family === 'ribbon';

                  return (
                    <div
                      className="wireframe-title-overlay"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        setDraggingOverlay('title');
                      }}
                      title="Tarik ke atas/bawah untuk atur posisi Judul Hook"
                      style={{
                        top: `${safeTitleY}%`,
                        zIndex: 23,
                      }}
                    >
                      <div
                        key={`${hookAnimation}-${hookAnimPreviewNonce}`}
                        className={`wireframe-title-text ${hookAnimation !== 'none' ? `hook-anim-${hookAnimation}` : ''}`}
                        style={{
                          fontFamily: titleFont,
                          fontSize: `${titleScaledPx}px`,
                          lineHeight: previewLines.length >= 3 ? 1.12 : 1.08,
                          letterSpacing: '0.02em',
                          textAlign: 'center',
                          color: bannerSpec.textColor,
                          fontWeight: 800,
                          background: bannerSpec.cardBg || 'transparent',
                          padding: isBoxed ? '5px 11px' : '0 8px',
                          paddingLeft: bannerSpec.accentBar ? '15px' : undefined,
                          boxSizing: 'border-box',
                          borderRadius: isBoxed ? '6px' : '0',
                          border: bannerSpec.cardBorder && bannerSpec.cardBorder !== 'none' ? bannerSpec.cardBorder : 'none',
                          position: 'relative',
                          display: 'inline-flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: '2px',
                          maxWidth: '94%',
                          wordBreak: 'break-word',
                        }}
                      >
                        {bannerSpec.accentBar && (
                          <span
                            style={{
                              position: 'absolute',
                              left: '4px',
                              top: '4px',
                              bottom: '4px',
                              width: '3px',
                              borderRadius: '3px',
                              background: bannerSpec.accentBar,
                            }}
                          />
                        )}
                        {effectiveKicker && (
                          <span
                            style={{
                              fontSize: `${metaKickerPx}px`,
                              lineHeight: 1.15,
                              fontWeight: 800,
                              padding: '1px 6px',
                              borderRadius: '4px',
                              background: bannerSpec.kickerBg || '#facc15',
                              color: bannerSpec.kickerColor || '#111827',
                              textShadow: 'none',
                              marginBottom: '2px',
                              letterSpacing: '0.04em',
                            }}
                          >
                            {effectiveKicker.toUpperCase()}
                          </span>
                        )}
                        {previewLines.map((lineText, lIdx) => {
                          const isHl = hlIdx !== null && lIdx === hlIdx && !!bannerSpec.ribbonBg;
                          return (
                            <span
                              key={lIdx}
                              style={{
                                display: 'inline-block',
                                color: isHl ? (bannerSpec.ribbonColor || '#111827') : bannerSpec.textColor,
                                background: isHl ? bannerSpec.ribbonBg : 'transparent',
                                padding: isHl ? '1px 6px' : '0',
                                borderRadius: isHl ? '4px' : '0',
                                textShadow: isHl || bannerSpec.isLight
                                  ? 'none'
                                  : isBoxed
                                  ? '0 1px 2px rgba(0,0,0,0.85)'
                                  : '0 0 2px #000, 0 1px 3px rgba(0,0,0,0.95), 0 0 5px rgba(0,0,0,0.8)',
                              }}
                            >
                              {lineText}
                            </span>
                          );
                        })}
                        {effectiveSource && (
                          <span
                            style={{
                              fontFamily: 'Inter, sans-serif',
                              fontSize: `${metaSourcePx}px`,
                              lineHeight: 1.2,
                              fontWeight: 600,
                              color: bannerSpec.sourceColor || '#e2e8f0',
                              textShadow: bannerSpec.isLight ? 'none' : '0 1px 2px rgba(0,0,0,0.85)',
                              marginTop: '2px',
                            }}
                          >
                            {effectiveSource}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Subtitle Overlay - Always Visible, Direct X/Y Draggable & 1:1 WYSIWYG Scale */}
                {captionStyle !== 'none' && (
                  <div
                    className={`wireframe-caption-overlay style-${captionStyle}${subtitlePositionMode === 'center' ? ' mode-center' : ''}`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      setDraggingOverlay('subtitle');
                    }}
                    title="Tarik ke mana saja (Kiri/Kanan/Atas/Bawah) untuk atur posisi Subtitle"
                    style={{
                      left: `${subtitleXPercent}%`,
                      ...(subtitlePositionMode === 'center'
                        ? {
                            top: `${safeSubCenterY}%`,
                            bottom: 'auto',
                            transform: 'translate(-50%, -50%)',
                          }
                        : {
                            bottom: `${safeSubtitleY}%`,
                            top: 'auto',
                            transform: 'translateX(-50%)',
                          }),
                      zIndex: 24,
                    }}
                  >
                    <span
                      className="wireframe-caption-text"
                      style={{
                        fontFamily: captionFont,
                        fontSize: (() => {
                          const scale = isLandscape ? (phoneWidth / 1920) : (phoneWidth / 1080);
                          const px = Math.round(fontSizePx * scale);
                          const minPx = 4;
                          return `${Math.max(minPx, px)}px`;
                        })(),
                        fontWeight: 800,
                        letterSpacing: subtitleAnimation === 'editorial_kinetic' ? '-0.01em' : '0.03em',
                        textAlign: 'center',
                        textShadow:
                          subtitleAnimation === 'editorial_kinetic'
                            ? '0 2px 14px rgba(0, 0, 0, 0.78)'
                            : subtitleOutlineWidth > 0
                              ? 'none'
                              : '0 0 2px #000, 0 1px 3px rgba(0,0,0,0.95), 0 0 5px rgba(0,0,0,0.8)',
                        WebkitTextStroke:
                          subtitleAnimation !== 'editorial_kinetic' && subtitleOutlineWidth > 0
                            ? `${Math.max(0.35, Number((subtitleOutlineWidth * 2 * (isLandscape ? (phoneWidth / 1920) : (phoneWidth / 1080))).toFixed(2)))}px ${subtitleOutlineColor}`
                            : undefined,
                        paintOrder: 'stroke fill',
                        display: 'inline-block',
                      }}
                    >
                      {activePreviewWords.length > 0 && subtitleAnimation === 'editorial_kinetic' && captionStyle !== 'clean_minimal' ? (() => {
                        const rawTokens = activePreviewWords.map(w => w.word);
                        const activeWordIdx = Math.max(0, activePreviewWords.findIndex(w => w.isActive));
                        const showProgressive = isPlaying || previewPosition > (activePreviewCue?.start ?? 0) + 0.08;
                        const visibleLimit = showProgressive ? activeWordIdx + 1 : rawTokens.length;
                        const { roles, heroIdx, kickerEnd } = classifyEditorialCueLayout(rawTokens);
                        const hasHeroSplit = kickerEnd === 0 && visibleLimit >= 4;
                        const splitPoint = hasHeroSplit ? Math.max(2, Math.floor(rawTokens.length / 2)) : rawTokens.length;

                        const kickerList: number[] = [];
                        const mainList: number[] = [];
                        const tailList: number[] = [];
                        for (let idx = 0; idx < visibleLimit; idx++) {
                          if (kickerEnd > 0 && idx < kickerEnd) {
                            kickerList.push(idx);
                          } else if (kickerEnd > 0 && idx > heroIdx && (rawTokens.length - heroIdx - 1) >= 2) {
                            tailList.push(idx);
                          } else if (hasHeroSplit && idx >= splitPoint) {
                            tailList.push(idx);
                          } else {
                            mainList.push(idx);
                          }
                        }

                        const renderEdWord = (idx: number) => {
                          const role = roles[idx];
                          const isNew = showProgressive && idx === activeWordIdx;
                          const rendered = applyLetterCase(rawTokens[idx], textCase);
                          return (
                            <span
                              key={`${activePreviewCue?.start ?? 'ed'}-${idx}`}
                              className={`sub-editorial-word role-${role}${isNew ? ' is-new' : ''}`}
                              style={
                                role === 'hero'
                                  ? {
                                      color: subtitleHighlightColor,
                                      textShadow: `0 2px 14px rgba(0,0,0,0.75), 0 0 18px ${subtitleHighlightColor}66`,
                                    }
                                  : role === 'body'
                                    ? { color: subtitlePrimaryColor }
                                    : undefined
                              }
                            >
                              {rendered}
                            </span>
                          );
                        };

                        return (
                          <span className="sub-editorial-wrap">
                            {kickerList.length > 0 && <span className="sub-editorial-line">{kickerList.map(renderEdWord)}</span>}
                            {mainList.length > 0 && <span className="sub-editorial-line">{mainList.map(renderEdWord)}</span>}
                            {tailList.length > 0 && <span className="sub-editorial-line">{tailList.map(renderEdWord)}</span>}
                          </span>
                        );
                      })() : activePreviewWords.length > 0 ? (
                        activePreviewWords.map((item, wIdx) => {
                          const renderedWord = applyLetterCase(item.word, textCase);
                          const isBigSmallAnim =
                            subtitleAnimation === 'viral_big_small' ||
                            subtitleAnimation === 'hormozi_slam' ||
                            subtitleAnimation === 'kinetic_wave' ||
                            subtitleAnimation === 'punch_contrast';
                          const activeWordIdx = activePreviewWords.findIndex(w => w.isActive);
                          const isNeighborWave =
                            subtitleAnimation === 'kinetic_wave' &&
                            activeWordIdx !== -1 &&
                            Math.abs(wIdx - activeWordIdx) === 1;

                          if (!item.isActive || subtitleAnimation === 'static' || captionStyle === 'clean_minimal') {
                            return (
                              <React.Fragment key={wIdx}>
                                {wIdx > 0 && ' '}
                                <span
                                  className={
                                    isBigSmallAnim && captionStyle !== 'clean_minimal'
                                      ? (isNeighborWave ? 'sub-word-neighbor-mid' : 'sub-word-rest-small')
                                      : undefined
                                  }
                                  style={{ color: subtitlePrimaryColor }}
                                >
                                  {renderedWord}
                                </span>
                              </React.Fragment>
                            );
                          }
                          if (subtitleAnimation === 'box_highlight') {
                            return (
                              <React.Fragment key={wIdx}>
                                {wIdx > 0 && ' '}
                                <span
                                  className="wireframe-highlight-word anim-box_highlight"
                                  style={{
                                    backgroundColor: subtitleHighlightColor,
                                    color: subtitleOutlineColor || '#000000',
                                    padding: '0.08rem 0.3rem',
                                    borderRadius: '4px',
                                    WebkitTextStroke: 'none',
                                  }}
                                >
                                  {renderedWord}
                                </span>
                              </React.Fragment>
                            );
                          }
                          return (
                            <React.Fragment key={`${activePreviewCue?.start ?? 'cue'}-${wIdx}-${item.isActive ? 'a' : 'r'}`}>
                              {wIdx > 0 && ' '}
                              <span
                                className={`wireframe-highlight-word anim-${subtitleAnimation}`}
                                style={{ color: subtitleHighlightColor }}
                              >
                                {renderedWord}
                              </span>
                            </React.Fragment>
                          );
                        })
                      ) : captionStyle === 'clean_minimal' ? (
                        <span style={{ color: subtitlePrimaryColor }}>
                          {applyLetterCase('CLEAN SUBTITLE', textCase)}
                        </span>
                      ) : subtitleAnimation === 'editorial_kinetic' ? (
                        <span className="sub-editorial-wrap">
                          <span className="sub-editorial-line">
                            <span className="sub-editorial-word role-kicker">{applyLetterCase('Kita', textCase)}</span>
                          </span>
                          <span className="sub-editorial-line">
                            <span
                              className="sub-editorial-word role-hero is-new"
                              style={{
                                color: subtitleHighlightColor,
                                textShadow: `0 2px 14px rgba(0,0,0,0.75), 0 0 18px ${subtitleHighlightColor}66`,
                              }}
                            >
                              {applyLetterCase('Difitnah', textCase)}
                            </span>
                          </span>
                          <span className="sub-editorial-line">
                            <span className="sub-editorial-word role-connector">{applyLetterCase('Sebagai', textCase)}</span>
                            <span className="sub-editorial-word role-body" style={{ color: subtitlePrimaryColor }}>
                              {applyLetterCase('Disiplin', textCase)}
                            </span>
                          </span>
                        </span>
                      ) : (
                        <>
                          <span
                            className={
                              subtitleAnimation === 'viral_big_small' ||
                              subtitleAnimation === 'hormozi_slam' ||
                              subtitleAnimation === 'kinetic_wave' ||
                              subtitleAnimation === 'punch_contrast'
                                ? 'sub-word-rest-small'
                                : undefined
                            }
                            style={{ color: subtitlePrimaryColor }}
                          >
                            {applyLetterCase(
                              captionStyle === 'beast_punch' ? 'UNREAL' :
                              captionStyle === 'cyber_violet' ? 'CYBER' :
                              captionStyle === 'fire_red' ? 'HOT' :
                              captionStyle === 'electric_cyan' ? 'ELECTRIC' :
                              captionStyle === 'golden_aura' ? 'GOLDEN' : 'VIRAL',
                              textCase
                            )}
                          </span>{' '}
                          {subtitleAnimation === 'box_highlight' ? (
                            <span
                              className="wireframe-highlight-word anim-box_highlight"
                              style={{
                                backgroundColor: subtitleHighlightColor,
                                color: subtitleOutlineColor || '#000000',
                                padding: '0.1rem 0.35rem',
                                borderRadius: '4px',
                                WebkitTextStroke: 'none',
                              }}
                            >
                              {applyLetterCase(
                                captionStyle === 'beast_punch' ? 'HACK' :
                                captionStyle === 'cyber_violet' ? 'PUNCH' :
                                captionStyle === 'fire_red' ? 'FIRE' :
                                captionStyle === 'electric_cyan' ? 'CYAN' :
                                captionStyle === 'golden_aura' ? 'MOMENT' : 'POP',
                                textCase
                              )}
                            </span>
                          ) : (
                            <span
                              className={`wireframe-highlight-word anim-${subtitleAnimation}`}
                              style={{ color: subtitleHighlightColor }}
                            >
                              {applyLetterCase(
                                captionStyle === 'beast_punch' ? 'HACK' :
                                captionStyle === 'cyber_violet' ? 'PUNCH' :
                                captionStyle === 'fire_red' ? 'FIRE' :
                                captionStyle === 'electric_cyan' ? 'CYAN' :
                                captionStyle === 'golden_aura' ? 'MOMENT' : 'POP',
                                textCase
                              )}
                            </span>
                          )}
                        </>
                      )}
                    </span>
                  </div>
                )}

                {/* Real-time Watermark Overlay (Direct Draggable X & Y) */}
                {watermarkEnabled && (
                  <div
                    className="wireframe-watermark-overlay"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      setDraggingOverlay('watermark');
                    }}
                    title="Tarik untuk geser posisi Logo/Watermark"
                    style={{
                      left: `${watermarkX}%`,
                      top: `${watermarkY}%`,
                      transform: 'translate(-50%, -50%)',
                      opacity: watermarkOpacity / 100,
                      zIndex: 25,
                      cursor: 'grab',
                      userSelect: 'none',
                    }}
                  >
                    {watermarkType === 'image' && watermarkImageUrl ? (
                      <img
                        src={watermarkImageUrl}
                        alt="Watermark"
                        draggable={false}
                        style={{
                          width: watermarkSize === 0 ? '0px' : `${Math.round((phoneWidth * watermarkSize) / 100)}px`,
                          height: 'auto',
                          objectFit: 'contain',
                          display: watermarkSize === 0 ? 'none' : 'block',
                          pointerEvents: 'none',
                        }}
                      />
                    ) : watermarkText.trim() ? (
                      <span
                        className="wm-text-badge"
                        style={{
                          fontSize: watermarkSize === 0 ? '0px' : `${Math.max(8, Math.round((watermarkSize / 100) * 56))}px`,
                          display: watermarkSize === 0 ? 'none' : 'inline-block',
                          pointerEvents: 'none',
                        }}
                      >
                        {watermarkText}
                      </span>
                    ) : null}
                  </div>
                )}

                {/* Live Hook Reorder Badge & Visual Transition Preview Overlay */}
                {hookPreviewPhase === 'opening' && (
                  <div
                    style={{
                      position: 'absolute',
                      top: 10,
                      right: 10,
                      zIndex: 29,
                      pointerEvents: 'none',
                      background: 'rgba(250, 204, 21, 0.92)',
                      color: '#111827',
                      fontSize: '0.62rem',
                      fontWeight: 800,
                      padding: '2px 8px',
                      borderRadius: '999px',
                      boxShadow: '0 2px 10px rgba(0,0,0,0.45)',
                    }}
                  >
                    ⚡ SCENE VIRAL PEMBUKA
                  </div>
                )}
                {hookPreviewPhase === 'transition' && hookTransition !== 'none' && (
                  <div
                    className={`preview-hook-tx-fx tx-${hookTransition}`}
                    style={{ position: 'absolute', inset: 0, zIndex: 30, pointerEvents: 'none' }}
                  />
                )}

                {/* Platform Safe-Zone Guide Overlay (Editor-only visual aid, never burned into export) */}
                {showSafeZone !== 'off' && (
                  <div className={`preview-safe-zone-guide safe-${showSafeZone}`} style={{ pointerEvents: 'none', zIndex: 28 }}>
                    <span className="safe-zone-badge">
                      {showSafeZone === 'tiktok' ? 'TikTok Safe Area' : showSafeZone === 'reels' ? 'Reels Safe Area' : 'Shorts Safe Area'}
                    </span>
                    <div className="safe-zone-right-hud" />
                    <div className="safe-zone-bottom-hud" />
                  </div>
                )}
              </div>
            </div>

              {/* Vertical Safe-Zone & Quick Transport Rail beside Monitor (matches 4212a5de) */}
              <div className="preview-side-rail">
                <button
                  type="button"
                  className={`preview-rail-btn primary ${isPlaying ? 'active' : ''}`}
                  onClick={togglePlayPause}
                  title={isPlaying ? t.studio.pause : t.studio.play}
                >
                  <Icon name={isPlaying ? 'pause' : 'play'} size={15} />
                </button>
                <span className="preview-rail-time">{formatDuration(previewPosition)}</span>
                <div className="preview-rail-divider" />
                {[
                  { id: 'off', label: '⛶', title: 'Sembunyikan Area Aman' },
                  { id: 'tiktok', label: '♪', title: 'Area Aman TikTok' },
                  { id: 'reels', label: '◎', title: 'Area Aman Reels IG' },
                  { id: 'shorts', label: '▶', title: 'Area Aman YT Shorts' },
                ].map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className={`preview-rail-btn ${showSafeZone === item.id ? 'active' : ''}`}
                    onClick={() => setShowSafeZone(item.id as 'off' | 'tiktok' | 'reels' | 'shorts')}
                    title={item.title}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Hidden Audio element for background music preview */}
            <audio
              ref={bgmAudioRef}
              src={bgmAudioUrl}
              onEnded={() => setIsBgmPlaying(false)}
              onLoadedMetadata={handleBgmLoadedMetadata}
              style={{ display: 'none' }}
            />

            {/* Hidden Audio element for hook sound effect preview */}
            <audio
              ref={hookSfxAudioRef}
              src={hookSfxAudioUrl}
              onEnded={() => setIsHookSfxPlaying(false)}
              style={{ display: 'none' }}
            />

            {/* External Video Player Controls (Under Center Monitor) */}
            <div className="studio-player-controls-card">
              {/* Timeline scrollbar like YouTube */}
              <div className="player-timeline-row">
                <input
                  type="range"
                  className="player-timeline-slider"
                  min={footballVersions ? 0 : clipStart}
                  max={footballVersions ? previewDuration : clipEnd}
                  step="0.1"
                  value={footballVersions ? previewPosition : Math.min(Math.max(currentTime, clipStart), clipEnd)}
                  onChange={e => handleHighlightSeek(Number(e.target.value))}
                  title={t.studio.seekTimeline}
                />
              </div>

              {/* Player actions row */}
              <div className="player-controls-bottom-row">
                <div className="player-controls-left">
                  <button
                    type="button"
                    className="player-ctrl-btn"
                    onClick={togglePlayPause}
                    title={isPlaying ? t.studio.pause : t.studio.play}
                  >
                    <Icon name={isPlaying ? 'pause' : 'play'} />
                  </button>

                  <button
                    type="button"
                    className="player-ctrl-btn"
                    onClick={handleRestart}
                    title={t.studio.restart}
                  >
                    <Icon name="refresh" />
                  </button>

                  <button
                    type="button"
                    className="player-ctrl-btn"
                    onClick={toggleMute}
                    title={isMuted ? t.studio.unmute : t.studio.mute}
                  >
                    <Icon name={isMuted ? 'muted' : 'volume'} />
                  </button>

                  <span className="player-time-badge">
                    {formatDuration(previewPosition)} / {formatDuration(previewDuration)}
                  </span>
                </div>

                <div className="player-controls-right">
                  <button
                    type="button"
                    className={`player-loop-toggle ${isLooping ? 'active' : ''}`}
                    onClick={() => setIsLooping(!isLooping)}
                    title={isLooping ? t.studio.loopEnabled : t.studio.loopDisabled}
                  >
                    {t.studio.loop}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

            {/* Bottom Full-Width Pro Multi-Track Timeline (CapCut NLE Dock) */}
            <div className="editor-timeline-dock">
              <div className="timeline-dock-header" style={{ flexWrap: 'wrap', gap: '0.4rem' }}>
                <span className="timeline-dock-title">🎞️ MULTI-TRACK TIMELINE</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', flexWrap: 'wrap', marginLeft: 'auto' }}>
                  {/* Sub-second precision step buttons */}
                  {!footballVersions && (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', marginRight: '0.25rem' }}>
                      {[
                        { label: '-1d', delta: -1.0 },
                        { label: '-0.2d', delta: -0.2 },
                        { label: '+0.2d', delta: 0.2 },
                        { label: '+1d', delta: 1.0 },
                      ].map(n => (
                        <button
                          key={n.label}
                          type="button"
                          onClick={() => handleSeekClipRelative(previewPosition + n.delta)}
                          title={`Geser ${n.delta > 0 ? '+' : ''}${n.delta} detik`}
                          style={{
                            fontSize: '0.62rem',
                            padding: '0.12rem 0.32rem',
                            borderRadius: '4px',
                            background: 'rgba(255,255,255,0.08)',
                            color: '#cbd5e1',
                            border: '1px solid rgba(255,255,255,0.12)',
                            cursor: 'pointer',
                            fontWeight: 700,
                          }}
                        >
                          {n.label}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Timeline horizontal zoom presets */}
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', background: 'rgba(15,23,42,0.75)', padding: '2px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.1)' }}>
                    <span style={{ fontSize: '0.62rem', color: '#94a3b8', padding: '0 3px' }}>🔍</span>
                    {[1, 2, 4, 8].map(z => (
                      <button
                        key={z}
                        type="button"
                        onClick={() => handleSetTimelineZoom(z)}
                        style={{
                          fontSize: '0.63rem',
                          padding: '0.1rem 0.35rem',
                          borderRadius: '4px',
                          background: timelineZoom === z ? '#38bdf8' : 'transparent',
                          color: timelineZoom === z ? '#0f172a' : '#cbd5e1',
                          border: 'none',
                          fontWeight: 800,
                          cursor: 'pointer',
                        }}
                      >
                        {z}x
                      </button>
                    ))}
                  </div>

                  <span className="timeline-dock-timecode" style={{ fontSize: '0.72rem' }}>
                    {previewPosition.toFixed(1)}d / {previewDuration.toFixed(1)}d
                  </span>
                </div>
              </div>

              {/* Shared Horizontally Scrollable Ruler + Tracks (V1 / T1 / A1) */}
              <div style={{ display: 'flex', gap: '6px', alignItems: 'stretch' }}>
                {/* Pinned Left Track Labels */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', width: '28px', flexShrink: 0 }}>
                  <span style={{ height: '18px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.6rem', color: '#64748b', fontWeight: 700 }}>
                    DETIK
                  </span>
                  <span className="timeline-track-badge track-v1" style={{ height: '26px', boxSizing: 'border-box' }}>V1</span>
                  {captionStyle !== 'none' && (
                    <span className="timeline-track-badge track-t1" style={{ height: '20px', boxSizing: 'border-box' }}>T1</span>
                  )}
                  <span className="timeline-track-badge track-a1" style={{ height: '20px', boxSizing: 'border-box' }}>A1</span>
                </div>

                {/* Scrollable Inner Canvas */}
                <div ref={timelineScrollRef} className="timeline-scroll-area">
                  <div
                    ref={timelineTrackCanvasRef}
                    style={{
                      width: `${timelineZoom * 100}%`,
                      minWidth: '100%',
                      position: 'relative',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '5px',
                      userSelect: 'none',
                    }}
                  >
                    {/* Interactive Seconds Ruler */}
                    {(() => {
                      const stepSec =
                        timelineZoom >= 8 || previewDuration <= 12
                          ? 1
                          : timelineZoom >= 4 || previewDuration <= 25
                          ? 2
                          : timelineZoom >= 2 || previewDuration <= 50
                          ? 5
                          : 10;
                      const ticks: number[] = [];
                      for (let t = 0; t <= previewDuration; t += stepSec) {
                        ticks.push(Number(t.toFixed(1)));
                      }
                      return (
                        <div
                          onPointerDown={(e) => {
                            if (footballVersions || previewDuration <= 0) return;
                            e.preventDefault();
                            const rect = e.currentTarget.getBoundingClientRect();
                            const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                            handleSeekClipRelative(pct * previewDuration);
                            setIsScrubbingTimeline(true);
                          }}
                          title="Klik atau seret pada penggaris detik untuk presisi frame"
                          style={{
                            height: '18px',
                            position: 'relative',
                            borderBottom: '1px solid rgba(148, 163, 184, 0.3)',
                            cursor: 'ew-resize',
                            background: 'rgba(15, 23, 42, 0.45)',
                            borderRadius: '4px 4px 0 0',
                          }}
                        >
                          {ticks.map((tick) => {
                            const leftPct = previewDuration > 0 ? (tick / previewDuration) * 100 : 0;
                            return (
                              <div
                                key={tick}
                                style={{
                                  position: 'absolute',
                                  left: `${leftPct}%`,
                                  bottom: 0,
                                  height: '10px',
                                  borderLeft: '1px solid rgba(148, 163, 184, 0.5)',
                                  paddingLeft: '3px',
                                  fontSize: '0.58rem',
                                  color: '#94a3b8',
                                  fontFamily: 'monospace',
                                  lineHeight: '10px',
                                  pointerEvents: 'none',
                                  transform: leftPct > 94 ? 'translateX(-100%)' : undefined,
                                }}
                              >
                                {tick}d
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}

                    {/* Track V1: Interactive Multi-Cut Camera Track */}
                    <div
                      className="timeline-track-strip"
                      style={{ cursor: 'ew-resize', position: 'relative', height: '26px', flex: 'none', width: '100%' }}
                      title="Klik atau seret pada track V1 untuk pindah detik & lihat posisi cut"
                      onPointerDown={(e) => {
                        if (footballVersions || previewDuration <= 0) return;
                        e.preventDefault();
                        const rect = e.currentTarget.getBoundingClientRect();
                        const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                        handleSeekClipRelative(pct * previewDuration);
                        setIsScrubbingTimeline(true);
                      }}
                    >
                      {activeClipKeyframes.length > 0 && streamerPreset === 'none' && previewDuration > 0 ? (
                        activeClipKeyframes.map((kf, idx) => {
                          const nextTime = idx + 1 < activeClipKeyframes.length ? activeClipKeyframes[idx + 1].time : previewDuration;
                          const leftPct = Math.max(0, Math.min(100, (kf.time / previewDuration) * 100));
                          const widthPct = Math.max(1.5, Math.min(100 - leftPct, ((nextTime - kf.time) / previewDuration) * 100));
                          const segColors = ['#0284c7', '#7c3aed', '#d97706', '#059669', '#dc2626'];
                          const segCol = segColors[idx % segColors.length];
                          const posLabel = kf.pan_x <= 15 ? 'Tepi Kiri' : kf.pan_x <= 38 ? 'Kiri' : kf.pan_x <= 62 ? 'Tengah' : kf.pan_x <= 85 ? 'Kanan' : 'Tepi Kanan';
                          const effectiveWidthPct = widthPct * timelineZoom;
                          const shortText = effectiveWidthPct < 14 ? `${kf.pan_x}%` : `✂️ ${posLabel} (${kf.pan_x}%)`;
                          return (
                            <div
                              key={`${kf.time}-${idx}`}
                              title={`${kf.time.toFixed(1)}d – ${nextTime.toFixed(1)}d · ${posLabel} (${kf.pan_x}%)`}
                              style={{
                                position: 'absolute',
                                left: `${leftPct}%`,
                                width: `${widthPct}%`,
                                top: 0,
                                bottom: 0,
                                background: segCol,
                                borderLeft: idx > 0 ? '2px solid #facc15' : 'none',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: '0.62rem',
                                fontWeight: 700,
                                color: '#fff',
                                overflow: 'hidden',
                                whiteSpace: 'nowrap',
                                padding: '0 3px',
                                boxSizing: 'border-box',
                              }}
                            >
                              {shortText}
                            </div>
                          );
                        })
                      ) : (
                        <div
                          className="timeline-track-block block-video"
                          style={{ width: '100%' }}
                        >
                          <span>🎬 {streamerPreset === 'split_top_cam' ? 'Split Top Cam + Gameplay' : 'Video Clip'}</span>
                          <span className="track-duration-tag">{Math.round(previewDuration)}s</span>
                        </div>
                      )}
                    </div>

                    {/* Track T1: Subtitle / Captions */}
                    {captionStyle !== 'none' && (
                      <div className="timeline-track-strip" style={{ height: '20px', flex: 'none', width: '100%' }}>
                        <div className="timeline-track-block block-text" style={{ width: '100%' }}>
                          <span>💬 {captionStyle.toUpperCase().replace('_', ' ')} ({captionFont})</span>
                        </div>
                      </div>
                    )}

                    {/* Track A1: Audio / BGM */}
                    <div className="timeline-track-strip" style={{ height: '20px', flex: 'none', width: '100%' }}>
                      <div className="timeline-track-block block-audio" style={{ width: '100%' }}>
                        <span>🎵 Voice (+{originalAudioVolume}dB){bgmFileName ? ` · BGM: ${bgmFileName}` : ''}</span>
                      </div>
                    </div>

                    {/* Full-height unified playhead needle across Ruler + V1 + T1 + A1 */}
                    <div
                      className="timeline-playhead-needle"
                      style={{
                        left: `${previewDuration > 0 ? Math.min(100, Math.max(0, (previewPosition / previewDuration) * 100)) : 0}%`,
                        zIndex: 8,
                        pointerEvents: 'none',
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Camera Cut / Keyframe Toolbar right inside Multi-Track Timeline */}
              {!footballVersions && streamerPreset === 'none' && aspectRatio !== '16:9' && aspectRatio !== '16:9_landscape' && (
                <div
                  style={{
                    background: 'rgba(15, 23, 42, 0.7)',
                    border: '1px solid rgba(250, 204, 21, 0.25)',
                    borderRadius: '8px',
                    padding: '0.55rem 0.65rem',
                    marginBottom: '0.45rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.45rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.35rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '0.73rem', fontWeight: 700, color: '#fef08a' }}>
                        ✂️ Potong Fokus Kamera ({activeClipKeyframes.length} Cut · Playhead {previewPosition.toFixed(1)}d)
                      </span>
                      <button
                        type="button"
                        onClick={handleAutoDetectCameraCuts}
                        disabled={isAutoDetectingCamera}
                        title="Deteksi perpindahan pembicara & mulut aktif otomatis sepanjang klip"
                        style={{
                          background: isAutoDetectingCamera ? 'rgba(59, 130, 246, 0.25)' : 'linear-gradient(135deg, rgba(59, 130, 246, 0.24), rgba(16, 185, 129, 0.22))',
                          border: '1px solid rgba(96, 165, 250, 0.55)',
                          color: '#bfdbfe',
                          fontSize: '0.67rem',
                          fontWeight: 700,
                          borderRadius: '6px',
                          padding: '0.18rem 0.52rem',
                          cursor: isAutoDetectingCamera ? 'wait' : 'pointer',
                        }}
                      >
                        {isAutoDetectingCamera ? '⏳ Memindai Pembicara...' : '🤖 Auto Deteksi Pembicara'}
                      </button>
                      {autoCameraStatus && (
                        <span style={{ fontSize: '0.66rem', color: '#93c5fd', fontWeight: 600 }}>
                          {autoCameraStatus}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      {closeCutClusterCount > 0 && (
                        <button
                          type="button"
                          onClick={handleCleanCloseCameraCuts}
                          title="Gabungkan potongan ganda yang jaraknya di bawah 0.5 detik"
                          style={{
                            background: 'rgba(56, 189, 248, 0.14)',
                            border: '1px solid rgba(56, 189, 248, 0.4)',
                            color: '#7dd3fc',
                            fontSize: '0.66rem',
                            fontWeight: 700,
                            borderRadius: '5px',
                            padding: '0.14rem 0.45rem',
                            cursor: 'pointer',
                          }}
                        >
                          🧹 Rapikan {closeCutClusterCount} Cut Mepet (&lt;0.5d)
                        </button>
                      )}
                      {activeClipKeyframes.length > 0 && (
                        <button
                          type="button"
                          onClick={handleClearCameraCuts}
                          style={{
                            background: 'none',
                            border: 'none',
                            color: '#f87171',
                            fontSize: '0.68rem',
                            cursor: 'pointer',
                            textDecoration: 'underline',
                            padding: 0,
                          }}
                        >
                          Reset Semua Cut
                        </button>
                      )}
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                    {[
                      { label: '⏮️ 0%', pan: 0 },
                      { label: '◀️ Kiri 25%', pan: 25 },
                      { label: '⏺ Tengah 50%', pan: 50 },
                      { label: '▶ Kanan 75%', pan: 75 },
                      { label: '⏭️ 100%', pan: 100 },
                    ].map(btn => (
                      <button
                        key={btn.pan}
                        type="button"
                        onClick={() => {
                          setFacecamPosition('manual');
                          setManualFramingPercent(btn.pan);
                          handleAddOrUpdateCameraCut(previewPosition, btn.pan);
                        }}
                        style={{
                          fontSize: '0.67rem',
                          padding: '0.2rem 0.45rem',
                          borderRadius: '6px',
                          background: Math.round(previewCropPercent) === btn.pan ? '#facc15' : 'rgba(255,255,255,0.08)',
                          color: Math.round(previewCropPercent) === btn.pan ? '#111827' : '#e2e8f0',
                          border: '1px solid rgba(255,255,255,0.14)',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        {btn.label}
                      </button>
                    ))}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <input
                      type="range"
                      min="0"
                      max="100"
                      step="1"
                      value={Math.round(previewCropPercent)}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setFacecamPosition('manual');
                        setManualFramingPercent(val);
                        if (activeClipKeyframes.length > 0) {
                          handleAddOrUpdateCameraCut(previewPosition, val);
                        }
                      }}
                      className="position-slider"
                      style={{ flex: 1 }}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setFacecamPosition('manual');
                        handleAddOrUpdateCameraCut(previewPosition, Math.round(previewCropPercent));
                      }}
                      style={{
                        fontSize: '0.7rem',
                        padding: '0.28rem 0.6rem',
                        borderRadius: '6px',
                        background: 'linear-gradient(90deg, #eab308, #f59e0b)',
                        color: '#111827',
                        border: 'none',
                        fontWeight: 800,
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      ✂️ Potong &amp; Pindah di {previewPosition.toFixed(1)}d ({Math.round(previewCropPercent)}%)
                    </button>
                  </div>

                  {activeClipKeyframes.length > 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem', alignItems: 'center' }}>
                      {activeClipKeyframes.map((kf, idx) => (
                        <span
                          key={`${kf.time}-${idx}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.28rem',
                            fontSize: '0.67rem',
                            padding: '0.16rem 0.42rem',
                            borderRadius: '5px',
                            background: Math.abs(previewPosition - kf.time) <= 0.6 ? 'rgba(56, 189, 248, 0.25)' : 'rgba(255,255,255,0.08)',
                            border: Math.abs(previewPosition - kf.time) <= 0.6 ? '1px solid #38bdf8' : '1px solid rgba(255,255,255,0.14)',
                            color: '#f8fafc',
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setFacecamPosition('manual');
                              setManualFramingPercent(kf.pan_x);
                              handleSeekClipRelative(kf.time);
                            }}
                            style={{ background: 'none', border: 'none', color: 'inherit', padding: 0, cursor: 'pointer', fontWeight: 700, fontSize: '0.67rem' }}
                          >
                            {kf.time.toFixed(1)}d → {kf.pan_x}%
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteCameraCut(kf.time)}
                            title="Hapus cut ini"
                            style={{ background: 'none', border: 'none', color: '#f87171', padding: 0, cursor: 'pointer', fontWeight: 800, fontSize: '0.72rem', lineHeight: 1 }}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div style={{ fontSize: '0.67rem', color: '#94a3b8', lineHeight: 1.35 }}>
                      Cara pakai: Geser video ke detik pembicara baru bicara → pilih Kiri/Tengah/Kanan atau slider → klik tombol kuning <strong>Potong &amp; Pindah</strong> (atau langsung klik tombol preset di atas!).
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right Column: Detail Inspector (Subtitle Editor + Caption & Hashtag + Specs) */}
            <div className="studio-inspector-pane">
            {/* Interactive Pre-Render Subtitle Preview & Line-by-Line Editor */}
            {captionStyle !== 'none' && !footballVersions && currentPreviewClip && (
              <div
                ref={subtitleEditorCardRef}
                className="studio-render-history-card"
                style={{ marginTop: '0.75rem', border: '1px solid rgba(56, 189, 248, 0.25)' }}
              >
                <div className="history-card-header" style={{ flexWrap: 'wrap', gap: '0.45rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <span className="history-card-title">
                      📝 {language === 'id' ? 'Subtitle Klip (Preview & Edit Sebelum Render)' : 'Clip Subtitles (Preview & Edit Before Render)'}
                    </span>
                    <span
                      className="history-badge-pill"
                      style={{
                        fontSize: '0.68rem',
                        background: activeSubtitleEntry?.loading
                          ? 'rgba(56, 189, 248, 0.16)'
                          : activeSubtitleEntry?.source === 'edited'
                            ? 'rgba(16, 185, 129, 0.18)'
                            : activeSubtitleEntry?.source === 'whisper'
                              ? 'rgba(56, 189, 248, 0.18)'
                              : 'rgba(245, 158, 11, 0.16)',
                        color: activeSubtitleEntry?.source === 'edited'
                          ? '#34d399'
                          : activeSubtitleEntry?.source === 'whisper' || activeSubtitleEntry?.loading
                            ? '#38bdf8'
                            : '#fbbf24',
                      }}
                    >
                      {activeSubtitleEntry?.loading
                        ? (language === 'id' ? '⏳ Whisper AI memindai audio...' : '⏳ Whisper AI scanning audio...')
                        : activeSubtitleEntry?.source === 'edited'
                          ? (language === 'id' ? `✏️ Diedit (${activeSubtitleCues.length} baris)` : `✏️ Edited (${activeSubtitleCues.length} cues)`)
                          : activeSubtitleEntry?.source === 'whisper'
                            ? (language === 'id' ? `✨ Whisper AI (${activeSubtitleCues.length} baris)` : `✨ Whisper AI (${activeSubtitleCues.length} cues)`)
                            : (language === 'id' ? `Draft YouTube (${activeSubtitleCues.length} baris)` : `YouTube Draft (${activeSubtitleCues.length} cues)`)}
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                    <select
                      className="studio-select"
                      value={subtitleTranslateTo}
                      disabled={isTranslatingSubs}
                      onChange={(e) => void handleTranslateActiveSubtitle(e.target.value)}
                      style={{ fontSize: '0.69rem', padding: '0.18rem 0.42rem', maxWidth: '145px' }}
                      title="Terjemahkan baris subtitle ke bahasa lain"
                    >
                      <option value="none">🌐 Asli</option>
                      <option value="id">🇮🇩 Indonesia</option>
                      <option value="en">🇺🇸 English</option>
                      <option value="ms">🇲🇾 Melayu</option>
                      <option value="ja">🇯🇵 Jepang</option>
                      <option value="ko">🇰🇷 Korea</option>
                      <option value="ar">🇸🇦 Arab</option>
                      <option value="zh-cn">🇨🇳 Mandarin</option>
                      <option value="es">🇪🇸 Spanyol</option>
                    </select>
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={Boolean(activeSubtitleEntry?.loading)}
                      onClick={() => handleLoadWhisperSubtitles(currentPreviewClip, true)}
                      style={{ fontSize: '0.7rem', padding: '0.2rem 0.5rem' }}
                      title={language === 'id' ? 'Dengar audio asli lagi dengan Whisper AI dan muat ulang kata' : 'Re-transcribe clip audio with Whisper AI'}
                    >
                      {activeSubtitleEntry?.loading
                        ? '⏳...'
                        : (language === 'id' ? '🎙️ Scan Audio AI' : '🎙️ Scan Audio AI')}
                    </button>
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={handleAddCue}
                      style={{ fontSize: '0.7rem', padding: '0.2rem 0.5rem' }}
                      title={language === 'id' ? 'Tambah baris subtitle baru' : 'Add a new subtitle cue'}
                    >
                      + {language === 'id' ? 'Baris' : 'Line'}
                    </button>
                  </div>
                </div>

                {activeSubtitleEntry?.error && (
                  <div style={{ fontSize: '0.74rem', color: '#fbbf24', padding: '0.35rem 0.5rem', background: 'rgba(245, 158, 11, 0.1)', borderRadius: '6px', marginBottom: '0.45rem' }}>
                    ⚠️ {activeSubtitleEntry.error}
                  </div>
                )}

                <div
                  style={{
                    maxHeight: '220px',
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.35rem',
                    paddingRight: '0.2rem',
                  }}
                >
                  {activeSubtitleCues.length === 0 ? (
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', padding: '0.75rem 0.5rem', textAlign: 'center' }}>
                      {activeSubtitleEntry?.loading
                        ? (language === 'id'
                          ? '⏳ Sedang mendengarkan audio klip dengan Whisper AI agar kata sesuai 100%...'
                          : '⏳ Listening to clip audio with Whisper AI for accurate subtitles...')
                        : (language === 'id'
                          ? 'Belum ada subtitle termuat. Klik "🎙️ Scan Audio AI" di atas untuk mengambil kata asli dari suara video.'
                          : 'No subtitles loaded yet. Click "🎙️ Scan Audio AI" above to transcribe spoken audio.')}
                    </div>
                  ) : (
                    activeSubtitleCues.map((cue, idx) => {
                      const isCurrentCue = previewPosition >= cue.start && previewPosition <= cue.end;
                      return (
                        <div
                          key={`${idx}-${cue.start}`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.4rem',
                            padding: '0.25rem 0.35rem',
                            borderRadius: '6px',
                            background: isCurrentCue ? 'rgba(56, 189, 248, 0.14)' : 'rgba(255, 255, 255, 0.03)',
                            border: isCurrentCue ? '1px solid rgba(56, 189, 248, 0.45)' : '1px solid rgba(255, 255, 255, 0.06)',
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => handleSeek(clipStart + cue.start + 0.02)}
                            title={language === 'id' ? 'Lompat ke detik ini untuk cek suara' : 'Jump video to this timestamp'}
                            style={{
                              flexShrink: 0,
                              fontSize: '0.68rem',
                              fontFamily: 'monospace',
                              padding: '0.22rem 0.42rem',
                              borderRadius: '5px',
                              border: '1px solid rgba(56, 189, 248, 0.3)',
                              background: 'rgba(15, 23, 42, 0.85)',
                              color: '#38bdf8',
                              cursor: 'pointer',
                            }}
                          >
                            ▶ {cue.start.toFixed(1)}s
                          </button>
                          <input
                            type="text"
                            value={cue.text}
                            onFocus={() => handleSeek(clipStart + cue.start + 0.02)}
                            onChange={e => handleUpdateCueText(idx, e.target.value)}
                            className="studio-text-input"
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontSize: '0.8rem',
                              padding: '0.28rem 0.48rem',
                              borderRadius: '5px',
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => handleDeleteCue(idx)}
                            title={language === 'id' ? 'Hapus baris ini' : 'Delete this cue'}
                            style={{
                              flexShrink: 0,
                              fontSize: '0.72rem',
                              padding: '0.2rem 0.4rem',
                              borderRadius: '5px',
                              border: '1px solid rgba(248, 113, 113, 0.25)',
                              background: 'transparent',
                              color: '#f87171',
                              cursor: 'pointer',
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>

                <div style={{ fontSize: '0.71rem', color: 'var(--text-muted)', marginTop: '0.45rem', lineHeight: 1.35 }}>
                  💡 {language === 'id'
                    ? 'Klik waktu ▶ untuk melompat ke bagian video & dengarkan suaranya, lalu ketik langsung untuk memperbaiki kata yang salah sebelum dirender.'
                    : 'Click ▶ timestamp to jump & listen, then edit any word inline before rendering.'}
                </div>
              </div>
            )}

            {/* Quick Caption & Hashtag Card Always Accessible Below Preview */}
            {!footballVersions && currentPreviewClip && (() => {
              const activeCap = customClipCaptions[currentClipKey] ?? currentPreviewClip.caption_suggestion ?? '';
              const activeTags = (customClipHashtags[currentClipKey] ?? currentPreviewClip.hashtag_suggestion ?? '').toLowerCase();
              const fullSocial = activeTags && !activeCap.toLowerCase().includes(activeTags)
                ? `${activeCap}\n\n${activeTags}`
                : activeCap;
              return (
                <div className="studio-render-history-card" style={{ borderColor: 'rgba(56, 189, 248, 0.25)' }}>
                  <div className="history-card-header">
                    <span className="history-card-title">📋 Caption &amp; Hashtag Klip #{previewClipIndex + 1}</span>
                    <button
                      type="button"
                      className="pill-btn active"
                      onClick={() => handleCopyStudioText(fullSocial, 'Caption & Hashtag')}
                      style={{ fontSize: '0.69rem', padding: '0.18rem 0.55rem' }}
                    >
                      {studioCopyToast || '🚀 Salin Semua'}
                    </button>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#e2e8f0', lineHeight: 1.4, marginBottom: '0.35rem' }}>
                    {activeCap || 'Belum ada caption untuk klip ini.'}
                  </div>
                  {activeTags && (
                    <div style={{ fontSize: '0.72rem', color: '#7dd3fc', fontWeight: 600, wordBreak: 'break-word' }}>
                      {activeTags}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Studio Render History & Specs Card (under player controls so it won't be empty) */}
            <div className="studio-render-history-card">
              <div className="history-card-header">
                <span className="history-card-title">{t.studio.renderSpecsTitle}</span>
                <span className="history-badge-pill">
                  {aspectRatio === '16:9' ? '1920×1080' : aspectRatio === '1:1' ? '1080×1080' : aspectRatio === '4:3' ? '1440×1080' : '1080×1920'}
                </span>
              </div>

              <div className="history-info-grid">
                <div className="history-info-item">
                  <span className="info-key">{t.studio.specResolution}</span>
                  <span className="info-val">
                    {aspectRatio === '16:9' ? '1920×1080 (16:9 Landscape)' : aspectRatio === '1:1' ? '1080×1080 (1:1 Square)' : aspectRatio === '4:3' ? '1440×1080 (4:3 Classic)' : '1080×1920 (9:16 Portrait)'}
                  </span>
                </div>
                <div className="history-info-item history-hardware-item">
                  <span className="info-key">{t.studio.specHardware}</span>
                  <div className="history-hw-select-wrapper">
                    <select
                      className="history-hw-select"
                      value={hardwareAccel}
                      onChange={(e) => setHardwareAccel(e.target.value as HardwareAccelOption)}
                      title={t.studio.hwChangeHint}
                    >
                      <option value="browser_wasm">
                         Browser Engine (Client-Side WASM · 0% Server CPU)
                      </option>
                      <option value="auto">
                        Auto ({hardwareInfo?.recommended ? hardwareInfo.recommended.toUpperCase() : 'NVENC'})
                      </option>
                      <option value="nvenc">
                        NVENC {hardwareInfo?.support?.nvenc ? '(Ready)' : ''}
                      </option>
                      <option value="amf">
                        AMD AMF {hardwareInfo?.support?.amf ? '(Ready)' : ''}
                      </option>
                      <option value="qsv">
                        Intel QSV {hardwareInfo?.support?.qsv ? '(Ready)' : ''}
                      </option>
                      <option value="cpu">
                        CPU (libx264)
                      </option>
                    </select>
                  </div>
                </div>
                <div className="history-info-item">
                  <span className="info-key">{t.studio.specAspect}</span>
                  <span className="info-val">{aspectRatio} ({backgroundStyle})</span>
                </div>
                <div className="history-info-item">
                  <span className="info-key">{t.studio.specCaption}</span>
                  <span className="info-val">{captionStyle} · {captionFont} ({fontSizePx}px)</span>
                </div>
                {titlePosition !== 'none' && (
                  <div className="history-info-item">
                    <span className="info-key">Title Font:</span>
                    <span className="info-val">{titleFont} ({titleFontSizePx}px)</span>
                  </div>
                )}
                <div className="history-info-item">
                  <span className="info-key">{t.studio.specQueue}</span>
                  <span className="info-val">{t.studio.specQueueVal(selectedClips.length, allClips.length)}</span>
                </div>
                <div className="history-info-item">
                  <span className="info-key">{t.studio.specStatus}</span>
                  <span className="info-val">
                    {batchProgress?.overall_status === 'completed'
                      ? t.studio.statusCompleted(batchProgress.clips.filter(c => c.status === 'completed').length)
                      : isRendering
                      ? t.studio.statusRendering
                      : t.studio.statusReady}
                  </span>
                </div>
              </div>

              {/* Mini session output files list */}
              {batchProgress && batchProgress.clips.some(c => c.status === 'completed') && (
                <div className="history-recent-list">
                  <span className="recent-list-title">{t.studio.recentFilesTitle}</span>
                  <div className="recent-items-scroll">
                    {batchProgress.clips.filter(c => c.status === 'completed').map((c, i) => {
                      let rawBaseTitle = (c.base_title || '').trim();
                      if (!rawBaseTitle) {
                        let t = (c.title || `clip_${i + 1}`).trim();
                        if (titlePrefix && t.startsWith(titlePrefix)) {
                          t = t.slice(titlePrefix.length);
                        }
                        if (titleSuffix && t.endsWith(titleSuffix)) {
                          t = t.slice(0, t.length - titleSuffix.length);
                        }
                        rawBaseTitle = t.trim() || `clip_${i + 1}`;
                      }
                      rawBaseTitle = rawBaseTitle.replace(/[\\/*?:"<>|]/g, '').trim() || `clip_${i + 1}`;
                      const fnPfx = (fileNamePrefix || '').replace(/[\\/*?:"<>|]/g, '');
                      const fnSfx = (fileNameSuffix || '').replace(/[\\/*?:"<>|]/g, '');
                      const cleanTitle = `${fnPfx}${rawBaseTitle}${fnSfx}`.trim() || rawBaseTitle;
                      let dupCount = 0;
                      const completedClips = batchProgress.clips.filter(x => x.status === 'completed');
                      for (let k = 0; k < i; k++) {
                        let priorBase = (completedClips[k].base_title || '').trim();
                        if (!priorBase) {
                          let pt = (completedClips[k].title || `clip_${k + 1}`).trim();
                          if (titlePrefix && pt.startsWith(titlePrefix)) {
                            pt = pt.slice(titlePrefix.length);
                          }
                          if (titleSuffix && pt.endsWith(titleSuffix)) {
                            pt = pt.slice(0, pt.length - titleSuffix.length);
                          }
                          priorBase = pt.trim() || `clip_${k + 1}`;
                        }
                        priorBase = priorBase.replace(/[\\/*?:"<>|]/g, '').trim() || `clip_${k + 1}`;
                        const priorTitle = `${fnPfx}${priorBase}${fnSfx}`.trim() || priorBase;
                        if (priorTitle.toLowerCase() === cleanTitle.toLowerCase()) {
                          dupCount++;
                        }
                      }
                      const finalClipName = dupCount > 0 ? `${cleanTitle} (${dupCount})` : cleanTitle;
                      const dlUrlWithTitle = c.download_url
                        ? `${c.download_url}${c.download_url.includes('?') ? '&' : '?'}title=${encodeURIComponent(finalClipName)}`
                        : '';

                      return (
                        <div key={i} className="recent-file-row">
                          <span className="file-idx">#{i + 1}</span>
                          <span className="file-name" title={c.title}>{c.title}</span>
                          {c.download_url && (
                            <a
                              href={dlUrlWithTitle}
                              download={`${finalClipName}.mp4`}
                              className="quick-dl-btn"
                              title={`Download ${finalClipName}.mp4`}
                            >
                               MP4
                            </a>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Batch Render Queue Card - Fancy glowing when generating */}
            {batchProgress && (
              <div className={`studio-batch-queue-card ${batchProgress.overall_status === 'running' ? 'is-processing' : ''}`}>
                <div className="batch-progress-header">
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <h4 className="batch-queue-title">{t.studio.batchQueueTitle}</h4>
                      {batchProgress.overall_status === 'running' && (
                        <span className="queue-generating-pill">
                          <span className="queue-pulse-dot"></span>  GENERATING VIDEO...
                        </span>
                      )}
                    </div>
                    <p className="batch-subtitle">
                      {batchProgress.overall_status === 'completed'
                        ? (batchProgress.clips.some(c => c.status === 'error')
                            ? t.studio.someClipsFailed(batchProgress.clips.filter(c => c.status === 'error').length, batchProgress.total_clips)
                            : t.studio.allClipsRendered(batchProgress.total_clips))
                        : batchProgress.overall_status === 'error'
                        ? (batchProgress.error_message || t.studio.allClipsFailed)
                        : t.studio.processingClip((batchProgress.current_clip_index || 0) + 1, batchProgress.total_clips)}
                    </p>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                    {batchProgress.clips.some(c => c.status === 'error') && batchProgress.overall_status !== 'running' && onRetryClip && (
                      <button
                        type="button"
                        onClick={() => onRetryClip()}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                          background: "var(--bg-surface-hover)",
                          border: '1px solid rgba(245, 158, 11, 0.7)',
                          color: "var(--text-primary)",
                          fontWeight: 700,
                          fontSize: '0.72rem',
                          padding: '0.3rem 0.65rem',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          boxShadow: "none",
                          transition: 'all 0.2s ease',
                        }}
                        title="Retry all failed clips in this batch"
                      >
                        {t.studio.retryAllFailedBtn
                          ? t.studio.retryAllFailedBtn(batchProgress.clips.filter(c => c.status === 'error').length)
                          : ` Retry Failed (${batchProgress.clips.filter(c => c.status === 'error').length})`}
                      </button>
                    )}

                    {(batchProgress.overall_status === 'completed' || batchProgress.clips.some(c => c.status === 'completed')) && (
                      <a
                        href={batchProgress.zip_url || `/api/download-batch-zip/${batchProgress.batch_id}`}
                        download={`cliploop_${batchProgress.batch_id}.zip`}
                        className="glowing-btn batch-zip-download-btn"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                          background: "var(--bg-surface-hover)",
                          border: '1px solid rgba(16, 185, 129, 0.6)',
                          color: "var(--text-primary)",
                          fontWeight: 700,
                          fontSize: '0.72rem',
                          padding: '0.3rem 0.65rem',
                          borderRadius: '6px',
                          textDecoration: 'none',
                          boxShadow: "none",
                          cursor: 'pointer',
                        }}
                      >
                        <Icon name="download" size={16} />
                        <span>{language === 'id' ? 'Unduh ZIP' : 'Download ZIP'}</span>
                      </a>
                    )}

                    {(batchProgress.overall_status === 'completed' || batchProgress.overall_status === 'error') && onDismissProgress && (
                      <button
                        type="button"
                        className="studio-close-btn"
                        onClick={onDismissProgress}
                        style={{ background: 'transparent', border: 'none', color: "var(--text-primary)", cursor: 'pointer', fontSize: '1rem', padding: '0.1rem 0.3rem' }}
                        title={t.studio.dismissQueue}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>

                {/* Overall Batch Error Notice if all clips failed */}
                {batchProgress.overall_status === 'error' && (
                  <div style={{
                    margin: '0.5rem 0 0.2rem',
                    padding: '0.55rem 0.75rem',
                    background: "rgba(56, 189, 248, 0.12)",
                    border: "1px solid rgba(56, 189, 248, 0.18)",
                    borderRadius: '7px',
                    color: "#c53b3b",
                    fontSize: '0.74rem',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.45rem',
                    fontWeight: 600
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                      <span><Icon name="warning" /></span>
                      <span>{batchProgress.error_message || t.studio.allClipsFailed}</span>
                    </div>
                    {onRetryClip && (
                      <button
                        type="button"
                        onClick={() => onRetryClip()}
                        style={{
                          background: "var(--bg-surface-hover)",
                          border: '1px solid rgba(245, 158, 11, 0.6)',
                          color: "var(--text-primary)",
                          fontWeight: 700,
                          fontSize: '0.7rem',
                          padding: '3px 9px',
                          borderRadius: '5px',
                          cursor: 'pointer',
                          boxShadow: "none",
                          flexShrink: 0
                        }}
                      >
                        {t.studio.retryClipBtn || ' Retry'}
                      </button>
                    )}
                  </div>
                )}

                {/* Overall Progress Bar */}
                <div className="batch-overall-bar-wrap">
                  <div className="batch-overall-bar" style={{ height: '5px', background: "rgba(255, 255, 255, 0.06)", borderRadius: '3px', overflow: 'hidden' }}>
                    <div
                      className="batch-overall-fill"
                      style={{
                        height: '100%',
                        background: batchProgress.overall_status === 'error'
                          ? "#c53b3b"
                          : "var(--bg-surface-hover)",
                        width: `${Math.round((batchProgress.clips.filter(c => c.status === 'completed').length / (batchProgress.total_clips || 1)) * 100)}%`,
                        transition: 'width 0.3s ease'
                      }}
                    ></div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                    <span>{t.batchProgress.completedMeta(batchProgress.clips.filter(c => c.status === 'completed').length, batchProgress.total_clips)}</span>
                    <span>{Math.round((batchProgress.clips.filter(c => c.status === 'completed').length / (batchProgress.total_clips || 1)) * 100)}%</span>
                  </div>
                </div>

                {/* Render Items List */}
                <div className="batch-render-items-list" style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', marginTop: '0.6rem' }}>
                  {batchProgress.clips.map((clip, idx) => {
                    let rawBaseTitle = (clip.base_title || '').trim();
                    if (!rawBaseTitle) {
                      let t = (clip.title || `clip_${idx + 1}`).trim();
                      if (titlePrefix && t.startsWith(titlePrefix)) {
                        t = t.slice(titlePrefix.length);
                      }
                      if (titleSuffix && t.endsWith(titleSuffix)) {
                        t = t.slice(0, t.length - titleSuffix.length);
                      }
                      rawBaseTitle = t.trim() || `clip_${idx + 1}`;
                    }
                    rawBaseTitle = rawBaseTitle.replace(/[\\/*?:"<>|]/g, '').trim() || `clip_${idx + 1}`;
                    const fnPfx = (fileNamePrefix || '').replace(/[\\/*?:"<>|]/g, '');
                    const fnSfx = (fileNameSuffix || '').replace(/[\\/*?:"<>|]/g, '');
                    const cleanTitle = `${fnPfx}${rawBaseTitle}${fnSfx}`.trim() || rawBaseTitle;
                    let dupCount = 0;
                    for (let i = 0; i < idx; i++) {
                      let priorBase = (batchProgress.clips[i].base_title || '').trim();
                      if (!priorBase) {
                        let pt = (batchProgress.clips[i].title || `clip_${i + 1}`).trim();
                        if (titlePrefix && pt.startsWith(titlePrefix)) {
                          pt = pt.slice(titlePrefix.length);
                        }
                        if (titleSuffix && pt.endsWith(titleSuffix)) {
                          pt = pt.slice(0, pt.length - titleSuffix.length);
                        }
                        priorBase = pt.trim() || `clip_${i + 1}`;
                      }
                      priorBase = priorBase.replace(/[\\/*?:"<>|]/g, '').trim() || `clip_${i + 1}`;
                      const priorTitle = `${fnPfx}${priorBase}${fnSfx}`.trim() || priorBase;
                      if (priorTitle.toLowerCase() === cleanTitle.toLowerCase()) {
                        dupCount++;
                      }
                    }
                    const finalClipName = dupCount > 0 ? `${cleanTitle} (${dupCount})` : cleanTitle;
                    const dlUrlWithTitle = clip.download_url
                      ? `${clip.download_url}${clip.download_url.includes('?') ? '&' : '?'}title=${encodeURIComponent(finalClipName)}`
                      : '';

                    const isError = clip.status === 'error';
                    const rawError = clip.error_message || clip.error || '';

                    return (
                      <div
                        key={idx}
                        className={`batch-item-row status-${clip.status}`}
                        style={{
                          padding: '0.5rem 0.75rem',
                          borderRadius: '8px',
                          background: isError ? "rgba(56, 189, 248, 0.05)" : "rgba(255, 255, 255, 0.03)",
                          border: isError ? "1px solid rgba(56, 189, 248, 0.18)" : "1px solid rgba(255, 255, 255, 0.06)",
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.25rem',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', maxWidth: '65%' }}>
                            <span style={{ fontSize: '0.7rem', color: isError ? "#c53b3b" : 'var(--text-muted)', fontWeight: 600 }}>#{idx + 1}</span>
                            <span style={{ fontSize: '0.75rem', color: "var(--text-primary)", whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{clip.title}</span>
                          </div>
                          <div>
                            {clip.status === 'pending' && <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>{t.studio.statusWaitingShort}</span>}
                            {clip.status === 'downloading' && <span style={{ fontSize: '0.68rem', color: "#916100" }}>{t.studio.statusSlicingShort}</span>}
                            {clip.status === 'transcribing' && <span style={{ fontSize: '0.68rem', color: "var(--primary)" }}>{t.studio.statusCaptionsShort}</span>}
                            {clip.status === 'rendering' && <span style={{ fontSize: '0.68rem', color: "var(--primary)" }}>{t.studio.statusRenderingShort}</span>}
                            {clip.status === 'completed' && (
                              clip.download_url ? (
                                <a
                                  href={dlUrlWithTitle}
                                  download={`${finalClipName}.mp4`}
                                  className="quick-dl-btn"
                                  title={`Download ${finalClipName}.mp4`}
                                >
                                   MP4
                                </a>
                              ) : (
                                <span className="quick-dl-btn" style={{ background: 'rgba(16, 185, 129, 0.15)', color: "#18865b" }}>
                                  ✓ Done
                                </span>
                              )
                            )}
                            {isError && (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                <span
                                  style={{
                                    fontSize: '0.68rem',
                                    fontWeight: 700,
                                    color: "#c53b3b",
                                    background: "rgba(56, 189, 248, 0.18)",
                                    padding: '2px 8px',
                                    borderRadius: '4px',
                                    border: "1px solid rgba(56, 189, 248, 0.18)",
                                  }}
                                ><Icon name="warning" />{t.studio.statusFailedShort}
                                </span>
                                {onRetryClip && batchProgress.overall_status !== 'running' && (
                                  <button
                                    type="button"
                                    onClick={() => onRetryClip(idx)}
                                    style={{
                                      background: 'rgba(245, 158, 11, 0.18)',
                                      border: '1px solid rgba(245, 158, 11, 0.5)',
                                      borderRadius: '4px',
                                      color: "#916100",
                                      fontSize: '0.68rem',
                                      fontWeight: 700,
                                      padding: '2px 8px',
                                      cursor: 'pointer',
                                      transition: 'all 0.2s ease',
                                    }}
                                    title="Retry rendering this clip"
                                  >
                                    {t.studio.retryClipBtn || ' Retry'}
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </div>

                        {/* Visible Error Box when clip fails */}
                        {isError && rawError && (
                          <ClipRenderErrorBox
                            errorMessage={rawError}
                            t={t}
                            onRetry={onRetryClip && batchProgress.overall_status !== 'running' ? () => onRetryClip(idx) : undefined}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
      </div>

        {!hasCookies && isYouTube && (
          <div
            className="studio-cookie-warning-banner"
            onClick={onOpenCookiesModal}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              padding: '0.7rem 1.1rem',
              borderRadius: '9px',
              background: "var(--bg-surface-hover)",
              border: '1px solid rgba(245, 158, 11, 0.35)',
              cursor: onOpenCookiesModal ? 'pointer' : 'default',
              margin: '0.65rem 0',
              transition: 'all 0.15s ease',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', textAlign: 'left' }}>
              <span style={{ fontSize: '1.15rem' }}><Icon name="warning" /></span>
              <span style={{ fontSize: '0.79rem', color: "#916100", fontWeight: 500, lineHeight: 1.4 }}>
                {t.cookieWarning.studioBannerWarning}
              </span>
            </div>
            {onOpenCookiesModal && (
              <span
                style={{
                  fontSize: '0.76rem',
                  fontWeight: 700,
                  color: "#18865b",
                  background: 'rgba(16, 185, 129, 0.15)',
                  border: '1px solid rgba(16, 185, 129, 0.35)',
                  padding: '0.25rem 0.65rem',
                  borderRadius: '6px',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                {t.cookieWarning.studioBannerAction} →
              </span>
            )}
          </div>
        )}

      {/* Bottom Sticky Action Footer */}
      <div className="studio-bottom-action-bar">
        <div className="action-bar-meta">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <span className="meta-badge">
              {footballVersions ? (language === 'id' ? `${footballVersions} video hasil · ${allClips.length} gol · Maks. 3:00` : `${footballVersions} output video(s) · ${allClips.length} goals · Max. 3:00`) : t.studio.readyToRenderMeta(selectedClips.length)}
            </span>
          </div>
          <span className="meta-sub">
            {t.studio.outputMetaSub}
          </span>
        </div>



        <button
          className="studio-btn-render glowing-btn big-render-cta"
          onClick={handleLaunch}
          disabled={isRendering || batchProgress?.overall_status === 'running' || selectedClips.length === 0}
        >
          {batchProgress?.overall_status === 'running' ? (
            <>{t.studio.renderingInProgressBadge}</>
          ) : isRendering ? (
            <>{t.studio.launchingRenderBtn}</>
          ) : selectedClips.length === 0 ? (
            <>{t.studio.selectClipWarning}</>
          ) : footballVersions ? (
            <>{language === 'id' ? `Buat ${footballVersions} Versi Highlight · ${allClips.length} Gol` : `Render ${footballVersions} Highlight Version(s) · ${allClips.length} Goals`}</>
          ) : renderMode === 'merged' ? (
            <>{t.studio.mergedRenderCta(selectedClips.length, totalSelectedDuration)}</>
          ) : (
            <>
              {t.studio.batchRenderCta(selectedClips.length)}
            </>
          )}
        </button>
      </div>

    </section>
  );
};
