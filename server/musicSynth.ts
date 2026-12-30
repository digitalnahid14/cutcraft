import fs from 'fs';
import path from 'path';
import type { MusicMoodTrack } from '../src/types/editor.ts';

const SAMPLE_RATE = 44100;

function writeStereoWav(filePath: string, left: Float32Array, right: Float32Array): void {
  const numSamples = left.length;
  const numChannels = 2;
  const bitsPerSample = 16;
  const byteRate = (SAMPLE_RATE * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = numSamples * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-0.98, Math.min(0.98, left[i]));
    const r = Math.max(-0.98, Math.min(0.98, right[i]));
    buffer.writeInt16LE(Math.round(l * 32767), offset);
    buffer.writeInt16LE(Math.round(r * 32767), offset + 2);
    offset += 4;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buffer);
}

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

interface TrackProfile {
  bpm: number;
  bars: number;
  chords: number[][]; // 4 chords in MIDI notes
  bassline: number[];
  arpNotes: number[];
  hasBeat: boolean;
  kickStrength: number;
  hatStrength: number;
  warmthCutoff: number;
}

const TRACK_PROFILES: Record<Exclude<MusicMoodTrack, 'none'>, TrackProfile> = {
  lofi_creator: {
    bpm: 88,
    bars: 4,
    // Warm Am9 -> Fmaj7 -> Dm9 -> E7sus4
    chords: [
      [57, 60, 64, 67, 71],
      [53, 57, 60, 64, 69],
      [50, 53, 57, 60, 64],
      [52, 57, 59, 64, 67],
    ],
    bassline: [45, 41, 38, 40],
    arpNotes: [72, 76, 79, 83, 76, 72, 74, 79],
    hasBeat: true,
    kickStrength: 0.42,
    hatStrength: 0.08,
    warmthCutoff: 0.14,
  },
  modern_tech: {
    bpm: 104,
    bars: 4,
    // Crisp Cmaj9 -> G6 -> Am9 -> Fmaj9
    chords: [
      [60, 64, 67, 71, 74],
      [55, 59, 62, 64, 67],
      [57, 60, 64, 67, 71],
      [53, 57, 60, 64, 67],
    ],
    bassline: [36, 43, 45, 41],
    arpNotes: [72, 74, 76, 79, 83, 79, 76, 74],
    hasBeat: true,
    kickStrength: 0.36,
    hatStrength: 0.11,
    warmthCutoff: 0.22,
  },
  upbeat_pulse: {
    bpm: 116,
    bars: 4,
    // Energetic Em7 -> Cmaj7 -> G -> Dsus4
    chords: [
      [52, 55, 59, 62, 67],
      [48, 52, 55, 59, 64],
      [55, 59, 62, 67, 71],
      [50, 55, 57, 62, 66],
    ],
    bassline: [40, 36, 43, 38],
    arpNotes: [76, 79, 83, 86, 83, 79, 76, 74],
    hasBeat: true,
    kickStrength: 0.48,
    hatStrength: 0.13,
    warmthCutoff: 0.26,
  },
  minimal_pad: {
    bpm: 76,
    bars: 4,
    // Calm Dmaj9 -> Bm9 -> Gmaj7 -> A6
    chords: [
      [50, 54, 57, 61, 64],
      [47, 50, 54, 57, 61],
      [55, 59, 62, 66, 69],
      [57, 61, 64, 66, 69],
    ],
    bassline: [38, 35, 43, 45],
    arpNotes: [74, 78, 81, 86, 81, 78, 74, 73],
    hasBeat: false,
    kickStrength: 0,
    hatStrength: 0,
    warmthCutoff: 0.11,
  },
};

/**
 * Generates a seamless 4-bar studio background music loop (44.1kHz stereo WAV)
 * tailored to creator voiceovers—warm Rhodes-style pads, soft sub-bass, subtle plucks,
 * and gentle rhythm so it blends smoothly underneath spoken vocals.
 */
export function ensureMusicLoopWav(track: Exclude<MusicMoodTrack, 'none'>, outPath: string): string {
  if (fs.existsSync(outPath)) {
    return outPath;
  }

  const profile = TRACK_PROFILES[track];
  const beatSec = 60 / profile.bpm;
  const barSec = beatSec * 4;
  const loopSec = barSec * profile.bars;
  const totalSamples = Math.floor(loopSec * SAMPLE_RATE);

  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  // Deterministic pseudo-random for soft hi-hat / vinyl air
  let seed = 1337;
  const nextNoise = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 2 - 1;
  };

  let lpL = 0;
  let lpR = 0;
  const alpha = profile.warmthCutoff;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const barPos = t / barSec;
    const barIdx = Math.min(profile.bars - 1, Math.floor(barPos));
    const inBar = (barPos - barIdx) * barSec; // 0 .. barSec
    const beatInBar = inBar / beatSec; // 0 .. 4
    const beatFrac = beatInBar - Math.floor(beatInBar);

    const chord = profile.chords[barIdx];
    const bassMidi = profile.bassline[barIdx];

    // Smooth chord envelope across bar (fade in/out near bar boundaries for zero clicks)
    const chordEnv =
      Math.min(1, inBar / 0.08) *
      Math.min(1, (barSec - inBar) / 0.08) *
      (0.72 + 0.28 * Math.sin((inBar / barSec) * Math.PI));

    // Gentle sidechain pump on quarter-note beats if beat enabled
    const sidechain = profile.hasBeat ? 0.65 + 0.35 * Math.min(1, beatFrac * 2.4) : 1.0;

    // Warm Rhodes-like FM/additive pad chord with subtle stereo detune
    let padL = 0;
    let padR = 0;
    for (let n = 0; n < chord.length; n++) {
      const freq = midiToHz(chord[n]);
      const detuneL = 1 - 0.0018 * ((n % 2) * 2 - 1);
      const detuneR = 1 + 0.0018 * ((n % 2) * 2 - 1);
      const phaseL = 2 * Math.PI * freq * detuneL * t;
      const phaseR = 2 * Math.PI * freq * detuneR * t;
      // Fundamental + soft 2nd harmonic
      const oscL = Math.sin(phaseL) * 0.78 + Math.sin(phaseL * 2) * 0.14;
      const oscR = Math.sin(phaseR) * 0.78 + Math.sin(phaseR * 2) * 0.14;
      padL += oscL;
      padR += oscR;
    }
    padL = (padL / chord.length) * chordEnv * sidechain * 0.34;
    padR = (padR / chord.length) * chordEnv * sidechain * 0.34;

    // Soft warm sub-bass
    const bassFreq = midiToHz(bassMidi);
    const bassEnv = Math.min(1, inBar / 0.04) * Math.exp(-inBar * 0.45);
    const bassSample =
      (Math.sin(2 * Math.PI * bassFreq * t) * 0.85 +
        Math.sin(2 * Math.PI * bassFreq * 2 * t) * 0.12) *
      bassEnv *
      sidechain *
      0.3;

    // Subtle melodic pluck arpeggio (eighth notes)
    const eighthSec = beatSec / 2;
    const eighthIdx = Math.floor(t / eighthSec);
    const inEighth = t - eighthIdx * eighthSec;
    const arpMidi = profile.arpNotes[eighthIdx % profile.arpNotes.length];
    const arpFreq = midiToHz(arpMidi);
    const arpEnv = Math.exp(-inEighth * 7.5) * Math.min(1, inEighth / 0.006);
    const pan = eighthIdx % 2 === 0 ? 0.68 : 0.32;
    const arpVal = Math.sin(2 * Math.PI * arpFreq * t) * arpEnv * 0.11;

    // Soft lo-fi kick on beats 1 and 3, soft shaker/hat on offbeats
    let drums = 0;
    if (profile.hasBeat) {
      const beatIndex = Math.floor(beatInBar);
      const beatTime = beatInBar * beatSec - beatIndex * beatSec;
      if ((beatIndex === 0 || beatIndex === 2) && beatTime < 0.18) {
        const kickFreq = 46 + 95 * Math.exp(-beatTime * 34);
        const kickEnv = Math.exp(-beatTime * 18) * Math.min(1, beatTime / 0.003);
        drums += Math.sin(2 * Math.PI * kickFreq * beatTime) * kickEnv * profile.kickStrength;
      }
      // Subtle off-beat brush/shaker
      const halfBeat = (beatInBar * 2) % 1;
      const halfTime = (halfBeat * beatSec) / 2;
      if (Math.floor(beatInBar * 2) % 2 === 1 && halfTime < 0.05) {
        const hatEnv = Math.exp(-halfTime * 90);
        drums += nextNoise() * hatEnv * profile.hatStrength;
      }
    }

    const mixL = padL + bassSample + arpVal * (1 - pan * 0.5) + drums;
    const mixR = padR + bassSample + arpVal * (0.5 + pan * 0.5) + drums;

    // Gentle low-pass smoothing for warm studio feel that never clashes with vocal sibilance
    lpL += alpha * (mixL - lpL);
    lpR += alpha * (mixR - lpR);

    left[i] = lpL;
    right[i] = lpR;
  }

  // Seamless crossfade at loop edges (15ms)
  const fadeSamples = Math.floor(0.015 * SAMPLE_RATE);
  for (let i = 0; i < fadeSamples; i++) {
    const g = i / fadeSamples;
    left[i] *= g;
    right[i] *= g;
    left[totalSamples - 1 - i] *= g;
    right[totalSamples - 1 - i] *= g;
  }

  writeStereoWav(outPath, left, right);
  return outPath;
}

/**
 * Generates a crisp 0.75s opening hook whoosh + soft chime accent WAV
 * for the first second of the Reel/Short.
 */
export function ensureHookWhooshWav(outPath: string): string {
  if (fs.existsSync(outPath)) {
    return outPath;
  }

  const durationSec = 0.75;
  const totalSamples = Math.floor(durationSec * SAMPLE_RATE);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  let seed = 4242;
  const nextNoise = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 2 - 1;
  };

  let lp = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    // Airy swoosh peaking around 0.22s
    const whooshEnv = Math.sin(Math.min(1, t / 0.45) * Math.PI) * Math.exp(-t * 3.5);
    const noise = nextNoise();
    lp += 0.08 * (noise - lp);

    // Subtle soft pop/chime at 0.16s
    let chime = 0;
    if (t >= 0.15) {
      const ct = t - 0.15;
      chime =
        (Math.sin(2 * Math.PI * 523.25 * ct) * 0.55 +
          Math.sin(2 * Math.PI * 783.99 * ct) * 0.35) *
        Math.exp(-ct * 9.0) *
        Math.min(1, ct / 0.008) *
        0.22;
    }

    const val = lp * whooshEnv * 0.42 + chime;
    left[i] = val;
    right[i] = val;
  }

  writeStereoWav(outPath, left, right);
  return outPath;
}

/**
 * Generates a short crisp UI Pop (0.14s) for motion graphic card entrances.
 * Transient hits cleanly right at frame 0-1 for tight frame sync.
 */
export function ensureUiPopWav(outPath: string): string {
  if (fs.existsSync(outPath)) {
    return outPath;
  }

  const durationSec = 0.14;
  const totalSamples = Math.floor(durationSec * SAMPLE_RATE);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const freq = 340 + 520 * Math.exp(-t * 48);
    const env = Math.min(1, t / 0.002) * Math.exp(-t * 36);
    const click = t < 0.012 ? Math.sin(2 * Math.PI * 1650 * t) * Math.exp(-t * 180) * 0.25 : 0;
    const val = (Math.sin(2 * Math.PI * freq * t) * env * 0.55 + click) * 0.7;
    left[i] = val;
    right[i] = val;
  }

  writeStereoWav(outPath, left, right);
  return outPath;
}

/**
 * Generates a tight 0.32s subtle zoom swish for camera emphasis punch-ins.
 */
export function ensureZoomSwishWav(outPath: string): string {
  if (fs.existsSync(outPath)) {
    return outPath;
  }

  const durationSec = 0.32;
  const totalSamples = Math.floor(durationSec * SAMPLE_RATE);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  let seed = 9182;
  const nextNoise = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 2 - 1;
  };

  let lp = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const env = Math.sin(Math.min(1, t / 0.28) * Math.PI) * Math.exp(-t * 5.2);
    const cutoff = 0.05 + 0.16 * Math.sin(Math.min(1, t / 0.25) * Math.PI);
    lp += cutoff * (nextNoise() - lp);
    const subTone = Math.sin(2 * Math.PI * (140 + 180 * (t / durationSec)) * t) * 0.12;
    const val = (lp * 0.45 + subTone) * env;
    left[i] = val;
    right[i] = val;
  }

  writeStereoWav(outPath, left, right);
  return outPath;
}

function readStereoWavPcm(wavPath: string): { left: Float32Array; right: Float32Array } {
  const buf = fs.readFileSync(wavPath);
  const dataOffset = 44;
  const sampleCount = Math.max(0, Math.floor((buf.length - dataOffset) / 4));
  const left = new Float32Array(sampleCount);
  const right = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    left[i] = buf.readInt16LE(dataOffset + i * 4) / 32768;
    right[i] = buf.readInt16LE(dataOffset + i * 4 + 2) / 32768;
  }
  return { left, right };
}

export interface SfxCueEvent {
  type: 'whoosh' | 'pop' | 'swish';
  timeSec: number;
  gain: number;
}

/**
 * Builds a single sample-accurate 44.1kHz stereo SFX bed matching exact 30fps event frames.
 * Merges nearby cues (<0.30s apart for same cue type) so audio never clutters speech.
 */
export function buildEventSfxTrackWav(
  outPath: string,
  durationSec: number,
  cues: SfxCueEvent[],
  cacheDir: string
): string {
  const totalSamples = Math.max(SAMPLE_RATE, Math.ceil(durationSec * SAMPLE_RATE));
  const mixL = new Float32Array(totalSamples);
  const mixR = new Float32Array(totalSamples);

  const whooshPcm = readStereoWavPcm(ensureHookWhooshWav(path.join(cacheDir, 'hook_whoosh.wav')));
  const popPcm = readStereoWavPcm(ensureUiPopWav(path.join(cacheDir, 'ui_pop.wav')));
  const swishPcm = readStereoWavPcm(ensureZoomSwishWav(path.join(cacheDir, 'zoom_swish.wav')));

  const lastTimeByType: Record<string, number> = {};
  const sorted = [...cues].sort((a, b) => a.timeSec - b.timeSec);

  for (const cue of sorted) {
    if (cue.timeSec < 0 || cue.timeSec >= durationSec - 0.1) continue;
    const prev = lastTimeByType[cue.type];
    if (prev !== undefined && cue.timeSec - prev < 0.35) continue;
    lastTimeByType[cue.type] = cue.timeSec;

    // Snap cleanly to 30fps frame boundary per sound-sync rules
    const frameIdx = Math.ceil(cue.timeSec * 30);
    const startSample = Math.max(0, Math.round((frameIdx / 30) * SAMPLE_RATE));
    const src = cue.type === 'whoosh' ? whooshPcm : cue.type === 'pop' ? popPcm : swishPcm;
    const len = Math.min(src.left.length, totalSamples - startSample);
    for (let i = 0; i < len; i++) {
      mixL[startSample + i] += src.left[i] * cue.gain;
      mixR[startSample + i] += src.right[i] * cue.gain;
    }
  }

  writeStereoWav(outPath, mixL, mixR);
  return outPath;
}
