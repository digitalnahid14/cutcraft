import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Music,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Scissors,
  Volume2,
} from 'lucide-react';
import type {
  EditPlan,
  ExportAspectRatio,
  SubtitleCue,
} from '../types/editor.ts';
import { computeColorGradeLut } from '../lib/colorGradeMath.ts';

interface PreviewPlayer9x16Props {
  projectId: string;
  totalDurationSec: number;
  editPlan: EditPlan;
  currentTime: number;
  onTimeUpdate: (time: number) => void;
  seekRequestSec: number | null;
  onClearSeekRequest: () => void;
  onChangeSpeed?: (speed: number) => void;
  onChangeFraming?: (aspectRatio: ExportAspectRatio, igSafeZone: boolean) => void;
}

function formatClock(sec: number): string {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export function PreviewPlayer9x16({
  projectId,
  totalDurationSec,
  editPlan,
  currentTime,
  onTimeUpdate,
  seekRequestSec,
  onClearSeekRequest,
  onChangeSpeed,
  onChangeFraming,
}: PreviewPlayer9x16Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const musicAudioRef = useRef<HTMLAudioElement | null>(null);
  const whooshAudioRef = useRef<HTMLAudioElement | null>(null);
  const whooshPlayedForCycleRef = useRef(false);
  const pendingRestoreRef = useRef<{ time: number; wasPlaying: boolean } | null>(null);
  const prevVideoSrcRef = useRef<string>('');

  const [isPlaying, setIsPlaying] = useState(false);
  const [previewWithCuts, setPreviewWithCuts] = useState(true);
  const [cleanAudioPreview, setCleanAudioPreview] = useState(true);
  const [forceRawFallback, setForceRawFallback] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);

  const audioMastering = editPlan.audioMastering;
  const rawAudioSig = useMemo(() => {
    const echo = audioMastering?.echoReduction ?? 'strong';
    const denoise = audioMastering?.denoiseStrength ?? 'medium';
    const rumble = audioMastering?.removeRumble ? 1 : 0;
    const presence = audioMastering?.voicePresenceBoost ? 1 : 0;
    const lufs = Math.max(-20, Math.min(-10, Math.round(audioMastering?.loudnessTargetLufs || -14)));
    return `v2_${echo}_${denoise}_${rumble}_${presence}_${lufs}`;
  }, [
    audioMastering?.echoReduction,
    audioMastering?.denoiseStrength,
    audioMastering?.removeRumble,
    audioMastering?.voicePresenceBoost,
    audioMastering?.loudnessTargetLufs,
  ]);

  const [debouncedAudioSig, setDebouncedAudioSig] = useState(rawAudioSig);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedAudioSig(rawAudioSig);
      setForceRawFallback(false);
    }, 550);
    return () => window.clearTimeout(timer);
  }, [rawAudioSig]);

  const useCleanStream = cleanAudioPreview && !forceRawFallback;
  const videoSrc = useCleanStream
    ? `/api/projects/${projectId}/preview-clean.mp4?v=${encodeURIComponent(debouncedAudioSig)}`
    : `/api/projects/${projectId}/preview.mp4`;

  // Preserve playhead position and play state when toggling Echo Clean / Raw Audio or updating audio mastering
  useEffect(() => {
    if (prevVideoSrcRef.current && prevVideoSrcRef.current !== videoSrc) {
      const videoEl = videoRef.current;
      if (videoEl) {
        pendingRestoreRef.current = {
          time: videoEl.currentTime || 0,
          wasPlaying: !videoEl.paused,
        };
      }
      setPlaybackError(null);
      setIsBuffering(true);
    }
    prevVideoSrcRef.current = videoSrc;
  }, [videoSrc]);

  const removedRanges = useMemo(() => {
    return editPlan.cuts
      .filter((c) => !c.keep && c.endSec > c.startSec)
      .sort((a, b) => a.startSec - b.startSec);
  }, [editPlan.cuts]);

  const editedDurationSec = useMemo(() => {
    const cutTotal = removedRanges.reduce((sum, c) => sum + (c.endSec - c.startSec), 0);
    return Math.max(0.5, totalDurationSec - cutTotal);
  }, [removedRanges, totalDurationSec]);

  const playbackSpeed = Math.max(0.75, Math.min(1.5, editPlan.playbackSpeed ?? 1.0));
  const speedAdjustedEditedSec = editedDurationSec / playbackSpeed;
  const aspectRatio: ExportAspectRatio = editPlan.aspectRatio ?? '9:16';
  const isIgSafe916 = aspectRatio === '9:16' && Boolean(editPlan.igSafeZone);

  // First kept playback second (so 0-3s hook aligns cleanly when skipping initial breath)
  const firstKeptSec = useMemo(() => {
    if (!previewWithCuts || removedRanges.length === 0) return 0;
    const firstCut = removedRanges[0];
    return firstCut.startSec <= 0.15 ? firstCut.endSec : 0;
  }, [previewWithCuts, removedRanges]);

  // Sync playbackSpeed to video & background music elements
  useEffect(() => {
    const videoEl = videoRef.current;
    if (videoEl) {
      videoEl.playbackRate = playbackSpeed;
      const withPitch = videoEl as HTMLVideoElement & { preservesPitch?: boolean };
      if ('preservesPitch' in withPitch) {
        withPitch.preservesPitch = true;
      }
    }
    const musicEl = musicAudioRef.current;
    if (musicEl) {
      musicEl.playbackRate = playbackSpeed;
    }
  }, [playbackSpeed]);

  // Sync music audio volume
  useEffect(() => {
    const musicEl = musicAudioRef.current;
    if (!musicEl) return;
    const musicActive =
      Boolean(editPlan.backgroundMusic?.enabled) && editPlan.backgroundMusic?.track !== 'none';
    musicEl.volume = musicActive
      ? Math.max(0.03, Math.min(0.45, editPlan.backgroundMusic.volume ?? 0.18))
      : 0;
    if (!musicActive && !musicEl.paused) {
      musicEl.pause();
    } else if (musicActive && isPlaying && musicEl.paused) {
      void musicEl.play().catch(() => undefined);
    }
  }, [editPlan.backgroundMusic, isPlaying]);

  // Handle external seek requests
  useEffect(() => {
    if (seekRequestSec !== null && videoRef.current) {
      videoRef.current.currentTime = Math.max(0, Math.min(totalDurationSec, seekRequestSec));
      onTimeUpdate(videoRef.current.currentTime);
      if (seekRequestSec <= firstKeptSec + 0.3) {
        whooshPlayedForCycleRef.current = false;
      }
      onClearSeekRequest();
    }
  }, [seekRequestSec, totalDurationSec, firstKeptSec, onTimeUpdate, onClearSeekRequest]);

  const syncMusicPlayback = (playing: boolean) => {
    const musicEl = musicAudioRef.current;
    const musicActive =
      Boolean(editPlan.backgroundMusic?.enabled) && editPlan.backgroundMusic?.track !== 'none';
    if (musicEl) {
      if (playing && musicActive) {
        musicEl.volume = Math.max(0.03, Math.min(0.45, editPlan.backgroundMusic.volume ?? 0.18));
        void musicEl.play().catch(() => undefined);
      } else {
        musicEl.pause();
      }
    }
  };

  const togglePlay = () => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    setPlaybackError(null);

    if (videoEl.paused || videoEl.ended) {
      const effectiveDur =
        Number.isFinite(videoEl.duration) && videoEl.duration > 0
          ? videoEl.duration
          : totalDurationSec;
      if (videoEl.ended || videoEl.currentTime >= effectiveDur - 0.15) {
        videoEl.currentTime = firstKeptSec;
        whooshPlayedForCycleRef.current = false;
      }
      videoEl.playbackRate = playbackSpeed;
      const withPitch = videoEl as HTMLVideoElement & { preservesPitch?: boolean };
      if ('preservesPitch' in withPitch) {
        withPitch.preservesPitch = true;
      }

      // Call play() synchronously inside the user gesture so browsers never block playback
      const playPromise = videoEl.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            setIsPlaying(true);
            setIsBuffering(false);
            syncMusicPlayback(true);
          })
          .catch((err: unknown) => {
            setIsPlaying(false);
            setIsBuffering(false);
            const errName = err instanceof Error ? err.name : '';
            // Ignore benign AbortError caused by pausing or switching audio sources mid-load
            if (errName === 'AbortError') return;
            if (errName === 'NotAllowedError') {
              setPlaybackError('Playback was blocked by the browser. Click Play again to start audio.');
              return;
            }
            if (useCleanStream) {
              setForceRawFallback(true);
              setPlaybackError('Switching to raw audio preview...');
            } else {
              setPlaybackError('Preview could not start. Click Play again or reload the page.');
            }
          });
      } else {
        setIsPlaying(true);
        syncMusicPlayback(true);
      }

      if (
        editPlan.hookPackage?.enabled &&
        editPlan.hookPackage?.whooshSfx &&
        videoEl.currentTime <= firstKeptSec + 0.5 &&
        !whooshPlayedForCycleRef.current &&
        whooshAudioRef.current
      ) {
        whooshPlayedForCycleRef.current = true;
        whooshAudioRef.current.currentTime = 0;
        whooshAudioRef.current.volume = 0.45;
        void whooshAudioRef.current.play().catch(() => undefined);
      }
    } else {
      videoEl.pause();
      setIsPlaying(false);
      syncMusicPlayback(false);
    }
  };

  const handleTimeUpdate = () => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    const t = videoEl.currentTime;

    if (previewWithCuts && !videoEl.paused) {
      const insideCut = removedRanges.find((c) => t >= c.startSec && t < c.endSec - 0.06);
      if (insideCut) {
        const nextPos = Math.min(totalDurationSec - 0.05, insideCut.endSec + 0.02);
        videoEl.currentTime = nextPos;
        onTimeUpdate(nextPos);
        return;
      }
    }

    onTimeUpdate(t);
  };

  // Frame-accurate playhead tracking during playback (browser timeupdate only fires ~4Hz)
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;

    const tick = () => {
      const videoEl = videoRef.current;
      if (videoEl && !videoEl.paused) {
        const t = videoEl.currentTime;
        if (previewWithCuts) {
          const insideCut = removedRanges.find((c) => t >= c.startSec && t < c.endSec - 0.06);
          if (insideCut) {
            const nextPos = Math.min(totalDurationSec - 0.05, insideCut.endSec + 0.02);
            videoEl.currentTime = nextPos;
            onTimeUpdate(nextPos);
          } else {
            onTimeUpdate(t);
          }
        } else {
          onTimeUpdate(t);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, previewWithCuts, removedRanges, totalDurationSec, onTimeUpdate]);

  const seekBy = (delta: number) => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    const next = Math.max(0, Math.min(totalDurationSec, videoEl.currentTime + delta));
    videoEl.currentTime = next;
    onTimeUpdate(next);
    if (next <= firstKeptSec + 0.3) {
      whooshPlayedForCycleRef.current = false;
    }
  };

  // Global keyboard shortcuts when not typing in a form field
  const togglePlayRef = useRef(togglePlay);
  const seekByRef = useRef(seekBy);
  togglePlayRef.current = togglePlay;
  seekByRef.current = seekBy;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlayRef.current();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        seekByRef.current(e.shiftKey ? -5 : -2);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        seekByRef.current(e.shiftKey ? 5 : 2);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Active opening topic title state (relative to start of edited playback)
  const hookDuration = editPlan.hookPackage?.durationSec ?? 2.6;
  const topicActive =
    Boolean(editPlan.hookPackage?.enabled) &&
    currentTime >= firstKeptSec &&
    currentTime <= firstKeptSec + hookDuration;

  const hookProgress = topicActive
    ? Math.max(0, Math.min(1, (currentTime - firstKeptSec) / Math.max(0.5, hookDuration)))
    : 1;

  // Active subtitle, subtle section indicator & ending CTA at playhead
  const activeSubtitle: SubtitleCue | undefined = editPlan.subtitleStyle.enabled
    ? editPlan.subtitles.find((s) => currentTime >= s.startSec && currentTime <= s.endSec)
    : undefined;

  const activeSection = !topicActive
    ? (editPlan.sectionIndicators ?? []).find(
        (s) => s.enabled && s.label.trim().length > 0 && currentTime >= s.startSec && currentTime <= s.endSec
      )
    : undefined;

  const endingCta = editPlan.endingCta;
  const ctaDuration = endingCta?.durationSec ?? 2.6;
  const ctaActive =
    Boolean(endingCta?.enabled) &&
    Boolean(endingCta?.text?.trim()) &&
    totalDurationSec > 3.5 &&
    currentTime >= Math.max(0, totalDurationSec - ctaDuration);

  const activeZoom = editPlan.zoomCuts.find(
    (z) => z.enabled && currentTime >= z.startSec && currentTime <= z.endSec
  );

  // Compute live zoom scale (subtle opening punch-in, slow_push ramp, or snap punch-in)
  let currentZoomScale = 1;
  if (activeZoom) {
    if (activeZoom.mode === 'slow_push') {
      const dur = Math.max(0.4, activeZoom.endSec - activeZoom.startSec);
      const p = Math.max(0, Math.min(1, (currentTime - activeZoom.startSec) / dur));
      currentZoomScale = 1 + (activeZoom.scale - 1) * p;
    } else {
      currentZoomScale = activeZoom.scale;
    }
  }
  if (
    editPlan.hookPackage?.enabled &&
    editPlan.hookPackage.zoomInFrom > 1.02 &&
    currentTime <= firstKeptSec + hookDuration
  ) {
    const startScale = Math.min(1.14, editPlan.hookPackage.zoomInFrom);
    currentZoomScale = startScale - (startScale - 1.0) * hookProgress;
  }

  // Exact 1:1 color grading LUT shared between live preview SVG filter and FFmpeg export
  const rawFilterId = useId();
  const colorFilterId = `cutcraft-grade-${rawFilterId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const gradeLut = useMemo(
    () => computeColorGradeLut(editPlan.colorGrade, 17),
    [
      editPlan.colorGrade.presetName,
      editPlan.colorGrade.brightness,
      editPlan.colorGrade.contrast,
      editPlan.colorGrade.saturation,
      editPlan.colorGrade.warmth,
      editPlan.colorGrade.vignette,
    ]
  );

  const videoFilterStyle: React.CSSProperties = {
    filter: `url(#${colorFilterId})`,
    transform: `scale(${currentZoomScale.toFixed(3)})`,
    transition: topicActive ? 'transform 80ms linear' : 'transform 280ms cubic-bezier(0.16, 1, 0.3, 1)',
  };

  const renderSubtitleText = (cue: SubtitleCue) => {
    const words = cue.text.split(/\s+/).filter(Boolean);
    const hl = (cue.highlightWord ?? '').trim().toLowerCase();
    const { theme, animation } = editPlan.subtitleStyle;

    // Digital Nahid style: sentence case, white normal words + bright yellow (#FFD60A) keyword only, zero bounce
    if (theme === 'digital_nahid') {
      const hlTokens = hl
        .split(/\s+/)
        .map((t) => t.replace(/[^a-zA-Z0-9%$+-]/g, '').toLowerCase())
        .filter(Boolean);
      const matchedIdx = new Set<number>();
      if (hlTokens.length > 0) {
        for (let wi = 0; wi <= words.length - hlTokens.length; wi++) {
          let allMatch = true;
          for (let ti = 0; ti < hlTokens.length; ti++) {
            const cleanWord = words[wi + ti].replace(/[^a-zA-Z0-9%$+-]/g, '').toLowerCase();
            if (cleanWord !== hlTokens[ti]) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            for (let ti = 0; ti < hlTokens.length; ti++) {
              matchedIdx.add(wi + ti);
            }
            break;
          }
        }
      }

      return words.map((word, idx) => (
        <React.Fragment key={`${cue.id}-w-${idx}`}>
          <span className={matchedIdx.has(idx) ? 'font-bold text-[#FFD60A]' : 'font-bold text-white'}>
            {word}
          </span>
          {idx < words.length - 1 ? ' ' : ''}
        </React.Fragment>
      ));
    }

    const useWordByWord = animation !== 'slide_fade' && words.length > 1;

    let activeIdx = -1;
    if (useWordByWord) {
      const weights = words.map((w) => Math.max(2, w.replace(/[^a-zA-Z0-9]/g, '').length));
      const totalW = weights.reduce((a, b) => a + b, 0);
      const dur = Math.max(0.18, cue.endSec - cue.startSec);
      const elapsedRatio = Math.max(0, Math.min(1, (currentTime - cue.startSec) / dur));
      let acc = 0;
      activeIdx = words.length - 1;
      for (let wi = 0; wi < words.length; wi++) {
        acc += weights[wi] / totalW;
        if (elapsedRatio <= acc + 0.0001) {
          activeIdx = wi;
          break;
        }
      }
    }

    const isSemanticBlue = theme === 'semantic_blue';
    const accentHex = editPlan.brandAccentHex || '#0178FF';

    if (isSemanticBlue) {
      // Strictly highlight ONLY 1 anchor/power word in brand accent (#0178FF) with crisp 105% pop
      const anchorIdx = (() => {
        if (hl) {
          const found = words.findIndex(
            (w) => w.replace(/[^a-zA-Z0-9%$+-]/g, '').toLowerCase() === hl
          );
          if (found >= 0) return found;
        }
        return useWordByWord ? activeIdx : Math.floor(words.length / 2);
      })();

      return words.map((word, idx) => {
        const isAnchor = idx === anchorIdx;
        const isSpokenNow = useWordByWord && idx === activeIdx;
        return (
          <React.Fragment key={`${cue.id}-w-${idx}`}>
            <span
              style={isAnchor ? { color: accentHex } : undefined}
              className={
                isAnchor
                  ? 'inline-block scale-[1.06] px-0.5 font-extrabold transition-transform duration-75'
                  : isSpokenNow
                    ? 'font-bold text-white'
                    : 'font-bold text-white/95'
              }
            >
              {word}
            </span>
            {idx < words.length - 1 ? ' ' : ''}
          </React.Fragment>
        );
      });
    }

    const activeClass =
      theme === 'hormozi_clean'
        ? 'inline-block scale-110 px-0.5 font-black text-white transition-transform duration-75'
        : theme === 'neon_emerald'
          ? 'inline-block scale-110 px-0.5 font-black text-emerald-300 transition-transform duration-75'
          : 'inline-block scale-110 px-0.5 font-black text-amber-300 transition-transform duration-75';

    const staticHighlightClass =
      theme === 'hormozi_clean'
        ? 'font-black text-white'
        : theme === 'neon_emerald'
          ? 'text-emerald-300 font-bold'
          : 'text-amber-300 font-bold';

    return words.map((word, idx) => {
      const clean = word.replace(/[^a-zA-Z0-9%$+-]/g, '').toLowerCase();
      const isSpokenNow = useWordByWord && idx === activeIdx;
      const isStaticHighlight = !useWordByWord && hl && clean === hl;
      const displayWord = theme === 'hormozi_clean' ? word.toLowerCase() : word;
      const baseMuted =
        useWordByWord && theme === 'hormozi_clean' ? 'text-slate-200/90 font-medium' : undefined;

      return (
        <React.Fragment key={`${cue.id}-w-${idx}`}>
          <span
            className={
              isSpokenNow ? activeClass : isStaticHighlight ? staticHighlightClass : baseMuted
            }
          >
            {displayWord}
          </span>
          {idx < words.length - 1 ? ' ' : ''}
        </React.Fragment>
      );
    });
  };

  const subtitleBoxClass = (() => {
    switch (editPlan.subtitleStyle.theme) {
      case 'digital_nahid':
        return 'text-white font-bold tracking-tight drop-shadow-[0_2px_6px_rgba(0,0,0,0.95)] [text-shadow:_-1.5px_-1.5px_0_rgba(8,10,15,0.95),_1.5px_-1.5px_0_rgba(8,10,15,0.95),_-1.5px_1.5px_0_rgba(8,10,15,0.95),_1.5px_1.5px_0_rgba(8,10,15,0.95)]';
      case 'semantic_blue':
        return 'text-white font-bold tracking-tight drop-shadow-[0_3px_10px_rgba(0,0,0,0.92)]';
      case 'hormozi_clean':
        return 'text-slate-100 font-semibold tracking-tight drop-shadow-[0_2px_6px_rgba(0,0,0,0.95)] [text-shadow:_-1.5px_-1.5px_0_#000,_1.5px_-1.5px_0_#000,_-1.5px_1.5px_0_#000,_1.5px_1.5px_0_#000]';
      case 'clean_white':
        return 'text-white font-semibold drop-shadow-[0_2px_8px_rgba(0,0,0,0.95)]';
      case 'neon_emerald':
        return 'bg-[#0B0D11]/85 text-white font-bold px-3.5 py-1.5 rounded-lg border border-emerald-400/40';
      case 'editorial_dark':
        return 'bg-[#0B0D11]/90 text-slate-100 font-semibold px-3.5 py-1.5 rounded-md border border-white/15';
      case 'bold_yellow':
      default:
        return 'text-white font-extrabold uppercase tracking-tight drop-shadow-[0_3px_6px_rgba(0,0,0,0.95)] [text-shadow:_-2px_-2px_0_#000,_2px_-2px_0_#000,_-2px_2px_0_#000,_2px_2px_0_#000]';
    }
  })();

  const isInSkippedSegment = removedRanges.some(
    (c) => currentTime >= c.startSec && currentTime <= c.endSec
  );

  const musicTrack = editPlan.backgroundMusic?.track ?? 'none';

  const monitorFrameClass =
    aspectRatio === '4:5'
      ? 'aspect-[4/5] max-w-[330px]'
      : aspectRatio === '1:1'
        ? 'aspect-square max-w-[340px]'
        : 'aspect-[9/16] max-w-[300px]';

  const videoCropClass =
    aspectRatio === '1:1'
      ? 'object-cover object-[50%_22%]'
      : aspectRatio === '4:5' || isIgSafe916
        ? 'object-cover object-[50%_25%]'
        : 'object-cover object-center';

  const topLabelClass = isIgSafe916
    ? 'top-[16%]'
    : aspectRatio === '1:1'
      ? 'top-2'
      : aspectRatio === '4:5'
        ? 'top-2.5'
        : 'top-3.5';

  const subtitleBottomClass = isIgSafe916
    ? editPlan.subtitleStyle.position === 'center_chest'
      ? 'bottom-[21.5%]'
      : editPlan.subtitleStyle.position === 'center_low'
        ? 'bottom-[19%]'
        : 'bottom-[17%]'
    : aspectRatio === '1:1'
      ? editPlan.subtitleStyle.position === 'center_chest'
        ? 'bottom-[8.5%]'
        : editPlan.subtitleStyle.position === 'center_low'
          ? 'bottom-[5.5%]'
          : 'bottom-[3%]'
      : aspectRatio === '4:5'
        ? editPlan.subtitleStyle.position === 'center_chest'
          ? 'bottom-[16%]'
          : editPlan.subtitleStyle.position === 'center_low'
            ? 'bottom-[11.5%]'
            : 'bottom-[7.5%]'
        : editPlan.subtitleStyle.position === 'center_chest'
          ? 'bottom-24'
          : editPlan.subtitleStyle.position === 'center_low'
            ? 'bottom-20'
            : 'bottom-14';

  const subtitleTextSizeClass =
    aspectRatio === '1:1'
      ? 'text-[14.5px]'
      : aspectRatio === '4:5' || isIgSafe916
        ? 'text-[15.5px]'
        : 'text-[17px]';

  return (
    <div className="flex flex-col items-center rounded-xl border border-white/10 bg-[#11141B] p-5">
      <div className="mb-3 flex w-full items-center justify-between text-xs text-slate-400">
        <span>
          {aspectRatio}
          {isIgSafe916 ? ' (IG 4:5 Safe)' : ''} Preview · {editPlan.colorGrade.presetName}
        </span>
        <span className="font-mono tabular-nums">
          Raw {formatClock(totalDurationSec)} · Edited {formatClock(speedAdjustedEditedSec)}
          {playbackSpeed !== 1 ? ` (${playbackSpeed.toFixed(2).replace(/\.?0+$/, '')}x)` : ''}
        </span>
      </div>

      {/* Active SVG color LUT filter ensuring 1:1 visual parity with FFmpeg export */}
      <svg className="pointer-events-none absolute h-0 w-0 overflow-hidden" aria-hidden="true">
        <defs>
          <filter id={colorFilterId} colorInterpolationFilters="sRGB">
            <feComponentTransfer>
              <feFuncR type="table" tableValues={gradeLut.redY.join(' ')} />
              <feFuncG type="table" tableValues={gradeLut.greenY.join(' ')} />
              <feFuncB type="table" tableValues={gradeLut.blueY.join(' ')} />
            </feComponentTransfer>
            <feColorMatrix type="saturate" values={gradeLut.saturation.toFixed(3)} />
          </filter>
        </defs>
      </svg>

      {/* Hidden synced audio players for background music & opening hook whoosh */}
      {musicTrack !== 'none' && (
        <audio
          ref={musicAudioRef}
          src={`/api/audio/music/${musicTrack}.wav`}
          loop
          preload="auto"
        />
      )}
      <audio ref={whooshAudioRef} src="/api/audio/sfx/whoosh.wav" preload="auto" />

      {/* Dynamic Ratio Monitor */}
      <div
        className={`relative w-full overflow-hidden rounded-2xl border border-white/15 bg-[#080A0E] shadow-2xl transition-all duration-200 ${monitorFrameClass}`}
      >
        <div
          className={
            isIgSafe916
              ? 'absolute top-[14.84%] right-0 left-0 h-[70.31%] overflow-hidden border-y border-dashed border-amber-400/50'
              : 'h-full w-full'
          }
        >
          <video
            ref={videoRef}
            src={videoSrc}
            playsInline
            preload="metadata"
            onLoadedMetadata={() => {
              const videoEl = videoRef.current;
              if (!videoEl) return;
              videoEl.playbackRate = playbackSpeed;
              const withPitch = videoEl as HTMLVideoElement & { preservesPitch?: boolean };
              if ('preservesPitch' in withPitch) {
                withPitch.preservesPitch = true;
              }
              const restore = pendingRestoreRef.current;
              if (restore) {
                pendingRestoreRef.current = null;
                const dur =
                  Number.isFinite(videoEl.duration) && videoEl.duration > 0
                    ? videoEl.duration
                    : totalDurationSec;
                videoEl.currentTime = Math.max(0, Math.min(dur - 0.05, restore.time));
                onTimeUpdate(videoEl.currentTime);
                if (restore.wasPlaying) {
                  void videoEl
                    .play()
                    .then(() => {
                      setIsPlaying(true);
                      setIsBuffering(false);
                      syncMusicPlayback(true);
                    })
                    .catch(() => setIsPlaying(false));
                }
              }
              setIsBuffering(false);
            }}
            onCanPlay={() => setIsBuffering(false)}
            onWaiting={() => setIsBuffering(true)}
            onPlaying={() => {
              setIsBuffering(false);
              setIsPlaying(true);
              setPlaybackError(null);
            }}
            onTimeUpdate={handleTimeUpdate}
            onEnded={() => {
              setIsPlaying(false);
              syncMusicPlayback(false);
              whooshPlayedForCycleRef.current = false;
            }}
            onPlay={() => {
              setIsPlaying(true);
              syncMusicPlayback(true);
            }}
            onPause={() => {
              setIsPlaying(false);
              syncMusicPlayback(false);
            }}
            onError={() => {
              setIsBuffering(false);
              setIsPlaying(false);
              if (useCleanStream) {
                setForceRawFallback(true);
                setPlaybackError('Cleaned audio stream failed to load — fell back to raw audio.');
              } else {
                setPlaybackError('Could not load preview video. Please try refreshing.');
              }
            }}
            onClick={togglePlay}
            style={videoFilterStyle}
            className={`h-full w-full cursor-pointer ${videoCropClass}`}
          />

          {/* Centered Play Button Overlay when paused so monitor feels immediately responsive */}
          {!isPlaying && !isBuffering && (
            <button
              type="button"
              onClick={togglePlay}
              aria-label="Play video preview"
              className="absolute inset-0 z-10 flex items-center justify-center bg-black/15 transition-colors hover:bg-black/25"
            >
              <span className="flex h-14 w-14 items-center justify-center rounded-full border border-white/25 bg-[#0B0D11]/75 text-white shadow-xl backdrop-blur-sm">
                <Play className="ml-0.5 h-6 w-6 fill-white" />
              </span>
            </button>
          )}

          {isBuffering && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-black/25">
              <span className="rounded-lg border border-white/15 bg-[#0B0D11]/85 px-3 py-1.5 text-[11px] font-medium text-slate-200 backdrop-blur-sm">
                {useCleanStream ? 'Applying echo removal...' : 'Loading preview...'}
              </span>
            </div>
          )}
        </div>

        {isIgSafe916 && (
          <div className="pointer-events-none absolute top-[15.2%] right-2 z-20 rounded bg-amber-500/85 px-1.5 py-0.5 text-[8px] font-bold tracking-wide text-slate-950 uppercase">
            4:5 IG Feed Safe Frame
          </div>
        )}

        {/* Top Retention Progress Bar */}
        {editPlan.showProgressBar && (
          <div
            className={`pointer-events-none absolute right-0 left-0 z-20 h-1 bg-white/15 ${
              isIgSafe916 ? 'top-[14.84%]' : 'top-0'
            }`}
          >
            <div
              style={{
                width: `${Math.min(100, (currentTime / Math.max(0.1, totalDurationSec)) * 100)}%`,
                backgroundColor:
                  editPlan.subtitleStyle.theme === 'semantic_blue'
                    ? editPlan.brandAccentHex || '#0178FF'
                    : '#FFD60A',
              }}
              className="h-full transition-[width] duration-75"
            />
          </div>
        )}

        {/* Vignette Overlay matched to FFmpeg vignette falloff */}
        {gradeLut.vignetteAlpha > 0.01 && (
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              background: `radial-gradient(circle, transparent 48%, rgba(0,0,0,${gradeLut.vignetteAlpha.toFixed(
                3
              )}) 100%)`,
            }}
          />
        )}

        {/* Cut indicator if scrubbing inside an excluded region */}
        {isInSkippedSegment && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-red-950/55">
            <span className="rounded-md border border-red-400/50 bg-[#0B0D11]/90 px-3 py-1.5 text-xs font-medium text-red-200">
              Cut Region (Skipped on Export)
            </span>
          </div>
        )}

        {/* Opening Topic Title — small dark rounded rectangle + subtle yellow category label */}
        {topicActive && editPlan.hookPackage && (
          <div
            className={`pointer-events-none absolute ${topLabelClass} right-4 left-4 z-10 flex justify-center transition-opacity duration-200`}
          >
            <div className="max-w-[90%] rounded-xl border border-white/12 bg-[#0F1116]/88 px-3.5 py-2 text-center shadow-lg backdrop-blur-sm">
              {editPlan.hookPackage.eyebrow?.trim() && (
                <p className="text-[8.5px] font-bold tracking-[0.12em] text-[#FFD60A] uppercase leading-tight">
                  {editPlan.hookPackage.eyebrow.trim()}
                </p>
              )}
              <p className="mt-0.5 text-[11px] font-semibold leading-tight text-white">
                {editPlan.hookPackage.headline}
              </p>
            </div>
          </div>
        )}

        {/* Subtle Section Indicator — dark pill + blue numbered circle + short label */}
        {activeSection && (
          <div
            key={activeSection.id}
            className={`pointer-events-none absolute ${topLabelClass} left-3.5 right-3.5 z-10 flex justify-start transition-opacity duration-200`}
          >
            <div className="inline-flex max-w-[92%] items-center gap-2 rounded-full border border-white/12 bg-[#0F1116]/86 py-1 pr-3 pl-1 shadow-md backdrop-blur-sm">
              <span
                style={{ backgroundColor: editPlan.brandAccentHex || '#0178FF' }}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[9px] font-bold text-white"
              >
                {activeSection.number || '01'}
              </span>
              <span className="truncate text-[10px] font-semibold text-white">
                {activeSection.label}
              </span>
            </div>
          </div>
        )}

        {/* Subtle Ending CTA text treatment */}
        {ctaActive && endingCta && (
          <div
            className={`pointer-events-none absolute left-4 right-4 z-20 flex justify-center ${
              editPlan.subtitleStyle.position === 'lower_third'
                ? isIgSafe916
                  ? 'bottom-[26%]'
                  : 'bottom-24'
                : isIgSafe916
                  ? 'bottom-[28%]'
                  : 'bottom-[120px]'
            }`}
          >
            <div className="max-w-[92%] rounded-lg border border-[#FFD60A]/40 bg-[#0F1116]/88 px-3 py-1.5 text-center shadow-lg backdrop-blur-sm">
              <p className="text-[10px] font-semibold leading-snug text-slate-50">
                {endingCta.text}
              </p>
            </div>
          </div>
        )}

        {/* Dynamic Subtitles — clean lower-middle safe zone */}
        {activeSubtitle && (
          <div
            key={activeSubtitle.id}
            className={`pointer-events-none absolute left-4 right-4 z-20 flex justify-center text-center ${subtitleBottomClass} ${
              editPlan.subtitleStyle.theme !== 'digital_nahid' && editPlan.subtitleStyle.animation === 'pop'
                ? 'animate-caption-pop'
                : ''
            }`}
          >
            <p className={`max-w-[96%] ${subtitleTextSizeClass} leading-snug ${subtitleBoxClass}`}>
              {renderSubtitleText(activeSubtitle)}
            </p>
          </div>
        )}
      </div>

      {/* Scrub Timeline Bar showing kept, cut, and graphic regions */}
      <div className="mt-4 w-full">
        <div
          className="relative h-3 w-full cursor-pointer overflow-hidden rounded-md bg-[#232834]"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            const next = ratio * totalDurationSec;
            if (videoRef.current) {
              videoRef.current.currentTime = next;
              onTimeUpdate(next);
              if (next <= firstKeptSec + 0.3) {
                whooshPlayedForCycleRef.current = false;
              }
            }
          }}
        >
          {/* Section indicator markers along bottom half of scrub bar */}
          {(editPlan.sectionIndicators ?? [])
            .filter((s) => s.enabled)
            .map((sec) => {
              const leftPct = (sec.startSec / Math.max(0.1, totalDurationSec)) * 100;
              const widthPct =
                ((sec.endSec - sec.startSec) / Math.max(0.1, totalDurationSec)) * 100;
              return (
                <div
                  key={sec.id}
                  title={`Section ${sec.number}: ${sec.label}`}
                  style={{ left: `${leftPct}%`, width: `${Math.max(1, widthPct)}%` }}
                  className="absolute bottom-0 h-1 bg-[#0178FF]/75"
                />
              );
            })}

          {/* Cut markers */}
          {removedRanges.map((cut) => {
            const leftPct = (cut.startSec / Math.max(0.1, totalDurationSec)) * 100;
            const widthPct =
              ((cut.endSec - cut.startSec) / Math.max(0.1, totalDurationSec)) * 100;
            return (
              <div
                key={cut.id}
                title={`Cut: ${cut.reason}`}
                style={{ left: `${leftPct}%`, width: `${Math.max(0.8, widthPct)}%` }}
                className="absolute top-0 bottom-0 bg-red-500/80"
              />
            );
          })}

          {/* Playhead */}
          <div
            style={{
              left: `${(currentTime / Math.max(0.1, totalDurationSec)) * 100}%`,
            }}
            className="absolute top-0 bottom-0 w-0.5 bg-white"
          />
        </div>

        <div className="mt-2 flex items-center justify-between font-mono text-xs text-slate-400 tabular-nums">
          <span>{formatClock(currentTime)}</span>
          <span className="flex items-center gap-1.5 font-sans text-[11px] text-slate-400">
            <Music className="h-3 w-3 text-amber-400" />
            {editPlan.backgroundMusic?.enabled && musicTrack !== 'none'
              ? `${musicTrack.replace('_', ' ')} (${Math.round(
                  (editPlan.backgroundMusic.volume ?? 0.18) * 100
                )}%)`
              : 'No music'}
          </span>
          <span>{formatClock(totalDurationSec)}</span>
        </div>
        <p className="mt-1 text-center text-[10px] text-slate-500">
          Space to play/pause · Left/Right arrows to skip 2s
        </p>
      </div>

      {/* Transport & Preview Toggles */}
      <div className="mt-3 flex w-full flex-wrap items-center justify-between gap-2 border-t border-white/8 pt-3">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => seekBy(-5)}
            aria-label="Rewind 5 seconds"
            className="rounded-lg border border-white/10 bg-[#1A1E27] p-2 text-slate-300 hover:text-white"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={togglePlay}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 whitespace-nowrap"
          >
            {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>
          <button
            type="button"
            onClick={() => seekBy(5)}
            aria-label="Forward 5 seconds"
            className="rounded-lg border border-white/10 bg-[#1A1E27] p-2 text-slate-300 hover:text-white"
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setPreviewWithCuts((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              previewWithCuts
                ? 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                : 'border-white/10 bg-[#1A1E27] text-slate-400'
            }`}
          >
            <Scissors className="h-3.5 w-3.5" />
            <span>{previewWithCuts ? 'Skip Cuts On' : 'Raw Play'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setForceRawFallback(false);
              setCleanAudioPreview((v) => !v);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              useCleanStream
                ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200'
                : 'border-white/10 bg-[#1A1E27] text-slate-400'
            }`}
            title="Toggle between FFmpeg echo-removed audio and untouched raw audio"
          >
            <Volume2 className="h-3.5 w-3.5" />
            <span>{useCleanStream ? 'Echo Clean' : 'Raw Audio'}</span>
          </button>
        </div>
      </div>

      {playbackError && (
        <div className="mt-2.5 w-full rounded-lg border border-red-400/35 bg-red-950/40 px-3 py-2 text-[11px] text-red-200">
          {playbackError}
        </div>
      )}

      {/* Quick Video Speed & Platform Ratio Controls */}
      {onChangeFraming && (
        <div className="mt-2.5 flex w-full flex-wrap items-center justify-between gap-2 border-t border-white/8 pt-2.5">
          <div className="flex items-center gap-1">
            {(
              [
                ['9:16', '9:16 Shorts'],
                ['4:5', '4:5 IG Feed'],
                ['1:1', '1:1 Square'],
              ] as const
            ).map(([ratio, label]) => {
              const active = aspectRatio === ratio;
              return (
                <button
                  key={ratio}
                  type="button"
                  onClick={() => onChangeFraming(ratio, ratio === '9:16' ? Boolean(editPlan.igSafeZone) : false)}
                  className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'border-amber-400/60 bg-amber-500/20 font-semibold text-amber-200'
                      : 'border-white/10 bg-[#1A1E27] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {aspectRatio === '9:16' && (
            <button
              type="button"
              onClick={() => onChangeFraming('9:16', !editPlan.igSafeZone)}
              className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                isIgSafe916
                  ? 'border-emerald-400/60 bg-emerald-500/15 text-emerald-200'
                  : 'border-white/10 bg-[#1A1E27] text-slate-400 hover:text-slate-200'
              }`}
              title="Keeps all animations & captions inside Instagram's 4:5 Home Feed crop"
            >
              {isIgSafe916 ? 'IG 4:5 Safe On' : 'IG 4:5 Safe Off'}
            </button>
          )}
        </div>
      )}

      {onChangeSpeed && (
        <div className="mt-2 flex w-full items-center justify-between gap-2 border-t border-white/8 pt-2.5">
          <span className="text-[11px] font-medium text-slate-400">Video Speed</span>
          <div className="flex items-center gap-1">
            {[0.9, 1.0, 1.1, 1.2, 1.35, 1.5].map((spd) => {
              const active = Math.abs(playbackSpeed - spd) < 0.025;
              return (
                <button
                  key={spd}
                  type="button"
                  onClick={() => onChangeSpeed(spd)}
                  className={`rounded-md border px-2 py-1 font-mono text-[11px] transition-colors ${
                    active
                      ? 'border-amber-400/60 bg-amber-500/20 font-semibold text-amber-200'
                      : 'border-white/10 bg-[#1A1E27] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {spd === 1 ? '1x' : `${spd}x`}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
