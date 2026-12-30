import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Film,
  Link2,
  Loader2,
  Mic,
  Square,
  Trash2,
  Upload,
  Video,
  X,
} from 'lucide-react';

export interface UploadSubmission {
  files: File[];
  videoUrl?: string;
  niche: string;
  platform: 'Instagram Reels' | 'YouTube Shorts';
  framingMode: 'crop' | 'pad';
  scriptNotes: string;
  preferredStyle: string;
}

export interface RecentProjectSummary {
  id: string;
  createdAt: string;
  title: string;
  platform: string;
  totalDurationSec: number;
  hasEditPlan: boolean;
  sizeBytes: number;
}

interface UploadWorkspaceProps {
  onProjectReady: (submission: UploadSubmission) => Promise<void>;
  onRetryAnalysis?: (preferredStyle: string) => Promise<void>;
  onResumeProject?: (item: RecentProjectSummary, preferredStyle: string) => Promise<void>;
  onDeleteProject?: (item: RecentProjectSummary) => Promise<void>;
  recentProjects?: RecentProjectSummary[];
  canRetryAnalysis?: boolean;
  isBusy: boolean;
  busyStage: string;
  errorMessage: string | null;
  framecutStatus?: 'idle' | 'receiving' | 'error';
  framecutMessage?: string | null;
  framecutDetail?: string | null;
  onDismissFramecutNotice?: () => void;
}

function formatCompactDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return mins > 0 ? `${mins}:${String(rem).padStart(2, '0')}` : `${rem}s`;
}

function formatCompactSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UploadWorkspace({
  onProjectReady,
  onRetryAnalysis,
  onResumeProject,
  onDeleteProject,
  recentProjects = [],
  canRetryAnalysis = false,
  isBusy,
  busyStage,
  errorMessage,
  framecutStatus = 'idle',
  framecutMessage = null,
  framecutDetail = null,
  onDismissFramecutNotice,
}: UploadWorkspaceProps) {
  const [files, setFiles] = useState<File[]>([]);
  const [sourceMode, setSourceMode] = useState<'upload' | 'url'>('upload');
  const [videoUrl, setVideoUrl] = useState('');
  const [niche, setNiche] = useState('Email Marketing Freelancer Personal Brand');
  const [platform, setPlatform] = useState<'Instagram Reels' | 'YouTube Shorts'>('Instagram Reels');
  const [framingMode, setFramingMode] = useState<'crop' | 'pad'>('crop');
  const [preferredStyle, setPreferredStyle] = useState('Digital Nahid');
  const [scriptNotes, setScriptNotes] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Optional quick camera/mic test recorder
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [recorderError, setRecorderError] = useState<string | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const addFiles = (incoming: FileList | File[]) => {
    const valid = Array.from(incoming).filter(
      (f) => f.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv)$/i.test(f.name)
    );
    if (valid.length === 0) return;
    setFiles((prev) => [...prev, ...valid].slice(0, 6));
  };

  const moveFile = (idx: number, dir: -1 | 1) => {
    setFiles((prev) => {
      const next = [...prev];
      const target = idx + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  };

  const removeFile = (idx: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== idx));
  };

  const startQuickRecord = async () => {
    setRecorderError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 1280 } },
        audio: true,
      });
      mediaStreamRef.current = stream;
      if (liveVideoRef.current) {
        liveVideoRef.current.srcObject = stream;
        await liveVideoRef.current.play();
      }

      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
        ? 'video/webm;codecs=vp8,opus'
        : 'video/webm';
      const recorder = new MediaRecorder(stream, { mimeType });
      recordedChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordedChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(recordedChunksRef.current, { type: 'video/webm' });
        const file = new File([blob], `raw-take-${files.length + 1}.webm`, {
          type: 'video/webm',
        });
        setFiles((prev) => [...prev, file].slice(0, 6));
        stream.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        if (liveVideoRef.current) liveVideoRef.current.srcObject = null;
      };

      mediaRecorderRef.current = recorder;
      recorder.start(250);
      setIsRecording(true);
      setRecordSeconds(0);
      timerRef.current = window.setInterval(() => {
        setRecordSeconds((s) => s + 1);
      }, 1000);
    } catch {
      setRecorderError(
        'Camera or microphone permission is unavailable here. Please upload a recorded video file instead.'
      );
    }
  };

  const stopQuickRecord = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = videoUrl.trim();
    if (isBusy) return;
    if (sourceMode === 'upload' && files.length === 0) return;
    if (sourceMode === 'url' && !trimmedUrl) return;

    const stylePromptMap: Record<string, string> = {
      'Digital Nahid':
        'Digital Nahid clean educational talking-head editing: vertical 9:16, no upper floating cards or VS headers, small dark rounded opening topic title with yellow category label, subtle 108-114% punch-ins at natural sentence transitions, sentence-case 3-7 word white subtitles with bright yellow (#FFD60A) keyword highlights (smooth fade, no bounce), optional blue-numbered section indicator pills only for multi-step points, strong echo/noise removal, optional ending line "Follow for practical email marketing tips."',
      'Clean Minimal':
        'Clean talking-head educational edit: natural daylight balance, steady white sentence-case subtitles with subtle dark shadow, tight pause cuts, zero upper graphic clutter.',
      'Punchy Creator':
        'Clean talking-head edit with slightly tighter jump cuts, subtle 110-114% emphasis punch-ins, and bold yellow keyword highlights.',
    };

    await onProjectReady({
      files: sourceMode === 'upload' ? files : [],
      videoUrl: sourceMode === 'url' ? trimmedUrl : undefined,
      niche,
      platform,
      framingMode,
      scriptNotes,
      preferredStyle: stylePromptMap[preferredStyle] || preferredStyle,
    });
  };

  const totalMb = files.reduce((sum, f) => sum + f.size, 0) / (1024 * 1024);
  const visibleRecentProjects = recentProjects.slice(0, 4);

  const handleConfirmDelete = async (item: RecentProjectSummary) => {
    if (!onDeleteProject || deletingId) return;
    setDeletingId(item.id);
    try {
      await onDeleteProject(item);
      setConfirmDeleteId((cur) => (cur === item.id ? null : cur));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="mx-auto max-w-[1240px] px-6 py-8 animate-view-enter">
      <div className="mb-8 flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <div className="max-w-2xl">
          <p className="text-xs font-medium tracking-wide text-amber-400">
            Short-Form Studio · Raw Footage to Ready Reel
          </p>
          <h1 className="mt-1.5 text-3xl font-bold tracking-tight text-slate-100 [text-wrap:balance] sm:text-[2.15rem]">
            Hand your raw takes to an AI Junior Video Editor
          </h1>
          <p className="mt-2.5 text-sm leading-relaxed text-slate-400 sm:text-[15px]">
            Upload one or more raw video parts (up to 3 minutes total). Cuts, echo removal,
            balanced lighting, voice-synced captions, and motion graphics are planned automatically.
          </p>
        </div>
        <div className="shrink-0 text-xs text-slate-500 tabular-nums">
          1080p export · 9:16, 4:5, or 1:1
        </div>
      </div>

      {/* Incoming Framecut handoff status / expired-link notice */}
      {framecutStatus === 'receiving' && (
        <div
          role="status"
          className="mb-6 flex items-center gap-3 rounded-xl border border-amber-400/35 bg-amber-500/10 px-4 py-3 text-sm text-amber-100"
        >
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-400" />
          <span>{framecutMessage || 'Receiving video from Framecut...'}</span>
        </div>
      )}

      {framecutStatus === 'error' && framecutMessage && (
        <div
          role="alert"
          className="mb-6 flex items-start justify-between gap-4 rounded-xl border border-red-500/35 bg-red-950/35 px-4 py-3.5 text-sm text-red-100"
        >
          <div className="min-w-0">
            <p className="font-medium text-red-200">Framecut import unavailable</p>
            <p className="mt-0.5 text-xs leading-relaxed text-red-200/85">{framecutMessage}</p>
            {framecutDetail && (
              <p className="mt-1.5 font-mono text-[11px] text-red-200/65">{framecutDetail}</p>
            )}
          </div>
          {onDismissFramecutNotice && (
            <button
              type="button"
              onClick={onDismissFramecutNotice}
              aria-label="Dismiss Framecut notice and upload normally"
              className="shrink-0 rounded-md p-1 text-red-200/75 transition-colors hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      )}

      {/* Already-uploaded videos (capped to 4, clean list with inline remove) */}
      {visibleRecentProjects.length > 0 && onResumeProject && (
        <section className="mb-8 rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="mb-3.5 flex flex-wrap items-baseline justify-between gap-2 border-b border-white/8 pb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Recent Videos</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Resume a saved video without re-uploading, or remove clips you no longer need.
              </p>
            </div>
            <span className="font-mono text-xs text-slate-500 tabular-nums">
              {visibleRecentProjects.length} of 4 shown
            </span>
          </div>

          <div className="grid grid-cols-1 gap-x-8 gap-y-1 md:grid-cols-2">
            {visibleRecentProjects.map((item) => {
              const isConfirming = confirmDeleteId === item.id;
              const isDeleting = deletingId === item.id;
              const sizeLabel = formatCompactSize(item.sizeBytes);

              return (
                <div
                  key={item.id}
                  className="group flex items-center justify-between gap-3 border-b border-white/6 py-3 last:border-b-0 md:[&:nth-last-child(2):nth-child(odd)]:border-b-0"
                >
                  <button
                    type="button"
                    disabled={isBusy || isDeleting}
                    onClick={() => void onResumeProject(item, preferredStyle)}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/[0.04] text-amber-400 transition-colors group-hover:bg-amber-500/12">
                      <Film className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-100 transition-colors group-hover:text-amber-300">
                        {item.title}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-slate-400 tabular-nums">
                        {formatCompactDuration(item.totalDurationSec)}
                        {' · '}
                        {item.platform}
                        {sizeLabel ? ` · ${sizeLabel}` : ''}
                        {' · '}
                        <span className={item.hasEditPlan ? 'text-emerald-400' : 'text-amber-400'}>
                          {item.hasEditPlan ? 'Edited' : 'Needs AI edit'}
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
                          onClick={() => void handleConfirmDelete(item)}
                          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-red-500/15 px-2.5 text-xs font-medium text-red-300 transition-colors hover:bg-red-500/25 disabled:opacity-50"
                        >
                          {isDeleting && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>Remove</span>
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(null)}
                          className="inline-flex h-8 items-center rounded-md px-2 text-xs text-slate-400 transition-colors hover:text-slate-200 disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={isBusy || isDeleting}
                          onClick={() => void onResumeProject(item, preferredStyle)}
                          className="inline-flex h-8 items-center rounded-md px-2.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/6 hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
                        >
                          {item.hasEditPlan ? 'Open' : 'Edit'}
                        </button>
                        {onDeleteProject && (
                          <button
                            type="button"
                            disabled={isBusy || isDeleting}
                            onClick={() => setConfirmDeleteId(item.id)}
                            aria-label={`Remove ${item.title}`}
                            title="Remove uploaded video"
                            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-red-500/10 hover:text-red-400 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <form onSubmit={handleSubmit} className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
        {/* Left Column: Footage Ingestion */}
        <div className="lg:col-span-7 flex flex-col gap-5 rounded-xl border border-white/10 bg-[#11141B] p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/8 pb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-100">Raw Video Parts</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                MP4, MOV, or WebM · Up to 6 clips joined in order
              </p>
            </div>
            <button
              type="button"
              onClick={isRecording ? stopQuickRecord : startQuickRecord}
              disabled={isBusy}
              className={`inline-flex h-9 items-center gap-2 rounded-lg border px-3.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                isRecording
                  ? 'border-red-500/60 bg-red-500/15 text-red-200 hover:bg-red-500/25'
                  : 'border-white/12 bg-white/[0.03] text-slate-200 hover:border-white/25 hover:bg-white/[0.06]'
              }`}
            >
              {isRecording ? (
                <>
                  <Square className="h-3.5 w-3.5 fill-current" />
                  Stop Recording ({recordSeconds}s)
                </>
              ) : (
                <>
                  <Mic className="h-3.5 w-3.5 text-amber-400" />
                  Record Quick Take
                </>
              )}
            </button>
          </div>

          {recorderError && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
              {recorderError}
            </div>
          )}

          {isRecording && (
            <div className="overflow-hidden rounded-lg border border-red-500/40 bg-black">
              <video
                ref={liveVideoRef}
                muted
                playsInline
                className="mx-auto aspect-[9/16] max-h-64 object-cover"
              />
            </div>
          )}

          {/* Source Mode Switcher */}
          <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setSourceMode('upload')}
              className={`inline-flex items-center justify-center gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
                sourceMode === 'upload'
                  ? 'bg-[#1F2430] text-amber-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Upload Files</span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setSourceMode('url')}
              className={`inline-flex items-center justify-center gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
                sourceMode === 'url'
                  ? 'bg-[#1F2430] text-amber-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Link2 className="h-3.5 w-3.5" />
              <span>Import Direct URL</span>
            </button>
          </div>

          {sourceMode === 'url' ? (
            <div className="space-y-3 rounded-xl border border-white/10 bg-[#0F1218] p-5">
              <div>
                <label className="block text-xs font-medium text-slate-200">
                  Direct Video File URL
                </label>
                <div className="mt-2 flex items-center gap-2 rounded-lg border border-white/12 bg-[#0B0D11] px-3 py-2.5 focus-within:border-amber-400">
                  <Link2 className="h-4 w-4 shrink-0 text-slate-500" />
                  <input
                    type="url"
                    value={videoUrl}
                    onChange={(e) => setVideoUrl(e.target.value)}
                    disabled={isBusy}
                    placeholder="https://example.com/my-raw-clip.mp4"
                    className="w-full bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
                  />
                </div>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Supports direct <span className="font-mono text-slate-300">.mp4</span>,{' '}
                <span className="font-mono text-slate-300">.mov</span>,{' '}
                <span className="font-mono text-slate-300">.webm</span> links (up to 150 MB / 3
                min), including Dropbox share links. YouTube, Instagram, and TikTok page links
                don&apos;t provide direct video files reliably, so upload those clips as files to
                preserve full editing quality.
              </p>
            </div>
          ) : (
          <>
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              addFiles(e.dataTransfer.files);
            }}
            onClick={() => !isBusy && fileInputRef.current?.click()}
            className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed px-6 py-10 text-center transition-colors ${
              isDragging
                ? 'border-amber-400 bg-amber-500/10'
                : 'border-white/15 bg-[#0F1218] hover:border-amber-400/50 hover:bg-[#151922]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <div className="flex h-12 w-12 items-center justify-center rounded-lg border border-white/10 bg-[#1A1E27]">
              <Upload className="h-5 w-5 text-amber-400" />
            </div>
            <p className="mt-4 text-sm font-medium text-slate-100">
              Drop your raw video clips here, or browse files
            </p>
            <p className="mt-1 text-xs text-slate-400">
              Multi-part phone takes are joined automatically into one 9:16 timeline
            </p>
          </div>

          {files.length > 0 ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>
                  {files.length} {files.length === 1 ? 'clip' : 'clips'} queued
                </span>
                <span className="font-mono tabular-nums">{totalMb.toFixed(1)} MB total</span>
              </div>
              <div className="divide-y divide-white/8 rounded-lg border border-white/10 bg-[#0F1218]">
                {files.map((file, idx) => (
                  <div
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between gap-3 px-4 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <Film className="h-4 w-4 shrink-0 text-amber-400" />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-slate-100">
                          Part {idx + 1} · {file.name}
                        </p>
                        <p className="font-mono text-xs text-slate-400 tabular-nums">
                          {(file.size / (1024 * 1024)).toFixed(1)} MB
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => moveFile(idx, -1)}
                        disabled={idx === 0 || isBusy}
                        aria-label="Move clip up"
                        className="rounded p-1.5 text-slate-400 hover:bg-white/5 hover:text-slate-100 disabled:opacity-30"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveFile(idx, 1)}
                        disabled={idx === files.length - 1 || isBusy}
                        aria-label="Move clip down"
                        className="rounded p-1.5 text-slate-400 hover:bg-white/5 hover:text-slate-100 disabled:opacity-30"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeFile(idx)}
                        disabled={isBusy}
                        aria-label="Remove clip"
                        className="rounded p-1.5 text-slate-400 hover:bg-red-500/10 hover:text-red-400 disabled:opacity-30"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-3 rounded-lg border border-white/8 bg-[#0F1218] px-4 py-3 text-xs text-slate-400">
              <Video className="h-4 w-4 shrink-0 text-slate-500" />
              <span>
                Tip: Record 2–3 short takes talking about your email marketing results or client
                tips—no need to pause between mistakes, the AI editor trims retakes out.
              </span>
            </div>
          )}
          </>
          )}
        </div>

        {/* Right Column: Brief & Editing Preferences */}
        <div className="lg:col-span-5 flex flex-col justify-between gap-6 rounded-xl border border-white/10 bg-[#11141B] p-6">
          <div className="space-y-5">
            <div className="border-b border-white/8 pb-4">
              <h2 className="text-base font-semibold text-slate-100">Editor Brief</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Set your niche, target platform, and editing style
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300">
                Your Niche / Brand Focus
              </label>
              <input
                type="text"
                value={niche}
                onChange={(e) => setNiche(e.target.value)}
                disabled={isBusy}
                placeholder="e.g. Email Marketing Freelancer Personal Brand"
                className="mt-1.5 w-full rounded-lg border border-white/12 bg-[#0B0D11] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-300">Target Platform</label>
                <div className="mt-1.5 grid grid-cols-1 gap-1.5 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
                  {(['Instagram Reels', 'YouTube Shorts'] as const).map((item) => (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setPlatform(item)}
                      disabled={isBusy}
                      className={`rounded-md px-3 py-1.5 text-left text-xs font-medium transition-colors whitespace-nowrap ${
                        platform === item
                          ? 'bg-[#1F2430] text-amber-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300">9:16 Framing</label>
                <div className="mt-1.5 grid grid-cols-1 gap-1.5 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
                  <button
                    type="button"
                    onClick={() => setFramingMode('crop')}
                    disabled={isBusy}
                    className={`rounded-md px-3 py-1.5 text-left text-xs font-medium transition-colors whitespace-nowrap ${
                      framingMode === 'crop'
                        ? 'bg-[#1F2430] text-amber-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Fill 9:16 Frame
                  </button>
                  <button
                    type="button"
                    onClick={() => setFramingMode('pad')}
                    disabled={isBusy}
                    className={`rounded-md px-3 py-1.5 text-left text-xs font-medium transition-colors whitespace-nowrap ${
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
              <label className="block text-xs font-medium text-slate-300">Editing Aesthetic</label>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
                {['Digital Nahid', 'Clean Minimal', 'Punchy Creator'].map((style) => (
                  <button
                    key={style}
                    type="button"
                    onClick={() => setPreferredStyle(style)}
                    disabled={isBusy}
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

            <div>
              <label className="block text-xs font-medium text-slate-300">
                Script or Key Talking Points (Optional)
              </label>
              <textarea
                rows={4}
                value={scriptNotes}
                onChange={(e) => setScriptNotes(e.target.value)}
                disabled={isBusy}
                placeholder="Paste your rough script or key metrics (e.g. 'How I boosted client email revenue by 38% using welcome flows') so animations match your message..."
                className="mt-1.5 w-full resize-none rounded-lg border border-white/12 bg-[#0B0D11] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
              />
            </div>
          </div>

          <div className="space-y-3 pt-2">
            {errorMessage && (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-200">
                <p>{errorMessage}</p>
                {canRetryAnalysis && onRetryAnalysis && !isBusy && (
                  <button
                    type="button"
                    onClick={() => {
                      const stylePromptMap: Record<string, string> = {
                        'Digital Nahid':
                          'Digital Nahid clean educational talking-head editing: vertical 9:16, no upper floating cards or VS headers, small dark rounded opening topic title with yellow category label, subtle 108-114% punch-ins at natural sentence transitions, sentence-case 3-7 word white subtitles with bright yellow (#FFD60A) keyword highlights (smooth fade, no bounce), optional blue-numbered section indicator pills only for multi-step points, strong echo/noise removal, optional ending line "Follow for practical email marketing tips."',
                        'Clean Minimal':
                          'Clean talking-head educational edit: natural daylight balance, steady white sentence-case subtitles with subtle dark shadow, tight pause cuts, zero upper graphic clutter.',
                        'Punchy Creator':
                          'Clean talking-head edit with slightly tighter jump cuts, subtle 110-114% emphasis punch-ins, and bold yellow keyword highlights.',
                      };
                      void onRetryAnalysis(stylePromptMap[preferredStyle] || preferredStyle);
                    }}
                    className="mt-2.5 inline-flex items-center rounded-md border border-amber-400/50 bg-amber-500/20 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/30"
                  >
                    Retry AI Analysis (Video Already Uploaded)
                  </button>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={(sourceMode === 'upload' ? files.length === 0 : !videoUrl.trim()) || isBusy}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-amber-500 px-5 py-3 text-sm font-semibold text-slate-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-amber-500/40 disabled:text-slate-950/70"
            >
              {isBusy ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{busyStage || 'Processing video...'}</span>
                </>
              ) : (
                <span>
                  {sourceMode === 'url' ? 'Fetch URL & Let AI Edit' : 'Upload & Let AI Edit'}
                </span>
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
