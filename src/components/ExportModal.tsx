import React, { useEffect, useState } from 'react';
import { CheckCircle2, Download, Loader2, RefreshCw, X } from 'lucide-react';
import type { ExportAspectRatio, ExportJobState } from '../types/editor.ts';

interface ExportModalProps {
  projectId: string;
  job: ExportJobState;
  playbackSpeed?: number;
  aspectRatio?: ExportAspectRatio;
  isOpen: boolean;
  onClose: () => void;
  onRetryExport: () => void;
}

const DOWNLOAD_CHUNK_BYTES = 6 * 1024 * 1024; // 6 MB chunks cut request count while staying well under proxy limits

export function ExportModal({
  projectId,
  job,
  playbackSpeed = 1.0,
  aspectRatio = '9:16',
  isOpen,
  onClose,
  onRetryExport,
}: ExportModalProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [downloadProgressPct, setDownloadProgressPct] = useState(0);
  const [isBufferingMp4, setIsBufferingMp4] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const bufferedKeyRef = React.useRef<string | null>(null);

  // Assemble the exported MP4 via authenticated same-origin fetch() chunks into an in-memory Blob URL.
  // This avoids browser top-level navigation hitting Cloud Run security-cookie HTML interstitials.
  useEffect(() => {
    if (!isOpen || job.status !== 'done') {
      return;
    }

    const currentKey = `${projectId}:${job.outputSizeBytes ?? 0}:${reloadNonce}`;
    if (bufferedKeyRef.current === currentKey) {
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;

    const loadExportedBlob = async () => {
      setIsBufferingMp4(true);
      setDownloadError(null);
      setDownloadProgressPct(0);

      try {
        const expectedTotal = job.outputSizeBytes || 0;
        const parts: BlobPart[] = [];
        let offset = 0;
        let knownTotal = expectedTotal;

        while (knownTotal === 0 || offset < knownTotal) {
          const end =
            knownTotal > 0
              ? Math.min(knownTotal - 1, offset + DOWNLOAD_CHUNK_BYTES - 1)
              : offset + DOWNLOAD_CHUNK_BYTES - 1;

          let res: Response | null = null;
          for (let attempt = 0; attempt <= 4; attempt++) {
            res = await fetch(
              `/api/projects/${projectId}/download-chunk?start=${offset}&end=${end}`,
              {
                method: 'GET',
                credentials: 'same-origin',
              }
            );
            if ([429, 502, 503, 504].includes(res.status) && attempt < 4) {
              const retryAfter = Number(res.headers.get('retry-after') || 0);
              const waitMs =
                retryAfter > 0
                  ? Math.min(12000, Math.round(retryAfter * 1000) + 250)
                  : Math.min(7500, 1200 * Math.pow(1.85, attempt));
              await new Promise((r) => window.setTimeout(r, waitMs));
              continue;
            }
            break;
          }

          if (!res) {
            throw new Error('Download connection failed. Please retry.');
          }

          const contentType = res.headers.get('content-type') || '';
          if (contentType.includes('text/html')) {
            throw new Error(
              'Browser blocked session cookies for file fetch. Please reload the app page and export again.'
            );
          }

          if (!res.ok) {
            let msg =
              res.status === 429
                ? 'Server rate limit reached (HTTP 429). Wait a few seconds and click Retry.'
                : `Download failed (${res.status}).`;
            try {
              const errJson = (await res.json()) as { error?: string };
              if (errJson.error) msg = errJson.error;
            } catch {
              // ignore non-JSON body
            }
            throw new Error(msg);
          }

          const totalHeader = Number(res.headers.get('x-total-bytes') || 0);
          if (totalHeader > 0) {
            knownTotal = totalHeader;
          }

          const buffer = await res.arrayBuffer();
          if (buffer.byteLength === 0) {
            break;
          }

          parts.push(buffer);
          offset += buffer.byteLength;

          if (cancelled) return;
          if (knownTotal > 0) {
            setDownloadProgressPct(Math.min(100, Math.round((offset / knownTotal) * 100)));
          }
          if (knownTotal === 0 && buffer.byteLength < DOWNLOAD_CHUNK_BYTES) {
            break;
          }
          if (knownTotal > 0 && offset < knownTotal) {
            await new Promise((r) => window.setTimeout(r, 120));
          }
        }

        const mp4Blob = new Blob(parts, { type: 'video/mp4' });
        if (mp4Blob.size === 0) {
          throw new Error('Exported MP4 file is empty. Please retry export.');
        }

        createdUrl = URL.createObjectURL(mp4Blob);
        if (cancelled) {
          URL.revokeObjectURL(createdUrl);
          return;
        }

        bufferedKeyRef.current = currentKey;
        setBlobUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return createdUrl;
        });
        setDownloadProgressPct(100);
      } catch (err) {
        if (!cancelled) {
          setDownloadError(
            err instanceof Error ? err.message : 'Could not prepare MP4 download.'
          );
        }
      } finally {
        if (!cancelled) {
          setIsBufferingMp4(false);
        }
      }
    };

    void loadExportedBlob();

    return () => {
      cancelled = true;
    };
  }, [isOpen, job.status, job.outputSizeBytes, projectId, reloadNonce]);

  // Clear stale Blob URL when a new render starts
  useEffect(() => {
    if (job.status === 'rendering') {
      bufferedKeyRef.current = null;
      setBlobUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setDownloadProgressPct(0);
      setDownloadError(null);
    }
  }, [job.status]);

  // Cleanup Blob URL on unmount
  useEffect(() => {
    return () => {
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
      }
    };
  }, [blobUrl]);

  if (!isOpen) return null;

  const sizeMb = job.outputSizeBytes
    ? `${(job.outputSizeBytes / (1024 * 1024)).toFixed(1)} MB`
    : null;

  const ratioTag = aspectRatio.replace(':', 'x');
  const dimsLabel =
    aspectRatio === '4:5' ? '1080×1350 MP4' : aspectRatio === '1:1' ? '1080×1080 MP4' : '1080×1920 MP4';
  const videoAspectClass =
    aspectRatio === '4:5'
      ? 'aspect-[4/5]'
      : aspectRatio === '1:1'
        ? 'aspect-square'
        : 'aspect-[9/16]';
  const fileName = `cutcraft-${ratioTag}-${projectId.slice(0, 6)}.mp4`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-xl border border-white/15 bg-[#13161D] p-6 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/8 pb-4">
          <h2 className="text-base font-semibold text-slate-100">Export {aspectRatio} MP4</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close export dialog"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/5 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5">
          {job.status === 'rendering' && (
            <div className="space-y-4 py-4">
              <div className="flex items-center gap-3">
                <Loader2 className="h-5 w-5 animate-spin text-amber-400 shrink-0" />
                <div>
                  <p className="text-sm font-medium text-slate-100">{job.stage}</p>
                  <p className="font-mono text-xs text-slate-400 tabular-nums">
                    {job.progressPct}% complete
                  </p>
                </div>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-[#232834]">
                <div
                  style={{ width: `${job.progressPct}%` }}
                  className="h-full bg-amber-500 transition-all duration-300"
                />
              </div>
              <p className="text-xs text-slate-400">
                FFmpeg is cutting unwanted pauses, denoising &amp; mastering audio, baking your
                color grade, and burning in animated subtitles and graphics.
              </p>
            </div>
          )}

          {job.status === 'error' && (
            <div className="space-y-4 py-2">
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-4 text-xs text-red-200">
                {job.error || 'Export failed. Please try again.'}
              </div>
              <button
                type="button"
                onClick={onRetryExport}
                className="w-full rounded-lg bg-amber-500 py-2.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
              >
                Retry Export
              </button>
            </div>
          )}

          {job.status === 'done' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2.5 text-sm font-medium text-emerald-300">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>Your Reel / Short is ready</span>
              </div>

              <div className="overflow-hidden rounded-xl border border-white/10 bg-black">
                {blobUrl ? (
                  <video
                    src={blobUrl}
                    controls
                    playsInline
                    className={`mx-auto ${videoAspectClass} max-h-72 object-contain`}
                  />
                ) : (
                  <div
                    className={`flex ${videoAspectClass} max-h-72 w-full flex-col items-center justify-center gap-2 text-xs text-slate-400`}
                  >
                    <Loader2 className="h-5 w-5 animate-spin text-amber-400" />
                    <span>
                      {isBufferingMp4
                        ? `Preparing MP4 for direct download (${downloadProgressPct}%)...`
                        : 'Loading MP4 preview...'}
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between font-mono text-xs text-slate-400 tabular-nums">
                <span>
                  {job.outputDurationSec ? `${job.outputDurationSec.toFixed(1)}s` : 'Ready'}
                  {Math.abs(playbackSpeed - 1) >= 0.025
                    ? ` · ${playbackSpeed.toFixed(2).replace(/\.?0+$/, '')}x speed`
                    : ''}
                </span>
                <span>{sizeMb ? `${sizeMb} · ${dimsLabel}` : dimsLabel}</span>
              </div>

              {downloadError && (
                <div className="space-y-2 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
                  <p>{downloadError}</p>
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="inline-flex items-center gap-1.5 rounded bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-white/20"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>Retry Preparing MP4</span>
                  </button>
                </div>
              )}

              {blobUrl ? (
                <a
                  href={blobUrl}
                  download={fileName}
                  className="flex w-full items-center justify-center gap-2 rounded-lg bg-amber-500 px-4 py-3 text-sm font-semibold text-slate-950 transition-colors hover:bg-amber-400"
                >
                  <Download className="h-4 w-4" />
                  <span>Download Final MP4</span>
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  className="flex w-full items-center justify-center gap-2 rounded-lg bg-amber-500/40 px-4 py-3 text-sm font-semibold text-slate-950 cursor-not-allowed"
                >
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>
                    {isBufferingMp4
                      ? `Preparing MP4 (${downloadProgressPct}%)...`
                      : 'Preparing MP4...'}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
