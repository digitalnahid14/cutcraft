import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { createServer as createViteServer } from 'vite';
import {
  buildCleanPreviewVideo,
  DEFAULT_AUDIO_MASTERING,
  extractAudioChunksForLongVideo,
  extractClipSlice,
  getAudioCleanSignature,
  prepareWorkspaceMedia,
  probeVideo,
  renderFinalVideo,
} from './server/ffmpegPipeline.ts';
import { ensureHookWhooshWav, ensureMusicLoopWav } from './server/musicSynth.ts';
import {
  analyzeVideoWithJuniorEditor,
  directJuniorEditor,
  findShortHighlightsInChunk,
  rankAndDedupeLongHighlights,
} from './server/geminiEditor.ts';
import { fetchDirectVideoUrlToDisk } from './server/urlVideoFetcher.ts';
import type {
  EditPlan,
  EditorChatMessage,
  ExportJobState,
  LongVideoJob,
  LongVideoSummary,
  LongVideoTargetLength,
  MusicMoodTrack,
  UploadedClipMeta,
  VideoProject,
} from './src/types/editor.ts';

interface PrepareJobState {
  status: 'idle' | 'preparing' | 'ready' | 'error';
  stage: string;
  project?: VideoProject;
  error?: string;
}

interface AnalyzeJobState {
  status: 'idle' | 'analyzing' | 'done' | 'error';
  stage: string;
  editPlan?: EditPlan;
  error?: string;
}

const PORT = Number(process.env.PORT) || 3000;
const WORK_ROOT = path.resolve(os.tmpdir(), 'cutcraft-studio');
const LONG_ROOT = path.resolve(WORK_ROOT, '_long');
fs.mkdirSync(WORK_ROOT, { recursive: true });
fs.mkdirSync(LONG_ROOT, { recursive: true });

const projects = new Map<string, VideoProject>();
const prepareJobs = new Map<string, PrepareJobState>();
const analyzeJobs = new Map<string, AnalyzeJobState>();
const exportJobs = new Map<string, ExportJobState>();
const longJobs = new Map<string, LongVideoJob>();
const cleanPreviewBuilds = new Map<string, Promise<void>>();
const longClipBuilds = new Map<string, Promise<string>>();
const jobEvents = new EventEmitter();
jobEvents.setMaxListeners(100);

function emitJobUpdate(channel: string): void {
  jobEvents.emit(channel);
}

function waitForJobEvent(
  channel: string,
  maxWaitMs: number,
  req: express.Request
): Promise<void> {
  if (maxWaitMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      jobEvents.off(channel, finish);
      req.off('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, maxWaitMs);
    jobEvents.on(channel, finish);
    req.on('close', finish);
  });
}

function setPrepareJob(projectId: string, job: PrepareJobState): void {
  prepareJobs.set(projectId, job);
  emitJobUpdate(`prepare:${projectId}`);
}

function setAnalyzeJob(projectId: string, job: AnalyzeJobState): void {
  analyzeJobs.set(projectId, job);
  emitJobUpdate(`analyze:${projectId}`);
}

function setExportJob(projectId: string, job: ExportJobState): void {
  exportJobs.set(projectId, job);
  emitJobUpdate(`export:${projectId}`);
}

async function ensureCleanPreviewFile(project: VideoProject): Promise<string> {
  const dir = getProjectDir(project.id);
  const masterPath = path.join(dir, 'master_raw.mp4');
  const cleanPath = path.join(dir, 'preview_clean.mp4');
  const sigPath = `${cleanPath}.sig`;
  const audio = project.editPlan?.audioMastering ?? DEFAULT_AUDIO_MASTERING;
  const targetSig = getAudioCleanSignature(audio);

  if (fs.existsSync(cleanPath) && fs.existsSync(sigPath)) {
    const existingSig = fs.readFileSync(sigPath, 'utf8').trim();
    if (existingSig === targetSig) {
      return cleanPath;
    }
  }

  const key = `${project.id}:${targetSig}`;
  let inflight = cleanPreviewBuilds.get(key);
  if (!inflight) {
    inflight = buildCleanPreviewVideo(masterPath, cleanPath, audio)
      .then(() => undefined)
      .finally(() => {
        cleanPreviewBuilds.delete(key);
      });
    cleanPreviewBuilds.set(key, inflight);
  }
  await inflight;
  return cleanPath;
}

const MAX_STREAM_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB keeps responses well under Cloud Run's 32 MB cap while halving requests

function streamMp4WithRange(
  filePath: string,
  req: express.Request,
  res: express.Response,
  cacheControl = 'no-store'
): void {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  const pipeRange = (start: number, end: number, statusCode: 200 | 206) => {
    const chunkSize = end - start + 1;
    const headers: Record<string, string | number> = {
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': 'video/mp4',
      'Cache-Control': cacheControl,
    };
    if (statusCode === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`;
    }
    res.writeHead(statusCode, headers);
    const stream = fs.createReadStream(filePath, { start, end });
    res.on('close', () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(500).end();
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  };

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    let start: number;
    let end: number;
    if (match[1] === '' && match[2] !== '') {
      // Suffix byte-range request (e.g. bytes=-500)
      const suffix = parseInt(match[2], 10);
      if (isNaN(suffix) || suffix <= 0) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      start = Math.max(0, fileSize - Math.min(suffix, MAX_STREAM_CHUNK_BYTES));
      end = fileSize - 1;
    } else {
      start = match[1] ? parseInt(match[1], 10) : 0;
      const requestedEnd = match[2] ? parseInt(match[2], 10) : fileSize - 1;
      end = Math.min(fileSize - 1, requestedEnd, start + MAX_STREAM_CHUNK_BYTES - 1);
    }

    if (isNaN(start) || isNaN(end) || start < 0 || start >= fileSize || end < start) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    pipeRange(start, end, 206);
  } else if (fileSize > MAX_STREAM_CHUNK_BYTES) {
    // Cap non-Range requests on large 1080p files so Cloud Run never truncates at 32 MB
    pipeRange(0, MAX_STREAM_CHUNK_BYTES - 1, 206);
  } else {
    pipeRange(0, fileSize - 1, 200);
  }
}

function isValidProjectId(id: string): boolean {
  return /^[a-zA-Z0-9-]{8,64}$/.test(id);
}

function getProjectDir(id: string): string {
  if (!isValidProjectId(id)) {
    throw new Error('Invalid project identifier.');
  }
  const resolved = path.resolve(WORK_ROOT, id);
  if (!resolved.startsWith(WORK_ROOT + path.sep)) {
    throw new Error('Invalid workspace path.');
  }
  return resolved;
}

function loadProject(id: string): VideoProject | null {
  const cached = projects.get(id);
  if (cached) return cached;
  try {
    const dir = getProjectDir(id);
    const metaPath = path.join(dir, 'project.json');
    if (fs.existsSync(metaPath)) {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VideoProject;
      projects.set(id, parsed);
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function saveProject(project: VideoProject): void {
  const dir = getProjectDir(project.id);
  fs.mkdirSync(dir, { recursive: true });
  projects.set(project.id, project);
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2), 'utf8');
}

const MAX_LONG_VIDEO_BYTES = 500 * 1024 * 1024; // 500 MB safe cap for temp container disk
const MAX_LONG_VIDEO_SEC = 45 * 60 + 30; // ~45 minutes

function getLongDir(id: string): string {
  if (!isValidProjectId(id)) {
    throw new Error('Invalid long-video identifier.');
  }
  const resolved = path.resolve(LONG_ROOT, id);
  if (!resolved.startsWith(LONG_ROOT + path.sep)) {
    throw new Error('Invalid long-video path.');
  }
  return resolved;
}

function loadLongJob(id: string): LongVideoJob | null {
  const cached = longJobs.get(id);
  if (cached) return cached;
  try {
    const metaPath = path.join(getLongDir(id), 'job.json');
    if (fs.existsSync(metaPath)) {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as LongVideoJob;
      longJobs.set(id, parsed);
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function saveLongJob(job: LongVideoJob): void {
  const dir = getLongDir(job.id);
  fs.mkdirSync(dir, { recursive: true });
  longJobs.set(job.id, job);
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(job, null, 2), 'utf8');
  emitJobUpdate(`long:${job.id}`);
}

async function ensureLongClipFile(job: LongVideoJob, clipId: string): Promise<{
  clipPath: string;
  clip: LongVideoJob['clips'][number];
}> {
  const clip = job.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new Error('Clip not found.');
  }
  const dir = getLongDir(job.id);
  const sourcePath = path.join(dir, 'source.mp4');
  if (!fs.existsSync(sourcePath)) {
    throw new Error('Original long video is no longer available on disk.');
  }
  const clipsDir = path.join(dir, 'clips');
  fs.mkdirSync(clipsDir, { recursive: true });
  const sig = `${clip.startSec.toFixed(2)}_${clip.endSec.toFixed(2)}`;
  const clipPath = path.join(clipsDir, `${clip.id}_${sig}.mp4`);
  if (fs.existsSync(clipPath)) {
    return { clipPath, clip };
  }

  const key = `${job.id}:${clip.id}:${sig}`;
  let inflight = longClipBuilds.get(key);
  if (!inflight) {
    inflight = extractClipSlice(sourcePath, clipPath, clip.startSec, clip.endSec)
      .then(() => clipPath)
      .finally(() => {
        longClipBuilds.delete(key);
      });
    longClipBuilds.set(key, inflight);
  }
  await inflight;
  return { clipPath, clip };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // 1. Initialize workspace for chunked upload
  app.post('/api/projects/init', (req, res) => {
    const projectId = crypto.randomUUID();
    const projectDir = getProjectDir(projectId);
    fs.mkdirSync(path.join(projectDir, 'raw'), { recursive: true });

    const niche =
      typeof req.body?.niche === 'string' && req.body.niche.trim()
        ? req.body.niche.trim().slice(0, 140)
        : 'Email Marketing Freelancer Personal Brand';
    const platform =
      req.body?.platform === 'YouTube Shorts' ? 'YouTube Shorts' : 'Instagram Reels';
    const scriptNotes =
      typeof req.body?.scriptNotes === 'string'
        ? req.body.scriptNotes.trim().slice(0, 4000)
        : '';
    const framingMode = req.body?.framingMode === 'pad' ? 'pad' : 'crop';

    fs.writeFileSync(
      path.join(projectDir, 'init_meta.json'),
      JSON.stringify({ niche, platform, scriptNotes, framingMode }),
      'utf8'
    );

    res.json({ projectId });
  });

  // 2. Receive 4MB raw binary chunks (avoids Cloud Run 32MB request limit)
  app.post(
    '/api/projects/:id/upload-chunk',
    express.raw({ type: 'application/octet-stream', limit: '16mb' }),
    (req, res) => {
      try {
        const projectDir = getProjectDir(req.params.id);
        const rawDir = path.join(projectDir, 'raw');
        if (!fs.existsSync(rawDir)) {
          res.status(404).json({ error: 'Upload session not found.' });
          return;
        }

        const partIndex = Number(req.query.partIndex);
        const chunkIndex = Number(req.query.chunkIndex);
        const rawName = String(req.query.fileName || `part_${partIndex + 1}.mp4`);

        if (
          !Number.isInteger(partIndex) ||
          partIndex < 0 ||
          partIndex > 5 ||
          !Number.isInteger(chunkIndex) ||
          chunkIndex < 0
        ) {
          res.status(400).json({ error: 'Invalid chunk parameters.' });
          return;
        }

        const ext = path.extname(rawName).toLowerCase();
        const safeExt = ['.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi'].includes(ext)
          ? ext
          : '.mp4';
        const partPath = path.join(rawDir, `part_${partIndex}${safeExt}`);
        if (!partPath.startsWith(rawDir + path.sep)) {
          res.status(400).json({ error: 'Invalid part path.' });
          return;
        }

        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (chunkIndex === 0) {
          fs.writeFileSync(partPath, buf);
        } else {
          fs.appendFileSync(partPath, buf);
        }

        res.json({ ok: true, bytes: buf.length });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Chunk upload failed.',
        });
      }
    }
  );

  // 2B. Fetch a direct video file URL (.mp4 / .mov / .webm) safely into raw/part_0
  app.post('/api/projects/:id/fetch-url', async (req, res) => {
    try {
      const projectDir = getProjectDir(req.params.id);
      const rawDir = path.join(projectDir, 'raw');
      if (!fs.existsSync(rawDir)) {
        res.status(404).json({ error: 'Upload session not found.' });
        return;
      }

      const videoUrl = typeof req.body?.videoUrl === 'string' ? req.body.videoUrl.trim() : '';
      if (!videoUrl) {
        res.status(400).json({ error: 'Please paste a direct video URL.' });
        return;
      }

      const fetched = await fetchDirectVideoUrlToDisk(videoUrl, rawDir);
      res.json({
        ok: true,
        originalName: fetched.originalName,
        sizeBytes: fetched.sizeBytes,
        durationSec: fetched.durationSec,
        width: fetched.width,
        height: fetched.height,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to fetch video URL.',
      });
    }
  });

  // 3. Kick off async FFmpeg normalization & proxy extraction
  app.post('/api/projects/:id/prepare', (req, res) => {
    try {
      const projectId = req.params.id;
      const projectDir = getProjectDir(projectId);
      const rawDir = path.join(projectDir, 'raw');
      const initMetaPath = path.join(projectDir, 'init_meta.json');

      if (!fs.existsSync(rawDir) || !fs.existsSync(initMetaPath)) {
        res.status(404).json({ error: 'Uploaded files not found for this project.' });
        return;
      }

      const partNames = Array.isArray(req.body?.partNames)
        ? (req.body.partNames as string[])
        : [];
      const partSizes = Array.isArray(req.body?.partSizes)
        ? (req.body.partSizes as number[])
        : [];

      const rawFiles = fs
        .readdirSync(rawDir)
        .filter((f) => f.startsWith('part_'))
        .sort((a, b) => {
          const ai = Number(a.match(/^part_(\d+)/)?.[1] ?? 0);
          const bi = Number(b.match(/^part_(\d+)/)?.[1] ?? 0);
          return ai - bi;
        })
        .map((f) => path.join(rawDir, f));

      if (rawFiles.length === 0) {
        res.status(400).json({ error: 'No video parts were uploaded.' });
        return;
      }

      const initMeta = JSON.parse(fs.readFileSync(initMetaPath, 'utf8')) as {
        niche: string;
        platform: 'Instagram Reels' | 'YouTube Shorts';
        scriptNotes: string;
        framingMode: 'crop' | 'pad';
      };

      const autoAnalyze = Boolean(req.body?.autoAnalyze);
      const preferredStyle =
        typeof req.body?.preferredStyle === 'string' && req.body.preferredStyle.trim()
          ? req.body.preferredStyle.trim()
          : 'Semantic Director';

      const job: PrepareJobState = {
        status: 'preparing',
        stage: 'Normalizing 1080p timeline & extracting audio...',
      };
      setPrepareJob(projectId, job);
      res.json({ prepareJob: job });

      const masterPath = path.join(projectDir, 'master_raw.mp4');
      const proxyVideoPath = path.join(projectDir, 'visual_proxy.mp4');
      const proxyAudioPath = path.join(projectDir, 'audio_proxy.mp3');

      void (async () => {
        try {
          const initialProbes = await Promise.all(rawFiles.map((p) => probeVideo(p)));
          const prepared = await prepareWorkspaceMedia(
            rawFiles,
            initMeta.framingMode,
            masterPath,
            proxyVideoPath,
            proxyAudioPath
          );

          let offset = 0;
          const clips: UploadedClipMeta[] = rawFiles.map((p, idx) => {
            const dur = prepared.clipDurations[idx] ?? initialProbes[idx].durationSec;
            const meta: UploadedClipMeta = {
              id: `clip_${idx + 1}`,
              originalName: partNames[idx] || path.basename(p),
              durationSec: dur,
              width: initialProbes[idx].width,
              height: initialProbes[idx].height,
              sizeBytes: partSizes[idx] || fs.statSync(p).size,
              startOffsetSec: offset,
            };
            offset += dur;
            return meta;
          });

          const project: VideoProject = {
            id: projectId,
            createdAt: new Date().toISOString(),
            niche: initMeta.niche,
            platform: initMeta.platform,
            scriptNotes: initMeta.scriptNotes,
            totalDurationSec: prepared.totalDurationSec,
            width: prepared.width,
            height: prepared.height,
            clips,
            editPlan: null,
          };

          saveProject(project);
          void ensureCleanPreviewFile(project).catch(() => undefined);
          setExportJob(projectId, {
            status: 'idle',
            progressPct: 0,
            stage: 'Ready to export',
          });
          setPrepareJob(projectId, {
            status: 'ready',
            stage: autoAnalyze ? 'Footage ready — starting AI edit...' : 'Footage ready',
            project,
          });

          if (autoAnalyze && fs.existsSync(proxyVideoPath) && fs.existsSync(proxyAudioPath)) {
            setAnalyzeJob(projectId, {
              status: 'analyzing',
              stage: 'AI Junior Editor is watching & planning cuts, color, audio & captions...',
            });
            try {
              const editPlan = await analyzeVideoWithJuniorEditor({
                proxyVideoPath,
                proxyAudioPath,
                totalDurationSec: project.totalDurationSec,
                niche: project.niche,
                platform: project.platform,
                scriptNotes: project.scriptNotes,
                preferredStyle,
                onStage: (stage) => {
                  setAnalyzeJob(projectId, { status: 'analyzing', stage });
                },
              });
              project.editPlan = editPlan;
              saveProject(project);
              setAnalyzeJob(projectId, {
                status: 'done',
                stage: 'Edit plan ready',
                editPlan,
              });
            } catch (err) {
              setAnalyzeJob(projectId, {
                status: 'error',
                stage: 'Analysis failed',
                error: err instanceof Error ? err.message : 'AI analysis failed.',
              });
            }
          }
        } catch (err) {
          setPrepareJob(projectId, {
            status: 'error',
            stage: 'Media prep failed',
            error: err instanceof Error ? err.message : 'Failed to prepare video.',
          });
        } finally {
          for (const p of rawFiles) {
            if (fs.existsSync(p)) fs.unlinkSync(p);
          }
        }
      })();
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to start preparation.',
      });
    }
  });

  app.get('/api/projects/:id/prepare-status', async (req, res) => {
    const id = req.params.id;
    if (!isValidProjectId(id)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }
    const waitMs = Math.max(0, Math.min(15000, Number(req.query.waitMs) || 0));
    const current = prepareJobs.get(id);
    if (current?.status === 'preparing' && waitMs > 0) {
      await waitForJobEvent(`prepare:${id}`, waitMs, req);
    }
    const prepareJob = prepareJobs.get(id) ?? {
      status: 'idle',
      stage: 'Waiting',
    };
    const analyzeJob = analyzeJobs.get(id) ?? {
      status: 'idle',
      stage: 'Waiting',
    };
    res.json({ prepareJob, analyzeJob });
  });

  // List recent uploaded/edited projects so users can resume in 1 click without re-uploading
  app.get('/api/projects', (_req, res) => {
    try {
      const entries = fs
        .readdirSync(WORK_ROOT, { withFileTypes: true })
        .filter((d) => d.isDirectory() && isValidProjectId(d.name));

      const found: Array<{
        id: string;
        createdAt: string;
        title: string;
        platform: string;
        totalDurationSec: number;
        hasEditPlan: boolean;
        sizeBytes: number;
      }> = [];

      for (const d of entries) {
        const metaPath = path.join(WORK_ROOT, d.name, 'project.json');
        const masterPath = path.join(WORK_ROOT, d.name, 'master_raw.mp4');
        if (!fs.existsSync(metaPath) || !fs.existsSync(masterPath)) continue;
        try {
          const p = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VideoProject;
          found.push({
            id: p.id,
            createdAt: p.createdAt,
            title: p.clips?.[0]?.originalName || 'Uploaded video',
            platform: p.platform,
            totalDurationSec: p.totalDurationSec,
            hasEditPlan: Boolean(p.editPlan),
            sizeBytes: p.clips?.[0]?.sizeBytes || 0,
          });
        } catch {
          // ignore corrupted metadata
        }
      }

      found.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

      // Keep newest copy per (title + duration + hasEditPlan) so duplicate uploads stay clean
      const seen = new Set<string>();
      const deduped = found.filter((item) => {
        const key = `${item.title}|${Math.round(item.totalDurationSec)}|${item.hasEditPlan ? 1 : 0}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      res.json({ projects: deduped.slice(0, 4) });
    } catch {
      res.json({ projects: [] });
    }
  });

  // Delete an uploaded/edited project (and matching duplicate temp copies when requested)
  app.delete('/api/projects/:id', (req, res) => {
    const targetId = req.params.id;
    if (!isValidProjectId(targetId)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }

    const removeDuplicates = req.query.removeDuplicates === '1';
    const idsToDelete = new Set<string>([targetId]);

    try {
      const targetMetaPath = path.join(getProjectDir(targetId), 'project.json');
      if (removeDuplicates && fs.existsSync(targetMetaPath)) {
        const targetMeta = JSON.parse(fs.readFileSync(targetMetaPath, 'utf8')) as VideoProject;
        const targetKey = `${targetMeta.clips?.[0]?.originalName || 'Uploaded video'}|${Math.round(
          targetMeta.totalDurationSec
        )}|${targetMeta.editPlan ? 1 : 0}`;

        const entries = fs
          .readdirSync(WORK_ROOT, { withFileTypes: true })
          .filter((d) => d.isDirectory() && isValidProjectId(d.name));

        for (const d of entries) {
          if (d.name === targetId) continue;
          const metaPath = path.join(WORK_ROOT, d.name, 'project.json');
          if (!fs.existsSync(metaPath)) continue;
          try {
            const p = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VideoProject;
            const key = `${p.clips?.[0]?.originalName || 'Uploaded video'}|${Math.round(
              p.totalDurationSec
            )}|${p.editPlan ? 1 : 0}`;
            if (key === targetKey) {
              idsToDelete.add(d.name);
            }
          } catch {
            // ignore corrupted metadata
          }
        }
      }

      const deletedIds: string[] = [];
      for (const id of idsToDelete) {
        const dir = getProjectDir(id);
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
          deletedIds.push(id);
        }
        projects.delete(id);
        prepareJobs.delete(id);
        analyzeJobs.delete(id);
        exportJobs.delete(id);
        for (const key of cleanPreviewBuilds.keys()) {
          if (key.startsWith(`${id}:`)) {
            cleanPreviewBuilds.delete(key);
          }
        }
      }

      if (deletedIds.length === 0) {
        res.status(404).json({ error: 'Project not found.' });
        return;
      }

      res.json({ ok: true, deletedIds });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to remove project.',
      });
    }
  });

  app.get('/api/projects/:id', (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const exportJob = exportJobs.get(project.id) ?? {
      status: 'idle',
      progressPct: 0,
      stage: 'Ready',
    };
    res.json({ project, exportJob });
  });

  // Stream normalized raw master video with Range support for instant browser scrubbing
  app.get('/api/projects/:id/preview.mp4', (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const masterPath = path.join(getProjectDir(project.id), 'master_raw.mp4');
    if (!fs.existsSync(masterPath)) {
      res.status(404).json({ error: 'Preview media missing.' });
      return;
    }
    streamMp4WithRange(masterPath, req, res, 'private, max-age=300');
  });

  // Stream echo-removed, voice-cleaned preview MP4 (stream-copied video + FFmpeg audio chain)
  app.get('/api/projects/:id/preview-clean.mp4', async (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const masterPath = path.join(getProjectDir(project.id), 'master_raw.mp4');
    if (!fs.existsSync(masterPath)) {
      res.status(404).json({ error: 'Preview media missing.' });
      return;
    }
    try {
      const cleanPath = await ensureCleanPreviewFile(project);
      streamMp4WithRange(cleanPath, req, res, 'no-store');
    } catch {
      // Fallback to raw master stream if clean preview build fails unexpectedly
      streamMp4WithRange(masterPath, req, res, 'no-store');
    }
  });

  // Synthesized studio background music loops for live preview
  app.get('/api/audio/music/:track.wav', (req, res) => {
    const allowed: Array<Exclude<MusicMoodTrack, 'none'>> = [
      'lofi_creator',
      'modern_tech',
      'upbeat_pulse',
      'minimal_pad',
    ];
    const track = req.params.track as Exclude<MusicMoodTrack, 'none'>;
    if (!allowed.includes(track)) {
      res.status(404).json({ error: 'Music track not found.' });
      return;
    }
    const audioDir = path.join(WORK_ROOT, '_audio');
    const wavPath = ensureMusicLoopWav(track, path.join(audioDir, `music_${track}.wav`));
    res.setHeader('Content-Type', 'audio/wav');
    res.sendFile(wavPath);
  });

  app.get('/api/audio/sfx/whoosh.wav', (_req, res) => {
    const audioDir = path.join(WORK_ROOT, '_audio');
    const wavPath = ensureHookWhooshWav(path.join(audioDir, 'hook_whoosh.wav'));
    res.setHeader('Content-Type', 'audio/wav');
    res.sendFile(wavPath);
  });

  // 4. Async AI Junior Editor analysis (avoids proxy timeouts on 3-minute videos)
  app.post('/api/projects/:id/analyze', (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    const dir = getProjectDir(project.id);
    const proxyVideoPath = path.join(dir, 'visual_proxy.mp4');
    const proxyAudioPath = path.join(dir, 'audio_proxy.mp3');

    if (!fs.existsSync(proxyVideoPath) || !fs.existsSync(proxyAudioPath)) {
      res.status(400).json({ error: 'Analysis proxies are unavailable for this project.' });
      return;
    }

    const existing = analyzeJobs.get(project.id);
    if (existing?.status === 'analyzing') {
      res.json({ analyzeJob: existing });
      return;
    }

    const preferredStyle =
      typeof req.body?.preferredStyle === 'string' && req.body.preferredStyle.trim()
        ? req.body.preferredStyle.trim()
        : 'Punchy creator style with clean warm color grade, bold animated captions, and crisp callout cards';

    const startJob: AnalyzeJobState = {
      status: 'analyzing',
      stage: 'AI Junior Editor is watching & planning cuts, color, audio & captions...',
    };
    analyzeJobs.set(project.id, startJob);
    res.json({ analyzeJob: startJob });

    void (async () => {
      try {
        const editPlan = await analyzeVideoWithJuniorEditor({
          proxyVideoPath,
          proxyAudioPath,
          totalDurationSec: project.totalDurationSec,
          niche: project.niche,
          platform: project.platform,
          scriptNotes: project.scriptNotes,
          preferredStyle,
          onStage: (stage) => {
            analyzeJobs.set(project.id, {
              status: 'analyzing',
              stage,
            });
          },
        });

        project.editPlan = editPlan;
        saveProject(project);
        analyzeJobs.set(project.id, {
          status: 'done',
          stage: 'Edit plan ready',
          editPlan,
        });
        emitJobUpdate(`analyze:${project.id}`);
      } catch (err) {
        setAnalyzeJob(project.id, {
          status: 'error',
          stage: 'Analysis failed',
          error: err instanceof Error ? err.message : 'AI analysis failed.',
        });
      }
    })();
  });

  app.get('/api/projects/:id/analyze-status', async (req, res) => {
    const id = req.params.id;
    if (!isValidProjectId(id)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }
    const waitMs = Math.max(0, Math.min(15000, Number(req.query.waitMs) || 0));
    const current = analyzeJobs.get(id);
    if (current?.status === 'analyzing' && waitMs > 0) {
      await waitForJobEvent(`analyze:${id}`, waitMs, req);
    }
    const analyzeJob = analyzeJobs.get(id) ?? {
      status: 'idle',
      stage: 'Waiting',
    };
    res.json({ analyzeJob });
  });

  // Save manual timeline / color / audio / caption / graphic edits
  app.patch('/api/projects/:id/plan', (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    const editPlan = req.body?.editPlan as EditPlan | undefined;
    if (!editPlan || typeof editPlan !== 'object') {
      res.status(400).json({ error: 'Missing editPlan payload.' });
      return;
    }

    project.editPlan = editPlan;
    saveProject(project);
    void ensureCleanPreviewFile(project).catch(() => undefined);
    res.json({ editPlan: project.editPlan });
  });

  // Natural-language instruction to the AI Junior Editor
  app.post('/api/projects/:id/direct', async (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (!project.editPlan) {
      res.status(400).json({ error: 'Run AI analysis before sending revision instructions.' });
      return;
    }

    const instruction =
      typeof req.body?.instruction === 'string' ? req.body.instruction.trim() : '';
    if (!instruction) {
      res.status(400).json({ error: 'Please enter an editing instruction.' });
      return;
    }

    const chatHistory = Array.isArray(req.body?.chatHistory)
      ? (req.body.chatHistory as EditorChatMessage[])
      : [];
    const currentTimeSec =
      typeof req.body?.currentTimeSec === 'number' && Number.isFinite(req.body.currentTimeSec)
        ? req.body.currentTimeSec
        : undefined;

    try {
      const result = await directJuniorEditor({
        currentPlan: project.editPlan,
        instruction,
        niche: project.niche,
        platform: project.platform,
        totalDurationSec: project.totalDurationSec,
        currentTimeSec,
        chatHistory,
      });

      project.editPlan = result.updatedPlan;
      saveProject(project);
      void ensureCleanPreviewFile(project).catch(() => undefined);
      res.json({
        editorReply: result.editorReply,
        appliedChanges: result.appliedChanges,
        editPlan: project.editPlan,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not apply revision.';
      res.status(500).json({ error: message });
    }
  });

  // Start final FFmpeg 9:16 MP4 export
  app.post('/api/projects/:id/export', (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    if (!project.editPlan) {
      res.status(400).json({ error: 'Analyze or configure an edit plan before exporting.' });
      return;
    }

    const currentJob = exportJobs.get(project.id);
    if (currentJob?.status === 'rendering') {
      res.json({ exportJob: currentJob });
      return;
    }

    const dir = getProjectDir(project.id);
    const masterPath = path.join(dir, 'master_raw.mp4');
    const outputPath = path.join(dir, 'final_export.mp4');
    const assPath = path.join(dir, 'overlays.ass');

    const initialJob: ExportJobState = {
      status: 'rendering',
      progressPct: 5,
      stage: 'Preparing FFmpeg render pipeline',
    };
    exportJobs.set(project.id, initialJob);
    res.json({ exportJob: initialJob });

    void renderFinalVideo(
      masterPath,
      outputPath,
      assPath,
      project.editPlan,
      project.totalDurationSec,
      (pct, stage) => {
        exportJobs.set(project.id, {
          status: 'rendering',
          progressPct: pct,
          stage,
        });
      }
    )
      .then((result) => {
        exportJobs.set(project.id, {
          status: 'done',
          progressPct: 100,
          stage: 'Ready to download',
          downloadUrl: `/api/projects/${project.id}/download`,
          outputDurationSec: result.outputDurationSec,
          outputSizeBytes: result.outputSizeBytes,
        });
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : 'Export render failed.';
        setExportJob(project.id, {
          status: 'error',
          progressPct: 0,
          stage: 'Render failed',
          error: msg,
        });
      });
  });

  app.get('/api/projects/:id/export-status', async (req, res) => {
    const id = req.params.id;
    if (!isValidProjectId(id)) {
      res.status(400).json({ error: 'Invalid project ID.' });
      return;
    }
    const waitMs = Math.max(0, Math.min(15000, Number(req.query.waitMs) || 0));
    const current = exportJobs.get(id);
    if (current?.status === 'rendering' && waitMs > 0) {
      await waitForJobEvent(`export:${id}`, waitMs, req);
    }
    const job = exportJobs.get(id) ?? {
      status: 'idle',
      progressPct: 0,
      stage: 'Ready',
    };
    res.json({ exportJob: job });
  });

  app.get('/api/projects/:id/download', (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const outputPath = path.join(getProjectDir(project.id), 'final_export.mp4');
    if (!fs.existsSync(outputPath)) {
      res.status(404).json({ error: 'Export file has not been rendered yet.' });
      return;
    }

    const stat = fs.statSync(outputPath);
    const fileSize = stat.size;
    const range = req.headers.range;
    const ratioTag = (project.editPlan?.aspectRatio ?? '9:16').replace(':', 'x');
    const fileName = `cutcraft-${ratioTag}-${project.platform.toLowerCase().replace(/\s+/g, '-')}.mp4`;

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : Math.min(fileSize - 1, start + 4 * 1024 * 1024 - 1);
      if (isNaN(start) || start >= fileSize || end >= fileSize || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'video/mp4',
      });
      fs.createReadStream(outputPath, { start, end }).pipe(res);
      return;
    }

    if (req.query.inline === '1') {
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      res.sendFile(outputPath);
      return;
    }
    res.download(outputPath, fileName);
  });

  // Chunked binary download endpoint (avoids Cloud Run 32MB limit and top-level cookie/HTML redirects)
  app.get('/api/projects/:id/download-chunk', (req, res) => {
    const project = loadProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const outputPath = path.join(getProjectDir(project.id), 'final_export.mp4');
    if (!fs.existsSync(outputPath)) {
      res.status(404).json({ error: 'Export file has not been rendered yet.' });
      return;
    }

    const stat = fs.statSync(outputPath);
    const fileSize = stat.size;
    const start = Number(req.query.start ?? 0);
    const requestedEnd = Number(req.query.end ?? Math.min(fileSize - 1, start + 4 * 1024 * 1024 - 1));
    const end = Math.min(fileSize - 1, requestedEnd);

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start >= fileSize ||
      end < start ||
      end - start + 1 > 10 * 1024 * 1024
    ) {
      res.status(400).json({ error: 'Invalid byte range requested.' });
      return;
    }

    const chunkSize = end - start + 1;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': chunkSize,
      'X-Total-Bytes': String(fileSize),
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(outputPath, { start, end }).pipe(res);
  });

  // ========================================================================
  // Long Video -> Multiple Short Clips (Audio-chunked for fast, smooth runs)
  // ========================================================================

  app.post('/api/long-videos/init', (req, res) => {
    const id = crypto.randomUUID();
    const dir = getLongDir(id);
    fs.mkdirSync(dir, { recursive: true });

    const niche =
      typeof req.body?.niche === 'string' && req.body.niche.trim()
        ? req.body.niche.trim().slice(0, 140)
        : 'Creator Personal Brand';
    const platform =
      req.body?.platform === 'YouTube Shorts' ? 'YouTube Shorts' : 'Instagram Reels';
    const framingMode = req.body?.framingMode === 'pad' ? 'pad' : 'crop';
    const preferredStyle =
      typeof req.body?.preferredStyle === 'string' && req.body.preferredStyle.trim()
        ? req.body.preferredStyle.trim().slice(0, 600)
        : 'Semantic Director';
    const rawCount = Number(req.body?.targetClipCount);
    const targetClipCount: 3 | 5 | 8 = rawCount === 3 ? 3 : rawCount === 8 ? 8 : 5;
    const rawLen = req.body?.targetLength;
    const targetLength: LongVideoTargetLength =
      rawLen === '30-45s' || rawLen === '60-90s' ? rawLen : '45-60s';
    const originalName =
      typeof req.body?.originalName === 'string' && req.body.originalName.trim()
        ? path.basename(req.body.originalName.trim()).slice(0, 140)
        : 'long-video.mp4';
    const sizeBytes = Math.max(0, Math.min(MAX_LONG_VIDEO_BYTES + 1, Number(req.body?.sizeBytes) || 0));

    if (sizeBytes > MAX_LONG_VIDEO_BYTES) {
      fs.rmSync(dir, { recursive: true, force: true });
      res.status(400).json({
        error: 'Video exceeds the 500 MB limit for smooth cloud processing. Try a compressed 720p/1080p MP4.',
      });
      return;
    }

    const job: LongVideoJob = {
      id,
      createdAt: new Date().toISOString(),
      originalName,
      sizeBytes,
      totalDurationSec: 0,
      width: 0,
      height: 0,
      niche,
      platform,
      framingMode,
      preferredStyle,
      targetClipCount,
      targetLength,
      status: 'uploaded',
      stage: 'Ready to upload',
      progressPct: 0,
      clips: [],
    };
    saveLongJob(job);
    res.json({ longVideoId: id, job });
  });

  app.post(
    '/api/long-videos/:id/upload-chunk',
    express.raw({ type: 'application/octet-stream', limit: '16mb' }),
    (req, res) => {
      try {
        const id = req.params.id;
        const job = loadLongJob(id);
        if (!job) {
          res.status(404).json({ error: 'Long video workspace not found.' });
          return;
        }
        const chunkIndex = Number(req.query.chunkIndex ?? 0);
        const body = req.body as Buffer;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          res.status(400).json({ error: 'Empty video chunk received.' });
          return;
        }

        const dir = getLongDir(id);
        const sourcePath = path.join(dir, 'source.mp4');
        const currentBytes = fs.existsSync(sourcePath) ? fs.statSync(sourcePath).size : 0;
        if (currentBytes + body.length > MAX_LONG_VIDEO_BYTES) {
          res.status(400).json({
            error: 'Video exceeds the 500 MB limit for smooth cloud processing.',
          });
          return;
        }

        if (chunkIndex === 0 && fs.existsSync(sourcePath)) {
          fs.unlinkSync(sourcePath);
        }
        fs.appendFileSync(sourcePath, body);
        job.sizeBytes = fs.statSync(sourcePath).size;
        saveLongJob(job);
        res.json({ ok: true, receivedBytes: body.length, totalBytes: job.sizeBytes });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Chunk upload failed.',
        });
      }
    }
  );

  app.get('/api/long-videos', (_req, res) => {
    try {
      const entries = fs
        .readdirSync(LONG_ROOT, { withFileTypes: true })
        .filter((d) => d.isDirectory() && isValidProjectId(d.name));

      const summaries: LongVideoSummary[] = [];
      for (const d of entries) {
        const metaPath = path.join(LONG_ROOT, d.name, 'job.json');
        const sourcePath = path.join(LONG_ROOT, d.name, 'source.mp4');
        if (!fs.existsSync(metaPath) || !fs.existsSync(sourcePath)) continue;
        try {
          const j = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as LongVideoJob;
          summaries.push({
            id: j.id,
            createdAt: j.createdAt,
            originalName: j.originalName,
            sizeBytes: j.sizeBytes,
            totalDurationSec: j.totalDurationSec,
            platform: j.platform,
            status: j.status,
            clipCount: j.clips?.length ?? 0,
          });
        } catch {
          // ignore corrupted metadata
        }
      }
      summaries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      res.json({ longVideos: summaries.slice(0, 4) });
    } catch {
      res.json({ longVideos: [] });
    }
  });

  app.get('/api/long-videos/:id', (req, res) => {
    const job = loadLongJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Long video not found.' });
      return;
    }
    res.json({ job });
  });

  app.post('/api/long-videos/:id/analyze', async (req, res) => {
    const id = req.params.id;
    const job = loadLongJob(id);
    if (!job) {
      res.status(404).json({ error: 'Long video not found.' });
      return;
    }
    if (job.status === 'analyzing') {
      res.json({ job });
      return;
    }

    const dir = getLongDir(id);
    const sourcePath = path.join(dir, 'source.mp4');
    if (!fs.existsSync(sourcePath)) {
      res.status(400).json({ error: 'Upload the long video file before analyzing.' });
      return;
    }

    // Optional overrides if re-running analysis
    if (req.body?.targetClipCount === 3 || req.body?.targetClipCount === 5 || req.body?.targetClipCount === 8) {
      job.targetClipCount = req.body.targetClipCount;
    }
    if (
      req.body?.targetLength === '30-45s' ||
      req.body?.targetLength === '45-60s' ||
      req.body?.targetLength === '60-90s'
    ) {
      job.targetLength = req.body.targetLength;
    }
    if (req.body?.platform === 'Instagram Reels' || req.body?.platform === 'YouTube Shorts') {
      job.platform = req.body.platform;
    }
    if (typeof req.body?.niche === 'string' && req.body.niche.trim()) {
      job.niche = req.body.niche.trim().slice(0, 140);
    }

    job.status = 'analyzing';
    job.progressPct = 5;
    job.error = undefined;
    job.stage = 'Inspecting video duration & audio track...';
    saveLongJob(job);
    res.json({ job });

    const chunkDir = path.join(dir, 'audio_chunks');
    void (async () => {
      try {
        const probe = await probeVideo(sourcePath);
        if (!probe.hasAudio) {
          throw new Error('This video has no audio track to detect speech highlights.');
        }
        if (probe.durationSec > MAX_LONG_VIDEO_SEC) {
          throw new Error('Video is longer than 45 minutes. Trim or split it under 45 minutes for smooth processing.');
        }

        job.totalDurationSec = probe.durationSec;
        job.width = probe.width;
        job.height = probe.height;
        job.progressPct = 14;
        job.stage = 'Extracting lightweight 5-minute audio chunks (no full re-encode)...';
        saveLongJob(job);

        const chunks = await extractAudioChunksForLongVideo(sourcePath, chunkDir, probe.durationSec, 300);
        if (chunks.length === 0) {
          throw new Error('Could not extract audio segments from this video.');
        }

        const perChunkPicks = Math.max(2, Math.min(4, Math.ceil((job.targetClipCount + 2) / chunks.length)));
        const allCandidates: LongVideoJob['clips'] = [];

        for (let i = 0; i < chunks.length; i++) {
          const ch = chunks[i];
          const startLabel = `${Math.floor(ch.startOffsetSec / 60)}:${String(Math.floor(ch.startOffsetSec % 60)).padStart(2, '0')}`;
          const endSec = ch.startOffsetSec + ch.durationSec;
          const endLabel = `${Math.floor(endSec / 60)}:${String(Math.floor(endSec % 60)).padStart(2, '0')}`;
          job.progressPct = Math.min(90, Math.round(18 + (i / chunks.length) * 70));
          job.stage = `Scanning part ${i + 1} of ${chunks.length} (${startLabel} – ${endLabel}) for standalone clips...`;
          saveLongJob(job);

          const found = await findShortHighlightsInChunk({
            chunkFilePath: ch.filePath,
            chunkIndex: ch.index,
            startOffsetSec: ch.startOffsetSec,
            chunkDurationSec: ch.durationSec,
            niche: job.niche,
            platform: job.platform,
            targetLength: job.targetLength,
            maxPicksInChunk: perChunkPicks,
          });
          allCandidates.push(...found);

          // Tiny breather between chunk calls keeps rate limits happy
          if (i < chunks.length - 1) {
            await new Promise((r) => setTimeout(r, 450));
          }
        }

        const ranked = rankAndDedupeLongHighlights(allCandidates, job.targetClipCount, probe.durationSec);
        if (ranked.length === 0) {
          throw new Error('No clear standalone highlights were detected. Try a longer talking-head section or a different clip length.');
        }

        job.clips = ranked;
        job.status = 'done';
        job.progressPct = 100;
        job.stage = `Found ${ranked.length} ready-to-edit short ${ranked.length === 1 ? 'clip' : 'clips'}`;
        saveLongJob(job);
      } catch (err) {
        job.status = 'error';
        job.progressPct = 0;
        job.stage = 'Analysis failed';
        job.error = err instanceof Error ? err.message : 'Failed to analyze long video.';
        saveLongJob(job);
      } finally {
        // Free audio chunk MP3 files immediately after scanning
        if (fs.existsSync(chunkDir)) {
          fs.rmSync(chunkDir, { recursive: true, force: true });
        }
      }
    })();
  });

  app.get('/api/long-videos/:id/status', async (req, res) => {
    const id = req.params.id;
    if (!isValidProjectId(id)) {
      res.status(400).json({ error: 'Invalid long video ID.' });
      return;
    }
    const waitMs = Math.max(0, Math.min(15000, Number(req.query.waitMs) || 0));
    const current = loadLongJob(id);
    if (!current) {
      res.status(404).json({ error: 'Long video not found.' });
      return;
    }
    if (current.status === 'analyzing' && waitMs > 0) {
      await waitForJobEvent(`long:${id}`, waitMs, req);
    }
    res.json({ job: loadLongJob(id) ?? current });
  });

  app.patch('/api/long-videos/:id/clips/:clipId', (req, res) => {
    const job = loadLongJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Long video not found.' });
      return;
    }
    const clip = job.clips.find((c) => c.id === req.params.clipId);
    if (!clip) {
      res.status(404).json({ error: 'Clip not found.' });
      return;
    }
    const nextStart = Number(req.body?.startSec);
    const nextEnd = Number(req.body?.endSec);
    if (Number.isFinite(nextStart)) {
      clip.startSec = Math.max(0, Math.min(job.totalDurationSec - 5, Number(nextStart.toFixed(2))));
    }
    if (Number.isFinite(nextEnd)) {
      clip.endSec = Math.max(clip.startSec + 5, Math.min(job.totalDurationSec, Number(nextEnd.toFixed(2))));
    }
    if (typeof req.body?.title === 'string' && req.body.title.trim()) {
      clip.title = req.body.title.trim().slice(0, 90);
    }
    // Invalidate previous linked studio project if boundaries were modified manually
    clip.sentProjectId = undefined;
    saveLongJob(job);
    res.json({ job, clip });
  });

  app.get('/api/long-videos/:id/clips/:clipId/preview.mp4', async (req, res) => {
    const job = loadLongJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Long video not found.' });
      return;
    }
    try {
      const { clipPath } = await ensureLongClipFile(job, req.params.clipId);
      streamMp4WithRange(clipPath, req, res, 'private, max-age=300');
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Could not cut clip preview.',
      });
    }
  });

  app.get('/api/long-videos/:id/clips/:clipId/download', async (req, res) => {
    const job = loadLongJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Long video not found.' });
      return;
    }
    try {
      const { clipPath, clip } = await ensureLongClipFile(job, req.params.clipId);
      const safeName = clip.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
      res.download(clipPath, `cutcraft-clip-${safeName || clip.id}.mp4`);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Could not download clip.',
      });
    }
  });

  // Extract ONLY the chosen 30-90s slice straight into a full Studio project and run AI editing on it
  app.post('/api/long-videos/:id/clips/:clipId/send-to-studio', async (req, res) => {
    const job = loadLongJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Long video not found.' });
      return;
    }
    const clip = job.clips.find((c) => c.id === req.params.clipId);
    if (!clip) {
      res.status(404).json({ error: 'Clip not found.' });
      return;
    }

    // Reuse already-created studio project if still present
    if (clip.sentProjectId && loadProject(clip.sentProjectId)) {
      res.json({ projectId: clip.sentProjectId, reused: true });
      return;
    }

    try {
      const { clipPath } = await ensureLongClipFile(job, clip.id);
      const projectId = crypto.randomUUID();
      const projectDir = getProjectDir(projectId);
      const rawDir = path.join(projectDir, 'raw');
      fs.mkdirSync(rawDir, { recursive: true });
      const targetRaw = path.join(rawDir, 'part_0.mp4');
      fs.copyFileSync(clipPath, targetRaw);

      const safeTitle = `${clip.title}.mp4`.slice(0, 120);
      const probed = await probeVideo(targetRaw);
      const stat = fs.statSync(targetRaw);

      const project: VideoProject = {
        id: projectId,
        createdAt: new Date().toISOString(),
        niche: job.niche,
        platform: job.platform,
        scriptNotes: clip.hookQuote ? `Hook opening: "${clip.hookQuote}" — ${clip.reason}` : clip.reason,
        totalDurationSec: probed.durationSec,
        width: probed.width,
        height: probed.height,
        clips: [
          {
            id: 'clip_0',
            originalName: safeTitle,
            durationSec: probed.durationSec,
            width: probed.width,
            height: probed.height,
            sizeBytes: stat.size,
            startOffsetSec: 0,
          },
        ],
        editPlan: null,
      };
      (project as VideoProject & { framingMode?: 'crop' | 'pad' }).framingMode = job.framingMode;
      saveProject(project);

      clip.sentProjectId = projectId;
      saveLongJob(job);

      const masterPath = path.join(projectDir, 'master_raw.mp4');
      const proxyVideoPath = path.join(projectDir, 'visual_proxy.mp4');
      const proxyAudioPath = path.join(projectDir, 'audio_proxy.mp3');

      setPrepareJob(projectId, {
        status: 'preparing',
        stage: `Normalizing "${clip.title}" into 1080p Studio timeline...`,
      });
      res.json({ projectId, reused: false });

      void (async () => {
        try {
          const prepared = await prepareWorkspaceMedia(
            [targetRaw],
            job.framingMode,
            masterPath,
            proxyVideoPath,
            proxyAudioPath
          );
          project.totalDurationSec = prepared.totalDurationSec;
          project.width = prepared.width;
          project.height = prepared.height;
          project.clips[0].durationSec = prepared.clipDurations[0] ?? prepared.totalDurationSec;
          saveProject(project);

          setPrepareJob(projectId, {
            status: 'ready',
            stage: 'Clip ready for AI editing',
            project,
          });

          setAnalyzeJob(projectId, {
            status: 'analyzing',
            stage: 'AI Junior Editor is planning cuts, color, echo removal & captions...',
          });
          try {
            const editPlan = await analyzeVideoWithJuniorEditor({
              proxyVideoPath,
              proxyAudioPath,
              totalDurationSec: project.totalDurationSec,
              niche: project.niche,
              platform: project.platform,
              scriptNotes: project.scriptNotes,
              preferredStyle: job.preferredStyle,
              onStage: (stage) => {
                setAnalyzeJob(projectId, { status: 'analyzing', stage });
              },
            });
            project.editPlan = editPlan;
            saveProject(project);
            setAnalyzeJob(projectId, {
              status: 'done',
              stage: 'Edit plan ready',
              editPlan,
            });
          } catch (err) {
            setAnalyzeJob(projectId, {
              status: 'error',
              stage: 'Analysis failed',
              error: err instanceof Error ? err.message : 'AI analysis failed.',
            });
          }
        } catch (err) {
          setPrepareJob(projectId, {
            status: 'error',
            stage: 'Media prep failed',
            error: err instanceof Error ? err.message : 'Failed to prepare clip.',
          });
        } finally {
          if (fs.existsSync(targetRaw)) fs.unlinkSync(targetRaw);
        }
      })();
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Could not send clip to Studio.',
      });
    }
  });

  app.delete('/api/long-videos/:id', (req, res) => {
    const id = req.params.id;
    if (!isValidProjectId(id)) {
      res.status(400).json({ error: 'Invalid long video ID.' });
      return;
    }
    try {
      const dir = getLongDir(id);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      longJobs.delete(id);
      for (const key of longClipBuilds.keys()) {
        if (key.startsWith(`${id}:`)) {
          longClipBuilds.delete(key);
        }
      }
      res.json({ ok: true, id });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to remove long video.',
      });
    }
  });

  // Always return JSON for API errors (never HTML)
  app.use('/api', (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ error: err.message || 'API request error.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CutCraft Studio server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
