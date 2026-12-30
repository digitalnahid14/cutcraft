import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  Film,
  Loader2,
  Play,
  Scissors,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  LongClipHighlight,
  LongVideoJob,
  LongVideoSummary,
  LongVideoTargetLength,
} from '../types/editor.ts';

interface LongToShortsWorkspaceProps {
  onOpenStudioProject: (
    projectId: string,
    reused: boolean,
    preferredStyle: string,
    clipTitle: string
  ) => Promise<void>;
  safeFetchJson: <T>(url: string, init?: RequestInit, maxRetries?: number) => Promise<T>;
}

const CHUNK_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_CLIENT_BYTES = 500 * 1024 * 1024;

const STYLE_PROMPT_MAP: Record<string, string> = {
  'Digital Nahid':
    'Digital Nahid clean educational talking-head editing: vertical 9:16, no upper floating cards or VS headers, small dark rounded opening topic title with yellow category label, subtle 108-114% punch-ins at natural sentence transitions, sentence-case 3-7 word white subtitles with bright yellow (#FFD60A) keyword highlights (smooth fade, no bounce), optional blue-numbered section indicator pills only for multi-step points, strong echo/noise removal, optional ending line "Follow for practical email marketing tips."',
  'Clean Minimal':
    'Clean talking-head educational edit: natural daylight balance, steady white sentence-case subtitles with subtle dark shadow, tight pause cuts, zero upper graphic clutter.',
  'Punchy Creator':
    'Clean talking-head edit with slightly tighter jump cuts, subtle 110-114% emphasis punch-ins, and bold yellow keyword highlights.',
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function formatSizeMb(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function LongToShortsWorkspace({
  onOpenStudioProject,
  safeFetchJson,
}: LongToShortsWorkspaceProps) {
  const [recentLongVideos, setRecentLongVideos] = useState<LongVideoSummary[]>([]);
  const [activeJob, setActiveJob] = useState<LongVideoJob | null>(null);

  // Upload & options form
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [niche, setNiche] = useState('Email Marketing Freelancer Personal Brand');
  const [platform, setPlatform] = useState<'Instagram Reels' | 'YouTube Shorts'>('Instagram Reels');
  const [targetClipCount, setTargetClipCount] = useState<3 | 5 | 8>(5);
  const [targetLength, setTargetLength] = useState<LongVideoTargetLength>('45-60s');
  const [framingMode, setFramingMode] = useState<'crop' | 'pad'>('crop');
  const [preferredStyle, setPreferredStyle] = useState('Digital Nahid');

  // Async states
  const [isUploading, setIsUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadStage, setUploadStage] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [previewClipId, setPreviewClipId] = useState<string | null>(null);
  const [sendingClipId, setSendingClipId] = useState<string | null>(null);
  const [nudgingClipId, setNudgingClipId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const refreshRecent = useCallback(async () => {
    try {
      const data = await safeFetchJson<{ longVideos?: LongVideoSummary[] }>(
        '/api/long-videos',
        undefined,
        2
      );
      if (Array.isArray(data.longVideos)) {
        setRecentLongVideos(data.longVideos.slice(0, 4));
      }
    } catch {
      // Non-critical list fetch
    }
  }, [safeFetchJson]);

  useEffect(() => {
    void refreshRecent();
  }, [refreshRecent]);

  // Long-poll active analyzing job
  useEffect(() => {
    if (!activeJob || activeJob.status !== 'analyzing') return;
    let cancelled = false;
    let timerId: number | null = null;

    const poll = async () => {
      try {
        const data = await safeFetchJson<{ job: LongVideoJob }>(
          `/api/long-videos/${activeJob.id}/status?waitMs=12000`,
          undefined,
          8
        );
        if (!cancelled && data.job) {
          setActiveJob(data.job);
          if (data.job.status !== 'analyzing') {
            void refreshRecent();
            return;
          }
        }
        if (!cancelled) {
          timerId = window.setTimeout(poll, 700);
        }
      } catch {
        if (!cancelled) {
          timerId = window.setTimeout(poll, 3500);
        }
      }
    };

    timerId = window.setTimeout(poll, 500);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [activeJob, safeFetchJson, refreshRecent]);

  const handleFilePick = (file: File | null) => {
    setErrorMessage(null);
    if (!file) return;
    if (file.size > MAX_CLIENT_BYTES) {
      setErrorMessage(
        'This file is over 500 MB. Export a compressed 720p or 1080p MP4 under 500 MB for smooth processing.'
      );
      return;
    }
    setSelectedFile(file);
  };

  const handleUploadAndFindClips = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile || isUploading) return;
    setErrorMessage(null);
    setIsUploading(true);
    setUploadPct(2);
    setUploadStage('Creating long-video workspace...');

    try {
      const stylePrompt = STYLE_PROMPT_MAP[preferredStyle] || preferredStyle;
      const initRes = await safeFetchJson<{ longVideoId: string; job: LongVideoJob }>(
        '/api/long-videos/init',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            originalName: selectedFile.name,
            sizeBytes: selectedFile.size,
            niche,
            platform,
            framingMode,
            preferredStyle: stylePrompt,
            targetClipCount,
            targetLength,
          }),
        }
      );

      const id = initRes.longVideoId;
      const totalChunks = Math.max(1, Math.ceil(selectedFile.size / CHUNK_SIZE_BYTES));

      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE_BYTES;
        const end = Math.min(selectedFile.size, start + CHUNK_SIZE_BYTES);
        const slice = selectedFile.slice(start, end);
        const pct = Math.min(99, Math.round((end / Math.max(1, selectedFile.size)) * 100));
        setUploadPct(pct);
        setUploadStage(`Uploading video · part ${i + 1}/${totalChunks} (${pct}%)`);

        await safeFetchJson<{ ok: boolean }>(
          `/api/long-videos/${id}/upload-chunk?chunkIndex=${i}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: slice,
          },
          6
        );
        if (i < totalChunks - 1) {
          await sleep(120);
        }
      }

      setUploadStage('Starting fast audio-chunk scan...');
      const analyzeRes = await safeFetchJson<{ job: LongVideoJob }>(
        `/api/long-videos/${id}/analyze`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            targetClipCount,
            targetLength,
            platform,
            niche,
          }),
        }
      );

      setSelectedFile(null);
      setPreviewClipId(null);
      setActiveJob(analyzeRes.job);
      void refreshRecent();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process long video.');
    } finally {
      setIsUploading(false);
      setUploadPct(0);
      setUploadStage('');
    }
  };

  const handleOpenRecent = async (item: LongVideoSummary) => {
    setErrorMessage(null);
    setPreviewClipId(null);
    try {
      const data = await safeFetchJson<{ job: LongVideoJob }>(`/api/long-videos/${item.id}`);
      setActiveJob(data.job);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not load saved long video.');
    }
  };

  const handleDeleteLongVideo = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    setErrorMessage(null);
    try {
      await safeFetchJson<{ ok: boolean }>(`/api/long-videos/${id}`, { method: 'DELETE' });
      setRecentLongVideos((prev) => prev.filter((item) => item.id !== id));
      if (activeJob?.id === id) {
        setActiveJob(null);
        setPreviewClipId(null);
      }
      setConfirmDeleteId(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not delete long video.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleRerunAnalysis = async () => {
    if (!activeJob) return;
    setErrorMessage(null);
    setPreviewClipId(null);
    try {
      const res = await safeFetchJson<{ job: LongVideoJob }>(
        `/api/long-videos/${activeJob.id}/analyze`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            targetClipCount: activeJob.targetClipCount,
            targetLength: activeJob.targetLength,
            platform: activeJob.platform,
            niche: activeJob.niche,
          }),
        }
      );
      setActiveJob(res.job);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not restart analysis.');
    }
  };

  const handleNudgeClip = async (
    clip: LongClipHighlight,
    edge: 'start' | 'end',
    deltaSec: number
  ) => {
    if (!activeJob || nudgingClipId) return;
    const nextStart =
      edge === 'start'
        ? Math.max(0, Math.min(clip.endSec - 5, clip.startSec + deltaSec))
        : clip.startSec;
    const nextEnd =
      edge === 'end'
        ? Math.max(clip.startSec + 5, Math.min(activeJob.totalDurationSec, clip.endSec + deltaSec))
        : clip.endSec;
    if (nextStart === clip.startSec && nextEnd === clip.endSec) return;

    setNudgingClipId(clip.id);
    setErrorMessage(null);
    try {
      const res = await safeFetchJson<{ job: LongVideoJob }>(
        `/api/long-videos/${activeJob.id}/clips/${clip.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ startSec: nextStart, endSec: nextEnd }),
        }
      );
      setActiveJob(res.job);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not adjust clip timestamps.');
    } finally {
      setNudgingClipId(null);
    }
  };

  const handleSendToStudio = async (clip: LongClipHighlight) => {
    if (!activeJob || sendingClipId) return;
    setSendingClipId(clip.id);
    setErrorMessage(null);
    try {
      const res = await safeFetchJson<{ projectId: string; reused: boolean }>(
        `/api/long-videos/${activeJob.id}/clips/${clip.id}/send-to-studio`,
        { method: 'POST' },
        4
      );
      setActiveJob((prev) =>
        prev
          ? {
              ...prev,
              clips: prev.clips.map((c) =>
                c.id === clip.id ? { ...c, sentProjectId: res.projectId } : c
              ),
            }
          : prev
      );
      await onOpenStudioProject(res.projectId, res.reused, activeJob.preferredStyle, clip.title);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not open clip in Studio.');
    } finally {
      setSendingClipId(null);
    }
  };

  const isBusy = isUploading || activeJob?.status === 'analyzing';

  // Active long video results / scanning view
  if (activeJob) {
    const isScanning = activeJob.status === 'analyzing';
    const isConfirmingSource = confirmDeleteId === activeJob.id;

    return (
      <div className="mx-auto max-w-[1240px] px-6 py-8 animate-view-enter">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4 border-b border-white/8 pb-4">
          <div className="min-w-0">
            <button
              type="button"
              disabled={Boolean(sendingClipId)}
              onClick={() => {
                setActiveJob(null);
                setPreviewClipId(null);
                setConfirmDeleteId(null);
                void refreshRecent();
              }}
              className="mb-2 inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 transition-colors hover:text-amber-300 disabled:opacity-40"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>All Long Videos</span>
            </button>
            <h1 className="truncate text-2xl font-bold tracking-tight text-slate-100">
              {activeJob.originalName}
            </h1>
            <p className="mt-1 text-xs text-slate-400 tabular-nums">
              {activeJob.totalDurationSec > 0 ? `${formatClock(activeJob.totalDurationSec)} source` : 'Processing source'}
              {' · '}
              {formatSizeMb(activeJob.sizeBytes)}
              {' · '}
              {activeJob.platform}
              {' · '}
              Target {activeJob.targetClipCount} clips ({activeJob.targetLength})
            </p>
          </div>

          <div className="flex items-center gap-2">
            {activeJob.status === 'done' && (
              <button
                type="button"
                disabled={isScanning || Boolean(sendingClipId)}
                onClick={() => void handleRerunAnalysis()}
                className="inline-flex h-9 items-center rounded-lg border border-white/12 bg-white/[0.03] px-3 text-xs font-medium text-slate-200 transition-colors hover:border-white/25 hover:bg-white/[0.06] disabled:opacity-40 whitespace-nowrap"
              >
                Re-scan Highlights
              </button>
            )}

            {isConfirmingSource ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={deletingId === activeJob.id}
                  onClick={() => void handleDeleteLongVideo(activeJob.id)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-red-500/20 px-3 text-xs font-medium text-red-200 hover:bg-red-500/30 disabled:opacity-50"
                >
                  {deletingId === activeJob.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Confirm Remove</span>
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="inline-flex h-9 items-center rounded-lg px-2.5 text-xs text-slate-400 hover:text-slate-200"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={Boolean(sendingClipId)}
                onClick={() => setConfirmDeleteId(activeJob.id)}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/10 px-3 text-xs font-medium text-slate-400 transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-300 disabled:opacity-40 whitespace-nowrap"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Remove Source</span>
              </button>
            )}
          </div>
        </div>

        {errorMessage && (
          <div className="mb-5 rounded-xl border border-red-500/35 bg-red-950/40 px-4 py-3 text-xs text-red-200">
            {errorMessage}
          </div>
        )}

        {isScanning && (
          <section className="rounded-xl border border-white/10 bg-[#11141B] p-8 text-center">
            <Loader2 className="mx-auto h-7 w-7 animate-spin text-amber-400" />
            <h2 className="mt-4 text-base font-semibold text-slate-100">
              Scanning audio in 5-minute chunks
            </h2>
            <p className="mt-1.5 text-xs text-slate-400">{activeJob.stage}</p>
            <div className="mx-auto mt-5 h-2 w-full max-w-md overflow-hidden rounded-full bg-white/10">
              <div
                style={{ width: `${Math.max(4, activeJob.progressPct)}%` }}
                className="h-full rounded-full bg-amber-500 transition-[width] duration-300"
              />
            </div>
            <p className="mt-2 font-mono text-xs text-slate-500 tabular-nums">
              {activeJob.progressPct}% complete
            </p>
          </section>
        )}

        {activeJob.status === 'error' && (
          <section className="rounded-xl border border-red-500/30 bg-[#11141B] p-6">
            <h2 className="text-sm font-semibold text-red-300">Could not finish scanning</h2>
            <p className="mt-1 text-xs text-slate-300">
              {activeJob.error || 'Please try re-scanning or uploading another MP4.'}
            </p>
            <button
              type="button"
              onClick={() => void handleRerunAnalysis()}
              className="mt-4 inline-flex h-9 items-center rounded-lg bg-amber-500 px-4 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            >
              Retry Scan (Video Already Uploaded)
            </button>
          </section>
        )}

        {activeJob.status === 'done' && (
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
            {activeJob.clips.map((clip, idx) => {
              const duration = Math.max(0, clip.endSec - clip.startSec);
              const isPreviewOpen = previewClipId === clip.id;
              const isSending = sendingClipId === clip.id;
              const isNudging = nudgingClipId === clip.id;
              const previewUrl = `/api/long-videos/${activeJob.id}/clips/${clip.id}/preview.mp4?t=${clip.startSec.toFixed(2)}_${clip.endSec.toFixed(2)}`;
              const downloadUrl = `/api/long-videos/${activeJob.id}/clips/${clip.id}/download?t=${clip.startSec.toFixed(2)}_${clip.endSec.toFixed(2)}`;

              return (
                <article
                  key={clip.id}
                  className="flex flex-col justify-between rounded-xl border border-white/10 bg-[#11141B] p-5"
                >
                  <div>
                    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-white/8 pb-3">
                      <span className="font-mono text-xs text-amber-300 tabular-nums">
                        Clip {String(idx + 1).padStart(2, '0')} · {formatClock(clip.startSec)} –{' '}
                        {formatClock(clip.endSec)} ({Math.round(duration)}s)
                      </span>
                      <span className="text-xs font-medium text-slate-400">
                        {clip.category}
                        {clip.priority === 1 ? ' · Top Pick' : ''}
                      </span>
                    </div>

                    <h3 className="mt-3 text-base font-semibold text-slate-100">{clip.title}</h3>
                    {clip.hookQuote && (
                      <p className="mt-1.5 text-xs italic text-slate-300">
                        &ldquo;{clip.hookQuote}&rdquo;
                      </p>
                    )}
                    <p className="mt-2 text-xs leading-relaxed text-slate-400">{clip.reason}</p>

                    {isPreviewOpen && (
                      <div className="mt-4 overflow-hidden rounded-lg border border-white/10 bg-black">
                        <div className="flex items-center justify-between border-b border-white/10 bg-[#0B0D11] px-3 py-1.5 text-[11px] text-slate-400">
                          <span className="font-mono tabular-nums">
                            {formatClock(clip.startSec)} – {formatClock(clip.endSec)}
                          </span>
                          <button
                            type="button"
                            onClick={() => setPreviewClipId(null)}
                            className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-100"
                          >
                            <X className="h-3 w-3" />
                            Close
                          </button>
                        </div>
                        <video
                          key={previewUrl}
                          src={previewUrl}
                          controls
                          autoPlay
                          playsInline
                          preload="metadata"
                          className="max-h-72 w-full object-contain"
                        />
                      </div>
                    )}

                    {/* Fine-tune boundaries */}
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-white/6 pt-3 text-[11px] text-slate-400">
                      <div className="flex items-center gap-1.5">
                        <span>Start</span>
                        <button
                          type="button"
                          disabled={isNudging || clip.startSec <= 0}
                          onClick={() => void handleNudgeClip(clip, 'start', -2)}
                          className="rounded border border-white/10 px-1.5 py-0.5 font-mono text-slate-300 hover:border-white/25 hover:text-white disabled:opacity-30"
                        >
                          -2s
                        </button>
                        <span className="font-mono text-slate-200 tabular-nums">
                          {formatClock(clip.startSec)}
                        </span>
                        <button
                          type="button"
                          disabled={isNudging || clip.startSec + 5 >= clip.endSec}
                          onClick={() => void handleNudgeClip(clip, 'start', 2)}
                          className="rounded border border-white/10 px-1.5 py-0.5 font-mono text-slate-300 hover:border-white/25 hover:text-white disabled:opacity-30"
                        >
                          +2s
                        </button>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <span>End</span>
                        <button
                          type="button"
                          disabled={isNudging || clip.endSec - 5 <= clip.startSec}
                          onClick={() => void handleNudgeClip(clip, 'end', -2)}
                          className="rounded border border-white/10 px-1.5 py-0.5 font-mono text-slate-300 hover:border-white/25 hover:text-white disabled:opacity-30"
                        >
                          -2s
                        </button>
                        <span className="font-mono text-slate-200 tabular-nums">
                          {formatClock(clip.endSec)}
                        </span>
                        <button
                          type="button"
                          disabled={isNudging || clip.endSec >= activeJob.totalDurationSec}
                          onClick={() => void handleNudgeClip(clip, 'end', 2)}
                          className="rounded border border-white/10 px-1.5 py-0.5 font-mono text-slate-300 hover:border-white/25 hover:text-white disabled:opacity-30"
                        >
                          +2s
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Clip actions */}
                  <div className="mt-4 flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isSending || Boolean(sendingClipId)}
                      onClick={() => void handleSendToStudio(clip)}
                      className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg bg-amber-500 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap"
                    >
                      {isSending ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Sending…</span>
                        </>
                      ) : (
                        <>
                          <Scissors className="h-3.5 w-3.5" />
                          <span>{clip.sentProjectId ? 'Open in Studio' : 'Edit in Studio'}</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        setPreviewClipId((cur) => (cur === clip.id ? null : clip.id))
                      }
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.03] px-3 text-xs font-medium text-slate-200 transition-colors hover:border-white/25 hover:bg-white/[0.06] whitespace-nowrap"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{isPreviewOpen ? 'Hide' : 'Preview'}</span>
                    </button>

                    <a
                      href={downloadUrl}
                      download
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.03] px-3 text-xs font-medium text-slate-200 transition-colors hover:border-white/25 hover:bg-white/[0.06] whitespace-nowrap"
                      title="Download this trimmed clip directly"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Raw MP4</span>
                    </a>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // Landing / Upload view for Long Video -> Shorts
  return (
    <div className="mx-auto max-w-[1240px] px-6 py-8 animate-view-enter">
      <div className="mb-8 flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <div className="max-w-2xl">
          <p className="text-xs font-medium tracking-wide text-amber-400">
            Long → Shorts · Fast Audio-Chunk Finder
          </p>
          <h1 className="mt-1.5 text-3xl font-bold tracking-tight text-slate-100 [text-wrap:balance] sm:text-[2.15rem]">
            Turn a long video into ready-to-edit shorts
          </h1>
          <p className="mt-2.5 text-sm leading-relaxed text-slate-400 sm:text-[15px]">
            Upload a 5–45 minute video (up to 500 MB). We scan lightweight 5-minute audio chunks to
            find the strongest standalone moments, then send only the clips you pick into the sharp
            1080p Studio editor.
          </p>
        </div>
        <div className="shrink-0 text-xs text-slate-500 tabular-nums">
          No full re-encode · Up to 45 min / 500 MB
        </div>
      </div>

      {/* Recent long videos strip (max 4, clean inline remove) */}
      {recentLongVideos.length > 0 && (
        <section className="mb-8 rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="mb-3.5 flex flex-wrap items-baseline justify-between gap-2 border-b border-white/8 pb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Recent Long Videos</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Re-open extracted clip lists or remove source files to free server space.
              </p>
            </div>
            <span className="font-mono text-xs text-slate-500 tabular-nums">
              {recentLongVideos.length} of 4 shown
            </span>
          </div>

          <div className="grid grid-cols-1 gap-x-8 gap-y-1 md:grid-cols-2">
            {recentLongVideos.map((item) => {
              const isConfirming = confirmDeleteId === item.id;
              const isDeleting = deletingId === item.id;
              return (
                <div
                  key={item.id}
                  className="group flex items-center justify-between gap-3 border-b border-white/6 py-3 last:border-b-0 md:[&:nth-last-child(2):nth-child(odd)]:border-b-0"
                >
                  <button
                    type="button"
                    disabled={isBusy || isDeleting}
                    onClick={() => void handleOpenRecent(item)}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/[0.04] text-amber-400">
                      <Film className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-100 group-hover:text-amber-300">
                        {item.originalName}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-slate-400 tabular-nums">
                        {item.totalDurationSec > 0 ? `${formatClock(item.totalDurationSec)} · ` : ''}
                        {formatSizeMb(item.sizeBytes)}
                        {' · '}
                        <span
                          className={
                            item.status === 'done'
                              ? 'text-emerald-400'
                              : item.status === 'analyzing'
                                ? 'text-amber-400'
                                : 'text-slate-400'
                          }
                        >
                          {item.status === 'done'
                            ? `${item.clipCount} clips ready`
                            : item.status === 'analyzing'
                              ? 'Scanning…'
                              : item.status === 'error'
                                ? 'Needs retry'
                                : 'Uploaded'}
                        </span>
                      </p>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {isConfirming ? (
                      <>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => void handleDeleteLongVideo(item.id)}
                          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-red-500/15 px-2.5 text-xs font-medium text-red-300 hover:bg-red-500/25 disabled:opacity-50"
                        >
                          {isDeleting && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>Remove</span>
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(null)}
                          className="inline-flex h-8 items-center rounded-md px-2 text-xs text-slate-400 hover:text-slate-200"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={isBusy || isDeleting}
                          onClick={() => void handleOpenRecent(item)}
                          className="inline-flex h-8 items-center rounded-md px-2.5 text-xs font-medium text-slate-300 hover:bg-white/6 hover:text-amber-300 disabled:opacity-40"
                        >
                          Open
                        </button>
                        <button
                          type="button"
                          disabled={isBusy || isDeleting}
                          onClick={() => setConfirmDeleteId(item.id)}
                          aria-label={`Remove ${item.originalName}`}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-red-500/10 hover:text-red-400 disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <form
        onSubmit={handleUploadAndFindClips}
        className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch"
      >
        {/* Left: Long video dropzone */}
        <div className="lg:col-span-7 flex flex-col gap-5 rounded-xl border border-white/10 bg-[#11141B] p-6">
          <div className="border-b border-white/8 pb-4">
            <h2 className="text-base font-semibold text-slate-100">Source Long Video</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Podcast, YouTube video, coaching call, or webinar · MP4, MOV, or WebM
            </p>
          </div>

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              const f = e.dataTransfer.files?.[0] ?? null;
              handleFilePick(f);
            }}
            onClick={() => !isUploading && fileInputRef.current?.click()}
            className={`flex flex-1 cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed px-6 py-12 text-center transition-colors ${
              isDragging
                ? 'border-amber-400 bg-amber-500/10'
                : 'border-white/15 bg-[#0B0D11] hover:border-amber-400/50 hover:bg-[#141821]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*"
              className="hidden"
              onChange={(e) => {
                handleFilePick(e.target.files?.[0] ?? null);
                e.target.value = '';
              }}
            />
            <div className="flex h-12 w-12 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04]">
              <Upload className="h-5 w-5 text-amber-400" />
            </div>
            <p className="mt-4 text-sm font-medium text-slate-100">
              {selectedFile ? selectedFile.name : 'Drop your long video here, or browse files'}
            </p>
            <p className="mt-1 text-xs text-slate-400 tabular-nums">
              {selectedFile
                ? `${formatSizeMb(selectedFile.size)} selected · Click to swap file`
                : 'Recommended: 720p or 1080p MP4 under 500 MB (up to 45 minutes)'}
            </p>
          </div>

          {selectedFile && !isUploading && (
            <div className="flex items-center justify-between border-t border-white/8 pt-3 text-xs">
              <span className="text-slate-400">
                Ready to upload in fast 10 MB chunks without re-encoding the full video.
              </span>
              <button
                type="button"
                onClick={() => setSelectedFile(null)}
                className="text-slate-400 hover:text-red-300"
              >
                Clear
              </button>
            </div>
          )}

          {isUploading && (
            <div className="space-y-2 border-t border-white/8 pt-3">
              <div className="flex items-center justify-between text-xs text-slate-300">
                <span>{uploadStage}</span>
                <span className="font-mono tabular-nums">{uploadPct}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                <div
                  style={{ width: `${Math.max(3, uploadPct)}%` }}
                  className="h-full rounded-full bg-amber-500 transition-[width] duration-200"
                />
              </div>
            </div>
          )}
        </div>

        {/* Right: Clip preferences */}
        <div className="lg:col-span-5 flex flex-col justify-between gap-6 rounded-xl border border-white/10 bg-[#11141B] p-6">
          <div className="space-y-5">
            <div className="border-b border-white/8 pb-4">
              <h2 className="text-base font-semibold text-slate-100">Clip Preferences</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Choose how many shorts to pull and the style when opened in Studio
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300">
                Topic / Niche Focus
              </label>
              <input
                type="text"
                value={niche}
                onChange={(e) => setNiche(e.target.value)}
                disabled={isUploading}
                placeholder="e.g. Email Marketing, SaaS Growth, Personal Finance"
                className="mt-1.5 w-full rounded-lg border border-white/12 bg-[#0B0D11] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-300">Clips to Find</label>
                <div className="mt-1.5 grid grid-cols-3 gap-1 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
                  {([3, 5, 8] as const).map((cnt) => (
                    <button
                      key={cnt}
                      type="button"
                      disabled={isUploading}
                      onClick={() => setTargetClipCount(cnt)}
                      className={`rounded-md py-1.5 font-mono text-xs font-medium transition-colors ${
                        targetClipCount === cnt
                          ? 'bg-[#1F2430] text-amber-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {cnt}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300">Target Length</label>
                <div className="mt-1.5 grid grid-cols-3 gap-1 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
                  {(['30-45s', '45-60s', '60-90s'] as const).map((len) => (
                    <button
                      key={len}
                      type="button"
                      disabled={isUploading}
                      onClick={() => setTargetLength(len)}
                      className={`rounded-md py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
                        targetLength === len
                          ? 'bg-[#1F2430] text-amber-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {len}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-300">Platform</label>
                <div className="mt-1.5 grid grid-cols-1 gap-1 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
                  {(['Instagram Reels', 'YouTube Shorts'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      disabled={isUploading}
                      onClick={() => setPlatform(p)}
                      className={`rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors whitespace-nowrap ${
                        platform === p
                          ? 'bg-[#1F2430] text-amber-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300">9:16 Framing</label>
                <div className="mt-1.5 grid grid-cols-1 gap-1 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
                  <button
                    type="button"
                    disabled={isUploading}
                    onClick={() => setFramingMode('crop')}
                    className={`rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors whitespace-nowrap ${
                      framingMode === 'crop'
                        ? 'bg-[#1F2430] text-amber-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Fill 9:16 Frame
                  </button>
                  <button
                    type="button"
                    disabled={isUploading}
                    onClick={() => setFramingMode('pad')}
                    className={`rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors whitespace-nowrap ${
                      framingMode === 'pad'
                        ? 'bg-[#1F2430] text-amber-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Fit With Dark Bars
                  </button>
                </div>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300">
                Studio Edit Style (When Opening a Clip)
              </label>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
                {['Digital Nahid', 'Clean Minimal', 'Punchy Creator'].map((style) => (
                  <button
                    key={style}
                    type="button"
                    disabled={isUploading}
                    onClick={() => setPreferredStyle(style)}
                    className={`rounded-md px-2 py-2 text-center text-xs font-medium transition-colors whitespace-nowrap ${
                      preferredStyle === style
                        ? style === 'Digital Nahid'
                          ? 'bg-amber-500/20 text-[#FFD60A]'
                          : 'bg-[#1F2430] text-amber-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {style}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="space-y-3 pt-2">
            {errorMessage && (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-200">
                {errorMessage}
              </div>
            )}
            <button
              type="submit"
              disabled={!selectedFile || isUploading}
              className="flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-amber-500 px-5 text-sm font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-amber-500/40 disabled:text-slate-950/70"
            >
              {isUploading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{uploadStage || 'Uploading video...'}</span>
                </>
              ) : (
                <span>Find Best Short Clips</span>
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
