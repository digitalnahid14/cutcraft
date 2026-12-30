import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  buildEventSfxTrackWav,
  ensureMusicLoopWav,
  type SfxCueEvent,
} from './musicSynth.ts';
import type {
  AudioMasteringSettings,
  ColorGradeSettings,
  EditPlan,
  MotionGraphicOverlay,
  SubtitleCue,
  SubtitleStyle,
  VideoCutSegment,
} from '../src/types/editor.ts';
import { computeColorGradeLut } from '../src/lib/colorGradeMath.ts';

const execFileAsync = promisify(execFile);

export interface ProbeResult {
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

export interface TimeRange {
  start: number;
  end: number;
}

export async function probeVideo(filePath: string): Promise<ProbeResult> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      duration?: string;
      tags?: { rotate?: string };
      side_data_list?: Array<{ rotation?: number }>;
    }>;
  };

  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  let width = videoStream?.width ?? 720;
  let height = videoStream?.height ?? 1280;

  // Account for mobile rotation metadata
  const rotateTag = Number(videoStream?.tags?.rotate ?? 0);
  const sideRotation = Number(videoStream?.side_data_list?.[0]?.rotation ?? 0);
  const rotation = Math.abs(rotateTag || sideRotation);
  if (rotation === 90 || rotation === 270) {
    [width, height] = [height, width];
  }

  const durationSec = Math.max(
    0.5,
    Number(parsed.format?.duration ?? videoStream?.duration ?? 5)
  );

  return {
    durationSec,
    width,
    height,
    hasAudio: Boolean(audioStream),
  };
}

export async function prepareWorkspaceMedia(
  inputPaths: string[],
  framingMode: 'crop' | 'pad',
  masterPath: string,
  proxyVideoPath: string,
  proxyAudioPath: string
): Promise<{
  totalDurationSec: number;
  width: number;
  height: number;
  clipDurations: number[];
}> {
  const clipProbes = await Promise.all(inputPaths.map((p) => probeVideo(p)));
  const normalizedClips: string[] = [];
  const workDir = path.dirname(masterPath);

  const targetW = 1080;
  const targetH = 1920;

  for (let i = 0; i < inputPaths.length; i++) {
    const input = inputPaths[i];
    const info = clipProbes[i];
    const normPath = path.join(workDir, `norm_part_${i}.mp4`);

    const videoFilter =
      framingMode === 'pad'
        ? `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=#0B0D11,setsar=1,fps=30,format=yuv420p`
        : `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${targetW}:${targetH},setsar=1,fps=30,format=yuv420p`;

    const args: string[] = ['-y', '-i', input];
    if (!info.hasAudio) {
      args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
      args.push(
        '-vf',
        videoFilter,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-shortest',
        '-c:v',
        'libx264',
        '-preset',
        'superfast',
        '-crf',
        '17',
        '-profile:v',
        'high',
        '-level',
        '4.1',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-movflags',
        '+faststart',
        normPath
      );
    } else {
      args.push(
        '-vf',
        videoFilter,
        '-c:v',
        'libx264',
        '-preset',
        'superfast',
        '-crf',
        '17',
        '-profile:v',
        'high',
        '-level',
        '4.1',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-movflags',
        '+faststart',
        normPath
      );
    }

    await execFileAsync('ffmpeg', args, { maxBuffer: 20 * 1024 * 1024 });
    normalizedClips.push(normPath);
  }

  if (normalizedClips.length === 1) {
    fs.renameSync(normalizedClips[0], masterPath);
  } else {
    const concatListPath = path.join(workDir, 'concat_list.txt');
    const concatText = normalizedClips
      .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
      .join('\n');
    fs.writeFileSync(concatListPath, concatText, 'utf8');

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        masterPath,
      ],
      { maxBuffer: 20 * 1024 * 1024 }
    );

    for (const p of normalizedClips) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath);
  }

  // Ensure faststart on single-clip master as well
  const masterProbe = await probeVideo(masterPath);

  // Generate lightweight visual proxy (1fps, 288x512) + audio proxy (mono 16kHz 32k mp3) for fast Gemini analysis
  await Promise.all([
    execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        masterPath,
        '-an',
        '-vf',
        'fps=1,scale=288:512',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '34',
        proxyVideoPath,
      ],
      { maxBuffer: 20 * 1024 * 1024 }
    ),
    execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        masterPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '32k',
        proxyAudioPath,
      ],
      { maxBuffer: 20 * 1024 * 1024 }
    ),
  ]);

  return {
    totalDurationSec: masterProbe.durationSec,
    width: targetW,
    height: targetH,
    clipDurations: clipProbes.map((p) => p.durationSec),
  };
}

export interface SpeechBurst {
  startSec: number;
  endSec: number;
}

export interface SpeechAnalysis {
  silences: SpeechBurst[];
  speechBursts: SpeechBurst[];
}

export interface VideoColorStats {
  avgY: number;
  lowY: number;
  highY: number;
  avgU: number;
  avgV: number;
  avgSat: number;
  recommendedWarmth: number;
  recommendedBrightness: number;
  diagnosis: string;
}

export async function analyzeFrameColorStats(
  videoPath: string
): Promise<VideoColorStats> {
  const fallback: VideoColorStats = {
    avgY: 120,
    lowY: 45,
    highY: 215,
    avgU: 128,
    avgV: 128,
    avgSat: 20,
    recommendedWarmth: -0.02,
    recommendedBrightness: 0.04,
    diagnosis: 'Balanced baseline exposure; mild midtone lift and crisp contrast recommended.',
  };

  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-i',
        videoPath,
        '-vf',
        'signalstats,metadata=mode=print:file=-',
        '-f',
        'null',
        '-',
      ],
      { maxBuffer: 15 * 1024 * 1024 }
    );

    const extractAvg = (key: string): number | null => {
      const re = new RegExp(`lavfi\\.signalstats\\.${key}=(-?\\d+(?:\\.\\d+)?)`, 'g');
      const vals: number[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(stdout)) !== null) {
        vals.push(Number(m[1]));
      }
      if (vals.length === 0) return null;
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    };

    const avgY = extractAvg('YAVG') ?? fallback.avgY;
    const lowY = extractAvg('YLOW') ?? fallback.lowY;
    const highY = extractAvg('YHIGH') ?? fallback.highY;
    const avgU = extractAvg('UAVG') ?? fallback.avgU;
    const avgV = extractAvg('VAVG') ?? fallback.avgV;
    const avgSat = extractAvg('SATAVG') ?? fallback.avgSat;

    // U < 128 & V > 128 => yellow/orange indoor tungsten cast; U > 128 & V < 128 => cool/blue cast
    const warmBias = (avgV - 128 - (avgU - 128)) / 2;
    const clampVal = (v: number, min: number, max: number) =>
      Number(Math.max(min, Math.min(max, v)).toFixed(2));

    const recommendedWarmth = clampVal(-warmBias * 0.0045, -0.07, 0.07);

    let recommendedBrightness = 0.04;
    if (avgY < 98) {
      recommendedBrightness = 0.07;
    } else if (avgY < 118) {
      recommendedBrightness = 0.04;
    } else if (avgY <= 142 && highY >= 205) {
      // Backlit indoor creator shot (bright window/curtain + darker foreground face)
      recommendedBrightness = 0.04;
    } else if (avgY > 158) {
      recommendedBrightness = -0.02;
    }

    const colorNote =
      warmBias > 8.5
        ? `Noticeable warm/yellow indoor lighting cast detected (U=${avgU.toFixed(1)}, V=${avgV.toFixed(1)} — neutral is 128). Set colorGrade.warmth subtly negative (~${recommendedWarmth}) to gently balance whites without turning skin blue.`
        : warmBias < -6.5
          ? `Cool/blue color cast detected (U=${avgU.toFixed(1)}, V=${avgV.toFixed(1)}). Set colorGrade.warmth subtly positive (~${recommendedWarmth}) for natural warm skin tones.`
          : `Color balance near neutral (U=${avgU.toFixed(1)}, V=${avgV.toFixed(1)}). Keep colorGrade.warmth near neutral (-0.02 to +0.02) so skin tones and whites stay accurate.`;

    const exposureNote =
      highY >= 205 && avgY < 135
        ? `Backlit highlights (YAVG=${avgY.toFixed(0)}, YHIGH=${highY.toFixed(0)}): recommend brightness=+${recommendedBrightness.toFixed(2)}, contrast=1.08, saturation=1.08.`
        : `Luma average YAVG=${avgY.toFixed(0)}, shadows=${lowY.toFixed(0)}, highlights=${highY.toFixed(0)}: recommend brightness=${recommendedBrightness >= 0 ? '+' : ''}${recommendedBrightness.toFixed(2)}.`;

    return {
      avgY,
      lowY,
      highY,
      avgU,
      avgV,
      avgSat,
      recommendedWarmth,
      recommendedBrightness,
      diagnosis: `${colorNote} ${exposureNote}`,
    };
  } catch {
    return fallback;
  }
}

export async function detectSpeechAndSilences(
  audioPath: string,
  totalDurationSec: number
): Promise<SpeechAnalysis> {
  // 1. Measure mean volume AFTER highpass + denoise so constant room hum doesn't hide pauses
  const preClean = 'highpass=f=90,afftdn=nr=12:nf=-28';
  let meanVolumeDb = -22;
  try {
    const { stderr: volStderr } = await execFileAsync(
      'ffmpeg',
      ['-i', audioPath, '-af', `${preClean},volumedetect`, '-f', 'null', '-'],
      { maxBuffer: 10 * 1024 * 1024 }
    );
    const meanMatch = volStderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    if (meanMatch) {
      meanVolumeDb = Number(meanMatch[1]);
    }
  } catch {
    // Keep default meanVolumeDb
  }

  const noiseThresholdDb = Math.max(-44, Math.min(-21, Math.round(meanVolumeDb - 11)));

  // 2. Detect pauses >= 0.30s on denoised signal
  let silStderr = '';
  try {
    const out = await execFileAsync(
      'ffmpeg',
      [
        '-i',
        audioPath,
        '-af',
        `${preClean},silencedetect=noise=${noiseThresholdDb}dB:d=0.30`,
        '-f',
        'null',
        '-',
      ],
      { maxBuffer: 10 * 1024 * 1024 }
    );
    silStderr = out.stderr;
  } catch (err) {
    silStderr = (err as { stderr?: string })?.stderr ?? '';
  }

  const silences: SpeechBurst[] = [];
  let pendingStart: number | null = null;

  for (const line of silStderr.split(/\r?\n/)) {
    const startMatch = line.match(/silence_start:\s*(\d+(?:\.\d+)?)/);
    if (startMatch) {
      pendingStart = Number(startMatch[1]);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*(\d+(?:\.\d+)?)/);
    if (endMatch) {
      const end = Math.min(totalDurationSec, Number(endMatch[1]));
      const start = pendingStart !== null ? Math.max(0, pendingStart) : 0;
      if (end - start >= 0.35) {
        silences.push({ startSec: Number(start.toFixed(2)), endSec: Number(end.toFixed(2)) });
      }
      pendingStart = null;
    }
  }

  if (pendingStart !== null && totalDurationSec - pendingStart >= 0.35) {
    silences.push({
      startSec: Number(Math.max(0, pendingStart).toFixed(2)),
      endSec: Number(totalDurationSec.toFixed(2)),
    });
  }

  // 3. Invert silences into active speech bursts, capping max burst length at ~10s
  const rawBursts: SpeechBurst[] = [];
  let cursor = 0;
  for (const sil of silences) {
    if (sil.startSec - cursor >= 0.25) {
      rawBursts.push({
        startSec: Number(cursor.toFixed(2)),
        endSec: Number(sil.startSec.toFixed(2)),
      });
    }
    cursor = Math.max(cursor, sil.endSec);
  }
  if (totalDurationSec - cursor >= 0.25) {
    rawBursts.push({
      startSec: Number(cursor.toFixed(2)),
      endSec: Number(totalDurationSec.toFixed(2)),
    });
  }

  if (rawBursts.length === 0) {
    rawBursts.push({ startSec: 0, endSec: Number(totalDurationSec.toFixed(2)) });
  }

  const speechBursts: SpeechBurst[] = [];
  for (const b of rawBursts) {
    const len = b.endSec - b.startSec;
    if (len <= 10.5) {
      speechBursts.push(b);
    } else {
      const parts = Math.ceil(len / 9.0);
      const step = len / parts;
      for (let i = 0; i < parts; i++) {
        const s = b.startSec + i * step;
        const e = i === parts - 1 ? b.endSec : b.startSec + (i + 1) * step;
        speechBursts.push({
          startSec: Number(s.toFixed(2)),
          endSec: Number(e.toFixed(2)),
        });
      }
    }
  }

  return { silences, speechBursts };
}

export async function sliceAudioToBase64(
  audioPath: string,
  startSec: number,
  endSec: number,
  tempOutPath: string
): Promise<string> {
  const padStart = Math.max(0, startSec - 0.08);
  const padDuration = Math.max(0.25, endSec - padStart + 0.08);

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      audioPath,
      '-ss',
      padStart.toFixed(3),
      '-t',
      padDuration.toFixed(3),
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '48k',
      tempOutPath,
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );

  const b64 = fs.readFileSync(tempOutPath).toString('base64');
  if (fs.existsSync(tempOutPath)) {
    fs.unlinkSync(tempOutPath);
  }
  return b64;
}

export function computeKeptIntervals(
  totalDurationSec: number,
  cuts: VideoCutSegment[]
): TimeRange[] {
  const removed = cuts
    .filter((c) => !c.keep && c.endSec > c.startSec)
    .map((c) => ({
      start: Math.max(0, Math.min(totalDurationSec, c.startSec)),
      end: Math.max(0, Math.min(totalDurationSec, c.endSec)),
    }))
    .filter((r) => r.end - r.start >= 0.15)
    .sort((a, b) => a.start - b.start);

  if (removed.length === 0) {
    return [{ start: 0, end: totalDurationSec }];
  }

  // Merge overlapping removed intervals
  const mergedRemoved: TimeRange[] = [];
  for (const r of removed) {
    const prev = mergedRemoved[mergedRemoved.length - 1];
    if (!prev || r.start > prev.end) {
      mergedRemoved.push({ ...r });
    } else {
      prev.end = Math.max(prev.end, r.end);
    }
  }

  const kept: TimeRange[] = [];
  let cursor = 0;
  for (const r of mergedRemoved) {
    if (r.start - cursor >= 0.2) {
      kept.push({ start: cursor, end: r.start });
    }
    cursor = Math.max(cursor, r.end);
  }
  if (totalDurationSec - cursor >= 0.2) {
    kept.push({ start: cursor, end: totalDurationSec });
  }

  if (kept.length === 0) {
    return [{ start: 0, end: totalDurationSec }];
  }

  return kept;
}

export function remapIntervals(
  rawStart: number,
  rawEnd: number,
  keptIntervals: TimeRange[]
): TimeRange[] {
  const results: TimeRange[] = [];
  let editedCursor = 0;

  for (const seg of keptIntervals) {
    const segLen = seg.end - seg.start;
    const overlapStart = Math.max(rawStart, seg.start);
    const overlapEnd = Math.min(rawEnd, seg.end);
    if (overlapEnd - overlapStart >= 0.1) {
      results.push({
        start: editedCursor + (overlapStart - seg.start),
        end: editedCursor + (overlapEnd - seg.start),
      });
    }
    editedCursor += segLen;
  }

  return results;
}

function formatAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.floor((clamped - Math.floor(clamped)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

function hexToAssColor(hex?: string, alpha = '00'): string {
  const clean = (hex || '#0178FF').replace(/[^0-9a-fA-F]/g, '');
  if (clean.length !== 6) return `&H${alpha}FF7801&`;
  const r = clean.slice(0, 2).toUpperCase();
  const g = clean.slice(2, 4).toUpperCase();
  const b = clean.slice(4, 6).toUpperCase();
  return `&H${alpha}${b}${g}${r}&`;
}

function getAssThemeColors(style: SubtitleStyle, brandAccentHex?: string): {
  primary: string;
  highlight: string;
  outline: string;
  back: string;
  borderStyle: number;
  outlineSize: number;
  shadowSize: number;
  fontSize: number;
} {
  // ASS uses &HAABBGGRR&
  switch (style.theme) {
    case 'digital_nahid':
      return {
        primary: '&H00FFFFFF&',
        highlight: '&H000AD6FF&', // #FFD60A bright yellow
        outline: '&H00080A0F&',
        back: '&H88000000&',
        borderStyle: 1,
        outlineSize: 3.0,
        shadowSize: 3.2,
        fontSize: 44,
      };
    case 'semantic_blue':
      return {
        primary: '&H00FFFFFF&',
        highlight: hexToAssColor(brandAccentHex || '#0178FF'),
        outline: '&H00080A0F&',
        back: '&H88000000&',
        borderStyle: 1,
        outlineSize: 2.5,
        shadowSize: 4,
        fontSize: 47,
      };
    case 'hormozi_clean':
      return {
        primary: '&H00EEF2F6&',
        highlight: '&H00FFFFFF&',
        outline: '&H00080A0F&',
        back: '&H99000000&',
        borderStyle: 1,
        outlineSize: 2.8,
        shadowSize: 4,
        fontSize: 48,
      };
    case 'clean_white':
      return {
        primary: '&H00FFFFFF&',
        highlight: '&H000BB9F5&', // warm amber
        outline: '&H00111111&',
        back: '&H66000000&',
        borderStyle: 1,
        outlineSize: 3,
        shadowSize: 3,
        fontSize: 46,
      };
    case 'neon_emerald':
      return {
        primary: '&H00FFFFFF&',
        highlight: '&H0099D334&', // emerald
        outline: '&H00101814&',
        back: '&H880B0D11&',
        borderStyle: 3,
        outlineSize: 6,
        shadowSize: 2,
        fontSize: 44,
      };
    case 'editorial_dark':
      return {
        primary: '&H00F8FAFC&',
        highlight: '&H000BF59E&', // gold
        outline: '&H00000000&',
        back: '&HAA0B0D11&',
        borderStyle: 3,
        outlineSize: 8,
        shadowSize: 2,
        fontSize: 44,
      };
    case 'bold_yellow':
    default:
      return {
        primary: '&H00FFFFFF&',
        highlight: '&H000AD6FF&', // vibrant yellow
        outline: '&H00080808&',
        back: '&H88000000&',
        borderStyle: 1,
        outlineSize: 4,
        shadowSize: 3,
        fontSize: 46,
      };
  }
}

function roundedRectPath(w: number, h: number, r: number): string {
  const rr = Math.min(r, w / 2, h / 2);
  const k = Math.round(rr * 0.55);
  return [
    `m ${rr} 0`,
    `l ${w - rr} 0`,
    `b ${w - rr + k} 0 ${w} ${rr - k} ${w} ${rr}`,
    `l ${w} ${h - rr}`,
    `b ${w} ${h - rr + k} ${w - rr + k} ${h} ${w - rr} ${h}`,
    `l ${rr} ${h}`,
    `b ${rr - k} ${h} 0 ${h - rr + k} 0 ${h - rr}`,
    `l 0 ${rr}`,
    `b 0 ${rr - k} ${rr - k} 0 ${rr} 0`,
  ].join(' ');
}

function strokeSeg(x1: number, y1: number, x2: number, y2: number, w = 4.6): string {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * (w / 2);
  const ny = (dx / len) * (w / 2);
  const p = (v: number) => Math.round(v);
  return `m ${p(x1 + nx)} ${p(y1 + ny)} l ${p(x2 + nx)} ${p(y2 + ny)} l ${p(x2 - nx)} ${p(y2 - ny)} l ${p(x1 - nx)} ${p(y1 - ny)}`;
}

function strokePolyline(pts: Array<[number, number]>, w = 4.6, closed = false): string {
  const out: string[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    out.push(strokeSeg(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], w));
  }
  if (closed && pts.length > 2) {
    out.push(strokeSeg(pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1], w));
  }
  return out.join(' ');
}

function strokeCircle(cx: number, cy: number, r: number, w = 4.4, segments = 20): string {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return strokePolyline(pts, w, true);
}

function buildVectorIconPath(icon: MotionGraphicOverlay['icon']): string {
  // 96x96 coordinate canvas rendered cleanly as glowing white vector line art
  switch (icon) {
    case 'alert':
      return [
        strokePolyline([[48, 10], [88, 82], [8, 82]], 5, true),
        strokeSeg(48, 34, 48, 58, 5.2),
        strokeCircle(48, 70, 3, 4, 10),
      ].join(' ');
    case 'check':
      return [
        strokeCircle(48, 48, 38, 4.8),
        strokePolyline([[28, 49], [42, 64], [69, 34]], 5.5),
      ].join(' ');
    case 'mail':
      return [
        strokePolyline([[8, 22], [88, 22], [88, 74], [8, 74]], 4.8, true),
        strokePolyline([[10, 24], [48, 52], [86, 24]], 4.6),
      ].join(' ');
    case 'list':
      return [
        strokePolyline([[14, 14], [82, 14], [82, 82], [14, 82]], 4.6, true),
        strokeSeg(34, 34, 68, 34, 4.4),
        strokeSeg(34, 48, 68, 48, 4.4),
        strokeSeg(34, 62, 60, 62, 4.4),
        strokeCircle(24, 34, 2.5, 3.5, 8),
        strokeCircle(24, 48, 2.5, 3.5, 8),
        strokeCircle(24, 62, 2.5, 3.5, 8),
      ].join(' ');
    case 'trending':
      return [
        strokePolyline([[12, 16], [12, 80], [84, 80]], 4.6),
        strokePolyline([[20, 64], [40, 44], [54, 54], [78, 24]], 5.0),
        strokePolyline([[62, 24], [78, 24], [78, 40]], 4.8),
      ].join(' ');
    case 'clock':
      return [
        strokeCircle(48, 48, 37, 4.8),
        strokePolyline([[48, 24], [48, 50], [66, 60]], 5.0),
      ].join(' ');
    case 'eye':
      return [
        strokePolyline([[8, 48], [26, 26], [48, 20], [70, 26], [88, 48], [70, 70], [48, 76], [26, 70]], 4.6, true),
        strokeCircle(48, 48, 13, 4.8, 16),
      ].join(' ');
    case 'gear':
      return [
        strokeCircle(48, 48, 28, 5.2, 16),
        strokeCircle(48, 48, 11, 4.6, 12),
        strokeSeg(48, 8, 48, 20, 5.2),
        strokeSeg(48, 76, 48, 88, 5.2),
        strokeSeg(8, 48, 20, 48, 5.2),
        strokeSeg(76, 48, 88, 48, 5.2),
        strokeSeg(20, 20, 29, 29, 5.0),
        strokeSeg(67, 67, 76, 76, 5.0),
        strokeSeg(76, 20, 67, 29, 5.0),
        strokeSeg(20, 76, 29, 67, 5.0),
      ].join(' ');
    case 'code_doc':
      return [
        strokePolyline([[8, 16], [88, 16], [88, 80], [8, 80]], 4.6, true),
        strokeSeg(8, 32, 88, 32, 4.2),
        strokePolyline([[34, 46], [21, 57], [34, 68]], 4.6),
        strokePolyline([[62, 46], [75, 57], [62, 68]], 4.6),
        strokeSeg(53, 43, 43, 71, 4.4),
      ].join(' ');
    case 'device_mobile':
      return [
        strokePolyline([[10, 22], [62, 22], [62, 62], [10, 62]], 4.4, true),
        strokeSeg(28, 74, 46, 74, 4.6),
        strokeSeg(36, 62, 36, 74, 4.6),
        strokePolyline([[68, 34], [90, 34], [90, 80], [68, 80]], 4.4, true),
      ].join(' ');
    case 'spark':
    default:
      return [
        strokePolyline([[48, 10], [58, 38], [86, 48], [58, 58], [48, 86], [38, 58], [10, 48], [38, 38]], 4.6, true),
      ].join(' ');
  }
}

function wrapBadgeText(label: string, maxPerLine = 12): string {
  const words = label.trim().toUpperCase().split(/\s+/).filter(Boolean);
  if (words.length <= 1) return words.join(' ');
  const line1: string[] = [];
  const line2: string[] = [];
  for (const w of words) {
    if (line1.length === 0 || (line1.join(' ') + ' ' + w).length <= maxPerLine) {
      line1.push(w);
    } else {
      line2.push(w);
    }
  }
  return line2.length > 0 ? `${line1.join(' ')}\n${line2.join(' ')}` : line1.join(' ');
}

interface AspectFrameConfig {
  width: number;
  height: number;
  outWidth: number;
  outHeight: number;
  cropFilter: string;
  isIgSafe916: boolean;
  progressBarY: number;
  fontSizeDelta: number;
  marginV: { center_chest: number; center_low: number; lower_third: number };
  vs: { y: number; h: number; w: number; leftX: number; rightX: number; fontSize: number; vsFontSize: number };
  vec: { topYVs: number; scaleVs: number; labelGapVs: number; topYNoVs: number; scaleNoVs: number; labelGapNoVs: number };
  card: { topVs: number; topNoVs: number; h: number; hookH: number; headFont: number; subFont: number; hookHeadFont: number };
}

function getAspectFrameConfig(editPlan: EditPlan): AspectFrameConfig {
  const ratio = editPlan.aspectRatio ?? '9:16';
  const igSafe = ratio === '9:16' && Boolean(editPlan.igSafeZone);

  if (ratio === '4:5') {
    return {
      width: 720,
      height: 900,
      outWidth: 1080,
      outHeight: 1350,
      cropFilter: 'crop=iw:trunc(ih*900/1280/2)*2:0:trunc(ih*95/1280/2)*2,scale=1080:1350:flags=lanczos,',
      isIgSafe916: false,
      progressBarY: 0,
      fontSizeDelta: -6,
      marginV: { center_chest: 155, center_low: 112, lower_third: 70 },
      vs: { y: 16, h: 42, w: 244, leftX: 54, rightX: 422, fontSize: 18, vsFontSize: 21 },
      vec: { topYVs: 64, scaleVs: 62, labelGapVs: 62, topYNoVs: 22, scaleNoVs: 72, labelGapNoVs: 74 },
      card: { topVs: 62, topNoVs: 20, h: 102, hookH: 106, headFont: 25, subFont: 17, hookHeadFont: 31 },
    };
  }

  if (ratio === '1:1') {
    return {
      width: 720,
      height: 720,
      outWidth: 1080,
      outHeight: 1080,
      cropFilter: 'crop=iw:trunc(ih*720/1280/2)*2:0:trunc(ih*124/1280/2)*2,scale=1080:1080:flags=lanczos,',
      isIgSafe916: false,
      progressBarY: 0,
      fontSizeDelta: -12,
      marginV: { center_chest: 64, center_low: 42, lower_third: 24 },
      vs: { y: 12, h: 34, w: 236, leftX: 58, rightX: 426, fontSize: 16, vsFontSize: 18 },
      vec: { topYVs: 50, scaleVs: 50, labelGapVs: 50, topYNoVs: 16, scaleNoVs: 62, labelGapNoVs: 62 },
      card: { topVs: 48, topNoVs: 14, h: 88, hookH: 92, headFont: 22, subFont: 15, hookHeadFont: 28 },
    };
  }

  if (igSafe) {
    return {
      width: 720,
      height: 1280,
      outWidth: 1080,
      outHeight: 1920,
      cropFilter: '',
      isIgSafe916: true,
      progressBarY: 190,
      fontSizeDelta: -4,
      marginV: { center_chest: 285, center_low: 255, lower_third: 225 },
      vs: { y: 198, h: 42, w: 248, leftX: 52, rightX: 420, fontSize: 18, vsFontSize: 21 },
      vec: { topYVs: 244, scaleVs: 60, labelGapVs: 60, topYNoVs: 202, scaleNoVs: 72, labelGapNoVs: 74 },
      card: { topVs: 244, topNoVs: 200, h: 106, hookH: 110, headFont: 25, subFont: 17, hookHeadFont: 31 },
    };
  }

  return {
    width: 720,
    height: 1280,
    outWidth: 1080,
    outHeight: 1920,
    cropFilter: 'scale=1080:1920:flags=lanczos,',
    isIgSafe916: false,
    progressBarY: 0,
    fontSizeDelta: 0,
    marginV: { center_chest: 315, center_low: 275, lower_third: 230 },
    vs: { y: 26, h: 54, w: 252, leftX: 52, rightX: 416, fontSize: 20, vsFontSize: 24 },
    vec: { topYVs: 92, scaleVs: 76, labelGapVs: 78, topYNoVs: 38, scaleNoVs: 84, labelGapNoVs: 88 },
    card: { topVs: 88, topNoVs: 34, h: 122, hookH: 124, headFont: 28, subFont: 19, hookHeadFont: 36 },
  };
}

export function generateAssFile(
  editPlan: EditPlan,
  keptIntervals: TimeRange[],
  assPath: string,
  outputDurationSec: number,
  speedScale = 1.0
): void {
  const safeSpeed = Math.max(0.75, Math.min(1.5, speedScale || 1.0));
  const frameCfg = getAspectFrameConfig(editPlan);
  const brandAss = hexToAssColor(editPlan.brandAccentHex || '#0178FF');
  const alertAss = '&H004444EF&';
  const colors = getAssThemeColors(editPlan.subtitleStyle, editPlan.brandAccentHex);
  const captionFontSize = Math.max(30, colors.fontSize + frameCfg.fontSizeDelta);
  const marginV =
    editPlan.subtitleStyle.position === 'center_chest'
      ? frameCfg.marginV.center_chest
      : editPlan.subtitleStyle.position === 'center_low'
        ? frameCfg.marginV.center_low
        : frameCfg.marginV.lower_third;
  const outlineCaption = Math.max(2.3, colors.outlineSize);
  const isHormoziClean = editPlan.subtitleStyle.theme === 'hormozi_clean';
  const isSemanticBlue = editPlan.subtitleStyle.theme === 'semantic_blue';
  const isDigitalNahid = editPlan.subtitleStyle.theme === 'digital_nahid';
  const vecLabelFs = frameCfg.height <= 720 ? 17 : frameCfg.height <= 900 ? 18 : 20;

  const header = `[Script Info]
Title: CutCraft Studio Overlays
ScriptType: v4.00+
PlayResX: ${frameCfg.width}
PlayResY: ${frameCfg.height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Noto Sans,${captionFontSize},${colors.primary},${colors.highlight},${colors.outline},${colors.back},${isHormoziClean ? '0' : '-1'},0,0,0,100,100,0,0,${colors.borderStyle},${outlineCaption},${colors.shadowSize},2,56,56,${marginV},1
Style: CardBg,Noto Sans,20,&H1C0E1219&,&H1C0E1219&,&H40FFFFFF&,&H00000000&,0,0,0,0,100,100,0,0,1,1.2,0,7,0,0,0,1
Style: CardAccent,Noto Sans,20,&H000AD6FF&,&H000AD6FF&,&H000AD6FF&,&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: TopicTag,Noto Sans,15,&H000AD6FF&,&H000AD6FF&,&H00000000&,&H00000000&,-1,0,0,0,100,100,1.2,0,1,0,0,7,0,0,0,1
Style: TopicTitle,Noto Sans,${frameCfg.height <= 720 ? 19 : 22},&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H00000000&,-1,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: SecNum,Noto Sans,17,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H00000000&,-1,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1
Style: SecLabel,Noto Sans,${frameCfg.height <= 720 ? 18 : 20},&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H00000000&,-1,0,0,0,100,100,0,0,1,0,0,4,0,0,0,1
Style: EndCta,Noto Sans,${frameCfg.height <= 720 ? 18 : 21},&H00F8FAFC&,&H000AD6FF&,&H00080A0F&,&H00000000&,-1,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1
Style: ProgressBar,Noto Sans,20,&H000AD6FF&,&H000AD6FF&,&H00000000&,&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines: string[] = [];

  const isSemanticBrand = isSemanticBlue;
  const progressBarColorTag = isSemanticBrand ? `\\1c${brandAss}` : isDigitalNahid ? '\\1c&H000AD6FF&' : '';

  // 0. Top Retention Progress Bar across full sped-up output duration (or top of 4:5 safe frame)
  if (editPlan.showProgressBar) {
    const durMs = Math.max(500, Math.round(outputDurationSec * 1000));
    const endStr = formatAssTime(outputDurationSec);
    lines.push(
      `Dialogue: 8,0:00:00.00,${endStr},ProgressBar,,0,0,0,,{\\an7\\pos(0,${frameCfg.progressBarY})${progressBarColorTag}\\fscx0\\t(0,${durMs},\\fscx100)\\p1}m 0 0 l 720 0 l 720 6 l 0 6{\\p0}`
    );
  }

  // 1. Opening Topic Title — small dark rounded rectangle near top edge + yellow category label
  const topicEnabled = Boolean(editPlan.hookPackage?.enabled);
  const topicDur = topicEnabled
    ? Math.min(outputDurationSec, Math.max(1.5, (editPlan.hookPackage.durationSec || 2.6) / safeSpeed))
    : 0;

  if (topicEnabled) {
    const topicEndStr = formatAssTime(topicDur);
    const eyebrowText = escapeAssText((editPlan.hookPackage.eyebrow || '').trim().toUpperCase().slice(0, 22));
    const headlineText = escapeAssText((editPlan.hookPackage.headline || '').trim().slice(0, 42));
    const topY = frameCfg.isIgSafe916 ? 204 : frameCfg.height <= 720 ? 18 : frameCfg.height <= 900 ? 22 : 34;
    const estWidth = Math.max(
      210,
      Math.min(620, Math.max(headlineText.length * 12.2, eyebrowText.length * 9.5) + 48)
    );
    const boxW = Math.round(estWidth);
    const boxH = eyebrowText ? 68 : 48;
    const boxX = Math.round((720 - boxW) / 2);
    const boxShape = roundedRectPath(boxW, boxH, 14);

    lines.push(
      `Dialogue: 3,0:00:00.00,${topicEndStr},CardBg,,0,0,0,,{\\an7\\pos(${boxX},${topY})\\1c&H0016110F&\\1a&H1E&\\3c&H00FFFFFF&\\3a&HE0&\\fad(160,220)\\p1}${boxShape}{\\p0}`
    );
    if (eyebrowText) {
      lines.push(
        `Dialogue: 5,0:00:00.00,${topicEndStr},TopicTag,,0,0,0,,{\\an8\\pos(360,${topY + 11})\\fad(160,220)}${eyebrowText}`
      );
      lines.push(
        `Dialogue: 5,0:00:00.00,${topicEndStr},TopicTitle,,0,0,0,,{\\an8\\pos(360,${topY + 32})\\fad(160,220)}${headlineText}`
      );
    } else {
      lines.push(
        `Dialogue: 5,0:00:00.00,${topicEndStr},TopicTitle,,0,0,0,,{\\an5\\pos(360,${topY + Math.round(boxH / 2)})\\fad(160,220)}${headlineText}`
      );
    }
  }

  // 2. Dynamic Word-by-Word Popping Subtitles (Layer 6 - never overlaps face)
  if (editPlan.subtitleStyle.enabled) {
    const mappedSubs: Array<{ start: number; end: number; text: string; highlightWord?: string }> = [];
    for (const cue of editPlan.subtitles) {
      const mapped = remapIntervals(cue.startSec, cue.endSec, keptIntervals);
      for (const range of mapped) {
        mappedSubs.push({
          start: range.start / safeSpeed,
          end: range.end / safeSpeed,
          text: cue.text,
          highlightWord: cue.highlightWord,
        });
      }
    }

    const activeFs = captionFontSize + (frameCfg.height <= 720 ? 5 : 7);
    const baseWordColor = isHormoziClean ? '&H00B8C4D4&' : colors.primary;
    const activeWordColor = isHormoziClean ? '&H00FFFFFF&' : colors.highlight;
    const useWordByWord = editPlan.subtitleStyle.animation !== 'slide_fade';

    for (let i = 0; i < mappedSubs.length; i++) {
      const cur = mappedSubs[i];
      const next = mappedSubs[i + 1];
      const bridgedEnd =
        next && next.start - cur.end > 0 && next.start - cur.end < 0.18
          ? next.start
          : cur.end;

      const rawWords = cur.text.trim().split(/\s+/).filter(Boolean);
      if (rawWords.length === 0) continue;
      const targetHighlight = (cur.highlightWord ?? '').trim().toLowerCase();

      if (isDigitalNahid) {
        // Sentence case white text + bright yellow (#FFD60A) ONLY on spoken keyword/phrase, calm fade (zero bounce/jump)
        const highlightTokens = targetHighlight
          .split(/\s+/)
          .map((t) => t.replace(/[^a-zA-Z0-9%$+-]/g, '').toLowerCase())
          .filter(Boolean);

        const matchedIdx = new Set<number>();
        if (highlightTokens.length > 0) {
          for (let wi = 0; wi <= rawWords.length - highlightTokens.length; wi++) {
            let allMatch = true;
            for (let ti = 0; ti < highlightTokens.length; ti++) {
              const cleanedWord = rawWords[wi + ti].replace(/[^a-zA-Z0-9%$+-]/g, '').toLowerCase();
              if (cleanedWord !== highlightTokens[ti]) {
                allMatch = false;
                break;
              }
            }
            if (allMatch) {
              for (let ti = 0; ti < highlightTokens.length; ti++) {
                matchedIdx.add(wi + ti);
              }
              break;
            }
          }
        }

        const formattedText = rawWords
          .map((w, idx) => {
            const safeW = escapeAssText(w);
            if (matchedIdx.has(idx)) {
              return `{\\b1\\c&H000AD6FF&}${safeW}{\\b1\\c&H00FFFFFF&}`;
            }
            return `{\\b1\\c&H00FFFFFF&}${safeW}`;
          })
          .join(' ');
        lines.push(
          `Dialogue: 6,${formatAssTime(cur.start)},${formatAssTime(bridgedEnd)},Caption,,0,0,0,,{\\fad(90,90)}${formattedText}`
        );
        continue;
      }

      if (isSemanticBlue) {
        // Strictly highlight ONLY 1 anchor/power word in brand accent (#0178FF) with crisp 105% pop
        let anchorIdx = -1;
        if (targetHighlight) {
          anchorIdx = rawWords.findIndex(
            (w) => w.replace(/[^a-zA-Z0-9%$+-]/g, '').toLowerCase() === targetHighlight
          );
        }
        if (anchorIdx < 0) {
          anchorIdx = Math.floor(rawWords.length / 2);
        }
        const popFs = Math.round(captionFontSize * 1.06);
        const formattedText = rawWords
          .map((w, idx) => {
            const safeW = escapeAssText(w);
            if (idx === anchorIdx) {
              return `{\\fs${popFs}\\b1\\c${brandAss}}${safeW}{\\fs${captionFontSize}\\b1\\c&H00FFFFFF&}`;
            }
            return `{\\b1\\c&H00FFFFFF&}${safeW}`;
          })
          .join(' ');
        const popTag =
          editPlan.subtitleStyle.animation === 'pop'
            ? '\\fad(25,25)\\fscx95\\fscy95\\t(0,75,\\fscx103\\fscy103)\\t(75,135,\\fscx100\\fscy100)'
            : '\\fad(60,60)';
        lines.push(
          `Dialogue: 6,${formatAssTime(cur.start)},${formatAssTime(bridgedEnd)},Caption,,0,0,0,,{${popTag}}${formattedText}`
        );
        continue;
      }

      if (!useWordByWord || rawWords.length === 1) {
        const startStr = formatAssTime(cur.start);
        const endStr = formatAssTime(bridgedEnd);
        const formattedText = rawWords
          .map((w) => {
            const clean = w.replace(/[^a-zA-Z0-9%$+-]/g, '').toLowerCase();
            const safeW = escapeAssText(isHormoziClean ? w.toLowerCase() : w);
            if (rawWords.length === 1 || (targetHighlight && clean && clean === targetHighlight)) {
              return `{\\fs${activeFs}\\b1\\c${activeWordColor}}${safeW}{\\fs${captionFontSize}${isHormoziClean ? '\\b0' : ''}\\c${baseWordColor}}`;
            }
            return `{\\c${baseWordColor}}${safeW}`;
          })
          .join(' ');
        const popTag =
          editPlan.subtitleStyle.animation === 'pop'
            ? '\\fad(20,20)\\fscx93\\fscy93\\t(0,70,\\fscx104\\fscy104)\\t(70,130,\\fscx100\\fscy100)'
            : '\\fad(65,65)';
        lines.push(`Dialogue: 6,${startStr},${endStr},Caption,,0,0,0,,{${popTag}}${formattedText}`);
        continue;
      }

      // Dynamic active-word sweep: every single word lights up, bolds & scales larger as spoken
      const weights = rawWords.map((w) => Math.max(2, w.replace(/[^a-zA-Z0-9]/g, '').length));
      const totalW = weights.reduce((a, b) => a + b, 0);
      const cueDur = Math.max(0.24, bridgedEnd - cur.start);
      let cursor = cur.start;

      for (let wi = 0; wi < rawWords.length; wi++) {
        const slotDur = (weights[wi] / totalW) * cueDur;
        const wStart = cursor;
        const wEnd = wi === rawWords.length - 1 ? bridgedEnd : cursor + slotDur;
        cursor = wEnd;

        const formattedText = rawWords
          .map((w, idx) => {
            const safeW = escapeAssText(isHormoziClean ? w.toLowerCase() : w);
            if (idx === wi) {
              return `{\\fs${activeFs}\\b1\\c${activeWordColor}}${safeW}{\\fs${captionFontSize}${isHormoziClean ? '\\b0' : ''}\\c${baseWordColor}}`;
            }
            return `{\\c${baseWordColor}}${safeW}`;
          })
          .join(' ');

        const chunkIntroPop =
          wi === 0 && editPlan.subtitleStyle.animation === 'pop'
            ? '\\fscx94\\fscy94\\t(0,60,\\fscx103\\fscy103)\\t(60,115,\\fscx100\\fscy100)'
            : '';
        lines.push(
          `Dialogue: 6,${formatAssTime(wStart)},${formatAssTime(wEnd)},Caption,,0,0,0,,{${chunkIntroPop}}${formattedText}`
        );
      }
    }
  }

  // 3. Subtle Section Indicators (small dark rounded pill + #0178FF blue numbered circle + short label)
  // Upper floating graphic cards & VS headers are intentionally omitted for a clean talking-head frame.
  const secList = (editPlan.sectionIndicators ?? []).filter((s) => s.enabled && s.label.trim().length > 0);
  const flattenedSections: Array<{ start: number; end: number; number: string; label: string }> = [];
  for (const sec of secList) {
    const mapped = remapIntervals(sec.startSec, sec.endSec, keptIntervals);
    for (const range of mapped) {
      const scaledStart = range.start / safeSpeed;
      const scaledEnd = range.end / safeSpeed;
      const clampedStart = topicEnabled ? Math.max(scaledStart, topicDur + 0.15) : scaledStart;
      if (scaledEnd - clampedStart >= 0.7) {
        flattenedSections.push({
          start: clampedStart,
          end: scaledEnd,
          number: sec.number.slice(0, 2) || '01',
          label: sec.label.trim().slice(0, 34),
        });
      }
    }
  }
  flattenedSections.sort((a, b) => a.start - b.start);

  const secTopY = frameCfg.isIgSafe916 ? 206 : frameCfg.height <= 720 ? 18 : frameCfg.height <= 900 ? 22 : 34;
  for (let si = 0; si < flattenedSections.length; si++) {
    const sec = flattenedSections[si];
    const nextSec = flattenedSections[si + 1];
    const endTime = nextSec && nextSec.start < sec.end ? Math.max(sec.start + 0.6, nextSec.start - 0.08) : sec.end;
    const startStr = formatAssTime(sec.start);
    const endStr = formatAssTime(endTime);
    const numSafe = escapeAssText(sec.number);
    const labelSafe = escapeAssText(sec.label);
    const pillW = Math.min(590, Math.max(210, Math.round(74 + labelSafe.length * 10.6)));
    const pillH = 44;
    const pillX = 36;
    const pillShape = roundedRectPath(pillW, pillH, 22);
    const circleShape = roundedRectPath(32, 32, 16);

    lines.push(
      `Dialogue: 3,${startStr},${endStr},CardBg,,0,0,0,,{\\an7\\pos(${pillX},${secTopY})\\1c&H0016110F&\\1a&H20&\\3c&H00FFFFFF&\\3a&HE0&\\fad(180,180)\\p1}${pillShape}{\\p0}`
    );
    lines.push(
      `Dialogue: 4,${startStr},${endStr},CardAccent,,0,0,0,,{\\an7\\pos(${pillX + 6},${secTopY + 6})\\1c${brandAss}\\fad(180,180)\\p1}${circleShape}{\\p0}`
    );
    lines.push(
      `Dialogue: 5,${startStr},${endStr},SecNum,,0,0,0,,{\\an5\\pos(${pillX + 22},${secTopY + 22})\\fad(180,180)}${numSafe}`
    );
    lines.push(
      `Dialogue: 5,${startStr},${endStr},SecLabel,,0,0,0,,{\\an4\\pos(${pillX + 50},${secTopY + 22})\\fad(180,180)}${labelSafe}`
    );
  }

  // 4. Subtle Ending CTA text treatment (clean small pill above captions, final ~2.6s)
  if (editPlan.endingCta?.enabled && editPlan.endingCta.text.trim().length > 0 && outputDurationSec > 3.5) {
    const ctaDur = Math.min(outputDurationSec * 0.35, Math.max(1.5, (editPlan.endingCta.durationSec || 2.6) / safeSpeed));
    const ctaStart = Math.max(0, outputDurationSec - ctaDur);
    const ctaText = escapeAssText(editPlan.endingCta.text.trim().slice(0, 68));
    const ctaW = Math.min(620, Math.max(260, Math.round(ctaText.length * 10.2 + 44)));
    const ctaH = 44;
    const ctaX = Math.round((720 - ctaW) / 2);
    const ctaY = frameCfg.height - marginV - 108;
    const ctaShape = roundedRectPath(ctaW, ctaH, 12);

    lines.push(
      `Dialogue: 3,${formatAssTime(ctaStart)},${formatAssTime(outputDurationSec)},CardBg,,0,0,0,,{\\an7\\pos(${ctaX},${ctaY})\\1c&H0016110F&\\1a&H1C&\\3c&H000AD6FF&\\3a&HA8&\\fad(220,180)\\p1}${ctaShape}{\\p0}`
    );
    lines.push(
      `Dialogue: 5,${formatAssTime(ctaStart)},${formatAssTime(outputDurationSec)},EndCta,,0,0,0,,{\\an5\\pos(360,${ctaY + Math.round(ctaH / 2)})\\fad(220,180)}${ctaText}`
    );
  }

  fs.writeFileSync(assPath, header + lines.join('\n') + '\n', 'utf8');
}

export const DEFAULT_AUDIO_MASTERING: AudioMasteringSettings = {
  denoiseStrength: 'strong',
  echoReduction: 'strong',
  removeRumble: true,
  voicePresenceBoost: true,
  loudnessTargetLufs: -14,
  rationale: 'Removes room echo, reverb tails, and background noise for clean studio voice.',
};

export function getAudioCleanSignature(audio: AudioMasteringSettings): string {
  const echo = audio.echoReduction ?? 'strong';
  const denoise = audio.denoiseStrength ?? 'medium';
  const rumble = audio.removeRumble ? 1 : 0;
  const presence = audio.voicePresenceBoost ? 1 : 0;
  const lufs = Math.max(-20, Math.min(-10, Math.round(audio.loudnessTargetLufs || -14)));
  return `v2_${echo}_${denoise}_${rumble}_${presence}_${lufs}`;
}

export async function measureAudioMeanDb(mediaPath: string): Promise<number> {
  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      ['-i', mediaPath, '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
      { maxBuffer: 10 * 1024 * 1024 }
    );
    const match = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
    if (match) {
      const val = Number(match[1]);
      if (Number.isFinite(val)) {
        return Math.max(-42, Math.min(-10, val));
      }
    }
  } catch {
    // Fall back to typical talking-head RMS level
  }
  return -20;
}

export function buildVoiceCleanFilterChain(
  audio: AudioMasteringSettings,
  sourceMeanDb = -20
): string {
  const filters: string[] = ['aresample=48000'];
  const echoLevel = audio.echoReduction ?? 'strong';
  const denoiseLevel = audio.denoiseStrength ?? 'medium';
  const safeMeanDb = Math.max(-42, Math.min(-10, sourceMeanDb));

  // 1. Sub-bass boom & distant high-frequency room splash suppression
  if (echoLevel === 'strong') {
    filters.push('highpass=f=115:poles=2');
    filters.push('lowpass=f=10500:poles=2');
  } else if (echoLevel === 'medium') {
    filters.push('highpass=f=100:poles=2');
    filters.push('lowpass=f=11500:poles=2');
  } else if (audio.removeRumble) {
    filters.push('highpass=f=85:poles=2');
  }

  // 2. De-box EQ: attenuate hollow room resonances that cause echo/bath-tub sound
  if (echoLevel === 'strong') {
    filters.push('equalizer=f=280:t=q:w=1.3:g=-4.0');
    filters.push('equalizer=f=580:t=q:w=1.6:g=-3.0');
  } else if (echoLevel === 'medium') {
    filters.push('equalizer=f=280:t=q:w=1.4:g=-3.0');
    filters.push('equalizer=f=580:t=q:w=1.8:g=-2.0');
  } else if (echoLevel === 'light') {
    filters.push('equalizer=f=280:t=q:w=1.5:g=-1.8');
  }

  // 3. Adaptive FFT spectral denoise + residual tail floor tracking (lowers reverb bed before gating)
  const effectiveDenoise =
    denoiseLevel === 'off'
      ? echoLevel === 'strong'
        ? 'light'
        : 'off'
      : denoiseLevel;

  if (effectiveDenoise !== 'off') {
    const nrMap = {
      light: 'nr=10:nf=-32:tn=1:tr=1',
      medium: 'nr=16:nf=-28:tn=1:tr=1',
      strong: 'nr=22:nf=-24:tn=1:tr=1',
    };
    filters.push(`afftdn=${nrMap[effectiveDenoise]}`);
  }

  // 4. Auto-calibrated downward expander (suppresses room echo tails between words without clipping speech)
  if (echoLevel !== 'off') {
    const cfg =
      echoLevel === 'strong'
        ? { offsetDb: -10, ratio: 5.0, range: 0.06, attack: 6, release: 130, knee: 4 }
        : echoLevel === 'medium'
          ? { offsetDb: -14, ratio: 3.5, range: 0.14, attack: 8, release: 160, knee: 5 }
          : { offsetDb: -17, ratio: 2.5, range: 0.25, attack: 10, release: 185, knee: 6 };
    const threshDb = Math.max(-50, Math.min(-18, safeMeanDb + cfg.offsetDb));
    const threshLinear = Math.pow(10, threshDb / 20).toFixed(5);
    filters.push(
      `agate=mode=downward:threshold=${threshLinear}:ratio=${cfg.ratio}:range=${cfg.range}:attack=${cfg.attack}:release=${cfg.release}:knee=${cfg.knee}:detection=rms`
    );
  }

  // 5. Presence clarity + de-esser so crisp speech stays forward without harsh room sibilance
  if (audio.voicePresenceBoost) {
    if (echoLevel === 'off') {
      filters.push('equalizer=f=240:t=q:w=1.2:g=-2.5');
    }
    filters.push('equalizer=f=3200:t=q:w=1.3:g=2.8');
    filters.push('deesser=i=0.45:m=0.45:f=0.55');
  }

  // 6. Controlled compression (gentle makeup so quiet room echo tails aren't pumped back up)
  filters.push('acompressor=threshold=-18dB:ratio=2.4:attack=12:release=135:makeup=1.4');
  return filters.join(',');
}

/**
 * Generates a stream-copied clean-audio MP4 for instant, glitch-free live preview
 * with exact echo removal matching the final downloaded MP4.
 */
export async function buildCleanPreviewVideo(
  masterPath: string,
  cleanPreviewPath: string,
  audio: AudioMasteringSettings
): Promise<string> {
  const sig = getAudioCleanSignature(audio);
  const sigPath = `${cleanPreviewPath}.sig`;
  const tempOut = `${cleanPreviewPath}.${process.pid}.${Date.now()}.tmp.mp4`;

  const meanDb = await measureAudioMeanDb(masterPath);
  const voiceChain = buildVoiceCleanFilterChain(audio, meanDb);
  const targetLufs = Math.max(-20, Math.min(-10, audio.loudnessTargetLufs || -14));
  // Subtle makeup matching target loudness without loudnorm's 192kHz oversampling latency
  const previewGainDb = Math.max(-3, Math.min(5, (targetLufs - (-14)) + (meanDb < -22 ? (-20 - meanDb) * 0.45 : 0)));
  const previewAf = `${voiceChain},volume=${previewGainDb.toFixed(1)}dB,alimiter=limit=0.89:attack=5:release=50`;

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        masterPath,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-c:v',
        'copy',
        '-af',
        previewAf,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-movflags',
        '+faststart',
        tempOut,
      ],
      { maxBuffer: 20 * 1024 * 1024 }
    );
    fs.renameSync(tempOut, cleanPreviewPath);
    fs.writeFileSync(sigPath, sig, 'utf8');
    return sig;
  } catch (err) {
    if (fs.existsSync(tempOut)) {
      fs.unlinkSync(tempOut);
    }
    throw err;
  }
}

export function buildColorFilterChain(grade: ColorGradeSettings): string {
  const lut = computeColorGradeLut(grade, 17);
  const isHormoziStudio = grade.presetName === 'Hormozi Clean Studio';
  const fineSharp = isHormoziStudio ? '0.62' : '0.55';
  const midSharp = isHormoziStudio ? '0.24' : '0.20';

  const chain = [
    lut.ffmpegCurveExpr,
    `eq=saturation=${lut.saturation.toFixed(3)}`,
    `unsharp=3:3:${fineSharp}:3:3:0.0`,
    `unsharp=7:7:${midSharp}:7:7:0.0`,
  ];

  if (grade.vignette > 0.02 && lut.ffmpegVignetteAngle > 0.01) {
    chain.push(`vignette=angle=${lut.ffmpegVignetteAngle.toFixed(3)}`);
  }
  return chain.join(',');
}

export async function renderFinalVideo(
  masterPath: string,
  outputPath: string,
  assPath: string,
  editPlan: EditPlan,
  totalDurationSec: number,
  onProgress: (pct: number, stage: string) => void
): Promise<{ outputDurationSec: number; outputSizeBytes: number }> {
  const speed = Math.max(0.75, Math.min(1.5, editPlan.playbackSpeed ?? 1.0));
  const hasSpeedChange = Math.abs(speed - 1.0) >= 0.005;

  const kept = computeKeptIntervals(totalDurationSec, editPlan.cuts);
  const rawKeptSec = kept.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
  const outputDurationSec = rawKeptSec / speed;

  generateAssFile(editPlan, kept, assPath, outputDurationSec, speed);

  const colorChain = buildColorFilterChain(editPlan.colorGrade);
  const sourceMeanDb = await measureAudioMeanDb(masterPath);
  const voiceCleanBase = buildVoiceCleanFilterChain(editPlan.audioMastering, sourceMeanDb);
  const voiceCleanChain = hasSpeedChange
    ? `${voiceCleanBase},atempo=${speed.toFixed(4)}`
    : voiceCleanBase;
  const targetLufs = Math.max(-20, Math.min(-10, editPlan.audioMastering.loudnessTargetLufs || -14));

  // Build zoom expression scaled to exported playback speed (supports snap & slow_push_104 ramps)
  const enabledZooms = editPlan.zoomCuts.filter((z) => z.enabled);
  const mappedZooms: Array<{ start: number; end: number; scale: number; mode: 'snap' | 'slow_push' }> = [];
  for (const z of enabledZooms) {
    const ranges = remapIntervals(z.startSec, z.endSec, kept);
    for (const r of ranges) {
      mappedZooms.push({
        start: r.start / speed,
        end: r.end / speed,
        scale: Math.max(1.03, Math.min(1.2, z.scale || 1.1)),
        mode: z.mode === 'slow_push' ? 'slow_push' : 'snap',
      });
    }
  }

  let zoomExpr = mappedZooms.reduce((acc, z) => {
    if (z.mode === 'slow_push') {
      const dur = Math.max(0.3, z.end - z.start).toFixed(3);
      const delta = (z.scale - 1.0).toFixed(3);
      return `if(between(t,${z.start.toFixed(2)},${z.end.toFixed(2)}),1+${delta}*((t-${z.start.toFixed(2)})/${dur}),${acc})`;
    }
    return `if(between(t,${z.start.toFixed(2)},${z.end.toFixed(2)}),${z.scale.toFixed(2)},${acc})`;
  }, '1');

  if (
    editPlan.hookPackage?.enabled &&
    editPlan.hookPackage.zoomInFrom > 1.02
  ) {
    const hDur = Math.min(
      outputDurationSec,
      Math.max(1.2, (editPlan.hookPackage.durationSec || 2.6) / speed)
    );
    const hScale = Math.min(1.14, editPlan.hookPackage.zoomInFrom).toFixed(3);
    const delta = (Number(hScale) - 1.0).toFixed(3);
    zoomExpr = `if(lt(t,${hDur.toFixed(2)}),${hScale}-(${delta})*(t/${hDur.toFixed(2)}),${zoomExpr})`;
  }

  const frameCfg = getAspectFrameConfig(editPlan);

  let zoomFilter = '';
  if (zoomExpr !== '1') {
    zoomFilter = `,crop=w='iw/(${zoomExpr})':h='ih/(${zoomExpr})':x='(iw-ow)/2':y='(ih-oh)/2':exact=1,scale=${frameCfg.outWidth}:${frameCfg.outHeight}:flags=lanczos`;
  }

  // Prepare optional background music (subtle) and optional whoosh SFX ONLY if explicitly enabled
  const audioCacheDir = path.join(os.tmpdir(), 'cutcraft-studio', '_audio');
  const useMusic =
    Boolean(editPlan.backgroundMusic?.enabled) &&
    editPlan.backgroundMusic?.track !== 'none';

  const sfxCues: SfxCueEvent[] = [];
  if (editPlan.hookPackage?.enabled && editPlan.hookPackage?.whooshSfx) {
    sfxCues.push({ type: 'whoosh', timeSec: 0, gain: 0.35 });
  }

  const useSfxTrack = sfxCues.length > 0;
  const sfxTrackPath = path.join(path.dirname(outputPath), 'events_sfx_track.wav');

  const inputArgs: string[] = ['-y', '-i', masterPath];
  let musicInputIndex = -1;
  let sfxInputIndex = -1;

  if (useMusic) {
    const track = editPlan.backgroundMusic.track as Exclude<
      EditPlan['backgroundMusic']['track'],
      'none'
    >;
    const musicPath = ensureMusicLoopWav(track, path.join(audioCacheDir, `music_${track}.wav`));
    musicInputIndex = inputArgs.filter((a) => a === '-i').length;
    inputArgs.push('-stream_loop', '-1', '-i', musicPath);
  }

  if (useSfxTrack) {
    buildEventSfxTrackWav(sfxTrackPath, outputDurationSec, sfxCues, audioCacheDir);
    sfxInputIndex = inputArgs.filter((a) => a === '-i').length;
    inputArgs.push('-i', sfxTrackPath);
  }

  const speedVideoFilter = hasSpeedChange ? `setpts=(PTS-STARTPTS)/${speed.toFixed(4)},` : '';
  const filterParts: string[] = [];
  let voiceSourceLabel = '[0:a]';
  let baseVideoLabel = '[0:v]';

  if (kept.length === 1 && kept[0].start <= 0.05 && Math.abs(kept[0].end - totalDurationSec) <= 0.2) {
    baseVideoLabel = '[0:v]';
    voiceSourceLabel = '[0:a]';
  } else {
    const segLabels: string[] = [];
    kept.forEach((seg, idx) => {
      const s = seg.start.toFixed(3);
      const e = seg.end.toFixed(3);
      filterParts.push(`[0:v]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[v${idx}]`);
      filterParts.push(`[0:a]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS[a${idx}]`);
      segLabels.push(`[v${idx}][a${idx}]`);
    });
    filterParts.push(
      `${segLabels.join('')}concat=n=${kept.length}:v=1:a=1[vcat][acat]`
    );
    baseVideoLabel = '[vcat]';
    voiceSourceLabel = '[acat]';
  }

  const postScaleChain = zoomFilter ? `${zoomFilter.slice(1)},${colorChain}` : colorChain;

  if (frameCfg.isIgSafe916) {
    // Place crisp 1080×1350 (4:5) focal subject crop centered at y=285..1635 over darkened blurred 1080×1920 backdrop
    filterParts.push(
      `${baseVideoLabel}${speedVideoFilter}split[v_bg][v_fg];[v_bg]scale=540:960:flags=bilinear,boxblur=18:3,scale=1080:1920:flags=bilinear,eq=brightness=-0.24[v_bgd];[v_fg]crop=iw:trunc(ih*900/1280/2)*2:0:trunc(ih*95/1280/2)*2,scale=1080:1350:flags=lanczos[v_fgc];[v_bgd][v_fgc]overlay=0:285,${postScaleChain},ass=${assPath},fps=30,format=yuv420p[vout]`
    );
  } else {
    filterParts.push(
      `${baseVideoLabel}${speedVideoFilter}${frameCfg.cropFilter}${postScaleChain},ass=${assPath},fps=30,format=yuv420p[vout]`
    );
  }

  // Audio mix: cleaned voice + sidechain-ducked music + frame-synced SFX, mastered to -2.5 dBTP headroom
  if (!useMusic && !useSfxTrack) {
    filterParts.push(
      `${voiceSourceLabel}${voiceCleanChain},loudnorm=I=${targetLufs}:TP=-2.5:LRA=9[aout]`
    );
  } else {
    filterParts.push(`${voiceSourceLabel}${voiceCleanChain}[avoice_clean]`);
    const mixInputs: string[] = [];

    if (useMusic) {
      const vol = Math.max(0.05, Math.min(0.45, editPlan.backgroundMusic.volume || 0.18));
      const fadeOutStart = Math.max(0, outputDurationSec - 0.8).toFixed(2);
      filterParts.push(
        `[${musicInputIndex}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${outputDurationSec.toFixed(
          3
        )},asetpts=PTS-STARTPTS,volume=${vol.toFixed(3)},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutStart}:d=0.75[music_raw]`
      );

      if (editPlan.backgroundMusic.autoDucking) {
        filterParts.push('[avoice_clean]asplit=2[avoice_mix][avoice_sc]');
        mixInputs.push('[avoice_mix]');
        filterParts.push(
          '[music_raw][avoice_sc]sidechaincompress=threshold=0.025:ratio=6:attack=25:release=380[music_ducked]'
        );
        mixInputs.push('[music_ducked]');
      } else {
        mixInputs.push('[avoice_clean]');
        mixInputs.push('[music_raw]');
      }
    } else {
      mixInputs.push('[avoice_clean]');
    }

    if (useSfxTrack) {
      filterParts.push(
        `[${sfxInputIndex}:a]aresample=48000,aformat=channel_layouts=stereo[asfx_events]`
      );
      mixInputs.push('[asfx_events]');
    }

    filterParts.push(
      `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:normalize=0,loudnorm=I=${targetLufs}:TP=-2.5:LRA=9[aout]`
    );
  }

  const filterComplex = filterParts.join(';');

  onProgress(10, 'Applying 3s hook, safe-zone graphics, frame SFX, and -2.5 dBTP mastering');

  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn('ffmpeg', [
        ...inputArgs,
        '-filter_complex',
        filterComplex,
        '-map',
        '[vout]',
        '-map',
        '[aout]',
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '17',
        '-profile:v',
        'high',
        '-level',
        '4.1',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        outputPath,
      ]);

      let stderrTail = '';
      proc.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-1500);
      });

      proc.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        const match = text.match(/out_time_us=(\d+)/);
        if (match && outputDurationSec > 0) {
          const outSec = Number(match[1]) / 1_000_000;
          const pct = Math.min(96, Math.max(12, Math.round((outSec / outputDurationSec) * 90) + 6));
          onProgress(
            pct,
            `Rendering hook, captions, music mix, and ${editPlan.aspectRatio ?? '9:16'} MP4`
          );
        }
      });

      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`FFmpeg export failed (exit ${code}): ${stderrTail}`));
        }
      });
    });
  } finally {
    if (fs.existsSync(sfxTrackPath)) {
      fs.unlinkSync(sfxTrackPath);
    }
  }

  const stat = fs.statSync(outputPath);
  onProgress(100, 'Export complete');

  return {
    outputDurationSec,
    outputSizeBytes: stat.size,
  };
}

export interface AudioChunkMeta {
  index: number;
  filePath: string;
  startOffsetSec: number;
  durationSec: number;
}

/**
 * Splits a long video's audio track into lightweight mono 16kHz 24kbps MP3 chunks
 * (~0.9 MB per 5-minute segment) in a single fast FFmpeg pass without decoding video frames.
 */
export async function extractAudioChunksForLongVideo(
  sourcePath: string,
  chunkDir: string,
  totalDurationSec: number,
  chunkDurationSec = 300
): Promise<AudioChunkMeta[]> {
  fs.mkdirSync(chunkDir, { recursive: true });
  for (const name of fs.readdirSync(chunkDir)) {
    if (name.endsWith('.mp3')) {
      fs.unlinkSync(path.join(chunkDir, name));
    }
  }

  const pattern = path.join(chunkDir, 'chunk_%03d.mp3');
  await execFileAsync('ffmpeg', [
    '-y',
    '-i',
    sourcePath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-b:a',
    '24k',
    '-f',
    'segment',
    '-segment_time',
    String(chunkDurationSec),
    '-reset_timestamps',
    '1',
    pattern,
  ]);

  const files = fs
    .readdirSync(chunkDir)
    .filter((f) => /^chunk_\d{3}\.mp3$/.test(f))
    .sort();

  const chunks: AudioChunkMeta[] = [];
  for (let i = 0; i < files.length; i++) {
    const filePath = path.join(chunkDir, files[i]);
    const startOffsetSec = i * chunkDurationSec;
    const probed = await probeVideo(filePath).catch(() => ({
      durationSec: Math.min(chunkDurationSec, Math.max(1, totalDurationSec - startOffsetSec)),
      width: 0,
      height: 0,
      hasAudio: true,
    }));
    chunks.push({
      index: i,
      filePath,
      startOffsetSec,
      durationSec: probed.durationSec,
    });
  }

  return chunks;
}

/**
 * Extracts a frame-accurate short clip slice from a long source video using fast input seeking.
 * Uses superfast CRF 18 so boundaries are exact, audio stays in sync, and browser scrubbing is instant.
 */
export async function extractClipSlice(
  sourcePath: string,
  outputPath: string,
  startSec: number,
  endSec: number
): Promise<void> {
  const safeStart = Math.max(0, startSec);
  const duration = Math.max(1, endSec - safeStart);
  const tmpOut = `${outputPath}.tmp.mp4`;
  if (fs.existsSync(tmpOut)) {
    fs.unlinkSync(tmpOut);
  }

  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-ss',
      safeStart.toFixed(3),
      '-i',
      sourcePath,
      '-t',
      duration.toFixed(3),
      '-c:v',
      'libx264',
      '-preset',
      'superfast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-ar',
      '48000',
      '-movflags',
      '+faststart',
      tmpOut,
    ]);
    fs.renameSync(tmpOut, outputPath);
  } catch (err) {
    if (fs.existsSync(tmpOut)) {
      fs.unlinkSync(tmpOut);
    }
    throw err;
  }
}
