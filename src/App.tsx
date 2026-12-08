import { Icon } from './components/Icon';
import { ChatGPTConnection } from './components/ChatGPTConnection';
import { useChatGPTConnection } from './hooks/useChatGPTConnection';
import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { HeatmapTimeline } from './components/HeatmapTimeline';
import { LanguageSwitcher } from './components/LanguageSwitcher';
import { ClipStudioSection, STUDIO_PREFS_KEY } from './components/ClipStudioSection';
import { CookiesModal } from './components/CookiesModal';
import { CookieWarningModal } from './components/CookieWarningModal';
import { ClipTrimmerModal } from './components/ClipTrimmerModal';
import { resilientFetch } from './utils/api';
import { getStoredCookies, hasStoredCookies } from './utils/cookieUtils';
import { extractAudioFromVideoClient } from './utils/audioExtractor';
import { renderClipClientSide, triggerBrowserDownload } from './services/clientRenderer';
import { useLanguage } from './locales';
import type { AnalyzeResponse, ViralClip, RenderSettings, BatchRenderProgress, FacecamPosition } from './types';

// Declare YT global variables for TypeScript
declare global {
  interface Window {
    YT: any;
    onYouTubeIframeAPIReady: (() => void) | undefined;
  }
}

// Helper: extract 11-char YouTube video ID for live Setup thumbnail preview
const parseSetupYouTubeId = (raw: string): string | null => {
  const m = raw.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
};

export default function App() {
  const { t, language } = useLanguage();
  const [aiProvider, setAiProvider] = useState<'gemini' | 'chatgpt'>(() => localStorage.getItem('cliploop_ai_provider') === 'chatgpt' ? 'chatgpt' : 'gemini');
  const chatgpt = useChatGPTConnection(aiProvider === 'chatgpt');
  const [analysisMode, setAnalysisMode] = useState<'regular' | 'football' | 'gaming'>('regular');
  const [gamingFacecamPosition, setGamingFacecamPosition] = useState<FacecamPosition>('bottom_right');
  const footballMode = analysisMode === 'football';
  const [footballVersions, setFootballVersions] = useState<1 | 2>(1);
  const modeSuffix = footballMode ? `_mode_football_v3_${language}_versions_${footballVersions}` : '';
  const [url, setUrl] = useState('');
  const [gdriveUrl, setGdriveUrl] = useState('');
  const [sourceMode, setSourceMode] = useState<'youtube' | 'gdrive' | 'upload'>('youtube');
  const [uploadedVideoFile, setUploadedVideoFile] = useState<File | null>(null);
  const [uploadedVideoInfo, setUploadedVideoInfo] = useState<{
    videoId: string;
    filename: string;
    savedName: string;
    duration: number;
    videoUrl: string;
    filePath: string;
    width: number;
    height: number;
  } | null>(null);
  const [isUploadingVideo, setIsUploadingVideo] = useState(false);
  const [isDragOverVideo, setIsDragOverVideo] = useState(false);
  const videoFileInputRef = useRef<HTMLInputElement | null>(null);
  const [durationPref, setDurationPref] = useState<'15s' | '30s' | '60s' | '60plus' | 'auto'>(() => {
    const saved = localStorage.getItem('cheat_clip_duration_pref');
    if (saved === '15s' || saved === '30s' || saved === '60s' || saved === '60plus' || saved === 'auto') return saved;
    return 'auto';
  });
  const effectiveDuration = footballMode ? 'auto' : durationPref;
  const [apiKey, setApiKey] = useState(() => localStorage.getItem('cheat_clip_gemini_api_key') || '');
  const [showApiKey, setShowApiKey] = useState(false);
  const [isCookiesModalOpen, setIsCookiesModalOpen] = useState(false);
  const [hasCookies, setHasCookies] = useState<boolean>(() => hasStoredCookies());
  const [cookieWarningState, setCookieWarningState] = useState<{
    isOpen: boolean;
    actionType: 'render' | 'download';
    onProceed: () => void;
  }>({
    isOpen: false,
    actionType: 'render',
    onProceed: () => {},
  });
  const [isDownloadingRaw, setIsDownloadingRaw] = useState(false);
  const [rawDownloadProgress, setRawDownloadProgress] = useState<{
    jobId: string;
    status: string;
    percent: number;
    downloaded: string;
    total: string;
    speed: string;
    eta: string;
    downloadUrl?: string;
    filename?: string;
    error?: string;
  } | null>(null);
  const [clipDownloadStates, setClipDownloadStates] = useState<Record<string, {
    status: 'idle' | 'downloading' | 'ready' | 'error';
    error?: string;
  }>>({});
  const [trimmerClip, setTrimmerClip] = useState<ViralClip | null>(null);
  const [setupLayoutPreset, setSetupLayoutPreset] = useState<'auto' | 'fit_blur' | 'crop_11' | 'split'>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STUDIO_PREFS_KEY) || '{}');
      if (saved.aspectRatio === '16:9') return 'fit_blur';
      if (saved.aspectRatio === '1:1') return 'crop_11';
      if (saved.streamerPreset === 'split_top_cam') return 'split';
    } catch {}
    return 'auto';
  });
  const [setupCaptionPreset, setSetupCaptionPreset] = useState<'viral_pop' | 'beast_punch' | 'golden_aura' | 'clean_minimal'>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STUDIO_PREFS_KEY) || '{}');
      if (saved.captionStyle && ['viral_pop', 'beast_punch', 'golden_aura', 'clean_minimal'].includes(saved.captionStyle)) {
        return saved.captionStyle;
      }
    } catch {}
    return 'viral_pop';
  });

  const applySetupStylePreset = (layoutKey: 'auto' | 'fit_blur' | 'crop_11' | 'split', capKey: 'viral_pop' | 'beast_punch' | 'golden_aura' | 'clean_minimal') => {
    setSetupLayoutPreset(layoutKey);
    setSetupCaptionPreset(capKey);
    try {
      const prev = JSON.parse(localStorage.getItem(STUDIO_PREFS_KEY) || '{}');
      const next = {
        ...prev,
        aspectRatio: layoutKey === 'fit_blur' ? '16:9' : layoutKey === 'crop_11' ? '1:1' : '9:16',
        backgroundStyle: layoutKey === 'fit_blur' || layoutKey === 'crop_11' ? 'blurred' : prev.backgroundStyle ?? 'blurred',
        streamerPreset: layoutKey === 'split' ? 'split_top_cam' : 'none',
        captionStyle: capKey,
      };
      localStorage.setItem(STUDIO_PREFS_KEY, JSON.stringify(next));
    } catch {}
  };

  // AI model selection and custom focus prompt states
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    const saved = localStorage.getItem('cheat_clip_selected_model');
    // If saved is 3.8 or obsolete, prefer stable gemini-2.5-flash
    if (!saved || saved === 'gemini-3.8-flash' || saved.includes('vision') || saved.includes('1.0')) {
      localStorage.setItem('cheat_clip_selected_model', 'gemini-2.5-flash');
      return 'gemini-2.5-flash';
    }
    return saved;
  });
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const effectiveModel = aiProvider === 'chatgpt' ? chatgpt.model : selectedModel;
  const providerCacheSuffix = aiProvider === 'chatgpt' ? `_provider_chatgpt_v1_${chatgpt.status.account_id}` : '';
  const [loadingModels, setLoadingModels] = useState(false);
  const [customPrompt, setCustomPrompt] = useState<string>('');
  const [targetClipCount, setTargetClipCount] = useState<number>(() => {
    const val = localStorage.getItem('cheat_clip_target_clip_count');
    return val ? Number(val) : 10;
  });
  const [clipCountMode, setClipCountMode] = useState<'auto' | 'custom'>(() => {
    const saved = localStorage.getItem('cheat_clip_clip_count_mode');
    return (saved === 'auto' || saved === 'custom') ? saved : 'auto';
  });

  // Custom range selection states
  const [rangeType, setRangeType] = useState<'entire' | 'custom'>('entire');
  const [customRangeStart, setCustomRangeStart] = useState<string>('');
  const [customRangeEnd, setCustomRangeEnd] = useState<string>('');

  // Manual subtitles states
  const [subtitlesSource, setSubtitlesSource] = useState<'youtube' | 'manual'>('youtube');
  const [manualSubtitlesContent, setManualSubtitlesContent] = useState<string>('');
  const [manualSubtitlesFileName, setManualSubtitlesFileName] = useState<string>('');
  const [transcriptLanguage, setTranscriptLanguage] = useState<'id' | 'en'>(() => {
    const saved = localStorage.getItem('cheat_clip_transcript_language');
    if (saved === 'id' || saved === 'en') return saved;
    return 'id';
  });

  const parseTimeToSeconds = (val: string): number | null => {
    const clean = val.trim();
    if (!clean) return null;

    // Check if it's just raw number of seconds
    if (/^\d+(\.\d+)?$/.test(clean)) {
      return parseFloat(clean);
    }

    const parts = clean.split(':').map(Number);
    if (parts.some(isNaN)) return null;

    if (parts.length === 2) {
      // MM:SS
      return parts[0] * 60 + parts[1];
    } else if (parts.length === 3) {
      // HH:MM:SS
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return null;
  };

  // Loading & process states
  const [loading, setLoading] = useState(false);
  const [currentStep, setCurrentStep] = useState(1);
  const [error, setError] = useState<string | null>(null);

  // Real-time progress and cognitive stage tracking
  const [stepProgress, setStepProgress] = useState<Record<number, number>>({ 1: 0, 2: 0, 3: 0, 4: 0 });
  const [overallProgress, setOverallProgress] = useState<number>(0);
  const [aiStage, setAiStage] = useState<string>('');
  const [aiDetail, setAiDetail] = useState<string>('');
  const [activeProcessingModel, setActiveProcessingModel] = useState<string>('');
  const [loadingElapsedTime, setLoadingElapsedTime] = useState<number>(0);

  // Active timer during loading so the user always sees live activity
  useEffect(() => {
    let interval: number | null = null;
    if (loading) {
      setLoadingElapsedTime(0);
      interval = window.setInterval(() => {
        setLoadingElapsedTime(prev => prev + 1);
      }, 1000);
    } else {
      setLoadingElapsedTime(0);
    }
    return () => {
      if (interval !== null) clearInterval(interval);
    };
  }, [loading]);

  // Check YouTube cookies configuration in browser localStorage
  useEffect(() => {
    const checkCookies = () => {
      setHasCookies(hasStoredCookies());
    };

    checkCookies();

    // Recheck on window focus, cross-tab storage changes, or in-app cookie updates
    window.addEventListener('focus', checkCookies);
    window.addEventListener('storage', checkCookies);
    window.addEventListener('cheatclip_cookies_updated', checkCookies);

    return () => {
      window.removeEventListener('focus', checkCookies);
      window.removeEventListener('storage', checkCookies);
      window.removeEventListener('cheatclip_cookies_updated', checkCookies);
    };
  }, []);

  // Results
  const [result, setResult] = useState<AnalyzeResponse | null>(null);
  const [footballPlanError, setFootballPlanError] = useState('');
  useEffect(() => {
    setFootballPlanError('');
    if (!result || result.analysis_mode !== 'football' || result.football_highlights?.length || !result.clips.length) return;
    const controller = new AbortController();
    fetch('/api/football-plan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ clips: result.clips, versions: result.football_versions || 1 }),
    }).then(async response => {
      if (!response.ok) throw new Error('Highlight plan unavailable');
      const data = await response.json();
      if (!Array.isArray(data.highlights) || !data.highlights.length) throw new Error('Preview gabungan belum tersedia. Coba muat ulang halaman.');
      if (!controller.signal.aborted) setResult(current => current === result ? { ...current, football_highlights: data.highlights } : current);
    }).catch(error => { if (!controller.signal.aborted) setFootballPlanError(error.message); });
    return () => controller.abort();
  }, [result]);
  const [activeClip, setActiveClip] = useState<ViralClip | null>(null);
  const [expandedClipIndex, setExpandedClipIndex] = useState<number | null>(null);

  const leftPanelRef = useRef<HTMLDivElement>(null);
  const [leftPanelHeight, setLeftPanelHeight] = useState<number | null>(null);

  useEffect(() => {
    if (!result) return;
    const updateHeight = () => {
      if (leftPanelRef.current) {
        setLeftPanelHeight(leftPanelRef.current.clientHeight);
      }
    };

    updateHeight();
    window.addEventListener('resize', updateHeight);

    const observer = new ResizeObserver(updateHeight);
    if (leftPanelRef.current) {
      observer.observe(leftPanelRef.current);
    }

    return () => {
      window.removeEventListener('resize', updateHeight);
      observer.disconnect();
    };
  }, [result, activeClip, expandedClipIndex]);

  // Search & Filtering States
  const [searchQuery, setSearchQuery] = useState('');
  const [viralityFilter, setViralityFilter] = useState<'all' | 'high' | 'medium' | 'marked'>('all');
  const [sortBy, setSortBy] = useState<'virality' | 'time' | 'duration' | 'marked'>('virality');

  // Guided 4-Stage Workflow State (Vizard-style beginner-friendly flow)
  const [workspaceStage, setWorkspaceStage] = useState<'home' | 'setup' | 'loading' | 'results' | 'studio'>('home');
  const [showAdvancedSetup, setShowAdvancedSetup] = useState<boolean>(false);
  const [showOriginalVideoDrawer, setShowOriginalVideoDrawer] = useState<boolean>(false);

  const hasReadySource =
    sourceMode === 'youtube'
      ? Boolean(url.trim())
      : sourceMode === 'gdrive'
      ? Boolean(gdriveUrl.trim())
      : Boolean(uploadedVideoFile || uploadedVideoInfo);

  useEffect(() => {
    if (showOriginalVideoDrawer && workspaceStage === 'results' && result?.video_id) {
      const timer = setTimeout(() => {
        initPlayer(result.video_id);
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [showOriginalVideoDrawer, workspaceStage, result?.video_id]);

  // Clip Layout and Dashboard View States
  const [clipsViewMode, setClipsViewMode] = useState<'vizard' | 'carousel' | 'grid' | 'feed' | 'list'>('vizard');
  const [dashboardLayoutMode, setDashboardLayoutMode] = useState<'full' | 'split'>('full');
  const carouselRef = useRef<HTMLDivElement>(null);

  const openStudioForClip = (clip?: ViralClip | null) => {
    if (clip) setActiveClip(clip);
    setWorkspaceStage('studio');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const getClipTranscriptLines = (clip: ViralClip): Array<{ time: string; text: string }> => {
    const segs = (result?.transcript || []).filter(
      (line) => line.end >= clip.start_time - 0.5 && line.start <= clip.end_time + 0.5
    );
    if (segs.length > 0) {
      return segs.slice(0, 14).map((line) => ({
        time: formatSeconds(Math.max(0, Math.round(line.start - clip.start_time))),
        text: line.text.trim(),
      })).filter((x) => x.text.length > 0);
    }
    const raw = (clip.transcript || '').trim();
    if (!raw) return [];
    const parts = raw
      .split(/(?<=[.!?])\s+|\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const totalDur = Math.max(1, clip.end_time - clip.start_time);
    return parts.slice(0, 12).map((text, idx) => ({
      time: formatSeconds(Math.round((idx / Math.max(1, parts.length)) * totalDur)),
      text,
    }));
  };

  const scrollCarousel = (direction: 'left' | 'right') => {
    if (carouselRef.current) {
      const amount = 300;
      carouselRef.current.scrollBy({
        left: direction === 'left' ? -amount : amount,
        behavior: 'smooth'
      });
    }
  };

  // Assistance feature: Checklist for marked clips
  const [markedClips, setMarkedClips] = useState<Record<string, boolean>>({});
  const [loadingDetails, setLoadingDetails] = useState('');

  // Clip Studio & Auto-Clipper states
  const [batchProgress, setBatchProgress] = useState<BatchRenderProgress | null>(null);
  const [isLaunchingRender, setIsLaunchingRender] = useState(false);
  const batchEventSourceRef = useRef<EventSource | null>(null);

  // Close SSE connection on unmount
  useEffect(() => {
    return () => {
      if (batchEventSourceRef.current) {
        batchEventSourceRef.current.close();
        batchEventSourceRef.current = null;
      }
    };
  }, []);

  const listenToBatchProgress = useCallback((batchId: string) => {
    if (batchEventSourceRef.current) {
      batchEventSourceRef.current.close();
      batchEventSourceRef.current = null;
    }
    const eventSource = new EventSource(`/api/render-progress/${batchId}`);
    batchEventSourceRef.current = eventSource;

    eventSource.onmessage = (event) => {
      try {
        const progressData: BatchRenderProgress = JSON.parse(event.data);
        setBatchProgress(progressData);
        if (progressData.overall_status === 'completed' || progressData.overall_status === 'error') {
          eventSource.close();
          if (batchEventSourceRef.current === eventSource) {
            batchEventSourceRef.current = null;
          }
        }
      } catch (err) {
        console.error('Failed to parse progress SSE:', err);
      }
    };

    eventSource.onerror = (err) => {
      console.error('SSE connection error:', err);
      eventSource.close();
      if (batchEventSourceRef.current === eventSource) {
        batchEventSourceRef.current = null;
      }
    };
  }, []);

  const markedClipsList = useMemo(() => {
    if (!result?.clips) return [];
    return result.clips.filter(c => !!markedClips[`${c.start_time}_${c.end_time}`]);
  }, [result?.clips, markedClips]);

  const isCurrentVideoYouTube = useCallback(() => {
    if (sourceMode === 'upload' || sourceMode === 'gdrive') return false;
    if (result?.source_type === 'upload' || result?.source_type === 'gdrive') return false;
    if (result?.video_id?.startsWith('upload_') || result?.video_id?.startsWith('gdrive_')) return false;
    if (result?.video_url?.includes('/api/video/')) return false;
    return true;
  }, [sourceMode, result?.source_type, result?.video_id, result?.video_url]);

  const handleStartBatchRender = async (settings: RenderSettings, forceProceed = false) => {
    if (!result) return;
    if (result.analysis_mode === 'football') {
      settings = {
        ...settings, selectedClips: result.clips,
        footballVersions: result.football_versions || 1, renderMode: 'merged', renderEngine: 'server',
        titlePosition: 'none', titleText: undefined,
        hardwareAccel: settings.hardwareAccel === 'browser_wasm' ? 'auto' : settings.hardwareAccel,
      };
    }

    if (!forceProceed && isCurrentVideoYouTube() && !hasStoredCookies()) {
      const skipped = sessionStorage.getItem('cheatclip_skip_cookie_warning') === 'true';
      if (!skipped) {
        setCookieWarningState({
          isOpen: true,
          actionType: 'render',
          onProceed: () => {
            setCookieWarningState(prev => ({ ...prev, isOpen: false }));
            handleStartBatchRender(settings, true);
          }
        });
        return;
      }
    }

    setIsLaunchingRender(true);

    const isClientMode = settings.hardwareAccel === 'browser_wasm' || settings.renderEngine === 'client' || (sourceMode === 'upload' && Boolean(uploadedVideoFile));

    if (isClientMode) {
      try {
        const batchId = `client_${Date.now()}`;
        const selectedClips = settings.selectedClips;

        setBatchProgress({
          batch_id: batchId,
          total_clips: selectedClips.length,
          current_clip_index: 0,
          overall_status: 'running',
          clips: selectedClips.map((c, i) => {
            const base = (c.title_suggestion || c.title || `Clip #${i + 1}`).trim();
            const pfx = settings.titlePrefix || '';
            const sfx = settings.titleSuffix || '';
            const fullTitle = (pfx || sfx) ? `${pfx}${base}${sfx}`.trim() : base;
            return {
              clip_index: i,
              title: fullTitle,
              base_title: base,
              status: i === 0 ? 'rendering' : 'pending',
              progress_percent: 0,
            };
          })
        });

        setIsLaunchingRender(false);

        for (let i = 0; i < selectedClips.length; i++) {
          const clip = selectedClips[i];
          const base = (clip.title_suggestion || clip.title || `Clip #${i + 1}`).trim();
          const pfx = (settings.fileNamePrefix || '').replace(/[\\/*?:"<>|]/g, '');
          const sfx = (settings.fileNameSuffix || '').replace(/[\\/*?:"<>|]/g, '');
          const cleanBase = base.replace(/[\\/*?:"<>|]/g, '').trim();
          const filename = `${pfx}${cleanBase}${sfx}`.trim() || `clip_${i + 1}`;

          setBatchProgress(prev => {
            if (!prev) return prev;
            return {
              ...prev,
              current_clip_index: i,
              clips: prev.clips.map((c, idx) => idx === i ? { ...c, status: 'downloading', progress_percent: 5 } : c)
            };
          });

          // Step 1: Acquire raw video stream (0% server load, stream proxy / local blob)
          let rawSourceUrl = '';
          if (sourceMode === 'upload' && uploadedVideoFile) {
            rawSourceUrl = URL.createObjectURL(uploadedVideoFile);
          } else if (result.source_type === 'upload' || result.video_id?.startsWith('upload_') || result.video_id?.startsWith('gdrive_')) {
            rawSourceUrl = `/api/video/${result.video_id}`;
          } else {
            const userCookies = getStoredCookies();
            const targetUrl = result.video_url || (url.trim() ? url.trim() : `https://www.youtube.com/watch?v=${result.video_id}`);
            const rawReq = await fetch('/api/download-raw-clip', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                video_url: targetUrl,
                video_id: result.video_id,
                start_time: clip.start_time,
                end_time: clip.end_time,
                title: clip.title,
                cookies: userCookies || undefined,
              })
            });
            if (!rawReq.ok) {
              const err = await rawReq.json().catch(() => ({}));
              throw new Error(err.detail || 'Failed to request raw clip stream');
            }
            const rawData = await rawReq.json();
            const jobId = rawData.job_id;

            rawSourceUrl = await new Promise<string>((resolve, reject) => {
              const pollInterval = setInterval(async () => {
                try {
                  const statusRes = await fetch(`/api/download-raw-clip-status/${jobId}`);
                  if (!statusRes.ok) {
                    clearInterval(pollInterval);
                    reject(new Error('Failed to retrieve raw stream status'));
                    return;
                  }
                  const statusData = await statusRes.json();
                  if (statusData.status === 'ready' && statusData.download_url) {
                    clearInterval(pollInterval);
                    resolve(statusData.download_url);
                  } else if (statusData.status === 'failed') {
                    clearInterval(pollInterval);
                    reject(new Error(statusData.error || 'Failed to acquire raw clip segment'));
                  }
                } catch (e) {
                  clearInterval(pollInterval);
                  reject(e);
                }
              }, 600);
            });
          }

          // Step 2: Render in client browser via WASM
          const blob = await renderClipClientSide({
            videoSourceUrl: rawSourceUrl,
            startTime: (sourceMode === 'upload' && uploadedVideoFile) ? clip.start_time : undefined,
            endTime: (sourceMode === 'upload' && uploadedVideoFile) ? clip.end_time : undefined,
            aspectRatio: settings.aspectRatio as any,
            backgroundStyle: settings.backgroundStyle as any,
            titleText: settings.titleText,
            fileName: `${filename}.mp4`,
            onProgress: (pct, stage) => {
              setBatchProgress(prev => {
                if (!prev) return prev;
                return {
                  ...prev,
                  clips: prev.clips.map((c, idx) => idx === i ? {
                    ...c,
                    status: 'rendering',
                    progress_percent: pct,
                    error_message: stage
                  } : c)
                };
              });
            }
          });

          // Step 3: Trigger automatic download and update status
          const downloadBlobUrl = URL.createObjectURL(blob);
          triggerBrowserDownload(blob, `${filename}.mp4`);

          setBatchProgress(prev => {
            if (!prev) return prev;
            return {
              ...prev,
              clips: prev.clips.map((c, idx) => idx === i ? {
                ...c,
                status: 'completed',
                progress_percent: 100,
                download_url: downloadBlobUrl
              } : c)
            };
          });
        }

        setBatchProgress(prev => prev ? { ...prev, overall_status: 'completed' } : null);
        return;
      } catch (clientErr: any) {
        console.error('Client rendering failed:', clientErr);
        setBatchProgress(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            overall_status: 'error',
            error_message: clientErr.message || 'Client-side rendering error'
          };
        });
        return;
      } finally {
        setIsLaunchingRender(false);
      }
    }

    try {
      const userCookies = getStoredCookies();
      const resp = await fetch('/api/render-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          video_url: (result.video_url && !result.video_url.startsWith('blob:'))
            ? result.video_url
            : (result.video_id?.startsWith('upload_') || result.video_id?.startsWith('gdrive_'))
              ? `/api/video/${result.video_id}`
              : url || `https://www.youtube.com/watch?v=${result.video_id}`,
          video_id: result.video_id,
          clips: settings.selectedClips,
          cookies: userCookies || undefined,
          settings: {
            aspect_ratio: settings.aspectRatio,
            background_style: settings.backgroundStyle,
            enable_face_tracking: settings.enableFaceTracking,
            streamer_preset: settings.streamerPreset,
            facecam_position: settings.facecamPosition || 'auto',
            facecam_pan_x: settings.streamerPreset !== 'none' ? settings.facecamPanX : undefined,
            facecam_pan_y: settings.streamerPreset !== 'none' ? settings.facecamPanY : undefined,
            facecam_zoom: settings.streamerPreset !== 'none' ? settings.facecamZoom : undefined,
            broll_enabled: Boolean(settings.brollEnabled),
            broll_file_path: settings.brollFilePath || null,
            title_text: settings.titleText,
            title_prefix: settings.titlePrefix || '',
            title_suffix: settings.titleSuffix || '',
            file_name_prefix: settings.fileNamePrefix || '',
            file_name_suffix: settings.fileNameSuffix || '',
            title_position: settings.titlePosition,
            title_duration: settings.titleDuration || 'entire',
            subtitles_enabled: settings.captionStyle !== 'none',
            caption_style: settings.captionStyle,
            caption_font: settings.captionFont,
            title_font: settings.titleFont || settings.captionFont || 'Outfit',
            font_size: settings.fontSize,
            title_font_size: settings.titleFontSize || settings.fontSize || 'medium',
            font_size_px: settings.fontSizePx,
            title_font_size_px: settings.titleFontSizePx,
            text_case: settings.textCase,
            title_text_case: settings.titleTextCase || settings.textCase,
            title_y_percent: settings.titleYPercent,
            subtitle_x_percent: settings.subtitleXPercent !== undefined ? settings.subtitleXPercent : 50.0,
            subtitle_y_percent: settings.subtitleYPercent,
            subtitle_position_mode: settings.subtitlePositionMode || 'bottom',
            subtitle_center_y_percent: settings.subtitleCenterYPercent !== undefined ? settings.subtitleCenterYPercent : 50.0,
            hook_template: settings.hookTemplate || 'classic',
            hook_animation: settings.hookAnimation || 'none',
            hook_kicker: settings.hookKicker || '',
            hook_source: settings.hookSource || '',
            hook_highlight_line: settings.hookHighlightLine || 'auto',
            hook_visual_preset: settings.hookVisualPreset || 'none',
            hook_visual_color: settings.hookVisualColor || '#A855F7',
            enable_hook_reorder: settings.enableHookReorder !== undefined ? settings.enableHookReorder : true,
            hook_transition: settings.hookTransition || 'fadewhite',
            hook_transition_duration: settings.hookTransitionDuration !== undefined ? settings.hookTransitionDuration : 0.28,
            video_motion: settings.videoMotion || 'none',
            video_filter: settings.videoFilter || 'none',
            video_filter_intensity: settings.videoFilterIntensity !== undefined ? settings.videoFilterIntensity : 80.0,
            subtitle_animation: settings.subtitleAnimation || 'subtle_pop',
            subtitle_language: settings.subtitleLanguage || transcriptLanguage || 'id',
            subtitle_translate_to: settings.subtitleTranslateTo && settings.subtitleTranslateTo !== 'none' ? settings.subtitleTranslateTo : undefined,
            subtitle_primary_color: settings.subtitlePrimaryColor,
            subtitle_highlight_color: settings.subtitleHighlightColor,
            subtitle_outline_color: settings.subtitleOutlineColor,
            subtitle_outline_width: settings.subtitleOutlineWidth,
            // Background Music
            bgm_enabled: settings.bgmEnabled || false,
            bgm_file_path: settings.bgmFilePath || null,
            bgm_volume: settings.bgmVolume !== undefined ? settings.bgmVolume : 25.0,
            bgm_start_offset: settings.bgmStartOffset || 0.0,
            // Hook SFX
            hook_sfx_enabled: settings.hookSfxEnabled || false,
            hook_sfx_file_path: settings.hookSfxFilePath || null,
            hook_sfx_volume: settings.hookSfxVolume !== undefined ? settings.hookSfxVolume : 100.0,
            // Raw Voice Audio Boost
            original_audio_volume: settings.originalAudioVolume !== undefined ? settings.originalAudioVolume : 100.0,
            // Watermark
            watermark_enabled: settings.watermarkEnabled || false,
            watermark_type: settings.watermarkType || 'image',
            watermark_file_path: settings.watermarkFilePath || null,
            watermark_text: settings.watermarkText || null,
            watermark_size: settings.watermarkSize !== undefined ? settings.watermarkSize : 20.0,
            watermark_opacity: settings.watermarkOpacity !== undefined ? settings.watermarkOpacity : 80.0,
            watermark_x: settings.watermarkX !== undefined ? settings.watermarkX : 90.0,
            watermark_y: settings.watermarkY !== undefined ? settings.watermarkY : 8.0,
            // End-Card CTA Poster
            cta_enabled: settings.ctaEnabled || false,
            cta_poster_path: settings.ctaPosterFilePath || null,
            cta_duration: settings.ctaDuration !== undefined ? settings.ctaDuration : 2.5,
            cta_text: settings.ctaText || null,
            // Hardware Acceleration / Encoder
            hardware_accel: settings.hardwareAccel || 'auto',
            // Multi-Segment Merged Highlight Video
            football_versions: settings.footballVersions,
            render_mode: settings.renderMode || 'separate',
            compilation_title: settings.compilationTitle || null,
          },
          transcript: result.transcript,
        }),
      });

      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.detail || 'Failed to start batch render job');
      }

      const data = await resp.json();
      const batchId = data.batch_id;

      // Initialize inline batch progress on the side under live preview (no modal)
      const isMerged = settings.renderMode === 'merged';
      setBatchProgress({
        batch_id: batchId,
        total_clips: data.total_clips ?? (isMerged ? 1 : settings.selectedClips.length),
        current_clip_index: 0,
        overall_status: 'running',
        clips: data.clips ?? (isMerged ? [{
          clip_index: 0,
          title: settings.compilationTitle || (settings.selectedClips[0]?.title_suggestion || settings.selectedClips[0]?.title || 'Highlight Compilation') + ` (${settings.selectedClips.length} Segments)`,
          status: 'pending',
          progress_percent: 0,
        }] : settings.selectedClips.map((c, i) => {
          const base = (c.title_suggestion || c.title || `Clip #${i + 1}`).trim();
          const pfx = settings.titlePrefix || '';
          const sfx = settings.titleSuffix || '';
          const fullTitle = (pfx || sfx) ? `${pfx}${base}${sfx}`.trim() : base;
          return {
            clip_index: i,
            title: fullTitle,
            status: 'pending',
            progress_percent: 0,
          };
        }))
      });

      // Listen to SSE progress
      listenToBatchProgress(batchId);
    } catch (err: any) {
      alert(err.message || 'Error launching batch render');
    } finally {
      setIsLaunchingRender(false);
    }
  };

  const handleRetryBatchClip = async (clipIndex?: number) => {
    if (!batchProgress?.batch_id) return;
    const batchId = batchProgress.batch_id;
    try {
      // Optimistically update the UI to show 'pending' / retrying state for selected clip(s)
      setBatchProgress(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          overall_status: 'running',
          clips: prev.clips.map(c => {
            if (clipIndex === undefined || c.clip_index === clipIndex) {
              if (c.status === 'error' || c.status === 'pending') {
                return { ...c, status: 'pending', progress_percent: 0, error: undefined };
              }
            }
            return c;
          })
        };
      });

      const userCookies = getStoredCookies();
      const resp = await fetch(`/api/render-batch/${batchId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clip_indices: clipIndex !== undefined ? [clipIndex] : undefined,
          cookies: userCookies || undefined,
        }),
      });

      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.detail || 'Failed to retry rendering');
      }

      // Reconnect SSE to track retry progress
      listenToBatchProgress(batchId);
    } catch (err: any) {
      alert(err.message || 'Error retrying clip rendering');
    }
  };

  // History feature: previously analyzed videos from localStorage
  interface HistoryEntry {
    video_id: string;
    title: string;
    duration_pref: string;
    clip_count: number;
    analyzed_at: string;
    thumbnail: string;
    url: string;
    source_type?: 'youtube' | 'upload' | 'gdrive';
    video_url?: string;
    range_suffix?: string;
    summary?: string;
    clip_titles?: string[];
    key_quotes?: string[];
  }
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [showHistory, setShowHistory] = useState(true);
  const [historySearchQuery, setHistorySearchQuery] = useState('');
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  // Audio/video playback state tracking
  const [currentTime, setCurrentTime] = useState(0);
  const playerRef = useRef<any>(null);
  const directVideoPlayerRef = useRef<HTMLVideoElement | null>(null);
  const trackingInterval = useRef<number | null>(null);
  const clipEndIntervalRef = useRef<number | null>(null);
  const loadingSectionRef = useRef<HTMLElement | null>(null);
  const [toastMessage, setToastMessageState] = useState<string | null>(null);
  const toastTimeoutRef = useRef<number | null>(null);

  const setToastMessage = useCallback((msg: string | null, durationMs = 4000) => {
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
      toastTimeoutRef.current = null;
    }
    setToastMessageState(msg);
    if (msg && durationMs > 0) {
      toastTimeoutRef.current = window.setTimeout(() => {
        setToastMessageState(null);
        toastTimeoutRef.current = null;
      }, durationMs);
    }
  }, []);
  const [copyTimestampMenuTarget, setCopyTimestampMenuTarget] = useState<'toolbar' | 'overview' | null>(null);
  const [copyTimestampScope, setCopyTimestampScope] = useState<'all' | 'marked'>('all');

  // Close timestamp format menu on click outside or escape
  useEffect(() => {
    if (!copyTimestampMenuTarget) return;
    const handleClickOutside = () => setCopyTimestampMenuTarget(null);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCopyTimestampMenuTarget(null);
    };
    document.addEventListener('click', handleClickOutside);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('click', handleClickOutside);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [copyTimestampMenuTarget]);

  // Automatically scroll down to the loading progress section when analysis starts
  useEffect(() => {
    if (loading) {
      const scrollTimer = setTimeout(() => {
        if (loadingSectionRef.current) {
          loadingSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          const el = document.getElementById('loading-progress-section');
          el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 100);
      return () => clearTimeout(scrollTimer);
    }
  }, [loading]);

  // Initialize YouTube IFrame API
  useEffect(() => {
    // Check if script is already injected
    const existingScript = document.getElementById('youtube-iframe-api-script');
    if (!existingScript) {
      const tag = document.createElement('script');
      tag.id = 'youtube-iframe-api-script';
      tag.src = 'https://www.youtube.com/iframe_api';
      const firstScriptTag = document.getElementsByTagName('script')[0];
      firstScriptTag.parentNode?.insertBefore(tag, firstScriptTag);
    }

    // Set global callback
    window.onYouTubeIframeAPIReady = () => {
      // Re-trigger player init if a result is already loaded
      if (result) {
        initPlayer(result.video_id);
      }
    };

    return () => {
      stopTracking();
      if (clipEndIntervalRef.current !== null) {
        clearInterval(clipEndIntervalRef.current);
      }
    };
  }, [result]);

  // Fetch available AI models when API key is detected/entered
  useEffect(() => {
    if (aiProvider !== 'gemini') return;
    const fetchModels = async () => {
      const cleanKey = apiKey.trim();
      if (!cleanKey || cleanKey.length < 20 || cleanKey.toLowerCase() === 'mock') {
        setAvailableModels([]);
        return;
      }
      setLoadingModels(true);
      try {
        const res = await resilientFetch(`/api/models?api_key=${encodeURIComponent(cleanKey)}`, {
          maxRetries: 3,
          retryDelay: 800,
          silent: true
        });
        if (res.ok) {
          const data = await res.json();
          if (data.models && data.models.length > 0) {
            setAvailableModels(data.models);
            if (!data.models.includes(selectedModel) || selectedModel.includes('1.5') || selectedModel.includes('1.0')) {
              const fallback = data.models.find((m: string) => m.includes('flash')) || data.models[0] || 'gemini-2.5-flash';
              setSelectedModel(fallback);
              localStorage.setItem('cheat_clip_selected_model', fallback);
            }
          }
        }
      } catch (err) {
        console.error('Failed to retrieve available models:', err);
      } finally {
        setLoadingModels(false);
      }
    };

    const delayDebounce = setTimeout(() => {
      fetchModels();
    }, 600);

    return () => clearTimeout(delayDebounce);
  }, [apiKey, aiProvider]);

  // Sync marked clips with local storage based on active video ID
  useEffect(() => {
    if (result?.video_id) {
      const saved = localStorage.getItem(`marked_clips_${result.video_id}`);
      if (saved) {
        try {
          setMarkedClips(JSON.parse(saved));
        } catch (_) {
          setMarkedClips({});
        }
      } else {
        setMarkedClips({});
      }
    } else {
      setMarkedClips({});
    }
  }, [result]);

  // Clear expanded clip index when filters or sorting change
  useEffect(() => {
    setExpandedClipIndex(null);
  }, [sortBy, viralityFilter, searchQuery]);

  const toggleMarkedClip = (clipId: string) => {
    if (!result?.video_id) return;
    const updated = {
      ...markedClips,
      [clipId]: !markedClips[clipId]
    };
    setMarkedClips(updated);
    localStorage.setItem(`marked_clips_${result.video_id}`, JSON.stringify(updated));
  };

  const toggleAllMarkedClips = (forceSelect?: boolean) => {
    if (!result?.video_id || !result.clips || result.clips.length === 0) return;
    const allCurrentlyMarked = result.clips.every(c => !!markedClips[`${c.start_time}_${c.end_time}`]);
    const shouldSelect = forceSelect !== undefined ? forceSelect : !allCurrentlyMarked;

    const updated: Record<string, boolean> = { ...markedClips };
    if (shouldSelect) {
      result.clips.forEach(clip => {
        updated[`${clip.start_time}_${clip.end_time}`] = true;
      });
    } else {
      result.clips.forEach(clip => {
        delete updated[`${clip.start_time}_${clip.end_time}`];
      });
    }
    setMarkedClips(updated);
    localStorage.setItem(`marked_clips_${result.video_id}`, JSON.stringify(updated));
  };

  // Scan localStorage and build the history list from cache keys
  const refreshHistory = () => {
    const entries: HistoryEntry[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('cheat_clip_cache_')) {
        try {
          const raw = localStorage.getItem(key);
          if (!raw) continue;
          const data: AnalyzeResponse = JSON.parse(raw);

          if (!data || !data.video_id) continue;

          const video_id = data.video_id;
          const rest = key.substring('cheat_clip_cache_'.length);
          const suffix = rest.substring(video_id.length + 1); // skip video_id and trailing '_'
          const duration_pref = suffix.split('_')[0];
          const range_suffix = suffix.substring(duration_pref.length);

          // Try reading cached timestamp stored separately
          const tsKey = `cheat_clip_ts_${video_id}_${duration_pref}${range_suffix}`;
          const analyzed_at = localStorage.getItem(tsKey) || new Date().toISOString();
          const clip_titles = (data.clips || []).map((c: any) => c.title || '').filter(Boolean);
          const key_quotes = (data.clips || []).flatMap((c: any) => c.key_quotes || []).filter(Boolean);

          const isGDrive = data.source_type === 'gdrive' || video_id.startsWith('gdrive_');
          const isUpload = data.source_type === 'upload' || video_id.startsWith('upload_');
          const sourceType: 'youtube' | 'upload' | 'gdrive' = isGDrive ? 'gdrive' : (isUpload ? 'upload' : 'youtube');

          // Determine appropriate link and thumbnail
          let itemUrl = `https://www.youtube.com/watch?v=${video_id}`;
          if (isGDrive) {
            const gdriveIdMatch = video_id.match(/gdrive_([a-zA-Z0-9_-]+)/);
            const gdriveId = gdriveIdMatch ? gdriveIdMatch[1] : '';
            itemUrl = gdriveId ? `https://drive.google.com/file/d/${gdriveId}/view` : (data.video_url || '');
          } else if (isUpload) {
            itemUrl = data.video_url || `/api/video/${video_id}`;
          }

          const thumb = (isGDrive || isUpload)
            ? `/api/frame/${encodeURIComponent(video_id)}?t=2`
            : `https://img.youtube.com/vi/${video_id}/mqdefault.jpg`;

          entries.push({
            video_id,
            title: data.analysis_mode === 'football' ? `Football · ${data.title}` : data.analysis_mode === 'gaming' ? `🎮 Gaming · ${data.title}` : data.title,
            duration_pref,
            clip_count: data.clips?.length || 0,
            analyzed_at,
            thumbnail: thumb,
            url: itemUrl,
            source_type: sourceType,
            video_url: data.video_url,
            range_suffix,
            summary: data.summary || '',
            clip_titles,
            key_quotes
          });
        } catch (_) {
          // Skip malformed entries
        }
      }
    }
    // Sort by most recent first
    entries.sort((a, b) => new Date(b.analyzed_at).getTime() - new Date(a.analyzed_at).getTime());
    setHistory(entries);
  };

  // Load history on mount
  useEffect(() => {
    refreshHistory();
  }, []);

  const loadFromHistory = (entry: HistoryEntry) => {
    const rangeSuffix = entry.range_suffix || '';
    const cacheKey = `cheat_clip_cache_${entry.video_id}_${entry.duration_pref}${rangeSuffix}`;
    const raw = localStorage.getItem(cacheKey);
    if (!raw) return;
    try {
      const data: AnalyzeResponse = JSON.parse(raw);
      setAnalysisMode(data.analysis_mode || 'regular');
      setFootballVersions(data.football_versions || 1);

      const isGDrive = data.source_type === 'gdrive' || entry.source_type === 'gdrive' || entry.video_id.startsWith('gdrive_');
      const isUpload = data.source_type === 'upload' || entry.source_type === 'upload' || entry.video_id.startsWith('upload_');

      if (isGDrive) {
        setSourceMode('gdrive');
        setAnalysisMode('regular');
        setUrl('');
        const gdriveIdMatch = entry.video_id.match(/gdrive_([a-zA-Z0-9_-]+)/);
        const gdriveId = gdriveIdMatch ? gdriveIdMatch[1] : '';
        const targetGDriveUrl = (entry.url && entry.url.includes('drive.google.com'))
          ? entry.url
          : (gdriveId ? `https://drive.google.com/file/d/${gdriveId}/view` : entry.video_id);
        setGdriveUrl(targetGDriveUrl);
        setUploadedVideoInfo(null);
        setUploadedVideoFile(null);
      } else if (isUpload) {
        setSourceMode('upload');
        setAnalysisMode('regular');
        setUrl('');
        setGdriveUrl('');
        setUploadedVideoInfo({
          videoId: data.video_id,
          filename: data.title || data.video_id,
          savedName: data.video_url?.replace('/api/video/', '') || data.video_id,
          duration: data.duration,
          videoUrl: data.video_url || `/api/video/${data.video_id}`,
          filePath: '',
          width: 1080,
          height: 1920
        });
        setUploadedVideoFile(null);
      } else {
        setSourceMode('youtube');
        setUrl(entry.url || `https://www.youtube.com/watch?v=${entry.video_id}`);
        setGdriveUrl('');
        setUploadedVideoInfo(null);
        setUploadedVideoFile(null);
      }

      setDurationPref((entry.duration_pref as '15s' | '30s' | '60s' | 'auto') || '30s');

      // Restore clip count mode
      if (entry.range_suffix?.includes('_clips_auto')) {
        setClipCountMode('auto');
      } else {
        const clipMatch = entry.range_suffix?.match(/_clips_(\d+)/);
        if (clipMatch) {
          setClipCountMode('custom');
          setTargetClipCount(Number(clipMatch[1]));
        }
      }

      // Restore subtitle source state
      if (entry.range_suffix?.includes('_manual')) {
        setSubtitlesSource('manual');
      } else {
        setSubtitlesSource('youtube');
      }

      // Restore transcript language if available in range_suffix
      if (entry.range_suffix?.includes('_lang_en')) {
        setTranscriptLanguage('en');
      } else if (entry.range_suffix?.includes('_lang_id')) {
        setTranscriptLanguage('id');
      }

      // Restore range inputs if they were custom
      if (entry.range_suffix) {
        const cleanRangeSuffix = entry.range_suffix.replace('_manual', '');
        const rangeMatch = cleanRangeSuffix.match(/_range_([^_]+)_([^_]+)/);
        if (rangeMatch) {
          setRangeType('custom');
          const startVal = rangeMatch[1];
          const endVal = rangeMatch[2];

          setCustomRangeStart(startVal !== '0' ? formatSeconds(Number(startVal)) : '');
          setCustomRangeEnd(endVal !== 'end' ? formatSeconds(Number(endVal)) : '');
        } else {
          setRangeType('entire');
          setCustomRangeStart('');
          setCustomRangeEnd('');
        }
      } else {
        setRangeType('entire');
        setCustomRangeStart('');
        setCustomRangeEnd('');
      }

      // Destroy any existing player immediately before state resets
      destroyPlayer();
      setWorkspaceStage('loading');
      setShowOriginalVideoDrawer(false);
      setLoading(true);
      setError(null);
      setResult(null);
      setActiveClip(null);
      setCurrentStep(1);
      setStepProgress({ 1: 100, 2: 0, 3: 0, 4: 0 });
      setOverallProgress(25);
      setLoadingDetails(t.loading.loadingFromHistory);
      setTimeout(() => {
        setCurrentStep(4);
        setStepProgress({ 1: 100, 2: 100, 3: 100, 4: 85 });
        setOverallProgress(90);
        setAiStage(t.loading.restoringHotspots);
        setAiDetail(t.loading.reconstructingTimestamps);
        setLoadingDetails(t.loading.reconstructingTimestamps);
        setTimeout(() => {
          setStepProgress({ 1: 100, 2: 100, 3: 100, 4: 100 });
          setOverallProgress(100);
          setResult(data);
          setLoading(false);
          setWorkspaceStage('results');
          setShowHistory(false);
          if (data.clips?.length > 0) setActiveClip(data.clips[0]);
          // Force recreate the player when drawer is opened or immediately if available
          setTimeout(() => initPlayer(data.video_id, true), 150);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }, 500);
      }, 600);
    } catch (_) {
      setToastMessage(t.form.historyLoadFailed);
      setTimeout(() => setToastMessage(null), 3000);
    }
  };

  const deleteHistoryEntry = (entry: HistoryEntry, e: React.MouseEvent) => {
    e.stopPropagation();
    const rangeSuffix = entry.range_suffix || '';
    const cacheKey = `cheat_clip_cache_${entry.video_id}_${entry.duration_pref}${rangeSuffix}`;
    const tsKey = `cheat_clip_ts_${entry.video_id}_${entry.duration_pref}${rangeSuffix}`;
    localStorage.removeItem(cacheKey);
    localStorage.removeItem(tsKey);
    refreshHistory();
    setToastMessage(t.form.removedFromHistory(entry.title));
    setTimeout(() => setToastMessage(null), 3000);
  };

  const clearAllHistory = () => {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && (key.startsWith('cheat_clip_cache_') || key.startsWith('cheat_clip_ts_'))) {
        toRemove.push(key);
      }
    }
    toRemove.forEach(k => localStorage.removeItem(k));
    setHistory([]);
    setToastMessage(t.form.allHistoryCleared);
    setTimeout(() => setToastMessage(null), 3000);
  };

  const formatRelativeTime = (iso: string) => {
    const diff = Date.now() - new Date(iso).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return t.relativeTime.justNow;
    if (mins < 60) return t.relativeTime.minsAgo(mins);
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return t.relativeTime.hrsAgo(hrs);
    const days = Math.floor(hrs / 24);
    return t.relativeTime.daysAgo(days);
  };


  const destroyPlayer = () => {
    stopTracking();
    if (playerRef.current) {
      try {
        if (typeof playerRef.current.destroy === 'function') {
          playerRef.current.destroy();
        }
      } catch (e) {
        console.warn('Error destroying player:', e);
      }
      playerRef.current = null;
    }
    const container = document.getElementById('youtube-player-container');
    if (container) {
      container.innerHTML = '<div id="youtube-player"></div>';
    }
  };

  const initPlayer = (videoId: string, forceRecreate = false) => {
    if (document.querySelector('.football-results-summary')) { destroyPlayer(); return; }
    if (!videoId || videoId.startsWith('upload_') || videoId.startsWith('gdrive_')) {
      return;
    }
    // If player already exists and we're not forcing recreate, try to load new video
    if (!forceRecreate && playerRef.current && typeof playerRef.current.loadVideoById === 'function') {
      try {
        playerRef.current.loadVideoById(videoId);
        return;
      } catch (e) {
        console.error('Failed to load video on existing player, will recreate...', e);
      }
    }

    // Ensure target container is rendered in the DOM before instantiating the player.
    // Only instantiate when Original Video Drawer is actually mounted.
    const container = document.getElementById('youtube-player-container');
    if (!container) {
      return;
    }

    // Destroy any stale player first
    if (playerRef.current) {
      destroyPlayer();
    }

    // Create player if YT API is loaded
    if (window.YT && window.YT.Player) {
      if (!document.getElementById('youtube-player')) {
        container.innerHTML = '<div id="youtube-player"></div>';
      }
      try {
        playerRef.current = new window.YT.Player('youtube-player', {
          videoId: videoId,
          playerVars: {
            autoplay: 0,
            modestbranding: 1,
            rel: 0,
            controls: 1,
            fs: 1,
          },
          events: {
            onReady: () => {
              console.log('YouTube Player Ready');
            },
            onStateChange: (event: any) => {
              // YT.PlayerState.PLAYING = 1
              if (event.data === 1) {
                startTracking();
              } else {
                stopTracking();
                // Update currentTime on pause/stop to sync cursor
                if (playerRef.current && playerRef.current.getCurrentTime) {
                  setCurrentTime(playerRef.current.getCurrentTime());
                }
              }
            },
          },
        });
      } catch (err) {
        console.error('Error instantiating YouTube Player:', err);
        // Fallback retry in case of transient iframe injection issues
        setTimeout(() => initPlayer(videoId, forceRecreate), 300);
      }
    } else {
      // Try again in 200ms if global window.YT is not ready yet
      setTimeout(() => initPlayer(videoId, forceRecreate), 200);
    }
  };

  const startTracking = () => {
    stopTracking();
    trackingInterval.current = window.setInterval(() => {
      if (playerRef.current && typeof playerRef.current.getCurrentTime === 'function') {
        setCurrentTime(playerRef.current.getCurrentTime());
      }
    }, 200);
  };

  const stopTracking = () => {
    if (trackingInterval.current !== null) {
      clearInterval(trackingInterval.current);
      trackingInterval.current = null;
    }
  };

  const handleSeek = (seconds: number) => {
    if (directVideoPlayerRef.current) {
      const vid = directVideoPlayerRef.current;
      setCurrentTime(seconds);
      if (vid.readyState >= 1) {
        vid.currentTime = seconds;
        vid.play().catch(() => {});
      } else {
        const onLoaded = () => {
          vid.currentTime = seconds;
          vid.play().catch(() => {});
          vid.removeEventListener('loadedmetadata', onLoaded);
        };
        vid.addEventListener('loadedmetadata', onLoaded);
        vid.load();
      }
      return;
    }
    if (playerRef.current && typeof playerRef.current.seekTo === 'function') {
      playerRef.current.seekTo(seconds, true);
      setCurrentTime(seconds);
      // If paused, play it
      if (playerRef.current.getPlayerState() !== 1) {
        playerRef.current.playVideo();
      }
    }
  };

  const playClip = (clip: ViralClip) => {
    setActiveClip(clip);
    setShowOriginalVideoDrawer(true);
    setTimeout(() => {
      if (result?.video_id && !playerRef.current && !directVideoPlayerRef.current) {
        initPlayer(result.video_id);
      }
      handleSeek(clip.start_time);
    }, 120);

    if (clipEndIntervalRef.current !== null) {
      clearInterval(clipEndIntervalRef.current);
    }

    // Automatically stop video at end time (optional user experience feature)
    // We can monitor playback and pause if it goes past end_time
    const intervalId = window.setInterval(() => {
      let curr = 0;
      if (directVideoPlayerRef.current) {
        curr = directVideoPlayerRef.current.currentTime;
        if (curr >= clip.end_time) {
          directVideoPlayerRef.current.pause();
          clearInterval(intervalId);
          if (clipEndIntervalRef.current === intervalId) {
            clipEndIntervalRef.current = null;
          }
        }
      } else if (playerRef.current && typeof playerRef.current.getCurrentTime === 'function') {
        curr = playerRef.current.getCurrentTime();
        if (curr >= clip.end_time) {
          playerRef.current.pauseVideo();
          clearInterval(intervalId);
          if (clipEndIntervalRef.current === intervalId) {
            clipEndIntervalRef.current = null;
          }
        }
      } else {
        clearInterval(intervalId);
        if (clipEndIntervalRef.current === intervalId) {
          clipEndIntervalRef.current = null;
        }
      }
    }, 300);

    clipEndIntervalRef.current = intervalId;
  };

  const isGoogleDriveUrl = (urlStr: string): boolean => {
    if (!urlStr) return false;
    return /(?:drive\.google\.com|docs\.google\.com|drive\.usercontent\.google\.com)/i.test(urlStr.trim());
  };

  const extractGoogleDriveId = (urlStr: string): string | null => {
    if (!urlStr) return null;
    const trimmed = urlStr.trim();
    const patterns = [
      /\/file\/d\/([a-zA-Z0-9_-]{20,})/,
      /[?&]id=([a-zA-Z0-9_-]{20,})/,
      /drive\.google\.com\/uc\?.*id=([a-zA-Z0-9_-]{20,})/,
      /drive\.google\.com\/open\?id=([a-zA-Z0-9_-]{20,})/,
    ];
    for (const pattern of patterns) {
      const match = trimmed.match(pattern);
      if (match && match[1]) return match[1];
    }
    if (/^[a-zA-Z0-9_-]{25,45}$/.test(trimmed)) {
      return trimmed;
    }
    return null;
  };

  const extractVideoId = (urlStr: string): string | null => {
    if (!urlStr) return null;
    const trimmed = urlStr.trim();
    if (isGoogleDriveUrl(trimmed)) {
      const gId = extractGoogleDriveId(trimmed);
      return gId ? `gdrive_${gId}` : null;
    }
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
      return trimmed;
    }
    const patterns = [
      /[?&]v=([a-zA-Z0-9_-]{11})/,
      /(?:youtu\.be\/|(?:www\.|m\.)?youtube(?:-nocookie)?\.com\/(?:embed|v|shorts|live)\/)([a-zA-Z0-9_-]{11})/,
      /(?:v=|\/v\/|embed\/|shorts\/|live\/|youtu\.be\/|\/embed\/|\/watch\?v=|\/watch\?.+&v=)([a-zA-Z0-9_-]{11})/
    ];
    for (const pattern of patterns) {
      const match = trimmed.match(pattern);
      if (match && match[1]) {
        return match[1];
      }
    }
    return null;
  };

  const handleAnalyze = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();

    if (sourceMode === 'upload') {
      if (!uploadedVideoFile && !uploadedVideoInfo) {
        setError(t.errors.chooseVideoFilePrompt);
        return;
      }
    } else if (sourceMode === 'gdrive') {
      if (!gdriveUrl.trim()) return;
      if (!isGoogleDriveUrl(gdriveUrl)) {
        setError('Please enter a valid Google Drive video sharing link (e.g. https://drive.google.com/file/d/...)');
        return;
      }
    } else {
      if (!url.trim()) return;
    }

    // Require an API key before making any request
    if (aiProvider === 'chatgpt' && !chatgpt.ready) {
      setWorkspaceStage('setup');
      setShowAdvancedSetup(true);
      setError(language === 'id' ? 'Hubungkan ChatGPT dan pilih model terlebih dahulu.' : 'Connect ChatGPT and select an available model first.');
      return;
    }
    if (aiProvider === 'gemini' && !apiKey.trim()) {
      setWorkspaceStage('setup');
      setShowAdvancedSetup(true);
      setError(t.errors.apiKeyRequired);
      return;
    }

    let rangeStartSecs: number | undefined = undefined;
    let rangeEndSecs: number | undefined = undefined;

    if (!footballMode && rangeType === 'custom') {
      const parsedStart = parseTimeToSeconds(customRangeStart);
      const parsedEnd = parseTimeToSeconds(customRangeEnd);

      if (customRangeStart.trim() && parsedStart === null) {
        setError(t.errors.invalidStart);
        return;
      }
      if (customRangeEnd.trim() && parsedEnd === null) {
        setError(t.errors.invalidEnd);
        return;
      }

      if (parsedStart !== null) rangeStartSecs = parsedStart;
      if (parsedEnd !== null) rangeEndSecs = parsedEnd;

      if (rangeStartSecs !== undefined && rangeEndSecs !== undefined && rangeStartSecs >= rangeEndSecs) {
        setError(t.errors.startLessThanEnd);
        return;
      }
    }

    if (!footballMode && subtitlesSource === 'manual' && !manualSubtitlesContent.trim()) {
      setError(t.errors.chooseSubtitleFile);
      return;
    }

    const rangeSuffix = (rangeStartSecs !== undefined || rangeEndSecs !== undefined)
      ? `_range_${rangeStartSecs ?? 0}_${rangeEndSecs ?? 'end'}`
      : '';
    const manualSuffix = subtitlesSource === 'manual' ? '_manual' : '';

    // Determine target video identifier
    let targetAnalyzeUrl = sourceMode === 'gdrive' ? gdriveUrl.trim() : url.trim();
    let videoId = extractVideoId(targetAnalyzeUrl);
    let currentVideoInfo = uploadedVideoInfo;

    if (sourceMode === 'upload') {
      setWorkspaceStage('loading');
      setShowOriginalVideoDrawer(false);
      setLoading(true);
      setError(null);
      setResult(null);
      setActiveClip(null);
      setCurrentStep(1);
      setStepProgress({ 1: 20, 2: 0, 3: 0, 4: 0 });
      setOverallProgress(5);
      setActiveProcessingModel(effectiveModel);

      if (!currentVideoInfo && uploadedVideoFile) {
        setIsUploadingVideo(true);
        setLoadingDetails(t.form.uploadingVideo);
        setAiStage('Extracting Audio for AI');
        setAiDetail(`Extracting lightweight audio track in browser from ${uploadedVideoFile.name}...`);

        try {
          const { audioFile, metadata } = await extractAudioFromVideoClient(uploadedVideoFile, (stage) => {
            setAiDetail(stage);
          });

          setAiStage('Uploading AI Audio');
          setAiDetail(`Uploading compressed audio track (${(audioFile.size / (1024 * 1024)).toFixed(1)} MB)...`);

          // Upload lightweight audio file (.wav) to /api/upload-video
          const upData = await new Promise<any>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', '/api/upload-video');
            xhr.upload.onprogress = (event) => {
              if (event.lengthComputable && event.total > 0) {
                const pct = Math.round((event.loaded / event.total) * 100);
                const loadedMb = (event.loaded / (1024 * 1024)).toFixed(1);
                const totalMb = (event.total / (1024 * 1024)).toFixed(1);
                setAiDetail(`Uploading audio track (${pct}% — ${loadedMb}/${totalMb} MB)...`);
                setStepProgress(prev => ({ ...prev, 1: Math.min(95, pct) }));
              }
            };
            xhr.onload = () => {
              if (xhr.status >= 200 && xhr.status < 300) {
                try {
                  resolve(JSON.parse(xhr.responseText));
                } catch {
                  reject(new Error('Invalid JSON response from upload server'));
                }
              } else {
                try {
                  const errJson = JSON.parse(xhr.responseText);
                  reject(new Error(errJson.detail || 'Failed to upload audio file'));
                } catch {
                  reject(new Error(`Upload failed with status code ${xhr.status}`));
                }
              }
            };
            xhr.onerror = () => reject(new Error('Network error during audio upload'));
            xhr.onabort = () => reject(new Error('Audio upload cancelled'));

            const formData = new FormData();
            formData.append('file', audioFile);
            formData.append('client_duration', String(metadata.duration || 0));
            formData.append('client_width', String(metadata.width || 1920));
            formData.append('client_height', String(metadata.height || 1080));
            formData.append('original_filename', uploadedVideoFile.name);
            xhr.send(formData);
          });

          currentVideoInfo = {
            videoId: upData.video_id,
            filename: uploadedVideoFile.name,
            savedName: upData.saved_name,
            duration: upData.duration || metadata.duration,
            videoUrl: metadata.objectUrl, // Direct local Blob URL for in-browser video playback!
            filePath: upData.file_path,
            width: metadata.width || upData.width || 1920,
            height: metadata.height || upData.height || 1080,
          };
          setUploadedVideoInfo(currentVideoInfo);
          setIsUploadingVideo(false);
        } catch (uploadErr: any) {
          setIsUploadingVideo(false);
          setLoading(false);
          setWorkspaceStage('setup');
          setError(uploadErr.message || 'Failed to extract or upload audio');
          return;
        }
      }

      if (currentVideoInfo) {
        targetAnalyzeUrl = currentVideoInfo.savedName || currentVideoInfo.videoId;
        videoId = currentVideoInfo.videoId;
      }
    }

    // Check localStorage cache first to avoid redundant API/Gemini processing (for YouTube URLs)
    if (sourceMode === 'youtube' && videoId) {
      const promptSuffix = customPrompt.trim() ? `_prompt_${customPrompt.trim().replace(/[^a-zA-Z0-9]/g, '_')}` : '';
      const modelSuffix = `_model_${effectiveModel}${providerCacheSuffix}`;
      const clipsSuffix = clipCountMode === 'auto' ? '_clips_auto' : `_clips_${targetClipCount}`;
      const langSuffix = subtitlesSource === 'youtube' ? `_lang_${transcriptLanguage}` : '';
      const cacheKey = `cheat_clip_cache_${videoId}_${effectiveDuration}${modeSuffix}${modelSuffix}${clipsSuffix}${promptSuffix}${rangeSuffix}${manualSuffix}${langSuffix}`;

      const cachedData = localStorage.getItem(cacheKey);
      if (cachedData) {
        try {
          const parsedData: AnalyzeResponse = JSON.parse(cachedData);

          setWorkspaceStage('loading');
          setShowOriginalVideoDrawer(false);
          setLoading(true);
          setError(null);
          setResult(null);
          setActiveClip(null);
          setCurrentStep(1);
          setStepProgress({ 1: 100, 2: 0, 3: 0, 4: 0 });
          setOverallProgress(25);
          setLoadingDetails('Checking cache... Found matching clip analysis in memory!');

          await new Promise(r => setTimeout(r, 300));
          setCurrentStep(2);
          setStepProgress({ 1: 100, 2: 100, 3: 0, 4: 0 });
          setOverallProgress(50);
          setLoadingDetails('Loading cached audience interest heatmap points...');
          await new Promise(r => setTimeout(r, 300));
          setCurrentStep(3);
          setStepProgress({ 1: 100, 2: 100, 3: 100, 4: 0 });
          setOverallProgress(75);
          setLoadingDetails(subtitlesSource === 'manual' ? 'Loading manual subtitles and transcript...' : 'Loading native subtitles and transcript...');
          await new Promise(r => setTimeout(r, 300));
          setCurrentStep(4);
          setStepProgress({ 1: 100, 2: 100, 3: 100, 4: 100 });
          setOverallProgress(100);
          setAiStage('Restoring Cached Highlights');
          setAiDetail('Reconstructing engagement timestamps, viral hooks, and social metadata from memory...');
          setLoadingDetails('Reconstructing viral hotspots...');
          await new Promise(r => setTimeout(r, 250));

          setResult(parsedData);
          setLoading(false);
          setWorkspaceStage('results');

          if (parsedData.clips && parsedData.clips.length > 0) {
            setActiveClip(parsedData.clips[0]);
          }

          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        } catch (e) {
          console.warn('Failed to parse cached clip data, requesting fresh analysis:', e);
        }
      }
    }

    setWorkspaceStage('loading');
    setShowOriginalVideoDrawer(false);
    setLoading(true);
    setError(null);
    setResult(null);
    setActiveClip(null);
    setCurrentStep(1);
    setStepProgress({ 1: 20, 2: 0, 3: 0, 4: 0 });
    setOverallProgress(5);
    const isGDrive = isGoogleDriveUrl(targetAnalyzeUrl);
    setAiStage(isGDrive ? 'Connecting to Google Drive' : 'Initializing Analysis Pipeline');
    setAiDetail(sourceMode === 'upload' ? 'Inspecting local video container & audio track...' : isGDrive ? 'Connecting to Google Drive and resolving video...' : 'Connecting to YouTube and resolving media stream metadata...');
    setActiveProcessingModel(effectiveModel);
    setLoadingDetails(sourceMode === 'upload' ? 'Inspecting local video file...' : isGDrive ? 'Connecting to Google Drive...' : 'Connecting to YouTube...');

    let resultData: AnalyzeResponse | null = null;

    try {
      const userCookies = getStoredCookies();
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: targetAnalyzeUrl,
          duration: effectiveDuration,
          analysis_mode: analysisMode,
          football_versions: footballVersions,
          provider: aiProvider,
          chatgpt_account_id: aiProvider === 'chatgpt' ? chatgpt.status.account_id : undefined,
          api_key: aiProvider === 'gemini' ? apiKey.trim() || undefined : undefined,
          model: effectiveModel,
          custom_prompt: customPrompt.trim() || undefined,
          range_start: rangeStartSecs,
          range_end: rangeEndSecs,
          subtitles: subtitlesSource === 'manual' ? manualSubtitlesContent : undefined,
          subtitles_filename: subtitlesSource === 'manual' ? manualSubtitlesFileName : undefined,
          transcript_language: footballMode ? language : (subtitlesSource === 'youtube' ? transcriptLanguage : undefined),
          target_clip_count: clipCountMode === 'auto' ? 'auto' : targetClipCount,
          cookies: userCookies || undefined,
        }),
      });

      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        throw new Error(typeof failure.detail === 'string' ? failure.detail : `Analysis failed (${response.status}).`);
      }
      if (!response.body) throw new Error('No response stream from server.');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let streamDone = false;

      while (!streamDone) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        // SSE events are separated by double newlines
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';

        for (const part of parts) {
          for (const line of part.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            let event: any;
            try { event = JSON.parse(line.slice(6)); } catch { continue; }

            if (event.error) {
              throw new Error(event.error);
            } else if (event.done) {
              resultData = event.result as AnalyzeResponse;
              setStepProgress({ 1: 100, 2: 100, 3: 100, 4: 100 });
              setOverallProgress(100);
              streamDone = true;
              break;
            } else {
              if (event.step !== undefined) {
                const s = Number(event.step);
                setCurrentStep(s);
                setStepProgress(prev => {
                  const updated = { ...prev };
                  for (let prevStep = 1; prevStep < s; prevStep++) {
                    updated[prevStep] = 100;
                  }
                  if (event.step_progress !== undefined) {
                    updated[s] = Math.max(updated[s] || 0, Number(event.step_progress));
                  }
                  return updated;
                });
              }
              if (event.overall_progress !== undefined) {
                setOverallProgress(Number(event.overall_progress));
              }
              if (event.stage) {
                setAiStage(event.stage);
              }
              if (event.detail) {
                setAiDetail(event.detail);
              }
              if (event.model) {
                setActiveProcessingModel(event.model);
              }
              if (event.message) {
                setLoadingDetails(event.message);
              }
            }
          }
          if (streamDone) break;
        }
      }

      // Flush remaining data in decoder and parse trailing buffer
      buffer += decoder.decode();
      if (!resultData && buffer.trim()) {
        const parts = buffer.split('\n\n');
        for (const part of parts) {
          for (const line of part.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              const event = JSON.parse(line.slice(6));
              if (event.error) throw new Error(event.error);
              if (event.done && event.result) {
                resultData = event.result as AnalyzeResponse;
                setStepProgress({ 1: 100, 2: 100, 3: 100, 4: 100 });
                setOverallProgress(100);
                break;
              }
            } catch (err: any) {
              if (err.message && !err.message.includes('JSON')) throw err;
            }
          }
          if (resultData) break;
        }
      }

      if (!resultData) {
        throw new Error('Connection to the server was closed before analysis completed. On mobile devices, ensure your browser screen stays awake and network is stable, then try again.');
      }

      // Cache the successful response safely (handling mobile Safari quota limits)
      if (resultData.video_id) {
        try {
          const promptSuffix = customPrompt.trim() ? `_prompt_${customPrompt.trim().replace(/[^a-zA-Z0-9]/g, '_')}` : '';
          const modelSuffix = `_model_${effectiveModel}${providerCacheSuffix}`;
          const clipsSuffix = clipCountMode === 'auto' ? '_clips_auto' : `_clips_${targetClipCount}`;
          const langSuffix = subtitlesSource === 'youtube' ? `_lang_${transcriptLanguage}` : '';
          const targetCacheKey = `cheat_clip_cache_${resultData.video_id}_${effectiveDuration}${modeSuffix}${modelSuffix}${clipsSuffix}${promptSuffix}${rangeSuffix}${manualSuffix}${langSuffix}`;
          const tsKey = `cheat_clip_ts_${resultData.video_id}_${effectiveDuration}${modeSuffix}${modelSuffix}${clipsSuffix}${promptSuffix}${rangeSuffix}${manualSuffix}${langSuffix}`;
          
          // Ensure persisted cache stores durable server URL, not temporary blob URL
          const persistData = {
            ...resultData,
            video_url: resultData.video_url?.startsWith('blob:')
              ? (currentVideoInfo?.savedName ? `/api/video/${currentVideoInfo.savedName}` : `/api/video/${resultData.video_id}`)
              : resultData.video_url
          };
          localStorage.setItem(targetCacheKey, JSON.stringify(persistData));
          localStorage.setItem(tsKey, new Date().toISOString());
          refreshHistory();
        } catch (storageErr) {
          console.warn('Could not cache analysis to localStorage (likely quota limit on mobile device):', storageErr);
        }
      }

      // For direct video preview on local upload, preserve the fast in-memory objectUrl
      if (sourceMode === 'upload' && currentVideoInfo) {
        if (currentVideoInfo.videoUrl) {
          resultData.video_url = currentVideoInfo.videoUrl;
        } else if (!resultData.video_url || resultData.video_url.endsWith('.wav')) {
          resultData.video_url = currentVideoInfo.savedName ? `/api/video/${currentVideoInfo.savedName}` : `/api/video/${currentVideoInfo.videoId}`;
        }
      }

      setResult(resultData);
      setLoading(false);
      setWorkspaceStage('results');

      if (resultData.clips?.length > 0) setActiveClip(resultData.clips[0]);
      window.scrollTo({ top: 0, behavior: 'smooth' });

    } catch (err: any) {
      const msg = String(err?.message || '');
      if (
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError') ||
        msg.includes('503') ||
        msg.includes('ECONNREFUSED') ||
        msg.includes('server on port 8000') ||
        msg.includes('not running')
      ) {
        setError(
          ' Backend API Server is unreachable (Port 8000).\n' +
          'Please ensure the full app is running in your terminal (`npm run dev`).\n' +
          'If Python dependencies were not installed yet, run: `pip install -r requirements.txt`'
        );
      } else {
        setError(msg || 'An unexpected error occurred during analysis.');
      }
      setLoading(false);
      setWorkspaceStage('setup');
    }
  };

  const formatSeconds = (secs: number) => {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = Math.floor(secs % 60);
    if (h > 0) {
      return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  const extractHashtagsAndText = (summary: string) => {
    if (!summary) return { text: '', hashtags: [] as string[] };
    const hashtagRegex = /#\w+/g;
    const hashtags = (summary.match(hashtagRegex) || []).map(tag => tag.toLowerCase());
    const text = summary.replace(hashtagRegex, '').replace(/\s+/g, ' ').trim();
    return { text, hashtags };
  };

  const handleCopyText = (text: string, label: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setToastMessage(t.results.copiedGeneralToast(label));
      setTimeout(() => {
        setToastMessage(null);
      }, 3000);
    });
  };

  const handleRefreshPlayer = () => {
    if (!result) return;
    const isDirect = Boolean(
      result.video_url ||
      result.source_type === 'upload' ||
      result.source_type === 'gdrive' ||
      result.video_id?.startsWith('upload_') ||
      result.video_id?.startsWith('gdrive_')
    );
    if (isDirect) {
      if (directVideoPlayerRef.current) {
        directVideoPlayerRef.current.load();
        directVideoPlayerRef.current.currentTime = currentTime;
        directVideoPlayerRef.current.play().catch(() => {});
      }
    } else {
      initPlayer(result.video_id, true);
    }
  };

  const handleDownloadRawVideo = async (forceProceed?: boolean | React.MouseEvent) => {
    if (!result || !result.video_id) return;

    // For local upload with uploaded video file, trigger immediate direct browser download
    if (sourceMode === 'upload' && uploadedVideoFile) {
      triggerBrowserDownload(uploadedVideoFile, uploadedVideoFile.name);
      setToastMessage(`${t.rawDownload.completedToast} (${uploadedVideoFile.name})`);
      return;
    }

    const isForced = forceProceed === true;

    if (!isForced && isCurrentVideoYouTube() && !hasStoredCookies()) {
      const skipped = sessionStorage.getItem('cheatclip_skip_cookie_warning') === 'true';
      if (!skipped) {
        setCookieWarningState({
          isOpen: true,
          actionType: 'download',
          onProceed: () => {
            setCookieWarningState(prev => ({ ...prev, isOpen: false }));
            handleDownloadRawVideo(true);
          }
        });
        return;
      }
    }

    const targetUrl = (result.video_url && !result.video_url.startsWith('blob:'))
      ? result.video_url
      : (result.video_id?.startsWith('gdrive_') || result.video_id?.startsWith('upload_'))
        ? `/api/video/${result.video_id}`
        : (url.trim() ? url.trim() : `https://www.youtube.com/watch?v=${result.video_id}`);
    setIsDownloadingRaw(true);
    setRawDownloadProgress({
      jobId: '',
      status: 'starting',
      percent: 0,
      downloaded: '',
      total: '',
      speed: '',
      eta: ''
    });
    setToastMessage(t.rawDownload.initiatingToast);

    try {
      const userCookies = getStoredCookies();
      const res = await fetch("/api/download-raw-video", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          video_url: targetUrl,
          video_id: result.video_id,
          title: result.title,
          cookies: userCookies || undefined,
        })
      });
      const startData = await res.json();
      if (!res.ok || !startData.job_id) {
        throw new Error(startData.detail || t.rawDownload.failedToast);
      }

      const jobId = startData.job_id;
      setRawDownloadProgress({
        jobId,
        status: 'downloading',
        percent: 0,
        downloaded: '',
        total: '',
        speed: '',
        eta: ''
      });

      // Poll download progress every 750ms
      await new Promise<void>((resolve, reject) => {
        const intervalId = setInterval(async () => {
          try {
            const statusRes = await fetch(`/api/download-raw-status/${jobId}`);
            if (!statusRes.ok) {
              clearInterval(intervalId);
              reject(new Error(t.rawDownload.failedToast));
              return;
            }
            const statusData = await statusRes.json();
            setRawDownloadProgress({
              jobId,
              status: statusData.status,
              percent: statusData.progress_percent || 0,
              downloaded: statusData.downloaded || '',
              total: statusData.total || '',
              speed: statusData.speed || '',
              eta: statusData.eta || '',
              downloadUrl: statusData.download_url,
              filename: statusData.filename,
              error: statusData.error
            });

            if (statusData.status === 'ready') {
              clearInterval(intervalId);
              setToastMessage(t.rawDownload.completedToast);
              const a = document.createElement("a");
              a.href = statusData.download_url || `/api/download-rendered/${statusData.filename}`;
              a.download = statusData.filename || `${result.title || result.video_id} (Full Video).mp4`;
              document.body.appendChild(a);
              a.click();
              a.remove();
              setTimeout(() => {
                setIsDownloadingRaw(false);
                setRawDownloadProgress(null);
              }, 4000);
              resolve();
            } else if (statusData.status === 'failed') {
              clearInterval(intervalId);
              setIsDownloadingRaw(false);
              reject(new Error(statusData.error || t.rawDownload.failedToast));
            }
          } catch (pollErr) {
            clearInterval(intervalId);
            setIsDownloadingRaw(false);
            reject(pollErr);
          }
        }, 750);
      });
    } catch (err: any) {
      setError(err.message || t.rawDownload.failedToast);
      setIsDownloadingRaw(false);
      setRawDownloadProgress(null);
    }
  };

  const handleApplyAdjustedClipToResults = (adjustedClip: ViralClip) => {
    if (result && result.clips && trimmerClip) {
      setResult(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          clips: prev.clips.map(c =>
            (c.start_time === trimmerClip.start_time && c.end_time === trimmerClip.end_time)
              ? adjustedClip
              : c
          )
        };
      });
    }
  };

  const handleDownloadRawClip = async (clip: ViralClip, e?: React.MouseEvent, forceProceed = false) => {
    if (e) e.stopPropagation();
    if (!result || !result.video_id) return;

    // For local upload with uploaded video file, slice and download directly in browser via WASM
    if (sourceMode === 'upload' && uploadedVideoFile) {
      const clipKey = `${clip.start_time}_${clip.end_time}`;
      if (clipDownloadStates[clipKey]?.status === 'downloading') return;

      setClipDownloadStates(prev => ({
        ...prev,
        [clipKey]: { status: 'downloading' }
      }));
      setToastMessage(`${t.results.downloadingRawClip} "${clip.title}"`);

      try {
        const rawSourceUrl = URL.createObjectURL(uploadedVideoFile);
        const blob = await renderClipClientSide({
          videoSourceUrl: rawSourceUrl,
          startTime: clip.start_time,
          endTime: clip.end_time,
          aspectRatio: '16:9',
          backgroundStyle: 'crop',
          titleText: undefined,
          fileName: `${clip.title}.mp4`,
        });
        triggerBrowserDownload(blob, `${clip.title} (raw).mp4`);
        URL.revokeObjectURL(rawSourceUrl);
        setClipDownloadStates(prev => ({
          ...prev,
          [clipKey]: { status: 'ready' }
        }));
        setToastMessage(` ${clip.title} (raw)`);
        setTimeout(() => {
          setClipDownloadStates(prev => ({
            ...prev,
            [clipKey]: { status: 'idle' }
          }));
        }, 4000);
      } catch (err: any) {
        setClipDownloadStates(prev => ({
          ...prev,
          [clipKey]: { status: 'idle' }
        }));
        setToastMessage(`Failed to export raw clip: ${err?.message || err}`);
      }
      return;
    }

    if (!forceProceed && isCurrentVideoYouTube() && !hasStoredCookies()) {
      const skipped = sessionStorage.getItem('cheatclip_skip_cookie_warning') === 'true';
      if (!skipped) {
        setCookieWarningState({
          isOpen: true,
          actionType: 'download',
          onProceed: () => {
            setCookieWarningState(prev => ({ ...prev, isOpen: false }));
            handleDownloadRawClip(clip, undefined, true);
          }
        });
        return;
      }
    }

    const clipKey = `${clip.start_time}_${clip.end_time}`;
    if (clipDownloadStates[clipKey]?.status === 'downloading') return;

    setClipDownloadStates(prev => ({
      ...prev,
      [clipKey]: { status: 'downloading' }
    }));
    setToastMessage(`${t.results.downloadingRawClip} "${clip.title}"`);

    const targetUrl = (result.video_url && !result.video_url.startsWith('blob:'))
      ? result.video_url
      : (result.video_id?.startsWith('gdrive_') || result.video_id?.startsWith('upload_'))
        ? `/api/video/${result.video_id}`
        : (url.trim() ? url.trim() : `https://www.youtube.com/watch?v=${result.video_id}`);

    try {
      const userCookies = getStoredCookies();
      const res = await fetch("/api/download-raw-clip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          video_url: targetUrl,
          video_id: result.video_id,
          start_time: clip.start_time,
          end_time: clip.end_time,
          title: clip.title,
          cookies: userCookies || undefined,
        })
      });

      const startData = await res.json();
      if (!res.ok || !startData.job_id) {
        throw new Error(startData.detail || "Failed to start clip download");
      }

      const jobId = startData.job_id;

      await new Promise<void>((resolve, reject) => {
        const intervalId = setInterval(async () => {
          try {
            const statusRes = await fetch(`/api/download-raw-clip-status/${jobId}`);
            if (!statusRes.ok) {
              clearInterval(intervalId);
              reject(new Error("Failed to get clip download status"));
              return;
            }
            const statusData = await statusRes.json();
            if (statusData.status === 'ready') {
              clearInterval(intervalId);
              setClipDownloadStates(prev => ({
                ...prev,
                [clipKey]: { status: 'ready' }
              }));
              setToastMessage(` ${clip.title} (raw)`);
              const a = document.createElement("a");
              a.href = statusData.download_url;
              a.download = statusData.filename || `${clip.title} (raw).mp4`;
              document.body.appendChild(a);
              a.click();
              a.remove();
              setTimeout(() => {
                setClipDownloadStates(prev => ({
                  ...prev,
                  [clipKey]: { status: 'idle' }
                }));
              }, 4000);
              resolve();
            } else if (statusData.status === 'failed') {
              clearInterval(intervalId);
              setClipDownloadStates(prev => ({
                ...prev,
                [clipKey]: { status: 'error', error: statusData.error }
              }));
              reject(new Error(statusData.error || "Clip download failed"));
            }
          } catch (pollErr) {
            clearInterval(intervalId);
            reject(pollErr);
          }
        }, 750);
      });
    } catch (err: any) {
      setClipDownloadStates(prev => ({
        ...prev,
        [clipKey]: { status: 'error', error: err.message }
      }));
      setError(err.message || "Failed to download clip");
    }
  };

  const handleCopyClip = (clip: ViralClip, e: React.MouseEvent) => {
    e.stopPropagation(); // Prevent card trigger
    let copyText = `CLIP: ${clip.title}
Timestamp: ${formatSeconds(clip.start_time)} - ${formatSeconds(clip.end_time)}
Virality Score: ${clip.virality_score}%

Transcript:
"${clip.transcript}"`;

    if (clip.key_quotes && clip.key_quotes.length > 0) {
      copyText += `\n\nKey Quotes:\n` + clip.key_quotes.map(q => `“${q}”`).join('\n');
    }
    if (clip.title_suggestion) {
      copyText += `\n\nTitle Suggestion: ${clip.title_suggestion}`;
    }
    if (clip.caption_suggestion) {
      const captionText = (() => {
        const lowercaseHashtags = (clip.hashtag_suggestion || '').toLowerCase();
        if (!lowercaseHashtags) return clip.caption_suggestion;
        if (clip.caption_suggestion.toLowerCase().includes(lowercaseHashtags)) return clip.caption_suggestion;
        return `${clip.caption_suggestion} ${lowercaseHashtags}`;
      })();
      copyText += `\n\nCaption Suggestion: ${captionText}`;
    }

    navigator.clipboard.writeText(copyText).then(() => {
      setToastMessage(t.results.copiedDetailsToast(clip.title));
      setTimeout(() => {
        setToastMessage(null);
      }, 3000);
    });
  };

  const handleCopyTimestamp = (clip: ViralClip, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const ts = `${formatSeconds(clip.start_time)} - ${formatSeconds(clip.end_time)}`;
    navigator.clipboard.writeText(ts).then(() => {
      setToastMessage(t.results.copiedTimestampToast(ts));
      setTimeout(() => setToastMessage(null), 3000);
    });
  };

  const handleCopyTimestampsFormat = (format: 'only' | 'with_title' | 'youtube', scope: 'all' | 'marked' = copyTimestampScope, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setCopyTimestampMenuTarget(null);
    if (!result || !result.clips || result.clips.length === 0) return;

    const targetClips = scope === 'marked'
      ? result.clips.filter(clip => !!markedClips[`${clip.start_time}_${clip.end_time}`])
      : result.clips;

    if (targetClips.length === 0) {
      if (scope === 'marked') {
        setToastMessage(t.results.noMarkedClipsToCopyToast);
      }
      return;
    }

    let text = '';
    if (format === 'only') {
      text = targetClips
        .map(clip => `${formatSeconds(clip.start_time)} - ${formatSeconds(clip.end_time)}`)
        .join('\n');
      if (scope === 'marked') {
        setToastMessage(t.results.copiedMarkedTimestampsOnlyToast(targetClips.length));
      } else {
        setToastMessage(t.results.copiedTimestampsOnlyToast(targetClips.length));
      }
    } else if (format === 'with_title') {
      text = targetClips
        .map(clip => `${formatSeconds(clip.start_time)} - ${formatSeconds(clip.end_time)} | ${clip.title}`)
        .join('\n');
      if (scope === 'marked') {
        setToastMessage(t.results.copiedMarkedTimestampsWithTitlesToast(targetClips.length));
      } else {
        setToastMessage(t.results.copiedTimestampsWithTitlesToast(targetClips.length));
      }
    } else if (format === 'youtube') {
      text = targetClips
        .map(clip => `${formatSeconds(clip.start_time)} ${clip.title}`)
        .join('\n');
      if (scope === 'marked') {
        setToastMessage(t.results.copiedMarkedTimestampsYoutubeToast(targetClips.length));
      } else {
        setToastMessage(t.results.copiedTimestampsYoutubeToast(targetClips.length));
      }
    }

    navigator.clipboard.writeText(text).then(() => {
      setTimeout(() => setToastMessage(null), 3000);
    });
  };

  const toggleTimestampMenu = (target: 'toolbar' | 'overview', e: React.MouseEvent) => {
    e.stopPropagation();
    setCopyTimestampMenuTarget(prev => prev === target ? null : target);
  };

  const renderTimestampFormatMenu = (align: 'left' | 'right' = 'right') => {
    const totalCount = result?.clips?.length || 0;
    const markedCount = (result?.clips || []).filter(
      clip => !!markedClips[`${clip.start_time}_${clip.end_time}`]
    ).length;
    const currentScopeCount = copyTimestampScope === 'marked' ? markedCount : totalCount;

    return (
      <div
        className="timestamp-dropdown-menu"
        onClick={(e) => e.stopPropagation()}
        style={{ [align]: 0 }}
      >
        {/* Scope Picker: All Clips vs Marked Only */}
        <div className="timestamp-scope-selector">
          <button
            type="button"
            className={`timestamp-scope-btn ${copyTimestampScope === 'all' ? 'active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              setCopyTimestampScope('all');
            }}
          >
            <span><Icon name="globe" />{t.results.copyScopeAll}</span>
            <span className="timestamp-scope-count">{totalCount}</span>
          </button>
          <button
            type="button"
            className={`timestamp-scope-btn scope-marked ${copyTimestampScope === 'marked' ? 'active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              setCopyTimestampScope('marked');
            }}
          >
            <span><Icon name="bookmark" />{t.results.copyScopeMarked}</span>
            <span className="timestamp-scope-count">{markedCount}</span>
          </button>
        </div>

        {/* Empty notice if marked is selected but no clips are marked */}
        {copyTimestampScope === 'marked' && markedCount === 0 && (
          <div className="timestamp-menu-empty-notice"><Icon name="warning" />{t.results.noMarkedClipsNotice}
          </div>
        )}

        <div style={{ padding: '0.2rem 0.6rem 0.15rem', fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          {t.results.copyScopeHeader(copyTimestampScope, currentScopeCount)}
        </div>

        <button
          type="button"
          className="timestamp-menu-item"
          onClick={(e) => handleCopyTimestampsFormat('only', copyTimestampScope, e)}
          disabled={copyTimestampScope === 'marked' && markedCount === 0}
          style={copyTimestampScope === 'marked' && markedCount === 0 ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
        >
          <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--secondary)', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
            {t.results.copyFormatOnlyTimestamps}
          </span>
          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontFamily: 'monospace' }}>
            {t.results.copyFormatOnlyTimestampsDesc}
          </span>
        </button>

        <button
          type="button"
          className="timestamp-menu-item"
          onClick={(e) => handleCopyTimestampsFormat('with_title', copyTimestampScope, e)}
          disabled={copyTimestampScope === 'marked' && markedCount === 0}
          style={copyTimestampScope === 'marked' && markedCount === 0 ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
        >
          <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--primary)', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
            {t.results.copyFormatWithTitles}
          </span>
          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontFamily: 'monospace' }}>
            {t.results.copyFormatWithTitlesDesc}
          </span>
        </button>

        <div style={{ height: '1px', background: "rgba(255, 255, 255, 0.06)", margin: '0.15rem 0' }} />

        <button
          type="button"
          className="timestamp-menu-item"
          onClick={(e) => handleCopyTimestampsFormat('youtube', copyTimestampScope, e)}
          disabled={copyTimestampScope === 'marked' && markedCount === 0}
          style={copyTimestampScope === 'marked' && markedCount === 0 ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
        >
          <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
            {t.results.copyFormatYoutube}
          </span>
          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontFamily: 'monospace' }}>
            {t.results.copyFormatYoutubeDesc}
          </span>
        </button>
      </div>
    );
  };

  const handleExportJSON = () => {
    if (!result) return;
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(result.clips, null, 2));
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute("download", `cheat_clip_pro_${result.video_id}.json`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();

    setToastMessage(t.results.downloadedJsonToast);
    setTimeout(() => setToastMessage(null), 3000);
  };

  const handleExportSRT = () => {
    if (!result || !result.transcript) {
      setToastMessage(t.results.noTranscriptToExport);
      setTimeout(() => setToastMessage(null), 3000);
      return;
    }
    
    const formatSRTTime = (secs: number): string => {
      const h = Math.floor(secs / 3600);
      const m = Math.floor((secs % 3600) / 60);
      const s = Math.floor(secs % 60);
      const ms = Math.floor((secs % 1) * 1000);
      return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')},${ms.toString().padStart(3, '0')}`;
    };

    let srtText = '';
    result.transcript.forEach((line, index) => {
      srtText += `${index + 1}\n`;
      srtText += `${formatSRTTime(line.start)} --> ${formatSRTTime(line.end)}\n`;
      srtText += `${line.text}\n\n`;
    });

    const dataStr = "data:text/plain;charset=utf-8," + encodeURIComponent(srtText);
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute("download", `cheat_clip_pro_${result.video_id}.srt`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();

    setToastMessage(t.results.downloadedSrtToast);
    setTimeout(() => setToastMessage(null), 3000);
  };

  const handleCopyAllMarkdown = () => {
    if (!result) return;
    let md = `# Viral Clips from "${result.title}"\n\n`;
    md += `**Overall Summary**: ${result.summary}\n\n`;
    result.clips.forEach((clip, index) => {
      md += `## ${index + 1}. ${clip.title} (${clip.virality_score}% Virality)\n`;
      md += `- **Timestamp**: ${formatSeconds(clip.start_time)} - ${formatSeconds(clip.end_time)} (Duration: ${formatSeconds(clip.end_time - clip.start_time)})\n`;
      if (clip.key_quotes && clip.key_quotes.length > 0) {
        md += `- **Key Quotes**:\n`;
        clip.key_quotes.forEach(q => md += `  - *"${q}"*\n`);
      }
      if (clip.title_suggestion) {
        md += `- **Title Suggestion**: ${clip.title_suggestion}\n`;
      }
      if (clip.caption_suggestion) {
        const captionText = (() => {
          const lowercaseHashtags = (clip.hashtag_suggestion || '').toLowerCase();
          if (!lowercaseHashtags) return clip.caption_suggestion;
          if (clip.caption_suggestion.toLowerCase().includes(lowercaseHashtags)) return clip.caption_suggestion;
          return `${clip.caption_suggestion} ${lowercaseHashtags}`;
        })();
        md += `- **Caption Suggestion**: ${captionText}\n`;
      }
      md += `- **Transcript**:\n  > ${clip.transcript.replace(/\n/g, '\n  > ')}\n\n`;
    });

    navigator.clipboard.writeText(md).then(() => {
      setToastMessage(t.results.copiedMarkdownToast);
      setTimeout(() => setToastMessage(null), 3000);
    });
  };

  // Filter clips based on query and virality filters
  const filteredClips = useMemo(() => {
    if (!result?.clips) return [];
    return result.clips.filter(clip => {
      const matchesSearch = searchQuery.trim() === '' ||
        clip.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
        clip.transcript.toLowerCase().includes(searchQuery.toLowerCase());

      const matchesVirality = viralityFilter === 'all' ||
        (viralityFilter === 'high' && clip.virality_score >= 90) ||
        (viralityFilter === 'medium' && clip.virality_score < 90) ||
        (viralityFilter === 'marked' && !!markedClips[`${clip.start_time}_${clip.end_time}`]);

      return matchesSearch && matchesVirality;
    });
  }, [result?.clips, searchQuery, viralityFilter, markedClips]);

  // Sort the filtered clips based on selected sortBy
  const sortedClips = useMemo(() => {
    return [...filteredClips].sort((a, b) => {
      if (sortBy === 'virality') {
        return b.virality_score - a.virality_score;
      } else if (sortBy === 'time') {
        return a.start_time - b.start_time;
      } else if (sortBy === 'duration') {
        return (b.end_time - b.start_time) - (a.end_time - a.start_time);
      } else if (sortBy === 'marked') {
        const aMarked = !!markedClips[`${a.start_time}_${a.end_time}`];
        const bMarked = !!markedClips[`${b.start_time}_${b.end_time}`];
        if (aMarked && !bMarked) return -1;
        if (!aMarked && bMarked) return 1;
        return b.virality_score - a.virality_score;
      }
      return 0;
    });
  }, [filteredClips, sortBy, markedClips]);

  // Filter history entries based on query (matches video title, url, id, summary, clip titles, and quotes)
  const filteredHistory = useMemo(() => {
    if (!historySearchQuery.trim()) return history;
    const q = historySearchQuery.trim().toLowerCase();
    return history.filter(entry => {
      const matchesVideoTitle = (entry.title || '').toLowerCase().includes(q);
      const matchesUrl = (entry.url || '').toLowerCase().includes(q) || (entry.video_id || '').toLowerCase().includes(q);
      const matchesDuration = (entry.duration_pref || '').toLowerCase().includes(q);
      const matchesSummary = (entry.summary || '').toLowerCase().includes(q);
      const matchesClips = (entry.clip_titles || []).some(t => t.toLowerCase().includes(q));
      const matchesQuotes = (entry.key_quotes || []).some(k => k.toLowerCase().includes(q));

      return matchesVideoTitle || matchesUrl || matchesDuration || matchesSummary || matchesClips || matchesQuotes;
    });
  }, [history, historySearchQuery]);

  // Smooth scroll active clip card into view in the sidebar list ONLY when activeClip changes
  const prevActiveClipKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeClip) return;
    const clipKey = `${activeClip.start_time}_${activeClip.end_time}`;
    if (prevActiveClipKeyRef.current === clipKey) return;
    prevActiveClipKeyRef.current = clipKey;

    if (sortedClips) {
      const index = sortedClips.findIndex(
        c => c.start_time === activeClip.start_time && c.end_time === activeClip.end_time
      );
      if (index !== -1) {
        const element = document.getElementById(`clip-card-${index}`);
        if (element) {
          element.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
    }
  }, [activeClip]);

  // Find current subtitle line with slight gap tolerance to prevent jitter
  const currentSubtitle = result?.transcript?.find(
    line => currentTime >= (line.start - 0.05) && currentTime <= (line.end + 0.25)
  );

  return (
    <div className="app-container">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="toast-msg" role="status" aria-live="polite">
          <Icon name="check" />
          <span className="toast-text">{toastMessage}</span>
          <button
            type="button"
            className="toast-close-btn"
            onClick={() => setToastMessage(null)}
            title="Dismiss notification"
            aria-label="Dismiss notification"
          >
            ✕
          </button>
        </div>
      )}

      {/* Header Area */}
      <header className="app-header">
        <div
          className="header-logo"
          onClick={() => { if (!loading) setWorkspaceStage('home'); }}
          style={{ cursor: loading ? 'default' : 'pointer' }}
          title={language === 'id' ? 'Kembali ke Beranda' : 'Back to Home'}
        >
          <span className="clipdons-mark" aria-hidden="true">
            <svg width="26" height="26" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path
                d="M11 6.5H18.5C25.4 6.5 30.5 11.4 30.5 18C30.5 24.6 25.4 29.5 18.5 29.5H9.5L13.5 24.5H18.2C22.4 24.5 25.3 21.8 25.3 18C25.3 14.2 22.4 11.5 18.2 11.5H11V6.5Z"
                fill="#FFFFFF"
              />
              <path
                d="M15.2 12.8C15.2 11.9 16.2 11.35 16.95 11.82L23.5 15.85C24.22 16.3 24.22 17.35 23.5 17.8L16.95 21.83C16.2 22.3 15.2 21.75 15.2 20.85V12.8Z"
                fill="#FACC15"
              />
            </svg>
          </span>
          <div>
            <div className="logo-title-row">
              <h1 className="logo-title">
                Clip<span className="logo-title-accent">Dons</span>
              </h1>
            </div>
            <p className="header-subtitle">AI Viral Video Studio</p>
          </div>
        </div>

        {/* Guided 4-Stage Step Navigation */}
        <nav className="workspace-navigation vizard-step-nav" aria-label="Alur Kerja">
          <button
            type="button"
            className={`vizard-step-pill ${workspaceStage === 'home' && !loading ? 'active' : ''}`}
            disabled={loading}
            onClick={() => setWorkspaceStage('home')}
          >
            <span className="step-num">1</span>
            <span>{language === 'id' ? 'Mulai' : 'Start'}</span>
          </button>
          <span className="step-sep">›</span>
          <button
            type="button"
            className={`vizard-step-pill ${workspaceStage === 'setup' && !loading ? 'active' : ''}`}
            disabled={loading}
            onClick={() => setWorkspaceStage('setup')}
          >
            <span className="step-num">2</span>
            <span>{language === 'id' ? 'Atur Klip' : 'Setup'}</span>
          </button>
          <span className="step-sep">›</span>
          <button
            type="button"
            className={`vizard-step-pill ${workspaceStage === 'results' && !loading ? 'active' : ''}`}
            disabled={loading || !result}
            onClick={() => { if (result) setWorkspaceStage('results'); }}
          >
            <span className="step-num">3</span>
            <span>{language === 'id' ? 'Hasil Klip' : 'Clips'}{result?.clips?.length ? ` (${result.clips.length})` : ''}</span>
          </button>
          <span className="step-sep">›</span>
          <button
            type="button"
            className={`vizard-step-pill ${workspaceStage === 'studio' && !loading ? 'active' : ''}`}
            disabled={loading || !result || !result.clips?.length}
            onClick={() => { if (result?.clips?.length) openStudioForClip(activeClip || result.clips[0]); }}
          >
            <span className="step-num">4</span>
            <span>{language === 'id' ? 'Studio Edit' : 'Studio'}</span>
          </button>
        </nav>

        <div className="header-nav" style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
          {(() => {
            const aiReady = aiProvider === 'chatgpt' ? chatgpt.ready : Boolean(apiKey.trim());
            return (
              <button
                type="button"
                className={`ai-status-pill ${aiReady ? 'ready' : 'needs-key'}`}
                disabled={loading}
                onClick={() => {
                  setWorkspaceStage('setup');
                  setShowAdvancedSetup(true);
                }}
                title={language === 'id' ? 'Atur AI Engine & API Key' : 'Configure AI Engine & API Key'}
              >
                <span>{aiReady ? '🤖' : '⚠️'}</span>
                <span>
                  {aiProvider === 'chatgpt'
                    ? (chatgpt.ready ? 'ChatGPT Siap' : 'Hubungkan ChatGPT')
                    : (apiKey.trim() ? 'Gemini Siap' : 'Isi API Key')}
                </span>
              </button>
            );
          })()}

          <button
            type="button"
            className="cookie-header-btn"
            onClick={() => setIsCookiesModalOpen(true)}
            style={{
              padding: '0.45rem 0.85rem',
              fontSize: '0.8rem',
              fontWeight: 600,
              borderRadius: '8px',
              background: hasCookies ? 'rgba(34, 197, 94, 0.15)' : "rgba(255, 255, 255, 0.06)",
              border: hasCookies ? '1px solid rgba(34, 197, 94, 0.45)' : "1px solid rgba(255, 255, 255, 0.06)",
              color: hasCookies ? "#18865b" : 'var(--text-secondary)',
              display: 'flex',
              alignItems: 'center',
              gap: '0.45rem',
              cursor: 'pointer',
              transition: 'all 0.2s ease',
              boxShadow: 'none'
            }}
            title={hasCookies ? t.header.cookiesTooltipActive : t.header.cookiesTooltipSetup}
          >
            <span><Icon name="key" />{t.header.cookiesBtn}</span>
            <span style={{ fontSize: '0.75rem', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
              {hasCookies ? (
                <>
                  <span style={{ color: "#18865b", fontSize: '0.85rem' }}>✓</span>
                  <span>{t.header.cookiesStatusActive}</span>
                </>
              ) : (
                <>
                  <span style={{ opacity: 0.5 }}>○</span>
                  <span>{t.header.cookiesStatusSetup}</span>
                </>
              )}
            </span>
          </button>
          <LanguageSwitcher />
        </div>
      </header>

      {/* STAGE 1: BEGINNER-FRIENDLY HERO HOME SCREEN (Vizard Flow) */}
      {workspaceStage === 'home' && !loading && (
        <section className="vizard-hero-section">
          <div className="vizard-hero-badge">
            <span>✨</span>
            <span>{language === 'id' ? 'Alur Mudah Untuk Pemula · 3 Langkah Jadi' : 'Beginner Friendly · Ready in 3 Steps'}</span>
          </div>
          <h2 className="vizard-hero-title">
            {language === 'id' ? 'Ubah Video Panjang Jadi Klip Viral' : 'Turn Long Videos into Viral Clips'}
          </h2>
          <p className="vizard-hero-subtitle">
            {language === 'id'
              ? 'Cukup tempel link YouTube / Google Drive atau upload video. AI otomatis memilih momen paling seru, hook pembuka, dan subtitle viral.'
              : 'Paste a YouTube / Google Drive link or upload a video. AI finds the best viral hooks and captions automatically.'}
          </p>

          <div className="vizard-hero-card">
            <div className="vizard-source-pills">
              <button
                type="button"
                className={`vizard-src-pill ${sourceMode === 'youtube' ? 'active' : ''}`}
                onClick={() => { setSourceMode('youtube'); setError(null); }}
              >
                <Icon name="video" size={15} />
                <span>YouTube</span>
              </button>
              <button
                type="button"
                className={`vizard-src-pill ${sourceMode === 'gdrive' ? 'active' : ''}`}
                onClick={() => { setSourceMode('gdrive'); setAnalysisMode('regular'); setError(null); }}
              >
                <Icon name="cloud" size={15} />
                <span>Google Drive</span>
              </button>
              <button
                type="button"
                className={`vizard-src-pill ${sourceMode === 'upload' ? 'active' : ''}`}
                onClick={() => { setSourceMode('upload'); setAnalysisMode('regular'); setError(null); }}
              >
                <Icon name="upload" size={15} />
                <span>{language === 'id' ? 'Upload File' : 'Upload File'}</span>
              </button>
            </div>

            {sourceMode === 'youtube' && (
              <div className="vizard-input-pill-row">
                <input
                  type="text"
                  className="vizard-hero-input"
                  placeholder={t.form.urlPlaceholder}
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && url.trim()) {
                      e.preventDefault();
                      const needsKey = (aiProvider === 'gemini' && !apiKey.trim()) || (aiProvider === 'chatgpt' && !chatgpt.ready);
                      if (needsKey) setShowAdvancedSetup(true);
                      setWorkspaceStage('setup');
                    }
                  }}
                />
                <button
                  type="button"
                  className="vizard-hero-cta"
                  disabled={!url.trim()}
                  onClick={() => {
                    const needsKey = (aiProvider === 'gemini' && !apiKey.trim()) || (aiProvider === 'chatgpt' && !chatgpt.ready);
                    if (needsKey) setShowAdvancedSetup(true);
                    setWorkspaceStage('setup');
                  }}
                >
                  <span>{language === 'id' ? 'Dapatkan Klip' : 'Get Clips'}</span>
                  <span>→</span>
                </button>
              </div>
            )}

            {sourceMode === 'gdrive' && (
              <div className="vizard-input-pill-row">
                <input
                  type="text"
                  className="vizard-hero-input"
                  placeholder={t.form.gdriveUrlPlaceholder}
                  value={gdriveUrl}
                  onChange={(e) => setGdriveUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && gdriveUrl.trim()) {
                      e.preventDefault();
                      const needsKey = (aiProvider === 'gemini' && !apiKey.trim()) || (aiProvider === 'chatgpt' && !chatgpt.ready);
                      if (needsKey) setShowAdvancedSetup(true);
                      setWorkspaceStage('setup');
                    }
                  }}
                />
                <button
                  type="button"
                  className="vizard-hero-cta"
                  disabled={!gdriveUrl.trim()}
                  onClick={() => {
                    const needsKey = (aiProvider === 'gemini' && !apiKey.trim()) || (aiProvider === 'chatgpt' && !chatgpt.ready);
                    if (needsKey) setShowAdvancedSetup(true);
                    setWorkspaceStage('setup');
                  }}
                >
                  <span>{language === 'id' ? 'Dapatkan Klip' : 'Get Clips'}</span>
                  <span>→</span>
                </button>
              </div>
            )}

            {sourceMode === 'upload' && (
              <div style={{ width: '100%' }}>
                <input
                  type="file"
                  accept="video/*,.mp4,.mov,.mkv,.webm,.avi,.m4v"
                  id="hero-upload-input"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      setUploadedVideoFile(file);
                      setUploadedVideoInfo(null);
                      setError(null);
                      const needsKey = (aiProvider === 'gemini' && !apiKey.trim()) || (aiProvider === 'chatgpt' && !chatgpt.ready);
                      if (needsKey) setShowAdvancedSetup(true);
                      setWorkspaceStage('setup');
                    }
                  }}
                />
                {!uploadedVideoFile && !uploadedVideoInfo ? (
                  <label htmlFor="hero-upload-input" className="vizard-upload-dropzone">
                    <Icon name="upload" size={24} />
                    <span>{t.form.dropVideoTitle}</span>
                    <small>{t.form.dropVideoSubtitle}</small>
                  </label>
                ) : (
                  <div className="vizard-input-pill-row" style={{ padding: '10px 14px' }}>
                    <span style={{ flex: 1, fontWeight: 600, fontSize: '0.9rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      📁 {uploadedVideoFile?.name || uploadedVideoInfo?.filename}
                    </span>
                    <button
                      type="button"
                      className="vizard-hero-cta"
                      onClick={() => setWorkspaceStage('setup')}
                    >
                      <span>{language === 'id' ? 'Lanjut Atur Klip →' : 'Continue →'}</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="vizard-hero-hints">
              <span>⚡ {language === 'id' ? 'Langkah berikutnya: pilih bahasa, gaya & subtitle.' : 'Next step: choose language, template & caption style.'}</span>
              {hasReadySource && (
                <button
                  type="button"
                  className="vizard-fast-link"
                  onClick={() => handleAnalyze()}
                >
                  {language === 'id' ? 'Atau langsung generate sekarang ▸' : 'Or generate immediately ▸'}
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {/* STAGE 2: FOCUSED SETUP SCREEN */}
      {workspaceStage === 'setup' && !loading && (
      <section id="create" className="glass-panel create-panel" style={{ display: 'flex', flexDirection: 'column', gap: '1.35rem' }}>
        <div className="panel-heading">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="vizard-back-btn"
              onClick={() => setWorkspaceStage('home')}
            >
              ← {language === 'id' ? 'Ganti Video' : 'Back'}
            </button>
            <div>
              <h2>{language === 'id' ? 'Langkah 2: Atur Gaya & Bahasa Klip' : 'Step 2: Clip Setup'}</h2>
              <p>{language === 'id' ? 'Pilih jenis video, bahasa subtitle, dan tampilan favorit sebelum AI mulai bekerja.' : 'Choose mode, language, and visual layout before AI generates clips.'}</p>
            </div>
          </div>
          <span className="quiet-badge">{language === 'id' ? '✨ Bantuan AI' : '✨ AI assisted'}</span>
        </div>
        <form onSubmit={handleAnalyze} style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          <div className="create-setup-split">
            <div className="create-setup-main">
          <fieldset className="clip-mode-fieldset" disabled={loading} style={{ border: 0, padding: 0, margin: 0 }}>
            <legend style={{ fontWeight: 600, marginBottom: '0.65rem' }}>{language === 'id' ? 'Mode Klip' : 'Clip Mode'}</legend>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              {(['regular', 'gaming', 'football'] as const).map(mode => (
                <button key={mode} type="button" aria-pressed={analysisMode === mode}
                  className={`source-tab-btn ${analysisMode === mode ? 'active' : ''}`}
                  style={{
                    padding: '0.7rem 1.2rem',
                    borderRadius: '10px',
                    cursor: 'pointer',
                    fontWeight: 600,
                    color: analysisMode === mode ? "var(--text-primary)" : 'var(--text-secondary)',
                    background: analysisMode === mode
                      ? (mode === 'gaming' ? 'rgba(56, 189, 248, 0.2)' : 'rgba(16,185,129,0.2)')
                      : "rgba(255, 255, 255, 0.03)",
                    border: analysisMode === mode
                      ? (mode === 'gaming' ? '1px solid #0284c7' : '1px solid #18865b')
                      : '1px solid var(--border-color)'
                  }}
                  onClick={() => { setAnalysisMode(mode); setError(null); if (mode === 'football') setSourceMode('youtube'); }}>
                  {mode === 'football'
                    ? (language === 'id' ? '⚽ Sepak Bola' : '⚽ Football')
                    : mode === 'gaming'
                    ? (language === 'id' ? '🎮 Mode Gaming' : '🎮 Gaming Mode')
                    : (language === 'id' ? 'Reguler' : 'Regular')}
                </button>
              ))}
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '0.65rem', lineHeight: 1.5 }}>
              {analysisMode === 'football'
                ? (language === 'id' ? 'Semua gol dalam satu highlight. Maksimal 3 menit per video.' : 'All goals in one highlight. Maximum three minutes per video.')
                : analysisMode === 'gaming'
                ? (language === 'id' ? '🎮 Mode Gaming: Otomatis mendeteksi momen reaksi streamer, teriakan, clutch & momen lucu. Klip langsung diset ke format Atas Webcam + Bawah Gameplay!' : '🎮 Gaming Mode: Finds high-energy streamer reactions, screams, clutch plays & fails. Auto-presets Top Webcam + Bottom Gameplay layout!')
                : (language === 'id' ? 'Temukan percakapan, kutipan, dan cerita yang layak dibagikan.' : 'Find conversations, quotes, and interesting moments as usual.')}
            </p>

            {analysisMode === 'gaming' && (
              <div style={{ marginTop: '0.75rem', background: 'rgba(56, 189, 248, 0.07)', border: '1px solid rgba(56, 189, 248, 0.25)', borderRadius: '10px', padding: '0.85rem 1rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.45rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 600, fontSize: '0.84rem', color: '#0284c7' }}>
                    <span>🎮</span>
                    <span>{language === 'id' ? 'Posisi Webcam Streamer di Video Asli:' : 'Streamer Webcam Position in Source Video:'}</span>
                  </div>
                  <span style={{ fontSize: '0.72rem', background: 'rgba(2, 132, 199, 0.15)', color: '#0284c7', padding: '0.15rem 0.5rem', borderRadius: '4px', fontWeight: 600 }}>
                    {gamingFacecamPosition === 'auto' ? 'AI AUTO' : gamingFacecamPosition.toUpperCase().replace('_', '-')}
                  </span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                  {[
                    { id: 'bottom_right', label: language === 'id' ? '↘️ Kanan Bawah (Windah/Speed)' : '↘️ Bottom-Right' },
                    { id: 'bottom_left', label: language === 'id' ? '↙️ Kiri Bawah' : '↙️ Bottom-Left' },
                    { id: 'top_right', label: language === 'id' ? '↗️ Kanan Atas' : '↗️ Top-Right' },
                    { id: 'top_left', label: language === 'id' ? '↖️ Kiri Atas' : '↖️ Top-Left' },
                    { id: 'auto', label: language === 'id' ? '🤖 Otomatis (Deteksi AI)' : '🤖 Auto (AI Detect)' },
                  ].map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`pill-btn ${gamingFacecamPosition === opt.id ? 'active' : ''}`}
                      onClick={() => setGamingFacecamPosition(opt.id as FacecamPosition)}
                      style={{
                        fontSize: '0.76rem',
                        padding: '0.35rem 0.75rem',
                        cursor: 'pointer',
                        borderRadius: '6px',
                        border: gamingFacecamPosition === opt.id ? '1px solid #0284c7' : '1px solid var(--border-color)',
                        background: gamingFacecamPosition === opt.id ? 'rgba(56, 189, 248, 0.25)' : 'transparent',
                        color: gamingFacecamPosition === opt.id ? 'var(--text-primary)' : 'var(--text-secondary)',
                        fontWeight: gamingFacecamPosition === opt.id ? 600 : 400
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <p style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', margin: '0.5rem 0 0 0', lineHeight: 1.45 }}>
                  {language === 'id'
                    ? '✨ Output video otomatis di-split vertikal 9:16: Bagian ATAS memotong webcam streamer (1080×810), bagian BAWAH menampilkan layar gameplay (1080×1110).'
                    : '✨ Output video will automatically split vertical 9:16: TOP crops streamer webcam (1080×810), BOTTOM displays gameplay (1080×1110).'}
                </p>
              </div>
            )}
          </fieldset>
          {/* Source Selector Tabs: YouTube vs Google Drive vs Upload Video File */}
          <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.25rem', flexWrap: 'wrap' }}>
            {/* YouTube Tab */}
            <button
              type="button"
              id="source-mode-youtube"
              className={`source-tab-btn ${sourceMode === 'youtube' ? 'active' : ''}`}
              onClick={() => {
                setSourceMode('youtube');
                setError(null);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                padding: '0.55rem 1.1rem',
                borderRadius: '10px',
                border: sourceMode === 'youtube' ? "1px solid rgba(56, 189, 248, 0.18)" : "1px solid rgba(255, 255, 255, 0.06)",
                background: sourceMode === 'youtube' ? "var(--bg-surface-hover)" : "rgba(255, 255, 255, 0.03)",
                color: sourceMode === 'youtube' ? "var(--text-primary)" : 'var(--text-secondary)',
                cursor: 'pointer',
                fontWeight: 600,
                fontSize: '0.85rem',
                transition: 'all 0.2s ease',
                boxShadow: 'none'
              }}
            >
              <Icon name="video" />
              {t.form.tabYoutube}
            </button>

            {/* Google Drive Tab */}
            {!footballMode && <button
              type="button"
              id="source-mode-gdrive"
              className={`source-tab-btn ${sourceMode === 'gdrive' ? 'active' : ''}`}
              onClick={() => {
                setSourceMode('gdrive');
        setAnalysisMode('regular');
                setError(null);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                padding: '0.55rem 1.1rem',
                borderRadius: '10px',
                border: sourceMode === 'gdrive' ? '1px solid rgba(16, 185, 129, 0.45)' : "1px solid rgba(255, 255, 255, 0.06)",
                background: sourceMode === 'gdrive' ? "var(--bg-surface-hover)" : "rgba(255, 255, 255, 0.03)",
                color: sourceMode === 'gdrive' ? "var(--text-primary)" : 'var(--text-secondary)',
                cursor: 'pointer',
                fontWeight: 600,
                fontSize: '0.85rem',
                transition: 'all 0.2s ease',
                boxShadow: 'none'
              }}
            >
              <Icon name="cloud" />
              {t.form.tabGdrive}
            </button>}

            {/* Upload Video File Tab */}
            {!footballMode && <button
              type="button"
              id="source-mode-upload"
              className={`source-tab-btn ${sourceMode === 'upload' ? 'active' : ''}`}
              onClick={() => {
                setSourceMode('upload');
        setAnalysisMode('regular');
                setError(null);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                padding: '0.55rem 1.1rem',
                borderRadius: '10px',
                border: sourceMode === 'upload' ? "1px solid rgba(56, 189, 248, 0.18)" : "1px solid rgba(255, 255, 255, 0.06)",
                background: sourceMode === 'upload' ? "var(--bg-surface-hover)" : "rgba(255, 255, 255, 0.03)",
                color: sourceMode === 'upload' ? "var(--text-primary)" : 'var(--text-secondary)',
                cursor: 'pointer',
                fontWeight: 600,
                fontSize: '0.85rem',
                transition: 'all 0.2s ease',
                boxShadow: 'none'
              }}
            >
              <Icon name="upload" />
              {t.form.tabUpload}
            </button>}
          </div>

          {/* YouTube input mode */}
          {sourceMode === 'youtube' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', width: '100%' }}>
              <label style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--text-secondary)' }}>{t.form.urlLabel}</label>
              <input
                id="youtube-url-input"
                type="text"
                className="form-input"
                style={{ width: '100%' }}
                placeholder={t.form.urlPlaceholder}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                disabled={loading}
                required={sourceMode === 'youtube'}
              />
            </div>
          )}

          {/* Google Drive input mode */}
          {sourceMode === 'gdrive' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', width: '100%' }}>
              <label style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--text-secondary)' }}>{t.form.gdriveUrlLabel}</label>
              <input
                id="gdrive-url-input"
                type="text"
                className="form-input"
                style={{ width: '100%' }}
                placeholder={t.form.gdriveUrlPlaceholder}
                value={gdriveUrl}
                onChange={(e) => setGdriveUrl(e.target.value)}
                disabled={loading}
                required={sourceMode === 'gdrive'}
              />
              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', lineHeight: 1.3, fontWeight: 400 }}><Icon name="info" />{t.form.gdriveNotice}
              </span>
            </div>
          )}

          {/* Upload Local Video mode */}
          {sourceMode === 'upload' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <input
                type="file"
                ref={videoFileInputRef}
                accept="video/*,.mp4,.mov,.mkv,.webm,.avi,.m4v"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    setUploadedVideoFile(file);
                    setUploadedVideoInfo(null);
                    setError(null);
                  }
                }}
              />

              {!uploadedVideoFile && !uploadedVideoInfo ? (
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragOverVideo(true);
                  }}
                  onDragLeave={() => setIsDragOverVideo(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDragOverVideo(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file) {
                      setUploadedVideoFile(file);
                      setUploadedVideoInfo(null);
                      setError(null);
                    }
                  }}
                  onClick={() => videoFileInputRef.current?.click()}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '0.85rem',
                    padding: '2.5rem 1.5rem',
                    borderRadius: '14px',
                    border: isDragOverVideo ? "2px dashed var(--primary)" : "2px dashed rgba(255, 255, 255, 0.09)",
                    background: isDragOverVideo ? "rgba(56, 189, 248, 0.12)" : "rgba(255, 255, 255, 0.03)",
                    cursor: 'pointer',
                    transition: 'all 0.25s ease'
                  }}
                >
                  <div style={{
                    width: '56px',
                    height: '56px',
                    borderRadius: '50%',
                    background: "rgba(56, 189, 248, 0.15)",
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: "var(--primary)"
                  }}>
                    <Icon name="settings" />
                  </div>
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--text-primary)', marginBottom: '0.25rem' }}>
                      {t.form.dropVideoTitle}
                    </div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                      {t.form.dropVideoSubtitle}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="action-link-btn"
                    style={{
                      marginTop: '0.25rem',
                      padding: '0.45rem 1.2rem',
                      borderRadius: '8px',
                      background: "rgba(56, 189, 248, 0.18)",
                      border: "1px solid rgba(56, 189, 248, 0.18)",
                      color: "var(--text-primary)",
                      fontSize: '0.82rem',
                      fontWeight: 600
                    }}
                  >
                    {t.form.chooseVideoFile}
                  </button>
                </div>
              ) : (
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '1.25rem 1.5rem',
                  borderRadius: '12px',
                  background: "rgba(56, 189, 248, 0.08)",
                  border: "1px solid rgba(56, 189, 248, 0.18)",
                  flexWrap: 'wrap',
                  gap: '1rem'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', minWidth: 0 }}>
                    <div style={{
                      width: '44px',
                      height: '44px',
                      borderRadius: '10px',
                      background: "rgba(56, 189, 248, 0.18)",
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: "var(--primary)",
                      flexShrink: 0
                    }}>
                      <Icon name="settings" />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{
                        fontSize: '0.95rem',
                        fontWeight: 600,
                        color: 'var(--text-primary)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis'
                      }}>
                        {uploadedVideoFile?.name || uploadedVideoInfo?.filename}
                      </div>
                      <div style={{ display: 'flex', gap: '0.5rem', fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.2rem', alignItems: 'center' }}>
                        {uploadedVideoFile && (
                          <span><Icon name="video" />{(uploadedVideoFile.size / (1024 * 1024)).toFixed(1)} MB</span>
                        )}
                        {uploadedVideoInfo && uploadedVideoInfo.duration > 0 && (
                          <span><Icon name="clock" />{Math.round(uploadedVideoInfo.duration)}s</span>
                        )}
                        <span>•</span>
                        <span style={{ color: "#18865b", fontWeight: 600 }}> Whisper AI Auto-Transcribe</span>
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                    <button
                      type="button"
                      onClick={() => {
                        setUploadedVideoFile(null);
                        setUploadedVideoInfo(null);
                        if (videoFileInputRef.current) videoFileInputRef.current.value = '';
                      }}
                      disabled={loading}
                      style={{
                        padding: '0.5rem 1rem',
                        borderRadius: '8px',
                        background: "rgba(255, 255, 255, 0.06)",
                        border: "1px solid rgba(255, 255, 255, 0.06)",
                        color: 'var(--text-secondary)',
                        fontSize: '0.8rem',
                        fontWeight: 600,
                        cursor: 'pointer'
                      }}
                    >
                      {t.form.changeVideo}
                    </button>
                    <button
                      id="analyze-uploaded-btn"
                      type="submit"
                      className="glowing-btn"
                      disabled={loading || isUploadingVideo}
                      style={{ height: '42px', padding: '0 2rem' }}
                    >
                      {isUploadingVideo ? (
                        <>
                          <Icon name="loader" className="spinner-icon" />
                          {t.form.uploadingVideo}
                        </>
                      ) : loading ? (
                        <>
                          <Icon name="loader" className="spinner-icon" />
                          {t.form.processing}
                        </>
                      ) : (
                        <>
                          <Icon name="loader" className="spinner-icon" />
                          {t.form.hackClips}
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Essential Beginner Card: Bahasa Video + Durasi + Jumlah Klip */}
          {!footballMode && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem', padding: '1.15rem', borderRadius: '14px', background: "rgba(255, 255, 255, 0.03)", border: "1px solid rgba(255, 255, 255, 0.07)" }}>
              {/* Language Row */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', paddingBottom: '0.9rem', borderBottom: '1px solid var(--border-color)' }}>
                <div>
                  <label style={{ fontSize: '0.88rem', fontWeight: 700, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <Icon name="globe" />
                    <span>{t.form.transcriptLanguage}</span>
                  </label>
                  <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                    {t.form.transcriptLanguageHint}
                  </span>
                </div>
                <div className="duration-selector" style={{ maxWidth: '300px' }}>
                  <button
                    type="button"
                    className={`duration-btn ${transcriptLanguage === 'id' ? 'active' : ''}`}
                    onClick={() => {
                      setTranscriptLanguage('id');
                      localStorage.setItem('cheat_clip_transcript_language', 'id');
                    }}
                    disabled={loading}
                  >🇮🇩 {t.form.langIndonesian}
                  </button>
                  <button
                    type="button"
                    className={`duration-btn ${transcriptLanguage === 'en' ? 'active' : ''}`}
                    onClick={() => {
                      setTranscriptLanguage('en');
                      localStorage.setItem('cheat_clip_transcript_language', 'en');
                    }}
                    disabled={loading}
                  >🇬🇧 {t.form.langEnglish}
                  </button>
                </div>
              </div>

              {/* Preferred Duration Selector */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                <label style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-secondary)' }}>{t.form.targetDuration}</label>
                <div className="duration-selector" id="duration-selector-group">
                  <button
                    type="button"
                    className={`duration-btn ${durationPref === '15s' ? 'active' : ''}`}
                    onClick={() => {
                      setDurationPref('15s');
                      localStorage.setItem('cheat_clip_duration_pref', '15s');
                    }}
                    disabled={loading}
                  >
                    {t.form.dur15s}
                  </button>
                  <button
                    type="button"
                    className={`duration-btn ${durationPref === '30s' ? 'active' : ''}`}
                    onClick={() => {
                      setDurationPref('30s');
                      localStorage.setItem('cheat_clip_duration_pref', '30s');
                    }}
                    disabled={loading}
                  >
                    {t.form.dur30s}
                  </button>
                  <button
                    type="button"
                    className={`duration-btn ${durationPref === '60s' ? 'active' : ''}`}
                    onClick={() => {
                      setDurationPref('60s');
                      localStorage.setItem('cheat_clip_duration_pref', '60s');
                    }}
                    disabled={loading}
                  >
                    {t.form.dur60s}
                  </button>
                  <button
                    type="button"
                    className={`duration-btn ${durationPref === '60plus' ? 'active' : ''}`}
                    onClick={() => {
                      setDurationPref('60plus');
                      localStorage.setItem('cheat_clip_duration_pref', '60plus');
                    }}
                    disabled={loading}
                  >
                    {t.form.dur60Plus}
                  </button>
                  <button
                    type="button"
                    className={`duration-btn ${durationPref === 'auto' ? 'active' : ''}`}
                    onClick={() => {
                      setDurationPref('auto');
                      localStorage.setItem('cheat_clip_duration_pref', 'auto');
                    }}
                    disabled={loading}
                  >
                    {t.form.durAuto}
                  </button>
                </div>
                {durationPref === 'auto' && (
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.3, marginTop: '0.1rem' }}><Icon name="info" />{t.form.durAutoTip}
                  </span>
                )}
                {durationPref === '60plus' && (
                  <span style={{ fontSize: '0.72rem', color: '#7dd3fc', lineHeight: 1.3, marginTop: '0.1rem' }}><Icon name="info" />{t.form.dur60PlusTip}
                  </span>
                )}
              </div>

              {/* Focus Prompt Search Keyword */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                <label style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                  {t.form.findSpecificMoments} <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem', fontWeight: 400 }}>{t.form.optional}</span>
                </label>
                <input
                  type="text"
                  className="form-input"
                  placeholder={t.form.promptPlaceholder}
                  value={customPrompt}
                  onChange={(e) => setCustomPrompt(e.target.value)}
                  disabled={loading}
                  style={{ height: '42px' }}
                />
              </div>

              {/* Target Clip Count Selector & Slider */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <label style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t.form.targetClipCount}
                  </label>
                  <span style={{
                    fontSize: '0.8rem',
                    fontWeight: 700,
                    color: 'var(--secondary)',
                    background: "rgba(56, 189, 248, 0.12)",
                    border: "1px solid rgba(56, 189, 248, 0.18)",
                    borderRadius: '6px',
                    padding: '0.1rem 0.5rem'
                  }}>
                    {clipCountMode === 'auto' ? t.form.clipCountAutoBadge : t.form.approxClips(targetClipCount)}
                  </span>
                </div>

                <div className="duration-selector" id="clip-count-mode-group">
                  <button
                    type="button"
                    className={`duration-btn ${clipCountMode === 'auto' ? 'active' : ''}`}
                    onClick={() => {
                      setClipCountMode('auto');
                      localStorage.setItem('cheat_clip_clip_count_mode', 'auto');
                    }}
                    disabled={loading}
                  >
                    {t.form.clipCountAuto}
                  </button>
                  <button
                    type="button"
                    className={`duration-btn ${clipCountMode === 'custom' ? 'active' : ''}`}
                    onClick={() => {
                      setClipCountMode('custom');
                      localStorage.setItem('cheat_clip_clip_count_mode', 'custom');
                    }}
                    disabled={loading}
                  >
                    {t.form.clipCountCustom}
                  </button>
                </div>

                {clipCountMode === 'custom' ? (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginTop: '0.25rem' }}>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', width: '10px' }}>1</span>
                      <input
                        type="range"
                        min="1"
                        max="50"
                        value={targetClipCount}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          setTargetClipCount(val);
                          localStorage.setItem('cheat_clip_target_clip_count', String(val));
                        }}
                        disabled={loading}
                        style={{
                          flex: 1,
                          height: '6px',
                          borderRadius: '3px',
                          background: "rgba(255, 255, 255, 0.06)",
                          outline: 'none',
                          cursor: 'pointer',
                          accentColor: 'var(--secondary)'
                        }}
                      />
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', width: '20px', textAlign: 'right' }}>50</span>
                    </div>
                    <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.3 }}><Icon name="info" />{t.form.clipCountTip(targetClipCount, targetClipCount <= 5 ? `${Math.max(1, targetClipCount - 1)}-${targetClipCount + 2}` : targetClipCount <= 10 ? `${Math.max(1, targetClipCount - 2)}-${targetClipCount + 3}` : `${targetClipCount - 5}-${targetClipCount + 5}`)}
                    </span>
                  </>
                ) : (
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.3, marginTop: '0.1rem' }}><Icon name="info" />{t.form.clipCountAutoTip}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Collapsible Advanced Setup Drawer (AI Engine, API Key, Manual SRT, Custom Search Range) */}
          {(() => {
            const needsAiSetup = (aiProvider === 'gemini' && !apiKey.trim()) || (aiProvider === 'chatgpt' && !chatgpt.ready);
            const isAdvancedOpen = showAdvancedSetup || needsAiSetup || footballMode;
            return (
              <div className={`vizard-advanced-box ${needsAiSetup ? 'needs-attention' : ''}`}>
                <button
                  type="button"
                  className="vizard-advanced-toggle"
                  onClick={() => setShowAdvancedSetup(prev => !prev)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <span>⚙️</span>
                    <span>{language === 'id' ? 'Pengaturan Lanjutan (AI Engine, API Key, SRT Manual & Rentang Waktu)' : 'Advanced Settings (AI Engine, API Key, SRT & Custom Range)'}</span>
                    {needsAiSetup && (
                      <span style={{ fontSize: '0.7rem', background: 'rgba(239, 68, 68, 0.18)', color: '#fca5a5', padding: '0.1rem 0.45rem', borderRadius: '999px', border: '1px solid rgba(239, 68, 68, 0.35)' }}>
                        {language === 'id' ? 'Perlu diisi' : 'Required'}
                      </span>
                    )}
                  </div>
                  <span>{isAdvancedOpen ? '▲' : '▼'}</span>
                </button>

                {isAdvancedOpen && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', paddingTop: '0.9rem' }}>
                    {/* AI Engine Configuration */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', padding: '1rem', borderRadius: '12px', background: "rgba(255, 255, 255, 0.03)", border: "1px solid rgba(255, 255, 255, 0.05)" }}>
                      <h3 style={{ fontSize: '0.86rem', color: 'var(--primary)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', display: 'flex', alignItems: 'center', gap: '0.4rem', margin: 0 }}>
                        <Icon name="info" />{t.form.aiSettingsTitle}
                      </h3>

                      <label className="ai-provider-label">
                        <span>{language === 'id' ? 'Penyedia AI' : 'AI provider'}</span>
                        <select id="ai-provider" className="form-input" value={aiProvider} disabled={loading}
                          onChange={event => {
                            const value = event.target.value as 'gemini' | 'chatgpt';
                            setAiProvider(value); localStorage.setItem('cliploop_ai_provider', value); setError(null);
                          }}>
                          <option value="gemini">Google Gemini</option>
                          <option value="chatgpt">ChatGPT</option>
                        </select>
                      </label>
                      {aiProvider === 'chatgpt' && <ChatGPTConnection connection={chatgpt} language={language} disabled={loading} />}
                      {aiProvider === 'gemini' && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                          <label style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                            <span>
                              {t.form.apiKeyLabel}
                              <span style={{ marginLeft: '0.4rem', fontSize: '0.7rem', fontWeight: 700, color: "#c53b3b", background: "rgba(56, 189, 248, 0.12)", border: "1px solid rgba(56, 189, 248, 0.18)", borderRadius: '4px', padding: '0.1rem 0.35rem', letterSpacing: '0.04em' }}>{t.form.apiKeyRequired}</span>
                            </span>
                            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                              <a
                                href="https://aistudio.google.com/"
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{ color: 'var(--primary)', textDecoration: 'none', fontSize: '0.75rem', fontWeight: 600, transition: 'var(--transition-smooth)' }}
                                className="action-link-btn"
                              ><Icon name="key" />{t.form.getFreeKey}
                              </a>
                              <span style={{ color: "rgba(255, 255, 255, 0.25)", fontSize: '0.75rem' }}>|</span>
                              <span
                                onClick={() => setShowApiKey(!showApiKey)}
                                style={{ cursor: 'pointer', color: 'var(--primary)', fontSize: '0.75rem' }}
                              >
                                {showApiKey ? t.form.hideKey : t.form.showKey}
                              </span>
                            </div>
                          </label>
                          <input
                            id="gemini-key-input"
                            type={showApiKey ? 'text' : 'password'}
                            className={`form-input${!apiKey.trim() ? ' input-error-highlight' : ''}`}
                            placeholder={t.form.apiKeyPlaceholder}
                            value={apiKey}
                            onChange={(e) => {
                              const val = e.target.value;
                              setApiKey(val);
                              localStorage.setItem('cheat_clip_gemini_api_key', val);
                              if (val.trim()) setError(null);
                            }}
                            disabled={loading}
                            style={{ height: '42px' }}
                          />
                          {!apiKey.trim() && (
                            <span style={{ fontSize: '0.75rem', color: "#fca5a5", display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                              <Icon name="settings" />
                              {t.form.apiKeyErrorHint}
                            </span>
                          )}
                        </div>
                      )}

                      {/* AI Model Selection */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '1rem' }}>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', flex: 1, minWidth: 0 }}>
                            <label style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                              <span>{t.form.aiModelLabel}</span>
                              {(aiProvider === 'chatgpt' ? chatgpt.loadingModels : loadingModels) && (
                                <span style={{ fontSize: '0.72rem', color: 'var(--primary)', animation: 'pulse 1.5s infinite ease-in-out' }}><Icon name="clock" />{t.form.fetchingModels}
                                </span>
                              )}
                            </label>
                            <select
                              className="form-input"
                              value={effectiveModel}
                              onChange={(e) => {
                                if (aiProvider === 'chatgpt') { chatgpt.chooseModel(e.target.value); return; }
                                setSelectedModel(e.target.value);
                                localStorage.setItem('cheat_clip_selected_model', e.target.value);
                              }}
                              disabled={loading || (aiProvider === 'chatgpt' && (chatgpt.loadingModels || !chatgpt.models.length))}
                              style={{ padding: '0.6rem 1rem', fontSize: '0.875rem', height: '42px', cursor: 'pointer', appearance: 'auto', background: "rgba(255, 255, 255, 0.03)", border: '1px solid var(--border-color)', borderRadius: '8px' }}
                            >
                              {aiProvider === 'chatgpt' ? (
                                chatgpt.models.length ? chatgpt.models.map(item => <option key={item.slug} value={item.slug}>{item.display_name}</option>) :
                                <option value="">{language === 'id' ? 'Hubungkan akun untuk melihat model' : 'Connect an account to see models'}</option>
                              ) : availableModels.length > 0 ? (
                                availableModels.map((m) => (
                                  <option key={m} value={m} style={{ background: "var(--bg-surface)", color: "var(--text-primary)" }}>
                                    {m}
                                  </option>
                                ))
                              ) : (
                                <>
                                  <option value="gemini-2.5-flash" style={{ background: "var(--bg-surface)", color: "var(--text-primary)" }}>gemini-2.5-flash (Stabil & Cepat)</option>
                                  <option value="gemini-2.0-flash" style={{ background: "var(--bg-surface)", color: "var(--text-primary)" }}>gemini-2.0-flash</option>
                                  <option value="gemini-1.5-flash" style={{ background: "var(--bg-surface)", color: "var(--text-primary)" }}>gemini-1.5-flash</option>
                                </>
                              )}
                            </select>
                          </div>
                          {footballMode && <label htmlFor="football-versions" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', flex: 1, minWidth: 0, fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                            <span>{language === 'id' ? 'Jumlah Video Hasil' : 'Output Videos'}</span>
                            <select id="football-versions" className="form-input" value={footballVersions}
                              disabled={loading}
                              onChange={event => setFootballVersions(Number(event.target.value) as 1 | 2)}
                              style={{ padding: '0.6rem 0.75rem', fontSize: '0.875rem', height: '42px', cursor: 'pointer', appearance: 'auto', background: "rgba(255, 255, 255, 0.03)", border: '1px solid var(--border-color)', borderRadius: '8px' }}>
                              <option value={1} style={{ background: "var(--bg-surface)", color: "var(--text-primary)" }}>{language === 'id' ? '1 — Lengkap' : '1 — Full'}</option>
                              <option value={2} style={{ background: "var(--bg-surface)", color: "var(--text-primary)" }}>{language === 'id' ? '2 — Lengkap + Ringkas' : '2 — Full + Compact'}</option>
                            </select>
                          </label>}
                        </div>
                        <details className="setup-help"><summary>{language === 'id' ? 'Tentang model AI' : 'About AI models'}</summary>
                          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.4, marginTop: '0.2rem' }}><Icon name="info" />{aiProvider === 'chatgpt' ? (language === 'id' ? 'Model mengikuti akses akun ChatGPT. Sepak bola dianalisis melalui gambar bertimestamp dan transkrip lokal; video perlu diunduh terlebih dahulu.' : 'Models depend on ChatGPT account access. Football uses timestamped images and a local transcript; the video must first be downloaded.') : <><strong>{t.form.resilienceTip}</strong> {t.form.resilienceDesc}</>}
                          </span>
                        </details>
                      </div>
                    </div>

                    {/* Subtitles Source Section */}
                    {!footballMode && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', padding: '0.9rem 1rem', borderRadius: '12px', background: "rgba(255, 255, 255, 0.02)", border: "1px solid rgba(255, 255, 255, 0.05)" }}>
                        <label style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)' }}>{t.form.subtitlesSource}</label>
                        <div style={{ display: 'flex', gap: '1.25rem', flexWrap: 'wrap', alignItems: 'center' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="subtitlesSource"
                              checked={subtitlesSource === 'youtube'}
                              onChange={() => setSubtitlesSource('youtube')}
                              style={{ accentColor: 'var(--primary)' }}
                              disabled={loading}
                            />
                            {sourceMode === 'youtube' ? t.form.autoFetchYoutube : t.form.autoTranscript}
                          </label>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="subtitlesSource"
                              checked={subtitlesSource === 'manual'}
                              onChange={() => setSubtitlesSource('manual')}
                              style={{ accentColor: 'var(--primary)' }}
                              disabled={loading}
                            />
                            {t.form.uploadCustomSubtitles}
                          </label>

                          {subtitlesSource === 'manual' && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                              <input
                                type="file"
                                accept=".srt,.txt"
                                id="manual-subtitle-file"
                                style={{ display: 'none' }}
                                disabled={loading}
                                onChange={(e) => {
                                  const file = e.target.files?.[0];
                                  if (!file) return;
                                  setManualSubtitlesFileName(file.name);
                                  const reader = new FileReader();
                                  reader.onload = (evt) => {
                                    const text = evt.target?.result as string;
                                    setManualSubtitlesContent(text);
                                    setToastMessage(t.form.subtitlesLoaded(file.name));
                                    setTimeout(() => setToastMessage(null), 3000);
                                  };
                                  reader.readAsText(file);
                                }}
                              />
                              <label
                                htmlFor="manual-subtitle-file"
                                className="form-input"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '0.5rem',
                                  padding: '0.45rem 0.9rem',
                                  cursor: 'pointer',
                                  background: "rgba(255, 255, 255, 0.06)",
                                  border: '1px solid var(--border-color)',
                                  borderRadius: '8px',
                                  fontSize: '0.82rem',
                                  width: 'auto',
                                  color: 'var(--text-primary)'
                                }}
                              >
                                {t.form.chooseSrtTxt}
                              </label>
                              {manualSubtitlesFileName && (
                                <span style={{ fontSize: '0.82rem', color: 'var(--primary)', fontWeight: '500' }}><Icon name="type" />{manualSubtitlesFileName}</span>
                              )}
                            </div>
                          )}
                        </div>
                        {subtitlesSource === 'youtube' && (
                          <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)', lineHeight: '1.4' }}>
                            <Icon name="info" /><strong>{t.form.subtitlesTipTitle}</strong> {t.form.subtitlesTipDesc} <a href="https://downsub.com/" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--secondary)', textDecoration: 'underline', fontWeight: '500' }}>downsub.com</a> {t.form.andUploadOption}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Custom Search Range Section */}
                    {!footballMode && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', padding: '0.9rem 1rem', borderRadius: '12px', background: "rgba(255, 255, 255, 0.02)", border: "1px solid rgba(255, 255, 255, 0.05)" }}>
                        <label style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)' }}>{t.form.analysisRange}</label>
                        <div style={{ display: 'flex', gap: '1.25rem', flexWrap: 'wrap', alignItems: 'center' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="rangeType"
                              checked={rangeType === 'entire'}
                              onChange={() => setRangeType('entire')}
                              style={{ accentColor: 'var(--primary)' }}
                              disabled={loading}
                            />
                            {t.form.entireVideo}
                          </label>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="rangeType"
                              checked={rangeType === 'custom'}
                              onChange={() => setRangeType('custom')}
                              style={{ accentColor: 'var(--primary)' }}
                              disabled={loading}
                            />
                            {t.form.customRange}
                          </label>

                          {rangeType === 'custom' && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                              <input
                                type="text"
                                className="form-input"
                                placeholder={t.form.startPlaceholder}
                                value={customRangeStart}
                                onChange={(e) => setCustomRangeStart(e.target.value)}
                                style={{ width: '140px', padding: '0.45rem 0.7rem', fontSize: '0.85rem' }}
                                disabled={loading}
                              />
                              <span style={{ color: 'var(--text-muted)' }}>{t.form.to}</span>
                              <input
                                type="text"
                                className="form-input"
                                placeholder={t.form.endPlaceholder}
                                value={customRangeEnd}
                                onChange={(e) => setCustomRangeEnd(e.target.value)}
                                style={{ width: '140px', padding: '0.45rem 0.7rem', fontSize: '0.85rem' }}
                                disabled={loading}
                              />
                            </div>
                          )}
                        </div>
                        {rangeType === 'custom' && (
                          <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{t.form.rangeFormatHint}</span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Visual Gaya Klip Preview Strip (3d2989fa Reference Style) */}
          {!footballMode && (
            <div className="setup-style-strip">
              <div className="setup-style-section">
                <div className="setup-style-header">
                  <span>🖼️ {language === 'id' ? 'Gaya Tampilan Awal Klip' : 'Default Clip Layout'}</span>
                  <span className="setup-style-hint">{language === 'id' ? 'Otomatis diterapkan saat masuk Editor' : 'Applied when entering Studio'}</span>
                </div>
                <div className="setup-visual-cards-row">
                  {[
                    { id: 'auto', title: 'Auto 9:16', sub: 'AI Fokus Wajah', ratioClass: 'preview-auto' },
                    { id: 'fit_blur', title: 'Fit Penuh + Blur', sub: '16:9 Latar Blur', ratioClass: 'preview-blur' },
                    { id: 'crop_11', title: 'Crop 1:1 + Blur', sub: 'Kotak Estetik', ratioClass: 'preview-square' },
                    { id: 'split', title: 'Split Screen', sub: 'Atas & Bawah', ratioClass: 'preview-split' },
                  ].map(card => (
                    <button
                      key={card.id}
                      type="button"
                      disabled={loading}
                      className={`setup-style-card ${setupLayoutPreset === card.id ? 'active' : ''}`}
                      onClick={() => applySetupStylePreset(card.id as 'auto' | 'fit_blur' | 'crop_11' | 'split', setupCaptionPreset)}
                    >
                      <div className={`setup-card-thumb ${card.ratioClass}`}>
                        <span className="thumb-frame-box" />
                      </div>
                      <span className="setup-card-title">{card.title}</span>
                      <span className="setup-card-sub">{card.sub}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="setup-style-section">
                <div className="setup-style-header">
                  <span>💬 {language === 'id' ? 'Gaya Subtitle Viral Awal' : 'Default Subtitle Style'}</span>
                </div>
                <div className="setup-visual-cards-row">
                  {[
                    { id: 'viral_pop', title: 'Viral Pop', sample: 'BESAR KECIL', color: '#facc15', bg: '#111827' },
                    { id: 'beast_punch', title: 'Beast Punch', sample: 'ENERGI FULL', color: '#38bdf8', bg: '#0f172a' },
                    { id: 'golden_aura', title: 'Klasik Emas', sample: 'KATA KUNCI', color: '#fde047', bg: '#1c1917' },
                    { id: 'clean_minimal', title: 'Minimal Clean', sample: 'Rapi Bersih', color: '#f8fafc', bg: '#18181b' },
                  ].map(cap => (
                    <button
                      key={cap.id}
                      type="button"
                      disabled={loading}
                      className={`setup-style-card ${setupCaptionPreset === cap.id ? 'active' : ''}`}
                      onClick={() => applySetupStylePreset(setupLayoutPreset, cap.id as 'viral_pop' | 'beast_punch' | 'golden_aura' | 'clean_minimal')}
                    >
                      <div className="setup-card-thumb subtitle-thumb" style={{ background: cap.bg }}>
                        <span style={{ color: cap.color, fontWeight: 900, fontSize: '0.68rem', letterSpacing: '0.03em' }}>
                          {cap.sample}
                        </span>
                      </div>
                      <span className="setup-card-title">{cap.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
            </div>

            {/* Right Sticky Video Preview & Summary Card (3d2989fa Reference Style) */}
            <aside className="create-setup-sidebar">
              {(() => {
                const ytThumbId = sourceMode === 'youtube' ? parseSetupYouTubeId(url) : null;
                const canGenerate =
                  sourceMode === 'youtube'
                    ? Boolean(url.trim())
                    : sourceMode === 'gdrive'
                    ? Boolean(gdriveUrl.trim())
                    : Boolean(uploadedVideoFile || uploadedVideoInfo);
                return (
                  <div className="setup-summary-card">
                    <div className="setup-thumb-preview">
                      {ytThumbId ? (
                        <>
                          <img
                            src={`https://i.ytimg.com/vi/${ytThumbId}/hqdefault.jpg`}
                            alt="YouTube Thumbnail Preview"
                            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                          />
                          <span className="setup-thumb-badge">▶ YouTube Siap Dianalisis</span>
                        </>
                      ) : uploadedVideoFile || uploadedVideoInfo ? (
                        <div className="setup-thumb-placeholder">
                          <Icon name="video" size={28} />
                          <span style={{ fontWeight: 700, fontSize: '0.82rem', textAlign: 'center', wordBreak: 'break-word' }}>
                            {uploadedVideoFile?.name || uploadedVideoInfo?.filename}
                          </span>
                          <span className="setup-thumb-badge">📁 File Lokal Siap</span>
                        </div>
                      ) : sourceMode === 'gdrive' && gdriveUrl.trim() ? (
                        <div className="setup-thumb-placeholder">
                          <Icon name="cloud" size={28} />
                          <span style={{ fontWeight: 700, fontSize: '0.82rem' }}>Google Drive Video</span>
                          <span className="setup-thumb-badge">☁️ Link Terdeteksi</span>
                        </div>
                      ) : (
                        <div className="setup-thumb-placeholder">
                          <Icon name="video" size={28} />
                          <span style={{ fontWeight: 600, fontSize: '0.82rem' }}>
                            {language === 'id' ? 'Tempel link video YouTube di kiri' : 'Paste a YouTube link on the left'}
                          </span>
                          <span style={{ fontSize: '0.7rem', color: 'var(--editor-text-muted)' }}>
                            {language === 'id' ? 'Pratinjau thumbnail muncul otomatis' : 'Thumbnail preview appears automatically'}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="setup-summary-list">
                      <div className="setup-summary-row">
                        <span>Mode</span>
                        <strong>
                          {analysisMode === 'gaming' ? '🎮 Gaming' : analysisMode === 'football' ? '⚽ Sepak Bola' : '🎯 Podcast / Reguler'}
                        </strong>
                      </div>
                      {!footballMode && (
                        <div className="setup-summary-row">
                          <span>Bahasa Video</span>
                          <strong>{transcriptLanguage === 'id' ? '🇮🇩 Indonesia' : '🇬🇧 English'}</strong>
                        </div>
                      )}
                      <div className="setup-summary-row">
                        <span>AI Engine</span>
                        <strong>{aiProvider === 'gemini' ? 'Gemini' : 'ChatGPT'} · {(effectiveModel || 'Auto').slice(0, 18)}</strong>
                      </div>
                      {!footballMode && (
                        <>
                          <div className="setup-summary-row">
                            <span>Jumlah Klip</span>
                            <strong>{clipCountMode === 'auto' ? 'Otomatis AI' : `${targetClipCount} klip`}</strong>
                          </div>
                          <div className="setup-summary-row">
                            <span>Durasi Klip</span>
                            <strong>{durationPref === 'auto' ? 'Auto Utuh (20–90+ dtk)' : durationPref === '60plus' ? '> 60 dtk (60–110 dtk)' : durationPref}</strong>
                          </div>
                        </>
                      )}
                      <div className="setup-summary-row">
                        <span>Sorotan Kamera</span>
                        <strong>🤖 Multi-Speaker Aktif</strong>
                      </div>
                    </div>

                    <button
                      type="submit"
                      className="glowing-btn setup-sidebar-cta"
                      disabled={loading || isUploadingVideo || !canGenerate}
                    >
                      {loading || isUploadingVideo ? (
                        <>
                          <Icon name="loader" className="spinner-icon" />
                          {isUploadingVideo ? t.form.uploadingVideo : t.form.processing}
                        </>
                      ) : (
                        <>
                          <span>⚡</span>
                          <span>{t.form.hackClips}</span>
                        </>
                      )}
                    </button>

                    <p style={{ fontSize: '0.68rem', color: 'var(--editor-text-muted)', margin: 0, textAlign: 'center', lineHeight: 1.4 }}>
                      {language === 'id'
                        ? 'Menghasilkan klip berhook kuat + subtitle dinamis + sorotan pembicara otomatis.'
                        : 'Generates high-hook clips + dynamic captions + automatic speaker spotlight.'}
                    </p>
                  </div>
                );
              })()}
            </aside>
          </div>
        </form>
      </section>
      )}

      {/* STAGE 1 BOTTOM: PREVIOUS ANALYSES / RECENT PROJECTS */}
      {workspaceStage === 'home' && !loading && history.length > 0 && (
        <section
          id="library"
          className="history-highlight-panel"
          aria-label="Previously analyzed clips"
        >
          {/* Header Row */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
            <div
              style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', cursor: 'pointer', userSelect: 'none' }}
              onClick={() => setShowHistory(h => !h)}
            >
              <span style={{ fontSize: '1.5rem', filter: 'drop-shadow(0 0 8px rgba(168,85,247,0.5))' }}><Icon name="video" /></span>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                    {t.form.previouslyAnalyzed}
                  </h3>
                  <span style={{
                    background: "rgba(56, 189, 248, 0.18)",
                    color: "var(--primary)",
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    padding: '0.15rem 0.65rem',
                    borderRadius: '9999px',
                    border: "1px solid rgba(56, 189, 248, 0.18)"
                  }}>
                    {history.length}
                  </span>
                </div>
                <p style={{ margin: '0.2rem 0 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  {t.form.historySubtitle}
                </p>
              </div>
            </div>

            {/* Actions: Search bar, Clear All, Collapse Toggle */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              {/* Search Bar */}
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                <span style={{ position: 'absolute', left: '0.75rem', fontSize: '0.85rem', color: 'var(--text-muted)', pointerEvents: 'none' }}><Icon name="search" /></span>
                <input
                  type="text"
                  className="history-search-input"
                  placeholder={t.form.searchHistoryPlaceholder}
                  value={historySearchQuery}
                  onChange={(e) => setHistorySearchQuery(e.target.value)}
                  style={{ paddingRight: historySearchQuery ? '2rem' : '0.85rem' }}
                />
                {historySearchQuery && (
                  <button
                    type="button"
                    onClick={() => setHistorySearchQuery('')}
                    style={{
                      position: 'absolute',
                      right: '0.6rem',
                      background: 'none',
                      border: 'none',
                      color: 'var(--text-muted)',
                      cursor: 'pointer',
                      fontSize: '0.85rem',
                      padding: 0
                    }}
                    title={t.form.clearSearch}
                  >
                    ✕
                  </button>
                )}
              </div>

              {/* Clear all with confirmation */}
              {confirmClearAll ? (
                <div style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                  background: "rgba(56, 189, 248, 0.12)",
                  padding: '0.25rem 0.55rem',
                  borderRadius: '8px',
                  border: "1px solid rgba(56, 189, 248, 0.18)",
                  animation: 'fadeIn 0.2s ease'
                }}>
                  <span style={{ fontSize: '0.74rem', color: "#c53b3b", fontWeight: 600 }}><Icon name="warning" />{t.form.areYouSure}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      clearAllHistory();
                      setConfirmClearAll(false);
                    }}
                    style={{
                      fontSize: '0.74rem',
                      color: "var(--text-primary)",
                      background: "#c53b3b",
                      border: 'none',
                      borderRadius: '6px',
                      padding: '0.25rem 0.55rem',
                      cursor: 'pointer',
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.2rem',
                      boxShadow: "none"
                    }}
                  >
                    ✓ {t.form.confirmClear}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(false)}
                    style={{
                      fontSize: '0.74rem',
                      color: 'var(--text-secondary)',
                      background: "rgba(255, 255, 255, 0.06)",
                      border: "1px solid rgba(255, 255, 255, 0.09)",
                      borderRadius: '6px',
                      padding: '0.25rem 0.45rem',
                      cursor: 'pointer',
                      fontWeight: 500
                    }}
                  >
                    ✕ {t.form.cancel}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(true)}
                  style={{
                    fontSize: '0.75rem',
                    color: "#c53b3b",
                    background: "rgba(56, 189, 248, 0.1)",
                    border: "1px solid rgba(56, 189, 248, 0.18)",
                    borderRadius: '8px',
                    padding: '0.45rem 0.75rem',
                    cursor: 'pointer',
                    fontWeight: 600,
                    transition: 'all 0.2s ease',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.3rem'
                  }}
                >
                  {t.form.clearAll}
                </button>
              )}

              {/* Toggle button */}
              <button
                type="button"
                onClick={() => setShowHistory(h => !h)}
                style={{
                  background: "rgba(255, 255, 255, 0.06)",
                  border: '1px solid var(--border-color)',
                  color: 'var(--text-secondary)',
                  borderRadius: '8px',
                  padding: '0.45rem 0.7rem',
                  cursor: 'pointer',
                  fontSize: '0.8rem',
                  fontWeight: 600
                }}
                title={showHistory ? "Minimize" : "Expand"}
              >
                {showHistory ? '▲' : '▼'}
              </button>
            </div>
          </div>

          {/* Expanded content */}
          {showHistory && (
            <div style={{ marginTop: '1.25rem' }}>
              {historySearchQuery.trim() && (
                <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '0.75rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>{t.form.showingHistoryCount(filteredHistory.length, history.length)}</span>
                  <button
                    type="button"
                    onClick={() => setHistorySearchQuery('')}
                    style={{ background: 'none', border: 'none', color: 'var(--primary)', cursor: 'pointer', fontSize: '0.78rem', textDecoration: 'underline' }}
                  >
                    {t.form.clearSearch}
                  </button>
                </div>
              )}

              {filteredHistory.length === 0 ? (
                <div style={{
                  padding: '2rem 1rem',
                  textAlign: 'center',
                  background: "rgba(255, 255, 255, 0.03)",
                  borderRadius: '12px',
                  border: "1px dashed rgba(255, 255, 255, 0.06)"
                }}>
                  <span style={{ fontSize: '1.75rem', display: 'block', marginBottom: '0.5rem' }}><Icon name="search" /></span>
                  <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--text-secondary)' }}>
                    {t.form.noHistoryMatch}
                  </p>
                  {historySearchQuery && (
                    <button
                      type="button"
                      onClick={() => setHistorySearchQuery('')}
                      style={{
                        marginTop: '0.75rem',
                        fontSize: '0.78rem',
                        background: "rgba(56, 189, 248, 0.15)",
                        border: "1px solid rgba(56, 189, 248, 0.18)",
                        color: "var(--primary)",
                        borderRadius: '6px',
                        padding: '0.35rem 0.8rem',
                        cursor: 'pointer'
                      }}
                    >
                      {t.form.clearSearch}
                    </button>
                  )}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', maxHeight: '420px', overflowY: 'auto', paddingRight: '0.35rem' }}>
                  {filteredHistory.map((entry) => {
                    const q = historySearchQuery.trim().toLowerCase();
                    const matchedClip = q ? entry.clip_titles?.find(t => t.toLowerCase().includes(q)) : null;
                    const matchedQuote = (!matchedClip && q) ? entry.key_quotes?.find(k => k.toLowerCase().includes(q)) : null;

                    return (
                      <div
                        key={`${entry.video_id}_${entry.duration_pref}_${entry.range_suffix || ''}`}
                        className="history-entry-card"
                        onClick={() => loadFromHistory(entry)}
                      >
                        {/* Thumbnail with overlay duration badge */}
                        <div style={{ position: 'relative', flexShrink: 0 }}>
                          <img
                            src={entry.thumbnail}
                            alt=""
                            onError={(e) => {
                              (e.target as HTMLImageElement).src = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="84" height="48" viewBox="0 0 84 48"><rect width="84" height="48" fill="%231e1e2d"/><polygon points="36,18 52,24 36,30" fill="%236366f1"/></svg>';
                            }}
                            style={{ width: '84px', height: '48px', objectFit: 'cover', borderRadius: '7px', background: "var(--bg-surface)", display: 'block' }}
                          />
                          <span style={{
                            position: 'absolute',
                            bottom: '3px',
                            right: '3px',
                            background: 'rgba(0, 0, 0, 0.75)',
                            color: "var(--text-primary)",
                            fontSize: '0.65rem',
                            fontWeight: 700,
                            padding: '0.1rem 0.3rem',
                            borderRadius: '4px',
                            lineHeight: 1
                          }}>
                            {entry.duration_pref === 'auto' ? 'Auto' : entry.duration_pref}
                          </span>
                        </div>

                        {/* Title and details */}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{
                            fontSize: '0.88rem',
                            fontWeight: 600,
                            color: 'var(--text-primary)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis'
                          }}>
                            {entry.title}
                          </div>
                          <div style={{ display: 'flex', gap: '0.65rem', marginTop: '0.25rem', fontSize: '0.74rem', color: 'var(--text-muted)', flexWrap: 'wrap', alignItems: 'center' }}>
                            <span style={{ color: 'var(--secondary)', fontWeight: 600 }}>{t.form.clipsCountMeta(entry.clip_count)}</span>
                            <span>•</span>
                            <span><Icon name="clock" />{entry.duration_pref === 'auto' ? 'Auto' : entry.duration_pref}</span>
                            <span>•</span>
                            <span><Icon name="clock" />{formatRelativeTime(entry.analyzed_at)}</span>
                            <span>•</span>
                            {entry.source_type === 'gdrive' ? (
                              <a
                                href={entry.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                style={{ color: "#18865b", textDecoration: 'none', opacity: 0.9, fontWeight: 600 }}
                              >
                                 Google Drive
                              </a>
                            ) : entry.source_type === 'upload' ? (
                              <span style={{ color: "var(--primary)", opacity: 0.9, fontWeight: 600 }}>
                                 Local Video
                              </span>
                            ) : (
                              <a
                                href={entry.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                style={{ color: 'var(--primary)', textDecoration: 'none', opacity: 0.85, fontWeight: 600 }}
                              >
                                 YouTube
                              </a>
                            )}
                          </div>

                          {/* Matched clip/quote search preview */}
                          {matchedClip && (
                            <div style={{ fontSize: '0.72rem', color: "var(--primary)", marginTop: '0.25rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                              <span style={{ fontWeight: 600 }}><Icon name="info" />{t.form.matchedClipLabel}:</span>
                              <span style={{ fontStyle: 'italic', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>"{matchedClip}"</span>
                            </div>
                          )}
                          {matchedQuote && (
                            <div style={{ fontSize: '0.72rem', color: "var(--primary)", marginTop: '0.25rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                              <span style={{ fontWeight: 600 }}><Icon name="info" />{t.form.matchedQuoteLabel}:</span>
                              <span style={{ fontStyle: 'italic', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>"{matchedQuote}"</span>
                            </div>
                          )}
                        </div>

                        {/* Action buttons */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); loadFromHistory(entry); }}
                            style={{
                              background: "rgba(56, 189, 248, 0.15)",
                              border: "1px solid rgba(56, 189, 248, 0.18)",
                              color: "var(--primary)",
                              borderRadius: '6px',
                              padding: '0.35rem 0.75rem',
                              fontSize: '0.75rem',
                              fontWeight: 600,
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '0.3rem'
                            }}
                          ><Icon name="play" />{t.form.loadVideo}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => deleteHistoryEntry(entry, e)}
                            style={{
                              background: "rgba(56, 189, 248, 0.08)",
                              border: "1px solid rgba(56, 189, 248, 0.18)",
                              color: "#c53b3b",
                              borderRadius: '6px',
                              padding: '0.35rem 0.55rem',
                              cursor: 'pointer',
                              fontSize: '0.75rem'
                            }}
                            title={t.form.removeFromHistory}
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Error state */}
      {error && (
        <section className="glass-panel" style={{ borderColor: "rgba(56, 189, 248, 0.18)", background: "rgba(56, 189, 248, 0.05)" }}>
          <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'flex-start' }}>
            <span style={{ fontSize: '1.5rem', color: "#c53b3b", lineHeight: 1, marginTop: '2px' }}><Icon name="warning" /></span>
            <div style={{ flex: 1 }}>
              <h4 style={{ color: "#c53b3b", margin: 0, fontSize: '1rem', fontWeight: 700 }}>{t.errors.analysisFailed}</h4>
              {/* Subtitle failure actions */}
              {(error.toLowerCase().includes("subtitle") || error.toLowerCase().includes("transcript")) ? (
                <>
                  <div style={{
                    fontSize: '0.825rem',
                    color: 'var(--text-secondary)',
                    marginTop: '0.5rem',
                    lineHeight: '1.6',
                    whiteSpace: 'pre-wrap',
                    background: "var(--bg-inset)",
                    padding: '0.75rem 1rem',
                    borderRadius: '8px',
                    border: "1px solid rgba(255, 255, 255, 0.06)",
                    fontFamily: 'monospace',
                    maxHeight: '260px',
                    overflowY: 'auto'
                  }}>
                    {error}
                  </div>
                  <div style={{ marginTop: '0.85rem', display: 'flex', flexWrap: 'wrap', gap: '0.65rem', alignItems: 'center' }}>
                    <button
                      type="button"
                      className="glowing-btn"
                      onClick={() => handleAnalyze()}
                      disabled={loading}
                      style={{
                        padding: '0.45rem 1.15rem',
                        fontSize: '0.85rem',
                        borderRadius: '8px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        cursor: 'pointer'
                      }}
                    >
                      <span className={loading ? "spinner-icon" : ""}><Icon name="refresh" /></span>
                      {t.errors.tryAgain || "Try Again"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setWorkspaceStage('setup');
                        setShowAdvancedSetup(true);
                        setSubtitlesSource('manual');
                        setTimeout(() => {
                          const fileInput = document.getElementById('manual-subtitle-file');
                          if (fileInput) fileInput.click();
                        }, 80);
                      }}
                      style={{
                        background: "rgba(255, 255, 255, 0.06)",
                        border: "1px solid rgba(255, 255, 255, 0.09)",
                        color: 'var(--text-primary)',
                        borderRadius: '8px',
                        padding: '0.45rem 0.85rem',
                        fontSize: '0.8rem',
                        fontWeight: 500,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.35rem'
                      }}
                    ><Icon name="type" />{t.form.uploadCustomSubtitles}
                    </button>
                  </div>
                  <div style={{ marginTop: '0.75rem', padding: '0.6rem 0.85rem', background: "rgba(255, 255, 255, 0.03)", borderRadius: '8px', borderLeft: "3px solid #916100", fontSize: '0.8rem', color: 'var(--text-secondary)', lineHeight: '1.5' }}><Icon name="info" /><strong>Tip:</strong> {t.errors.noSubtitlesTip}
                  </div>
                </>
              ) : (
                /* Non-subtitle errors (e.g. Gemini API Key, quota, general errors) */
                <>
                  <p style={{ fontSize: '0.875rem', color: 'var(--text-secondary)', marginTop: '0.35rem', lineHeight: '1.5', whiteSpace: 'pre-wrap' }}>{error}</p>
                  {(error.toLowerCase().includes("api key") || error.toLowerCase().includes("quota") || error.toLowerCase().includes("flash model") || error.toLowerCase().includes("aistudio") || error.toLowerCase().includes("rate limit")) && (
                    <div style={{ marginTop: '0.75rem', display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center' }}>
                      <button
                        type="button"
                        onClick={() => {
                          setWorkspaceStage('setup');
                          setShowAdvancedSetup(true);
                          setTimeout(() => {
                            const keyInput = document.getElementById('gemini-key-input') as HTMLInputElement | null;
                            if (keyInput) {
                              keyInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
                              keyInput.focus();
                              keyInput.select();
                            }
                          }, 80);
                        }}
                        style={{
                          background: "rgba(56, 189, 248, 0.15)",
                          border: "1px solid rgba(56, 189, 248, 0.18)",
                          color: "#c53b3b",
                          borderRadius: '8px',
                          padding: '0.4rem 0.85rem',
                          fontSize: '0.8rem',
                          fontWeight: 600,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                          transition: 'all 0.2s ease'
                        }}
                      ><Icon name="key" />{t.errors.changeApiKeyAction}
                      </button>
                      <a
                        href="https://aistudio.google.com/app/apikey"
                        target="_blank"
                        rel="noreferrer"
                        style={{
                          color: 'var(--primary)',
                          fontSize: '0.8rem',
                          textDecoration: 'underline',
                          fontWeight: 500
                        }}
                      >
                        {t.errors.getNewKeyLink}
                      </a>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Loading Steps state with Real Progress Bars & Cognitive AI Diagnostics */}
      {loading && (
        <section
          ref={loadingSectionRef}
          id="loading-progress-section"
          className="glass-panel"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '1.5rem',
            alignItems: 'center',
            padding: '2.5rem 1.75rem',
            scrollMarginTop: '2.5rem'
          }}
        >
          <div style={{ width: '100%', maxWidth: '620px' }}>
            <div style={{ textAlign: 'center', marginBottom: '1.75rem' }}>
              <h3 style={{ marginBottom: '0.4rem', fontSize: '1.4rem' }} className="text-gradient">
                {t.loading.decodingEngagement}
              </h3>
              <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', margin: 0 }}>
                {t.loading.decodingSubtitle}
              </p>
            </div>

            {/* Master Progress Bar */}
            <div style={{ marginBottom: '2rem', padding: '0.85rem 1rem', background: "rgba(255, 255, 255, 0.03)", borderRadius: '10px', border: "1px solid rgba(255, 255, 255, 0.06)" }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.45rem' }}>
                <span style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  {t.loading.pipelineCompletion}
                </span>
                <span style={{ fontSize: '0.88rem', fontWeight: 700, color: 'var(--primary)', fontVariantNumeric: 'tabular-nums' }}>
                  {overallProgress}%
                </span>
              </div>
              <div style={{ height: '7px', background: "rgba(255, 255, 255, 0.06)", borderRadius: '4px', overflow: 'hidden' }}>
                <div
                  style={{
                    height: '100%',
                    background: "var(--bg-surface-hover)",
                    width: `${overallProgress}%`,
                    transition: 'width 0.4s ease'
                  }}
                />
              </div>
            </div>

            {/* Stepper with Individual Progress Bars */}
            <div className="stepper-container">
              {/* Step 1 */}
              <div className={`step-item ${currentStep === 1 ? 'active' : currentStep > 1 ? 'completed' : ''}`}>
                <div className="step-circle">{currentStep > 1 ? '✓' : '1'}</div>
                <div className="step-content">
                  <div className="step-header-row">
                    <span className="step-label">{t.loading.step1Label}</span>
                    <span className="step-percentage">
                      {currentStep > 1 ? '100%' : `${stepProgress[1] || 0}%`}
                    </span>
                  </div>
                  <div className="step-mini-bar-track">
                    <div
                      className="step-mini-bar-fill"
                      style={{ width: `${currentStep > 1 ? 100 : (stepProgress[1] || 0)}%` }}
                    />
                  </div>
                  {currentStep === 1 && (
                    <span className="step-subtext">{t.loading.step1Subtext}</span>
                  )}
                </div>
              </div>

              {/* Step 2 */}
              <div className={`step-item ${currentStep === 2 ? 'active' : currentStep > 2 ? 'completed' : ''}`}>
                <div className="step-circle">{currentStep > 2 ? '✓' : '2'}</div>
                <div className="step-content">
                  <div className="step-header-row">
                    <span className="step-label">{t.loading.step2Label}</span>
                    <span className="step-percentage">
                      {currentStep > 2 ? '100%' : currentStep === 2 ? `${stepProgress[2] || 0}%` : '0%'}
                    </span>
                  </div>
                  <div className="step-mini-bar-track">
                    <div
                      className="step-mini-bar-fill"
                      style={{ width: `${currentStep > 2 ? 100 : currentStep === 2 ? (stepProgress[2] || 0) : 0}%` }}
                    />
                  </div>
                  {currentStep === 2 && (
                    <span className="step-subtext">{t.loading.step2Subtext}</span>
                  )}
                </div>
              </div>

              {/* Step 3 */}
              <div className={`step-item ${currentStep === 3 ? 'active' : currentStep > 3 ? 'completed' : ''}`}>
                <div className="step-circle">{currentStep > 3 ? '✓' : '3'}</div>
                <div className="step-content">
                  <div className="step-header-row">
                    <span className="step-label">{t.loading.step3Label}</span>
                    <span className="step-percentage">
                      {currentStep > 3 ? '100%' : currentStep === 3 ? `${stepProgress[3] || 0}%` : '0%'}
                    </span>
                  </div>
                  <div className="step-mini-bar-track">
                    <div
                      className="step-mini-bar-fill"
                      style={{ width: `${currentStep > 3 ? 100 : currentStep === 3 ? (stepProgress[3] || 0) : 0}%` }}
                    />
                  </div>
                  {currentStep === 3 && (
                    <div style={{ marginTop: '0.45rem', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                      <div style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.4rem',
                        padding: '0.2rem 0.6rem',
                        background: "rgba(56, 189, 248, 0.12)",
                        border: "1px solid rgba(56, 189, 248, 0.18)",
                        borderRadius: '6px',
                        fontSize: '0.75rem',
                        color: "var(--primary)",
                        fontWeight: 600,
                        width: 'fit-content'
                      }}>
                        <span className="spinner-icon" style={{ fontSize: '0.75rem' }}><Icon name="refresh" /></span>
                        <span>{aiStage || t.loading.step3Label}</span>
                      </div>
                      <span className="step-subtext" style={{ color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                        {aiDetail || loadingDetails || t.loading.step3Subtext}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Step 4 */}
              <div className={`step-item ${currentStep === 4 ? 'active' : ''}`}>
                <div className="step-circle">{currentStep > 4 ? '✓' : '4'}</div>
                <div className="step-content">
                  <div className="step-header-row">
                    <span className="step-label">{t.loading.step4Label}</span>
                    <span className="step-percentage">
                      {currentStep === 4 ? `${stepProgress[4] || 0}%` : '0%'}
                    </span>
                  </div>
                  <div className="step-mini-bar-track">
                    <div
                      className="step-mini-bar-fill"
                      style={{ width: `${currentStep === 4 ? (stepProgress[4] || 0) : 0}%` }}
                    />
                  </div>

                  {currentStep === 4 && (
                    <div className="ai-activity-card">
                      <div className="ai-activity-topbar">
                        <div className="ai-engine-badge">
                          <span style={{ fontSize: '0.85rem' }}><Icon name="info" /></span>
                          <span>{t.loading.aiEngineBadge}</span>
                          {activeProcessingModel && (
                            <span style={{ opacity: 0.85, fontWeight: 500 }}>({activeProcessingModel})</span>
                          )}
                        </div>
                        <div className="ai-timer-badge">
                          <span>{t.loading.timeElapsed(loadingElapsedTime)}</span>
                        </div>
                      </div>

                      <div>
                        <div className="ai-stage-title">
                          <span style={{ animation: 'spin 2.5s linear infinite', display: 'inline-block' }}><Icon name="info" /></span>
                          <span>{aiStage || t.loading.synthesizingHighlights}</span>
                        </div>
                      </div>

                      <div className="ai-stage-detail">
                        {aiDetail || loadingDetails || t.loading.evaluatingGradients}
                      </div>

                      {/* 4 Micro-phase progress pills */}
                      <div className="ai-subphases-row">
                        <div className={`ai-subphase-pill ${(stepProgress[4] || 0) >= 25 ? 'completed' : (stepProgress[4] || 0) >= 5 ? 'active' : ''}`}>
                          {t.loading.subphase1}
                        </div>
                        <div className={`ai-subphase-pill ${(stepProgress[4] || 0) >= 55 ? 'completed' : (stepProgress[4] || 0) >= 25 ? 'active' : ''}`}>
                          {t.loading.subphase2}
                        </div>
                        <div className={`ai-subphase-pill ${(stepProgress[4] || 0) >= 80 ? 'completed' : (stepProgress[4] || 0) >= 55 ? 'active' : ''}`}>
                          {t.loading.subphase3}
                        </div>
                        <div className={`ai-subphase-pill ${(stepProgress[4] || 0) >= 95 ? 'completed' : (stepProgress[4] || 0) >= 80 ? 'active' : ''}`}>
                          {t.loading.subphase4}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div style={{ marginTop: '1.75rem', textAlign: 'center', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
              <span className="pulsing-text"><Icon name="settings" />{loadingDetails}</span>
            </div>
          </div>
        </section>
      )}

      {/* STAGE 3: VIZARD-STYLE CLEAN RESULTS SCREEN */}
      {workspaceStage === 'results' && !loading && result && result.analysis_mode !== 'football' && (
        <>
          <section className="vizard-results-topbar">
            <div className="vizard-results-title-group">
              <button
                type="button"
                className="vizard-back-btn"
                onClick={() => setWorkspaceStage('home')}
                title={language === 'id' ? 'Mulai proyek video baru' : 'Start new project'}
              >
                + {language === 'id' ? 'Video Baru' : 'New Video'}
              </button>
              <div style={{ minWidth: 0 }}>
                <div className="vizard-project-name" title={result.title}>{result.title}</div>
                <div className="vizard-project-meta">
                  <span>{sortedClips.length} {language === 'id' ? 'klip ditemukan' : 'clips found'}</span>
                  <span>•</span>
                  <span>{result.model || effectiveModel}</span>
                </div>
              </div>
            </div>

            <div className="vizard-results-actions">
              <button
                type="button"
                className={`vizard-drawer-toggle-btn ${showOriginalVideoDrawer ? 'active' : ''}`}
                onClick={() => setShowOriginalVideoDrawer(prev => !prev)}
              >
                <span>🎬</span>
                <span>{showOriginalVideoDrawer ? (language === 'id' ? 'Tutup Video Asli' : 'Hide Original Video') : (language === 'id' ? 'Video Asli & Heatmap' : 'Original Video & Heatmap')}</span>
              </button>
              <button
                type="button"
                className="vizard-secondary-pill-btn"
                onClick={() => setWorkspaceStage('setup')}
              >
                <span>⚙️</span>
                <span>{language === 'id' ? 'Atur Ulang' : 'Re-configure'}</span>
              </button>
              {sortedClips.length > 0 && (
                <button
                  type="button"
                  className="vizard-primary-studio-btn"
                  onClick={() => openStudioForClip(activeClip || sortedClips[0])}
                >
                  <span>🎨</span>
                  <span>{language === 'id' ? `Buka Studio (${markedClipsList.length || sortedClips.length} Klip) →` : `Open Studio (${markedClipsList.length || sortedClips.length}) →`}</span>
                </button>
              )}
            </div>
          </section>

        <main className={`dashboard-grid ${(showOriginalVideoDrawer && dashboardLayoutMode === 'split') ? '' : 'dashboard-full-mode'}`}>
          {/* Left panel: Collapsible Player + Heatmap + AI Summary Drawer */}
          {showOriginalVideoDrawer && (
          <div className="sticky-player-panel" ref={leftPanelRef}>
            <div className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              <h2 style={{ fontSize: '1.25rem', lineHeight: 1.3 }}>{result.title}</h2>

              <div className="video-wrapper" style={{ position: 'relative' }}>
                {(result.video_url || result.source_type === 'upload' || result.source_type === 'gdrive' || result.video_id?.startsWith('upload_') || result.video_id?.startsWith('gdrive_')) ? (
                  <video
                    key={`direct-player-${result.video_id}`}
                    ref={directVideoPlayerRef}
                    src={result.video_url ? encodeURI(result.video_url) : `/api/video/${encodeURIComponent(result.video_id)}`}
                    controls
                    playsInline
                    preload="auto"
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: '100%',
                      borderRadius: '8px',
                      objectFit: 'contain',
                      background: "var(--bg-surface)",
                      zIndex: 2
                    }}
                    onTimeUpdate={(e) => {
                      setCurrentTime(e.currentTarget.currentTime);
                    }}
                    onPlay={() => startTracking()}
                    onPause={() => stopTracking()}
                    onError={(e) => {
                      const vid = e.currentTarget;
                      const fallback = `/api/video/${encodeURIComponent(result.video_id)}`;
                      if (vid.src !== fallback && !vid.src.endsWith(fallback)) {
                        console.warn('[Player] Direct video failed, attempting fallback to server stream:', fallback);
                        vid.src = fallback;
                        vid.load();
                      }
                    }}
                  />
                ) : (
                  <div id="youtube-player-container" style={{ width: '100%', height: '100%', position: 'absolute', top: 0, left: 0 }}>
                    <div id="youtube-player"></div>
                  </div>
                )}
                {subtitlesSource === 'manual' && currentSubtitle && (
                  <div className="video-subtitle-overlay">
                    <span>{currentSubtitle.text}</span>
                  </div>
                )}
              </div>

              {/* Refresh Player control */}
              {/* Player control buttons: Refresh Player & Download Raw Video */}
              <div style={{ display: 'flex', gap: '0.6rem', marginTop: '0.25rem', marginBottom: '0.25rem' }}>
                <button
                  type="button"
                  className="form-input"
                  onClick={handleRefreshPlayer}
                  style={{
                    flex: 1,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '0.4rem',
                    fontSize: '0.8rem',
                    padding: '0.5rem 1rem',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    background: "rgba(255, 255, 255, 0.03)",
                    border: "1px solid rgba(255, 255, 255, 0.06)",
                    color: 'var(--text-primary)'
                  }}
                >
                  {t.results.refreshPlayer}
                </button>

                <button
                  type="button"
                  className="form-input glowing-btn"
                  onClick={handleDownloadRawVideo}
                  disabled={isDownloadingRaw}
                  title="Download full original YouTube video at highest 1080p resolution"
                  style={{
                    flex: 1,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '0.4rem',
                    fontSize: '0.8rem',
                    padding: '0.5rem 1rem',
                    borderRadius: '8px',
                    cursor: isDownloadingRaw ? 'not-allowed' : 'pointer',
                    background: "var(--bg-surface-hover)",
                    border: "1px solid rgba(56, 189, 248, 0.18)",
                    color: "var(--text-primary)",
                    fontWeight: 600
                  }}
                >
                  {isDownloadingRaw ? (
                    <>
                      <Icon name="loader" className="spinner-icon" />
                      {t.results.downloadingRawVideo}
                    </>
                  ) : (
                    <>{t.results.downloadRawVideo}</>
                  )}
                </button>
              </div>

              {/* Raw Video Download Real-time Progress Bar */}
              {rawDownloadProgress && (
                <div className="raw-download-progress-card">
                  <div className="progress-card-header">
                    <span className="progress-card-title">
                      {rawDownloadProgress.status === 'ready' ? (
                        <span style={{ color: "#18865b" }}><Icon name="check" />{t.rawDownload.readyBadge}</span>
                      ) : (
                        <>
                          <Icon name="loader" className="spinner-icon" />
                          <span>{t.rawDownload.downloadingTitle(rawDownloadProgress.percent.toFixed(1))}</span>
                        </>
                      )}
                    </span>
                    {rawDownloadProgress.eta && rawDownloadProgress.status !== 'ready' && (
                      <span className="progress-card-eta">{t.rawDownload.eta(rawDownloadProgress.eta)}</span>
                    )}
                  </div>
                  <div className="progress-track">
                    <div
                      className="progress-fill-bar"
                      style={{
                        width: `${Math.min(100, Math.max(0, rawDownloadProgress.percent))}%`,
                        background: rawDownloadProgress.status === 'ready' ? "var(--bg-surface-hover)" : undefined
                      }}
                    />
                  </div>
                  <div className="progress-card-meta">
                    <span>
                      {rawDownloadProgress.downloaded || t.rawDownload.connecting} {rawDownloadProgress.total ? `/ ${rawDownloadProgress.total}` : ''}
                    </span>
                    <span>{rawDownloadProgress.speed || ''}</span>
                  </div>
                </div>
              )}

              {/* Heatmap Timeline component */}
              <HeatmapTimeline
                duration={result.duration}
                heatmap={result.heatmap}
                currentTime={currentTime}
                onSeek={handleSeek}
                activeClip={activeClip}
              />
            </div>

            {/* AI Summary card */}
            <div className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              <div>
                <h3 style={{ fontSize: '1.05rem', color: 'var(--primary)', marginBottom: '0.5rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{t.results.videoSummary}</h3>
                {(() => {
                  const { text, hashtags } = extractHashtagsAndText(result.summary);
                  return (
                    <>
                      {hashtags.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginBottom: '0.75rem' }}>
                          {hashtags.map((tag, idx) => (
                            <span
                              key={idx}
                              className="summary-hashtag-highlight"
                              style={{
                                color: 'var(--accent)',
                                fontWeight: '600',
                                background: 'rgba(16, 185, 129, 0.1)',
                                padding: '2px 6px',
                                borderRadius: '4px',
                                border: '1px solid rgba(16, 185, 129, 0.2)',
                                fontSize: '0.75rem',
                                display: 'inline-block'
                              }}
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                      <p style={{ fontSize: '0.875rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>{text}</p>
                    </>
                  );
                })()}
              </div>

              <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '1rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
                  <h3 style={{ fontSize: '1.05rem', color: 'var(--secondary)', margin: 0, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    {t.results.generatedClipsOverview(result.clips.length)}
                  </h3>
                  <div style={{ position: 'relative', display: 'inline-block' }}>
                    <button
                      type="button"
                      onClick={(e) => toggleTimestampMenu('overview', e)}
                      title={t.results.copyAllTimestampsTooltip}
                      style={{
                        fontSize: '0.72rem',
                        padding: '0.2rem 0.55rem',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.25rem',
                        borderRadius: '6px',
                        background: copyTimestampMenuTarget === 'overview' ? "rgba(56, 189, 248, 0.15)" : "rgba(255, 255, 255, 0.06)",
                        border: `1px solid ${copyTimestampMenuTarget === 'overview' ? "rgba(56, 189, 248, 0.18)" : 'var(--border-color)'}`,
                        color: copyTimestampMenuTarget === 'overview' ? 'var(--secondary)' : 'var(--text-secondary)',
                        cursor: 'pointer',
                        fontWeight: 600,
                        transition: 'var(--transition-smooth)'
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = 'rgba(255, 94, 58, 0.12)';
                        e.currentTarget.style.borderColor = 'rgba(255, 94, 58, 0.4)';
                        e.currentTarget.style.color = 'var(--secondary)';
                      }}
                      onMouseLeave={(e) => {
                        if (copyTimestampMenuTarget !== 'overview') {
                          e.currentTarget.style.background = 'rgba(255, 255, 255, 0.05)';
                          e.currentTarget.style.borderColor = 'var(--border-color)';
                          e.currentTarget.style.color = 'var(--text-secondary)';
                        }
                      }}
                    >
                      {t.results.copyAllTimestamps} ▾
                    </button>
                    {copyTimestampMenuTarget === 'overview' && renderTimestampFormatMenu('right')}
                  </div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', maxHeight: '250px', overflowY: 'auto', paddingRight: '0.5rem' }}>
                  {result.clips.map((clip, idx) => {
                    const isSelected = activeClip?.start_time === clip.start_time && activeClip?.end_time === clip.end_time;
                    const clipKey = `${clip.start_time}_${clip.end_time}`;
                    const isMarked = !!markedClips[clipKey];
                    return (
                      <div
                        key={idx}
                        onClick={() => setActiveClip(clip)}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          fontSize: '0.8rem',
                          padding: '0.5rem',
                          borderRadius: '6px',
                          background: isSelected
                            ? "rgba(56, 189, 248, 0.1)"
                            : "rgba(255, 255, 255, 0.03)",
                          border: isSelected
                            ? '1px solid var(--secondary)'
                            : '1px solid transparent',
                          cursor: 'pointer',
                          transition: 'var(--transition-smooth)',
                          opacity: 1
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flex: 1, overflow: 'hidden' }}>
                          <input
                            type="checkbox"
                            checked={isMarked}
                            onChange={(e) => {
                              e.stopPropagation();
                              toggleMarkedClip(clipKey);
                            }}
                            style={{
                              width: '14px',
                              height: '14px',
                              cursor: 'pointer',
                              accentColor: 'var(--secondary)'
                            }}
                          />
                          <span style={{
                            fontWeight: isSelected ? 700 : 500,
                            color: isMarked
                              ? 'var(--secondary)'
                              : (isSelected ? 'var(--text-primary)' : 'var(--text-secondary)'),
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis'
                          }}>
                            {idx + 1}. {clip.title}
                          </span>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.15rem', flexShrink: 0 }}>
                          <span style={{
                            fontSize: '0.68rem',
                            fontWeight: 700,
                            color: clip.virality_score >= 90 ? 'var(--secondary)' : 'var(--primary)',
                            background: clip.virality_score >= 90
                              ? "rgba(56, 189, 248, 0.12)"
                              : "rgba(56, 189, 248, 0.12)",
                            border: `1px solid ${clip.virality_score >= 90 ? "rgba(56, 189, 248, 0.18)" : "rgba(56, 189, 248, 0.18)"}`,
                            borderRadius: '4px',
                            padding: '0.05rem 0.35rem',
                            whiteSpace: 'nowrap'
                          }}><Icon name="info" />{clip.virality_score}%
                          </span>
                          <span
                            onClick={(e) => handleCopyTimestamp(clip, e)}
                            title={t.results.copyTimestampTooltip}
                            style={{
                              color: 'var(--text-muted)',
                              fontFamily: 'monospace',
                              fontSize: '0.68rem',
                              whiteSpace: 'nowrap',
                              cursor: 'pointer',
                              padding: '1px 4px',
                              borderRadius: '3px',
                              transition: 'all 0.15s ease'
                            }}
                            onMouseEnter={(e) => {
                              e.currentTarget.style.color = 'var(--secondary)';
                              e.currentTarget.style.background = 'rgba(255, 94, 58, 0.15)';
                            }}
                            onMouseLeave={(e) => {
                              e.currentTarget.style.color = 'var(--text-muted)';
                              e.currentTarget.style.background = 'transparent';
                            }}
                          ><Icon name="clock" />{formatSeconds(clip.start_time)} – {formatSeconds(clip.end_time)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
          )}

          {/* Right panel: Suggested Clips scrollable list */}
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '1.25rem',
            maxHeight: (dashboardLayoutMode === 'split' && leftPanelHeight) ? `${leftPanelHeight}px` : 'none',
            width: '100%'
          }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '1.25rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <h2 style={{ fontSize: '1.4rem', fontFamily: 'Outfit', fontWeight: 700, margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <span style={{ color: '#38bdf8' }}>🎬</span>
                    <span>{t.results.recommendedClips}</span>
                  </h2>
                  <span style={{ fontSize: '0.75rem', background: 'rgba(56, 189, 248, 0.15)', color: '#38bdf8', padding: '0.2rem 0.6rem', borderRadius: '6px', fontWeight: 700 }}>
                    {sortedClips.length} Klip
                  </span>
                </div>

                {/* View Switcher: Daftar Rapi Vizard vs Slider vs Grid */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <div className="layout-segmented-control">
                    <button
                      type="button"
                      className={`segmented-btn ${(clipsViewMode === 'vizard' || clipsViewMode === 'list') ? 'active' : ''}`}
                      onClick={() => setClipsViewMode('vizard')}
                      title="Tampilan Rapi Ala Vizard (Thumbnail 9:16 + Skor + Transkrip)"
                    >
                      <span>▤ Daftar Rapi</span>
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${clipsViewMode === 'carousel' ? 'active' : ''}`}
                      onClick={() => setClipsViewMode('carousel')}
                      title="Tampilan Slider 9:16 HP (Bisa Digeser)"
                    >
                      <span>🎠 Slider 9:16</span>
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${clipsViewMode === 'grid' ? 'active' : ''}`}
                      onClick={() => setClipsViewMode('grid')}
                      title="Tampilan Storyboard Grid (CapCut / OpusClip)"
                    >
                      <span>🎴 Grid Visual</span>
                    </button>
                  </div>

                  {showOriginalVideoDrawer && (
                    <button
                      type="button"
                      className="dashboard-mode-toggle-btn"
                      onClick={() => setDashboardLayoutMode(dashboardLayoutMode === 'full' ? 'split' : 'full')}
                      title={dashboardLayoutMode === 'full' ? 'Beralih ke layout split samping' : 'Beralih ke layout lebar penuh'}
                    >
                      {dashboardLayoutMode === 'full' ? '◫ Split Layar' : '🖥️ Layar Penuh'}
                    </button>
                  )}
                </div>
              </div>

              {/* Analysis Metadata Info Bar */}
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '1rem',
                padding: '0.6rem 1rem',
                borderRadius: '10px',
                background: "rgba(255, 255, 255, 0.03)",
                border: '1px solid var(--border-color)',
                fontSize: '0.8rem',
                color: 'var(--text-secondary)',
                flexWrap: 'wrap'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <span style={{ fontSize: '1rem' }}><Icon name="info" /></span>
                  <span>{t.results.aiModelBadge}</span>
                  <strong style={{ color: 'var(--primary)', fontWeight: 600 }}>
                    {result.model || effectiveModel}
                  </strong>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <span style={{ fontSize: '1rem' }}><Icon name="video" /></span>
                  <span>{t.results.generatedClipsBadge}</span>
                  <strong style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                    {result.clips.length}
                  </strong>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <span style={{ fontSize: '1rem' }}><Icon name="bookmark" /></span>
                  <span>{t.results.markedClipsBadge}</span>
                  <strong style={{ color: 'var(--secondary)', fontWeight: 600 }}>
                    {result.clips.filter(clip => !!markedClips[`${clip.start_time}_${clip.end_time}`]).length}
                  </strong>
                </div>
              </div>

              {/* Search & Filter Controls */}
              <div className="filter-controls-bar">
                <input
                  type="text"
                  className="form-input search-filter-input"
                  placeholder={t.results.searchPlaceholder}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  style={{ padding: '0.6rem 1rem', fontSize: '0.875rem' }}
                />

                <select
                  className="form-input virality-filter-select"
                  value={viralityFilter}
                  onChange={(e) => setViralityFilter(e.target.value as any)}
                  style={{ width: 'auto', padding: '0.6rem 2rem 0.6rem 1rem', fontSize: '0.875rem', cursor: 'pointer' }}
                >
                  <option value="all">{t.results.filterAllScores}</option>
                  <option value="high">{t.results.filterHigh}</option>
                  <option value="medium">{t.results.filterMidLow}</option>
                  <option value="marked">{t.results.filterMarkedOnly}</option>
                </select>

                <select
                  className="form-input virality-filter-select"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as any)}
                  style={{ width: 'auto', padding: '0.6rem 2rem 0.6rem 1rem', fontSize: '0.875rem', cursor: 'pointer' }}
                >
                  <option value="virality">{t.results.sortVirality}</option>
                  <option value="time">{t.results.sortTime}</option>
                  <option value="duration">{t.results.sortDuration}</option>
                  <option value="marked">{t.results.sortMarked}</option>
                </select>
              </div>

              {/* Soclvisuals-style Capsule Filter Tabs (All, Hot, Rendered, Review All) */}
              <div className="socl-filter-tabs">
                <button
                  type="button"
                  className={`socl-pill-btn ${viralityFilter === 'all' ? 'active-yellow' : ''}`}
                  onClick={() => setViralityFilter('all')}
                  title="Tampilkan semua klip"
                >
                  <span>All {result.clips.length}</span>
                </button>
                <button
                  type="button"
                  className={`socl-pill-btn ${viralityFilter === 'high' ? 'active-hot' : ''}`}
                  onClick={() => setViralityFilter(viralityFilter === 'high' ? 'all' : 'high')}
                  title="Filter klip viralitas tinggi"
                >
                  <span>🔥 Hot {result.clips.filter(c => c.virality_score >= 90).length}</span>
                </button>
                <button
                  type="button"
                  className={`socl-pill-btn ${viralityFilter === 'marked' ? 'active-marked' : ''}`}
                  onClick={() => setViralityFilter(viralityFilter === 'marked' ? 'all' : 'marked')}
                  title="Filter klip yang dipilih"
                >
                  <span>☑️ Rendered {result.clips.filter(c => !!markedClips[`${c.start_time}_${c.end_time}`]).length}</span>
                </button>

                <div
                  className="socl-review-all-link"
                  onClick={() => openStudioForClip(activeClip || sortedClips[0])}
                  title="Lompat ke Clip Studio untuk review semua"
                >
                  <span>Review all in Studio ›</span>
                </div>
              </div>

              {/* Stats and Exports */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.25rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <span>{t.results.showingClipsCount(sortedClips.length, result.clips.length)}</span>
                  {result.clips && result.clips.length > 0 && (
                    <button
                      type="button"
                      className="action-link-btn mark-all-clips-btn"
                      onClick={() => toggleAllMarkedClips()}
                      title={result.clips.every(clip => !!markedClips[`${clip.start_time}_${clip.end_time}`]) ? t.results.unmarkAllClips : t.results.markAllClips}
                      style={{
                        background: "rgba(56, 189, 248, 0.12)",
                        border: "1px solid rgba(56, 189, 248, 0.18)",
                        color: result.clips.every(clip => !!markedClips[`${clip.start_time}_${clip.end_time}`]) ? "#c53b3b" : 'var(--primary)',
                        borderRadius: '5px',
                        padding: '0.2rem 0.55rem',
                        fontSize: '0.74rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.3rem',
                        transition: 'var(--transition-smooth)'
                      }}
                    >
                      {result.clips.every(clip => !!markedClips[`${clip.start_time}_${clip.end_time}`])
                        ? t.results.unmarkAllClips
                        : t.results.markAllClips}
                    </button>
                  )}
                  {result.clips.filter(clip => !!markedClips[`${clip.start_time}_${clip.end_time}`]).length > 0 && (
                    <button
                      type="button"
                      className="storyboard-quick-studio-batch-btn"
                      onClick={() => openStudioForClip(activeClip || sortedClips[0])}
                      title="Buka semua klip terpilih di Clip Studio"
                    >
                      <span>⚡ Buka {result.clips.filter(clip => !!markedClips[`${clip.start_time}_${clip.end_time}`]).length} Klip di Studio (9:16)</span>
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                  <div style={{ position: 'relative', display: 'inline-block' }}>
                    <button
                      type="button"
                      className="action-link-btn"
                      onClick={(e) => toggleTimestampMenu('toolbar', e)}
                      title={t.results.copyAllTimestampsTooltip}
                      style={{ background: 'none', border: 'none', color: 'var(--secondary)', cursor: 'pointer', fontWeight: 600, fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: '0.2rem' }}
                    >
                      {t.results.copyAllTimestamps} ▾
                    </button>
                    {copyTimestampMenuTarget === 'toolbar' && renderTimestampFormatMenu('left')}
                  </div>
                  <span style={{ color: 'var(--border-color)' }}>|</span>
                  <button
                    type="button"
                    className="action-link-btn"
                    onClick={handleCopyAllMarkdown}
                    style={{ background: 'none', border: 'none', color: 'var(--primary)', cursor: 'pointer', fontWeight: 600, fontSize: '0.8rem' }}
                  >
                    {t.results.copyAllMd}
                  </button>
                  <span style={{ color: 'var(--border-color)' }}>|</span>
                  <button
                    type="button"
                    className="action-link-btn"
                    onClick={handleExportJSON}
                    style={{ background: 'none', border: 'none', color: 'var(--secondary)', cursor: 'pointer', fontWeight: 600, fontSize: '0.8rem' }}
                  >
                    {t.results.downloadJson}
                  </button>
                  {result.transcript && (
                    <>
                      <span style={{ color: 'var(--border-color)' }}>|</span>
                      <button
                        type="button"
                        className="action-link-btn"
                        onClick={handleExportSRT}
                        style={{ background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontWeight: 600, fontSize: '0.8rem' }}
                      >
                        {t.results.downloadSrt}
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>

            {sortedClips.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '3rem 1rem', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
                {t.results.noClipsMatch}
              </div>
            ) : clipsViewMode === 'carousel' ? (
              <div className="phone-carousel-wrapper">
                <button
                  type="button"
                  className="carousel-nav-btn prev"
                  onClick={() => scrollCarousel('left')}
                  title="Geser ke kiri"
                  aria-label="Previous clips"
                >
                  ‹
                </button>

                <div
                  className="phone-carousel-track"
                  ref={carouselRef}
                >
                  {sortedClips.map((clip, index) => {
                    const isActive = activeClip?.start_time === clip.start_time && activeClip?.end_time === clip.end_time;
                    const isMarked = !!markedClips[`${clip.start_time}_${clip.end_time}`];
                    const clipDuration = clip.end_time - clip.start_time;
                    const videoThumb = (result.source_type === 'youtube' || (!result.video_id?.startsWith('upload_') && !result.video_id?.startsWith('gdrive_')))
                      ? `https://img.youtube.com/vi/${result.video_id}/hqdefault.jpg`
                      : null;
                    const categoryTag = index % 4 === 0 ? 'CTRL' : index % 4 === 1 ? 'INSP' : index % 4 === 2 ? 'EDU' : 'HOOK';
                    const categoryClass = index % 4 === 0 ? 'tag-ctrl' : index % 4 === 1 ? 'tag-insp' : index % 4 === 2 ? 'tag-edu' : 'tag-hook';
                    const quoteText = clip.key_quotes && clip.key_quotes[0]
                      ? clip.key_quotes[0]
                      : clip.hook_variations && clip.hook_variations[0]
                      ? clip.hook_variations[0]
                      : clip.title;

                    return (
                      <div
                        key={index}
                        id={`phone-reel-card-${index}`}
                        className={`phone-reel-card ${isActive ? 'active' : ''} ${isMarked ? 'is-marked' : ''}`}
                        onClick={() => {
                          setActiveClip(clip);
                        }}
                      >
                        {/* Dynamic Island Notch */}
                        <div className="phone-dynamic-island" />

                        {/* 9:16 Video Background Thumbnail */}
                        {videoThumb ? (
                          <img
                            src={videoThumb}
                            alt={clip.title}
                            className="phone-reel-thumb"
                            loading="lazy"
                            onError={(e) => {
                              (e.currentTarget as HTMLImageElement).src = `https://img.youtube.com/vi/${result.video_id}/mqdefault.jpg`;
                            }}
                          />
                        ) : (
                          <div className="phone-reel-thumb" style={{ background: '#0f172a', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            <Icon name="video" size={36} />
                          </div>
                        )}

                        {/* Dark Gradient Overlay */}
                        <div className="phone-reel-overlay-gradient" />

                        {/* Top Pills Row (Soclvisuals Category & Star/Score) */}
                        <div className="phone-reel-top-row">
                          <span className={`phone-tag-category ${categoryClass}`}>
                            {categoryTag}
                          </span>
                          <span className="phone-tag-score">
                            ★ {clip.virality_score} · {formatSeconds(clipDuration)}
                          </span>
                        </div>

                        {/* Hover / Center Play Button */}
                        <div
                          className="phone-center-play"
                          onClick={(e) => {
                            e.stopPropagation();
                            playClip(clip);
                          }}
                          title="Putar klip di player"
                        >
                          <svg viewBox="0 0 24 24" fill="currentColor" width="22" height="22">
                            <path d="M8 5v14l11-7z" />
                          </svg>
                        </div>

                        {/* Bottom Phone Card Footer */}
                        <div className="phone-reel-bottom">
                          {/* Live Subtitle / Spoken Hook Preview */}
                          <div className="phone-subtitles-preview" title={quoteText}>
                            "{quoteText}"
                          </div>

                          {/* Meta Row: 9:16 Aspect Tag + Checkbox */}
                          <div className="phone-meta-row">
                            <span className="phone-aspect-pill">9:16</span>
                            <label
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', cursor: 'pointer', fontSize: '0.68rem', color: '#cbd5e1', fontWeight: 600 }}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                checked={isMarked}
                                onChange={() => toggleMarkedClip(`${clip.start_time}_${clip.end_time}`)}
                                style={{ width: '14px', height: '14px', accentColor: '#38bdf8', cursor: 'pointer' }}
                              />
                              <span>Pilih</span>
                            </label>
                          </div>

                          {/* 1-Click Studio CTA */}
                          <button
                            type="button"
                            className="phone-open-studio-cta"
                            onClick={(e) => {
                              e.stopPropagation();
                              openStudioForClip(clip);
                            }}
                            title="Buka dan edit di Clip Studio 9:16"
                          >
                            <span>⚡ Edit di Studio (9:16)</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <button
                  type="button"
                  className="carousel-nav-btn next"
                  onClick={() => scrollCarousel('right')}
                  title="Geser ke kanan"
                  aria-label="Next clips"
                >
                  ›
                </button>
              </div>
            ) : (clipsViewMode === 'grid' || clipsViewMode === 'feed') ? (
              <div className={`storyboard-card-grid ${clipsViewMode === 'feed' ? 'aspect-9-16' : ''}`}>
                {sortedClips.map((clip, index) => {
                  const isActive = activeClip?.start_time === clip.start_time && activeClip?.end_time === clip.end_time;
                  const isMarked = !!markedClips[`${clip.start_time}_${clip.end_time}`];
                  const isExpanded = expandedClipIndex === index;
                  const clipDuration = clip.end_time - clip.start_time;
                  const clipKey = `${clip.start_time}_${clip.end_time}`;
                  const clipDlState = clipDownloadStates[clipKey];
                  const isDl = clipDlState?.status === 'downloading';
                  const isReady = clipDlState?.status === 'ready';
                  const videoThumb = (result.source_type === 'youtube' || (!result.video_id?.startsWith('upload_') && !result.video_id?.startsWith('gdrive_')))
                    ? `https://img.youtube.com/vi/${result.video_id}/hqdefault.jpg`
                    : null;

                  return (
                    <div
                      key={index}
                      id={`clip-card-${index}`}
                      className={`storyboard-card ${isActive ? 'active' : ''} ${isMarked ? 'is-marked' : ''}`}
                      onClick={() => {
                        setActiveClip(clip);
                      }}
                    >
                      {/* Media Box */}
                      <div className="storyboard-thumb-container">
                        {videoThumb ? (
                          <img
                            src={videoThumb}
                            alt={clip.title}
                            className="storyboard-thumb-img"
                            loading="lazy"
                            onError={(e) => {
                              (e.currentTarget as HTMLImageElement).src = `https://img.youtube.com/vi/${result.video_id}/mqdefault.jpg`;
                            }}
                          />
                        ) : (
                          <div className="storyboard-thumb-fallback">
                            <Icon name="video" size={32} />
                            <span>Preview Video</span>
                          </div>
                        )}

                        {/* Top Badges */}
                        <div className="storyboard-floating-header">
                          <div className={`storyboard-rank-badge ${index === 0 ? 'rank-1' : index === 1 ? 'rank-2' : index === 2 ? 'rank-3' : 'rank-other'}`}>
                            {index === 0 ? '👑 #1 TOP VIRAL' : index === 1 ? '🔥 #2 TRENDING' : index === 2 ? '⚡ #3 HOT PICK' : `#${index + 1}`}
                          </div>

                          <div className={`storyboard-score-badge ${clip.virality_score >= 90 ? 'score-high' : 'score-medium'}`}>
                            <span>🔥</span>
                            <strong>{clip.virality_score}</strong>
                            <span style={{ fontSize: '0.65rem', opacity: 0.8 }}>/100</span>
                          </div>
                        </div>

                        {/* Bottom Time Badges */}
                        <div className="storyboard-floating-footer">
                          <span className="storyboard-time-pill">
                            ⏱️ {formatSeconds(clipDuration)}
                          </span>
                          <span
                            className="storyboard-time-pill range"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSeek(clip.start_time);
                            }}
                            title="Klik untuk seek ke titik awal"
                          >
                            {formatSeconds(clip.start_time)} - {formatSeconds(clip.end_time)}
                          </span>
                        </div>

                        {/* Hover Play Button */}
                        <div
                          className="storyboard-hover-play"
                          onClick={(e) => {
                            e.stopPropagation();
                            playClip(clip);
                          }}
                          title="Putar klip di player utama"
                        >
                          <div className="storyboard-play-icon-circle">
                            <svg viewBox="0 0 24 24" fill="currentColor" width="22" height="22">
                              <path d="M8 5v14l11-7z" />
                            </svg>
                          </div>
                          <span className="storyboard-hover-play-text">Putar Klip</span>
                        </div>
                      </div>

                      {/* Content Body */}
                      <div className="storyboard-info-body">
                        {/* Title Row with Checkbox */}
                        <div className="storyboard-header-row">
                          <input
                            type="checkbox"
                            className="storyboard-checkbox"
                            checked={isMarked}
                            onChange={(e) => {
                              e.stopPropagation();
                              toggleMarkedClip(`${clip.start_time}_${clip.end_time}`);
                            }}
                            title="Pilih klip ini untuk studio & batch"
                          />
                          <h3 className="storyboard-title" title={clip.title}>
                            {clip.title}
                          </h3>
                          <button
                            type="button"
                            className="storyboard-copy-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleCopyText(clip.title, 'Judul');
                            }}
                            title="Salin Judul"
                          >
                            <Icon name="copy" size={14} />
                          </button>
                        </div>

                        {/* Viral Hook Snippet */}
                        {clip.hook_variations && clip.hook_variations.length > 0 ? (
                          <div className="storyboard-hook-box">
                            <span className="hook-pill-tag">🎣 HOOK VIRAL</span>
                            <p className="hook-quote-text">"{clip.hook_variations[0]}"</p>
                          </div>
                        ) : clip.key_quotes && clip.key_quotes.length > 0 ? (
                          <div className="storyboard-hook-box">
                            <span className="hook-pill-tag">💬 KUTIPAN</span>
                            <p className="hook-quote-text">“{clip.key_quotes[0]}”</p>
                          </div>
                        ) : null}

                        {/* Evidence */}
                        {clip.detection_evidence && (
                          <p className="storyboard-evidence">
                            💡 {clip.detection_evidence}
                          </p>
                        )}

                        {/* Expandable Details Drawer */}
                        {isExpanded && (
                          <div className="storyboard-drawer" onClick={(e) => e.stopPropagation()}>
                            {clip.transcript && (
                              <div className="drawer-subblock">
                                <span className="drawer-subblock-title">📝 Transkrip Klip</span>
                                <p className="drawer-subblock-content">{clip.transcript}</p>
                              </div>
                            )}
                            {clip.caption_suggestion && (
                              <div className="drawer-subblock">
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                                  <span className="drawer-subblock-title">📱 Caption Sosmed</span>
                                  <button
                                    type="button"
                                    className="copy-mini-btn"
                                    onClick={() => {
                                      const caption = clip.caption_suggestion || '';
                                      const tags = (clip.hashtag_suggestion || '').toLowerCase();
                                      const text = tags && !caption.toLowerCase().includes(tags) ? `${caption}\n\n${tags}` : caption;
                                      handleCopyText(text, 'Caption');
                                    }}
                                  >
                                    Salin
                                  </button>
                                </div>
                                <p className="drawer-subblock-content">{clip.caption_suggestion}</p>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Action Buttons */}
                        <div className="storyboard-card-actions">
                          <button
                            type="button"
                            className="storyboard-studio-cta"
                            onClick={(e) => {
                              e.stopPropagation();
                              openStudioForClip(clip);
                            }}
                            title="Buka dan edit di Clip Studio 9:16"
                          >
                            <span>⚡ Buka di Studio (9:16)</span>
                          </button>

                          <div className="storyboard-secondary-actions">
                            <button
                              type="button"
                              className="storyboard-tool-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                setTrimmerClip(clip);
                              }}
                              title="Potong awal & akhir durasi klip"
                            >
                              <Icon name="scissors" size={14} />
                              <span>Trim</span>
                            </button>

                            <button
                              type="button"
                              className="storyboard-tool-btn"
                              disabled={isDl}
                              onClick={(e) => {
                                e.stopPropagation();
                                setTrimmerClip(clip);
                              }}
                              title="Unduh klip"
                              style={{ color: isReady ? '#10b981' : undefined }}
                            >
                              {isDl ? (
                                <>
                                  <Icon name="loader" size={14} className="spinner-icon" />
                                  <span>Unduh...</span>
                                </>
                              ) : isReady ? (
                                <>
                                  <Icon name="check" size={14} />
                                  <span>Siap</span>
                                </>
                              ) : (
                                <>
                                  <Icon name="download" size={14} />
                                  <span>Unduh</span>
                                </>
                              )}
                            </button>

                            <button
                              type="button"
                              className="storyboard-tool-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                setExpandedClipIndex(isExpanded ? null : index);
                              }}
                              title="Lihat transkrip & detail"
                            >
                              <span>{isExpanded ? 'Tutup' : 'Detail'}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="vizard-clip-feed">
                {sortedClips.map((clip, index) => {
                  const isActive = activeClip?.start_time === clip.start_time && activeClip?.end_time === clip.end_time;
                  const isMarked = !!markedClips[`${clip.start_time}_${clip.end_time}`];
                  const isExpanded = expandedClipIndex === index;
                  const clipDuration = Math.max(0, clip.end_time - clip.start_time);
                  const clipKey = `${clip.start_time}_${clip.end_time}`;
                  const clipDlState = clipDownloadStates[clipKey];
                  const isDl = clipDlState?.status === 'downloading';
                  const isReady = clipDlState?.status === 'ready';
                  const videoThumb = (result.source_type === 'youtube' || (!result.video_id?.startsWith('upload_') && !result.video_id?.startsWith('gdrive_')))
                    ? `https://img.youtube.com/vi/${result.video_id}/hqdefault.jpg`
                    : null;
                  const scoreOutOfTen = (Math.min(100, Math.max(0, clip.virality_score)) / 10).toFixed(1);
                  const transcriptLines = getClipTranscriptLines(clip);

                  return (
                    <article
                      key={index}
                      id={`clip-card-${index}`}
                      className={`vizard-clip-card ${isActive ? 'active' : ''} ${isMarked ? 'is-marked' : ''}`}
                      onClick={() => setActiveClip(clip)}
                    >
                      {/* LEFT: Portrait 9:16 Preview Thumbnail (Like Vizard) */}
                      <div
                        className="vizard-portrait-col"
                        onClick={(e) => {
                          e.stopPropagation();
                          openStudioForClip(clip);
                        }}
                        title={language === 'id' ? 'Klik untuk edit di Studio 9:16' : 'Click to edit in Studio'}
                      >
                        <div className="vizard-portrait-box">
                          {videoThumb ? (
                            <img
                              src={videoThumb}
                              alt={clip.title}
                              className="vizard-portrait-img"
                              loading="lazy"
                              onError={(e) => {
                                (e.currentTarget as HTMLImageElement).src = `https://img.youtube.com/vi/${result.video_id}/mqdefault.jpg`;
                              }}
                            />
                          ) : (
                            <div className="vizard-portrait-fallback">
                              <Icon name="video" size={28} />
                            </div>
                          )}
                          <div className="vizard-portrait-scrim" />

                          {/* Top-left Select Checkbox */}
                          <label
                            className="vizard-thumb-checkbox"
                            onClick={(e) => e.stopPropagation()}
                            title={language === 'id' ? 'Pilih untuk Render Batch' : 'Select for Batch Render'}
                          >
                            <input
                              type="checkbox"
                              checked={isMarked}
                              onChange={() => toggleMarkedClip(clipKey)}
                            />
                          </label>

                          {/* Top-right Quality + Duration */}
                          <div className="vizard-thumb-badges">
                            <span className="vizard-badge-res">9:16</span>
                            <span className="vizard-badge-dur">{formatSeconds(clipDuration)}</span>
                          </div>

                          {/* Center Edit/Play Pill */}
                          <div className="vizard-thumb-hover-cta">
                            <span>🎨 {language === 'id' ? 'Edit Studio' : 'Edit Studio'}</span>
                          </div>

                          {/* Hook Preview Sample on bottom of thumb */}
                          {(clip.hook_variations?.[0] || clip.title_suggestion) && (
                            <div className="vizard-thumb-hook-sample">
                              {clip.title_suggestion || clip.hook_variations?.[0]}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* RIGHT: Title + 10.0 Score + Clear Action Row + Timestamped Transcript */}
                      <div className="vizard-content-col">
                        <div className="vizard-card-header">
                          <div className="vizard-card-title-wrap">
                            <span className="vizard-rank-tag">#{index + 1}</span>
                            <h3 className="vizard-clip-title">{clip.title}</h3>
                            <button
                              type="button"
                              className="copy-mini-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleCopyText(clip.title, 'Judul');
                              }}
                              title={t.results.copyTitleTooltip}
                            >
                              <Icon name="copy" />
                            </button>
                          </div>

                          <div className={`vizard-score-box ${clip.virality_score >= 90 ? 'high' : ''}`} title={`Skor Viral AI: ${clip.virality_score}/100`}>
                            <span className="vizard-score-main">{scoreOutOfTen}</span>
                            <span className="vizard-score-denom">/10</span>
                            <span className="vizard-score-flame">{clip.virality_score >= 90 ? '🔥' : '✨'}</span>
                          </div>
                        </div>

                        {/* Metadata badges: Time range + Open Loop / Hook timing */}
                        <div className="vizard-meta-strip">
                          <span
                            className="timestamp-pill"
                            onClick={(e) => handleCopyTimestamp(clip, e)}
                            title={t.results.copyTimestampTooltip}
                          >
                            <Icon name="clock" /> {formatSeconds(clip.start_time)} – {formatSeconds(clip.end_time)}
                          </span>
                          {clip.hook_reorder_start !== null && clip.hook_reorder_start !== undefined && clip.hook_reorder_end !== null && clip.hook_reorder_end !== undefined && (
                            <span className="vizard-meta-pill hook">
                              ⚡ Auto-Hook Klimaks ({formatSeconds(clip.hook_reorder_start)}–{formatSeconds(clip.hook_reorder_end)})
                            </span>
                          )}
                          {clip.hook_time !== undefined && (
                            <span
                              className="vizard-meta-pill"
                              onClick={(e) => {
                                e.stopPropagation();
                                setShowOriginalVideoDrawer(true);
                                setTimeout(() => handleSeek(clip.hook_time!), 120);
                              }}
                              style={{ cursor: 'pointer' }}
                            >
                              🎣 Hook @ {formatSeconds(clip.hook_time)}
                            </span>
                          )}
                        </div>

                        {/* Primary Beginner-Friendly Action Bar */}
                        <div className="vizard-actions-row">
                          <button
                            type="button"
                            className="vizard-action-primary"
                            onClick={(e) => {
                              e.stopPropagation();
                              openStudioForClip(clip);
                            }}
                          >
                            <span>🎨</span>
                            <span>{language === 'id' ? 'Edit & Render di Studio' : 'Edit & Export'}</span>
                          </button>

                          <button
                            type="button"
                            className="vizard-action-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              playClip(clip);
                            }}
                          >
                            <Icon name="play" size={14} />
                            <span>{language === 'id' ? 'Putar Asli' : 'Play Source'}</span>
                          </button>

                          {(clip.caption_suggestion || clip.hashtag_suggestion) && (
                            <button
                              type="button"
                              className="vizard-action-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                const caption = clip.caption_suggestion || '';
                                const lowercaseHashtags = (clip.hashtag_suggestion || '').toLowerCase();
                                const fullPost = lowercaseHashtags && !caption.toLowerCase().includes(lowercaseHashtags)
                                  ? `${caption}\n\n${lowercaseHashtags}`
                                  : caption || lowercaseHashtags;
                                handleCopyText(fullPost, 'Caption & Hashtag');
                              }}
                            >
                              <Icon name="copy" size={14} />
                              <span>{language === 'id' ? 'Salin Caption & #Tag' : 'Copy Caption'}</span>
                            </button>
                          )}

                          <button
                            type="button"
                            className="vizard-action-btn"
                            disabled={isDl}
                            onClick={(e) => {
                              e.stopPropagation();
                              setTrimmerClip(clip);
                            }}
                          >
                            {isDl ? <Icon name="loader" size={14} className="spinner-icon" /> : isReady ? <Icon name="check" size={14} /> : <Icon name="scissors" size={14} />}
                            <span>{isDl ? (language === 'id' ? 'Mengunduh...' : 'Downloading...') : isReady ? (language === 'id' ? 'Polos Siap' : 'Ready') : (language === 'id' ? 'Trim / Unduh' : 'Trim / Download')}</span>
                          </button>
                        </div>

                        {/* Timestamped Transcript Excerpt (Just like Vizard) */}
                        {transcriptLines.length > 0 && (
                          <div className="vizard-transcript-preview" onClick={(e) => e.stopPropagation()}>
                            {transcriptLines.map((line, lIdx) => (
                              <div key={lIdx} className="vizard-transcript-line">
                                <span className="vizard-ts-code">[{line.time}]</span>
                                <span className="vizard-ts-text">{line.text}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Compact Expandable Hook Variations, Caption, Hashtags & Open-Loop Story */}
                        <div className="vizard-card-footer">
                          <button
                            type="button"
                            className="vizard-expand-link"
                            onClick={(e) => {
                              e.stopPropagation();
                              setExpandedClipIndex(isExpanded ? null : index);
                            }}
                          >
                            <span>{isExpanded ? '▾ Tutup Detail Hook, Caption & Alur Cerita' : '▸ Lihat 3 Hook Viral, Caption, Hashtag & Alur Cerita'}</span>
                          </button>
                          <button
                            type="button"
                            className="vizard-expand-link"
                            onClick={(e) => handleCopyClip(clip, e)}
                          >
                            {t.results.copyDetails}
                          </button>
                        </div>

                        {isExpanded && (
                          <div className="vizard-expanded-panel" onClick={(e) => e.stopPropagation()}>
                            {clip.detection_evidence && (
                              <div className="vizard-detail-note">
                                <strong>💡 Kenapa Viral:</strong> {clip.detection_evidence}
                              </div>
                            )}

                            {clip.hook_variations && clip.hook_variations.length > 0 && (
                              <div className="vizard-detail-block">
                                <div className="vizard-detail-title">🎣 3 Pilihan Hook Pembuka:</div>
                                {clip.hook_variations.map((hook, hIdx) => {
                                  const icons = ['🧐 Curiosity', '⚡ Bold', '📖 Story'];
                                  return (
                                    <div key={hIdx} className="vizard-detail-row">
                                      <span><strong>{icons[hIdx] || `#${hIdx + 1}`}:</strong> "{hook}"</span>
                                      <button
                                        type="button"
                                        className="copy-mini-btn"
                                        onClick={() => handleCopyText(hook, 'Hook')}
                                      >
                                        <Icon name="copy" />
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            {(clip.caption_suggestion || clip.hashtag_suggestion) && (
                              <div className="vizard-detail-block">
                                <div className="vizard-detail-title">📱 Caption &amp; Hashtag Siap Upload:</div>
                                {clip.caption_suggestion && <p className="vizard-caption-text">{clip.caption_suggestion}</p>}
                                {clip.hashtag_suggestion && <div className="vizard-hashtag-text">{clip.hashtag_suggestion.toLowerCase()}</div>}
                              </div>
                            )}

                            {((clip.story_structure && clip.story_structure.length > 0) || (clip.visual_instructions && clip.visual_instructions.length > 0)) && (
                              <div className="vizard-detail-block">
                                <div className="vizard-detail-title">🎬 Struktur Open-Loop &amp; Visual AI:</div>
                                {clip.story_structure?.map((st, sIdx) => (
                                  <div key={sIdx} className="vizard-story-row">
                                    <strong>{st.order}. {st.role}</strong> ({formatSeconds(st.start_time)}–{formatSeconds(st.end_time)})
                                    {st.transcript_excerpt && <div style={{ fontStyle: 'italic', color: '#cbd5e1' }}>"{st.transcript_excerpt}"</div>}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </main>
        </>
      )}

      {/* Global CSS spinner keyframe animation injection */}
      <style>{`
        @keyframes spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
        @keyframes pulse {
          0% { opacity: 0.6; }
          50% { opacity: 1; }
          100% { opacity: 0.6; }
        }
        .spinner-icon {
          animation: spin 1s linear infinite;
        }
        .pulsing-text {
          animation: pulse 2s infinite ease-in-out;
        }
        .nav-link:hover {
          color: var(--primary) !important;
        }
      `}</style>
      {workspaceStage === 'results' && !loading && result?.analysis_mode === 'football' && (
        <section className="glass-panel football-results-summary">
          <div className="panel-heading">
            <div>
              <h2>{language === 'id' ? 'Hasil Highlight' : 'Highlight Results'}</h2>
              <p>{language === 'id' ? `${result.clips.length} gol · ${result.football_versions || 1} video hasil · Maksimal 3:00 per video` : `${result.clips.length} goals · ${result.football_versions || 1} output video(s) · Maximum 3:00 each`}</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
              <span className="quiet-badge">{result.model}</span>
              {result.clips.length > 0 && (
                <button
                  type="button"
                  className="vizard-primary-studio-btn"
                  onClick={() => openStudioForClip(result.clips[0])}
                >
                  <span>🎨</span>
                  <span>{language === 'id' ? 'Edit & Render di Studio →' : 'Open Highlight Studio →'}</span>
                </button>
              )}
            </div>
          </div>
          {result.clips.length === 0 ? <p>{language === 'id' ? 'Belum ada gol yang dapat dikonfirmasi.' : 'No confirmed goals found.'}</p> : <>
            <p>{language === 'id' ? 'Preview di editor memutar seluruh rangkaian gol sebagai satu video. Serangan, selebrasi, dan replay diringkas jika diperlukan agar hasil tidak melebihi 3 menit.' : 'The editor previews every goal as one video. Buildup, celebrations, and replays are shortened when necessary to keep the result within three minutes.'}</p>
            <details><summary>{language === 'id' ? 'Lihat daftar gol' : 'View goal list'}</summary><ol>{result.clips.map((clip, index) => <li key={index}>{clip.title}</li>)}</ol></details>
            {!result.football_highlights?.length && <p role="status">{footballPlanError || (language === 'id' ? 'Menyiapkan preview gabungan…' : 'Preparing combined preview…')}</p>}
          </>}
        </section>
      )}

      {/* STAGE 4: FOCUSED CLIP STUDIO EDITOR (Un-cluttered isolated stage) */}
      {workspaceStage === 'studio' && !loading && result && result.clips.length > 0 && (result.analysis_mode !== 'football' || !!result.football_highlights?.length) && (
        <>
          <div className="studio-stage-topbar">
            <button
              type="button"
              className="vizard-back-btn"
              onClick={() => {
                setWorkspaceStage('results');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            >
              ← {language === 'id' ? 'Kembali ke Daftar Klip' : 'Back to Clips List'}
            </button>

            <div className="studio-clip-switcher" aria-label="Pindah Klip">
              {result.clips.map((c, idx) => {
                const isSel = activeClip?.start_time === c.start_time && activeClip?.end_time === c.end_time;
                return (
                  <button
                    key={idx}
                    type="button"
                    className={`studio-switcher-pill ${isSel ? 'active' : ''}`}
                    onClick={() => setActiveClip(c)}
                    title={c.title}
                  >
                    <span>#{idx + 1}</span>
                    <span className="studio-switcher-title">{c.title}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              className="vizard-secondary-pill-btn"
              onClick={() => setWorkspaceStage('home')}
            >
              + {language === 'id' ? 'Video Baru' : 'New Video'}
            </button>
          </div>

          <ClipStudioSection
          key={`${result.video_id}_${result.analysis_mode}_${result.football_versions}`}
          analysisMode={result.analysis_mode || analysisMode}
          defaultFacecamPosition={gamingFacecamPosition}
          videoUrl={result.video_url || url}
          videoId={result.video_id}
          transcript={result.transcript}
          transcriptLanguage={transcriptLanguage}
          footballHighlights={result.football_highlights}
          footballVersions={result.analysis_mode === 'football' ? (result.football_versions || 1) : undefined}
          allClips={result.clips}
          markedClips={markedClipsList}
          activeClip={activeClip}
          onStartRender={handleStartBatchRender}
          isRendering={isLaunchingRender}
          onToggleMarkClip={(clip) => toggleMarkedClip(`${clip.start_time}_${clip.end_time}`)}
          onToggleAllClips={toggleAllMarkedClips}
          batchProgress={batchProgress}
          onDismissProgress={() => {
            if (batchEventSourceRef.current) {
              batchEventSourceRef.current.close();
              batchEventSourceRef.current = null;
            }
            setBatchProgress(null);
          }}
          onRetryClip={handleRetryBatchClip}
          onOpenCookiesModal={() => setIsCookiesModalOpen(true)}
          />
        </>
      )}

      {/* Cookie Pre-check Warning Modal */}
      <CookieWarningModal
        isOpen={cookieWarningState.isOpen}
        actionType={cookieWarningState.actionType}
        onClose={() => setCookieWarningState(prev => ({ ...prev, isOpen: false }))}
        onProceedAnyway={cookieWarningState.onProceed}
        onOpenCookiesModal={() => {
          setCookieWarningState(prev => ({ ...prev, isOpen: false }));
          setIsCookiesModalOpen(true);
        }}
      />

      {/* YouTube Cookies Modal */}
      <CookiesModal
        isOpen={isCookiesModalOpen}
        onClose={() => {
          setIsCookiesModalOpen(false);
          setHasCookies(hasStoredCookies());
        }}
        onCookieStatusChange={setHasCookies}
      />

      {/* Clip Trimmer & Context Editor Modal */}
      <ClipTrimmerModal
        isOpen={Boolean(trimmerClip)}
        clip={trimmerClip}
        videoId={result?.video_id || ''}
        videoUrl={result?.video_url}
        sourceType={result?.source_type}
        videoTitle={result?.title}
        videoDuration={result?.duration || 0}
        transcript={result?.transcript}
        onClose={() => setTrimmerClip(null)}
        onDownload={async (adjustedClip) => {
          handleApplyAdjustedClipToResults(adjustedClip);
          await handleDownloadRawClip(adjustedClip);
        }}
      />

    </div>
  );
}
