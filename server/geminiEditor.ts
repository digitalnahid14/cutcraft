import { GoogleGenAI } from '@google/genai';
import fs from 'fs';
import path from 'path';
import {
  analyzeFrameColorStats,
  detectSpeechAndSilences,
  sliceAudioToBase64,
  type SpeechBurst,
} from './ffmpegPipeline.ts';
import type {
  EditPlan,
  EditorChatMessage,
  LongClipCategory,
  LongClipHighlight,
  LongVideoTargetLength,
  SemanticBeat,
  SemanticIntent,
  SubtitleCue,
  TranscriptBlock,
} from '../src/types/editor.ts';

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Add it in Settings > Secrets to run AI video analysis.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

// Dedicated v1beta client for gemini-3.5-transcribe per SDK guidelines
function getAudioAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Add it in Settings > Secrets to run AI transcription.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

const MODEL_CANDIDATES = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'] as const;

function isTransientApiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('500') ||
    msg.includes('502') ||
    msg.includes('504') ||
    /high demand|temporarily unavailable|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded/i.test(msg)
  );
}

function formatFriendlyApiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID')) {
    return 'Gemini API key is missing or invalid. Check Settings > Secrets and verify GEMINI_API_KEY.';
  }
  if (raw.includes('503') || /high demand|UNAVAILABLE|overloaded/i.test(raw)) {
    return 'AI models are temporarily experiencing high demand (503). Please wait a few seconds and try again.';
  }
  if (raw.includes('429') || raw.includes('RESOURCE_EXHAUSTED')) {
    return 'Gemini API rate limit reached (429). Please wait a moment and try again, or upgrade your key in Settings > Secrets.';
  }
  return raw;
}

async function runInteractionWithFallback(
  ai: GoogleGenAI,
  buildParams: (model: string) => Parameters<GoogleGenAI['interactions']['create']>[0]
): Promise<{ output_text?: string }> {
  let lastError: unknown;

  for (const model of MODEL_CANDIDATES) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await ai.interactions.create({
          ...buildParams(model),
          stream: false,
        });
        return res as { output_text?: string };
      } catch (err) {
        lastError = err;
        if (!isTransientApiError(err)) {
          throw new Error(formatFriendlyApiError(err));
        }
        const delayMs = 1500 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  throw new Error(formatFriendlyApiError(lastError));
}

async function transcribeSingleSlice(
  audioAi: GoogleGenAI,
  fallbackAi: GoogleGenAI,
  audioBase64: string,
  nicheContext?: string
): Promise<string> {
  const vocabHint = nicheContext
    ? ` Topic context (for spelling/pronunciation only—never add words not spoken): ${nicheContext}.`
    : '';
  const transcribePrompt = `Transcribe the exact spoken words in this clip verbatim with punctuation. If there is only background noise or silence, return an empty string.${vocabHint}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            mime_type: 'audio/mp3',
            data: audioBase64,
          },
          {
            type: 'text',
            text: transcribePrompt,
          },
        ],
        stream: false,
        store: false,
      });
      return ((res as { output_text?: string }).output_text ?? '').trim();
    } catch (err) {
      if (!isTransientApiError(err) && attempt === 0) {
        // Fallback to general multimodal flash lite if transcribe model errors
        break;
      }
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }

  // Fallback path using general multimodal model
  try {
    const res = await runInteractionWithFallback(fallbackAi, (model) => ({
      model,
      input: [
        {
          type: 'audio',
          mime_type: 'audio/mp3',
          data: audioBase64,
        },
        {
          type: 'text',
          text: `Return ONLY the exact verbatim spoken words in this audio clip with punctuation. No commentary. If silent, return empty.${vocabHint}`,
        },
      ],
      store: false,
    }));
    return (res.output_text ?? '').trim();
  } catch {
    return '';
  }
}

interface BurstWindow {
  startSec: number;
  endSec: number;
  bursts: SpeechBurst[];
}

function groupSpeechBursts(bursts: SpeechBurst[]): BurstWindow[] {
  const windows: BurstWindow[] = [];
  for (const b of bursts) {
    const last = windows[windows.length - 1];
    if (
      last &&
      b.startSec - last.endSec <= 0.65 &&
      b.endSec - last.startSec <= 10.0
    ) {
      last.endSec = b.endSec;
      last.bursts.push(b);
    } else {
      windows.push({
        startSec: b.startSec,
        endSec: b.endSec,
        bursts: [b],
      });
    }
  }
  return windows;
}

/**
 * Splits verbatim text from a short <=10s speech window into clean 3-7 word sentence-case subtitle cues
 * mapped proportionally onto the active acoustic speech bursts (skipping internal breath gaps).
 */
function buildAcousticAlignedCues(
  windowIndex: number,
  win: BurstWindow,
  transcriptText: string
): SubtitleCue[] {
  const cleaned = transcriptText
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .replace(/\[.*?\]/g, '')
    .trim();
  if (!cleaned) return [];

  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  // Group into readable 3-7 word phrases respecting clause boundaries and never leaving dangling short words
  const NO_BREAK_AFTER = new Set([
    'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'from', 'by',
    'and', 'or', 'but', 'my', 'your', 'our', 'their', 'this', 'that', 'is', 'are', 'was',
    'will', 'can', 'not', 'no', 'if', 'so', 'as', 'into',
  ]);
  const phrases: string[] = [];
  let current: string[] = [];
  for (let wi = 0; wi < words.length; wi++) {
    const w = words[wi];
    const cleanLower = w.replace(/[^a-zA-Z0-9']/g, '').toLowerCase();
    current.push(w);
    const endsSentence = /[.!?]$/.test(w);
    const endsClause = /[,;:]$/.test(w);
    const isDangling = NO_BREAK_AFTER.has(cleanLower);
    const remainingWords = words.length - 1 - wi;

    if (
      (endsSentence && current.length >= 2) ||
      (endsClause && current.length >= 3 && remainingWords >= 2) ||
      (current.length >= 5 && !isDangling && remainingWords >= 3) ||
      current.length >= 7
    ) {
      phrases.push(current.join(' '));
      current = [];
    }
  }
  if (current.length > 0) {
    if (current.length <= 2 && phrases.length > 0 && phrases[phrases.length - 1].split(/\s+/).length + current.length <= 7) {
      phrases[phrases.length - 1] += ' ' + current.join(' ');
    } else {
      phrases.push(current.join(' '));
    }
  }

  // Active speech timeline across bursts inside this window
  const totalSpeechDur = win.bursts.reduce((s, b) => s + (b.endSec - b.startSec), 0);
  if (totalSpeechDur <= 0.15) return [];

  const mapSpeechOffsetToRawTime = (speechOffset: number): number => {
    let remaining = Math.max(0, Math.min(totalSpeechDur, speechOffset));
    for (const b of win.bursts) {
      const bDur = b.endSec - b.startSec;
      if (remaining <= bDur + 0.0001) {
        return Number((b.startSec + remaining).toFixed(2));
      }
      remaining -= bDur;
    }
    return win.endSec;
  };

  const weights = phrases.map((p) => Math.max(3, p.replace(/\s+/g, '').length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  const cues: SubtitleCue[] = [];
  let speechCursor = 0;

  phrases.forEach((phrase, idx) => {
    const dur = (weights[idx] / totalWeight) * totalSpeechDur;
    const rawStart = mapSpeechOffsetToRawTime(speechCursor);
    const rawEnd = mapSpeechOffsetToRawTime(speechCursor + dur);
    speechCursor += dur;

    if (rawEnd > rawStart + 0.08) {
      cues.push({
        id: `sub_${windowIndex + 1}_${idx + 1}`,
        startSec: rawStart,
        endSec: rawEnd,
        text: phrase,
      });
    }
  });

  return cues;
}

const PLANNER_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    detectedTopic: { type: 'string' },
    suggestedHookTitle: { type: 'string' },
    hookFeedback: { type: 'string' },
    showProgressBar: { type: 'boolean' },
    brandAccentHex: { type: 'string' },
    playbackSpeed: { type: 'number' },
    aspectRatio: {
      type: 'string',
      enum: ['9:16', '4:5', '1:1'],
    },
    igSafeZone: { type: 'boolean' },
    hookPackage: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        headline: { type: 'string' },
        eyebrow: { type: 'string' },
        style: {
          type: 'string',
          enum: ['kinetic_slam', 'alert_card', 'question_badge'],
        },
        zoomInFrom: { type: 'number' },
        whooshSfx: { type: 'boolean' },
        durationSec: { type: 'number' },
      },
      required: ['enabled', 'headline', 'eyebrow', 'style', 'zoomInFrom', 'whooshSfx', 'durationSec'],
    },
    comparisonHeader: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        leftLabel: { type: 'string' },
        rightLabel: { type: 'string' },
      },
      required: ['enabled', 'leftLabel', 'rightLabel'],
    },
    backgroundMusic: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        track: {
          type: 'string',
          enum: ['lofi_creator', 'modern_tech', 'upbeat_pulse', 'minimal_pad', 'none'],
        },
        volume: { type: 'number' },
        autoDucking: { type: 'boolean' },
        rationale: { type: 'string' },
      },
      required: ['enabled', 'track', 'volume', 'autoDucking', 'rationale'],
    },
    cuts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          reason: { type: 'string' },
          category: {
            type: 'string',
            enum: ['silence', 'filler', 'retake', 'off_topic'],
          },
          keep: { type: 'boolean' },
        },
        required: ['id', 'startSec', 'endSec', 'reason', 'category', 'keep'],
      },
    },
    colorGrade: {
      type: 'object',
      properties: {
        presetName: { type: 'string' },
        rationale: { type: 'string' },
        brightness: { type: 'number' },
        contrast: { type: 'number' },
        saturation: { type: 'number' },
        warmth: { type: 'number' },
        vignette: { type: 'number' },
      },
      required: [
        'presetName',
        'rationale',
        'brightness',
        'contrast',
        'saturation',
        'warmth',
        'vignette',
      ],
    },
    audioMastering: {
      type: 'object',
      properties: {
        denoiseStrength: {
          type: 'string',
          enum: ['off', 'light', 'medium', 'strong'],
        },
        echoReduction: {
          type: 'string',
          enum: ['off', 'light', 'medium', 'strong'],
        },
        removeRumble: { type: 'boolean' },
        voicePresenceBoost: { type: 'boolean' },
        loudnessTargetLufs: { type: 'number' },
        rationale: { type: 'string' },
      },
      required: [
        'denoiseStrength',
        'echoReduction',
        'removeRumble',
        'voicePresenceBoost',
        'loudnessTargetLufs',
        'rationale',
      ],
    },
    subtitleHighlights: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          highlightWord: { type: 'string' },
        },
        required: ['id', 'highlightWord'],
      },
    },
    subtitleStyle: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        theme: {
          type: 'string',
          enum: [
            'digital_nahid',
            'semantic_blue',
            'hormozi_clean',
            'bold_yellow',
            'clean_white',
            'neon_emerald',
            'editorial_dark',
          ],
        },
        animation: {
          type: 'string',
          enum: ['pop', 'slide_fade', 'karaoke'],
        },
        position: {
          type: 'string',
          enum: ['center_chest', 'center_low', 'lower_third'],
        },
      },
      required: ['enabled', 'theme', 'animation', 'position'],
    },
    sectionIndicators: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          number: { type: 'string' },
          label: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['id', 'startSec', 'endSec', 'number', 'label', 'enabled'],
      },
    },
    endingCta: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        text: { type: 'string' },
        durationSec: { type: 'number' },
      },
      required: ['enabled', 'text', 'durationSec'],
    },
    graphics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          type: {
            type: 'string',
            enum: [
              'hook_banner',
              'stat_card',
              'bullet_callout',
              'email_badge',
              'cta_card',
              'step_pill',
              'contrast_split',
              'process_flow',
              'warning_stamp',
            ],
          },
          headline: { type: 'string' },
          subtext: { type: 'string' },
          icon: {
            type: 'string',
            enum: [
              'mail',
              'trending',
              'check',
              'spark',
              'alert',
              'list',
              'clock',
              'eye',
              'gear',
              'code_doc',
              'device_mobile',
            ],
          },
          position: {
            type: 'string',
            enum: ['top_center', 'middle_banner', 'bottom_card'],
          },
          visualStyle: {
            type: 'string',
            enum: ['vector_icon', 'glass_card', 'semantic_card'],
          },
          side: {
            type: 'string',
            enum: ['left', 'center', 'right'],
          },
          semanticIntent: {
            type: 'string',
            enum: [
              'HOOK',
              'STAT_METRIC',
              'LIST_STEP',
              'CONTRAST_MYTH',
              'PROCESS_CONCEPT',
              'WARNING_EXPOSE',
              'EMOTIONAL_STORY',
            ],
          },
          badgeValue: { type: 'string' },
          compareWrong: { type: 'string' },
          compareRight: { type: 'string' },
          processNodes: {
            type: 'array',
            items: { type: 'string' },
          },
          accentTone: {
            type: 'string',
            enum: ['brand', 'alert'],
          },
          enterMs: { type: 'number' },
          exitMs: { type: 'number' },
          enabled: { type: 'boolean' },
        },
        required: [
          'id',
          'startSec',
          'endSec',
          'type',
          'headline',
          'subtext',
          'icon',
          'position',
          'visualStyle',
          'side',
          'enabled',
        ],
      },
    },
    semanticBeats: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          spokenLine: { type: 'string' },
          semanticIntent: {
            type: 'string',
            enum: [
              'HOOK',
              'STAT_METRIC',
              'LIST_STEP',
              'CONTRAST_MYTH',
              'PROCESS_CONCEPT',
              'WARNING_EXPOSE',
              'EMOTIONAL_STORY',
            ],
          },
          cameraAction: {
            type: 'string',
            enum: ['cut', 'hold', 'snap_zoom_110', 'slow_push_104'],
          },
          subtitleChunk: { type: 'string' },
          highlightWord: { type: 'string' },
          graphicSpec: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              type: { type: 'string' },
              onScreenText: { type: 'string' },
              positionZone: { type: 'string' },
              colorToken: { type: 'string' },
              animationDesc: { type: 'string' },
              enterMs: { type: 'number' },
              holdMs: { type: 'number' },
              exitMs: { type: 'number' },
            },
            required: [
              'enabled',
              'type',
              'onScreenText',
              'positionZone',
              'colorToken',
              'animationDesc',
              'enterMs',
              'holdMs',
              'exitMs',
            ],
          },
        },
        required: [
          'id',
          'startSec',
          'endSec',
          'spokenLine',
          'semanticIntent',
          'cameraAction',
          'subtitleChunk',
          'graphicSpec',
        ],
      },
    },
    zoomCuts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          scale: { type: 'number' },
          reason: { type: 'string' },
          mode: {
            type: 'string',
            enum: ['snap', 'slow_push'],
          },
          enabled: { type: 'boolean' },
        },
        required: ['id', 'startSec', 'endSec', 'scale', 'reason', 'enabled'],
      },
    },
  },
  required: [
    'summary',
    'detectedTopic',
    'suggestedHookTitle',
    'hookFeedback',
    'showProgressBar',
    'hookPackage',
    'backgroundMusic',
    'cuts',
    'colorGrade',
    'audioMastering',
    'subtitleHighlights',
    'subtitleStyle',
    'sectionIndicators',
    'endingCta',
    'zoomCuts',
  ],
};

// Full EditPlan schema for directJuniorEditor revisions
const FULL_EDIT_PLAN_SCHEMA = {
  type: 'object',
  properties: {
    ...PLANNER_SCHEMA.properties,
    subtitles: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          text: { type: 'string' },
          highlightWord: { type: 'string' },
        },
        required: ['id', 'startSec', 'endSec', 'text'],
      },
    },
  },
  required: [
    'summary',
    'detectedTopic',
    'suggestedHookTitle',
    'hookFeedback',
    'showProgressBar',
    'hookPackage',
    'backgroundMusic',
    'cuts',
    'colorGrade',
    'audioMastering',
    'subtitles',
    'subtitleStyle',
    'sectionIndicators',
    'endingCta',
    'zoomCuts',
  ],
};

function sanitizeEditPlan(
  raw: EditPlan,
  totalDurationSec: number,
  lockedTranscriptBlocks?: TranscriptBlock[]
): EditPlan {
  const clamp = (n: number, min: number, max: number) =>
    Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min;

  const subtitles = (raw.subtitles ?? [])
    .map((s, idx) => ({
      id: s.id || `sub_${idx + 1}`,
      startSec: clamp(s.startSec, 0, totalDurationSec),
      endSec: clamp(s.endSec, 0, totalDurationSec),
      text: (s.text || '').trim(),
      highlightWord: s.highlightWord?.trim() || undefined,
    }))
    .filter((s) => s.text.length > 0 && s.endSec > s.startSec)
    .sort((a, b) => a.startSec - b.startSec);

  const validIntents = new Set<SemanticIntent>([
    'HOOK',
    'STAT_METRIC',
    'LIST_STEP',
    'CONTRAST_MYTH',
    'PROCESS_CONCEPT',
    'WARNING_EXPOSE',
    'EMOTIONAL_STORY',
  ]);

  const semanticBeats: SemanticBeat[] = (raw.semanticBeats ?? [])
    .map((b, idx) => {
      const startSec = clamp(b.startSec, 0, totalDurationSec);
      const endSec = clamp(b.endSec, startSec, totalDurationSec);
      const intent: SemanticIntent = validIntents.has(b.semanticIntent)
        ? b.semanticIntent
        : 'PROCESS_CONCEPT';
      const isEmotional = intent === 'EMOTIONAL_STORY';
      return {
        id: b.id || `beat_${idx + 1}`,
        startSec: Number(startSec.toFixed(2)),
        endSec: Number(endSec.toFixed(2)),
        spokenLine: (b.spokenLine || '').trim(),
        semanticIntent: intent,
        cameraAction:
          b.cameraAction === 'cut' ||
          b.cameraAction === 'hold' ||
          b.cameraAction === 'snap_zoom_110' ||
          b.cameraAction === 'slow_push_104'
            ? b.cameraAction
            : isEmotional
              ? 'slow_push_104'
              : 'hold',
        subtitleChunk: (b.subtitleChunk || '').trim(),
        highlightWord: b.highlightWord?.trim() || undefined,
        graphicSpec: {
          enabled: isEmotional ? false : Boolean(b.graphicSpec?.enabled),
          type: isEmotional ? 'none' : (b.graphicSpec?.type || 'bullet_callout').trim(),
          onScreenText: isEmotional ? '' : (b.graphicSpec?.onScreenText || '').trim(),
          positionZone: (b.graphicSpec?.positionZone || 'upper_third_safe').trim(),
          colorToken: (b.graphicSpec?.colorToken || (intent === 'WARNING_EXPOSE' ? '#EF4444' : '#0178FF')).trim(),
          animationDesc: (b.graphicSpec?.animationDesc || (isEmotional ? 'none — breathing room' : 'ease-out pop')).trim(),
          enterMs: clamp(b.graphicSpec?.enterMs ?? 200, 0, 1000),
          holdMs: clamp(b.graphicSpec?.holdMs ?? 2200, 0, 12000),
          exitMs: clamp(b.graphicSpec?.exitMs ?? 180, 0, 1000),
        },
      };
    })
    .filter((b) => b.endSec > b.startSec && b.spokenLine.length > 0)
    .sort((a, b) => a.startSec - b.startSec);

  const isEmotionalAt = (startSec: number, endSec: number) =>
    semanticBeats.some(
      (b) =>
        b.semanticIntent === 'EMOTIONAL_STORY' &&
        Math.min(endSec, b.endSec) - Math.max(startSec, b.startSec) >= (endSec - startSec) * 0.5
    );

  // Upper floating graphics/cards & VS headers are intentionally disabled for clean talking-head framing
  const sectionIndicators = (raw.sectionIndicators ?? [])
    .map((sec, idx) => {
      const startSec = clamp(sec.startSec, 0, totalDurationSec);
      const endSec = clamp(sec.endSec, startSec, totalDurationSec);
      const rawNum = String(sec.number ?? '').replace(/[^0-9]/g, '');
      const paddedNum = rawNum ? rawNum.padStart(2, '0').slice(0, 2) : String(idx + 1).padStart(2, '0');
      return {
        id: sec.id || `sec_${idx + 1}`,
        startSec: Number(startSec.toFixed(2)),
        endSec: Number(endSec.toFixed(2)),
        number: paddedNum,
        label: String(sec.label || '').trim().slice(0, 34),
        enabled: sec.enabled ?? true,
      };
    })
    .filter((sec) => sec.label.length > 0 && sec.endSec - sec.startSec >= 0.8)
    .sort((a, b) => a.startSec - b.startSec)
    .slice(0, 6);

  const endingCta = {
    enabled: raw.endingCta?.enabled ?? true,
    text: (raw.endingCta?.text || 'Follow for practical email marketing tips.').trim().slice(0, 72),
    durationSec: clamp(raw.endingCta?.durationSec ?? 2.6, 1.5, 4.5),
  };

  const zoomCuts = (raw.zoomCuts ?? [])
    .map((z, idx) => ({
      id: z.id || `zoom_${idx + 1}`,
      startSec: clamp(z.startSec, 0, totalDurationSec),
      endSec: clamp(z.endSec, 0, totalDurationSec),
      scale: clamp(z.scale ?? 1.1, 1.04, 1.15),
      reason: z.reason || 'Subtle emphasis punch-in',
      mode: z.mode === 'slow_push' ? ('slow_push' as const) : ('snap' as const),
      enabled: z.enabled ?? true,
    }))
    .filter((z) => z.endSec > z.startSec)
    .sort((a, b) => a.startSec - b.startSec);

  const hookHeadline =
    raw.hookPackage?.headline?.trim() || raw.suggestedHookTitle || 'Practical Email Tip';

  const resolvedTheme = raw.subtitleStyle?.theme || 'digital_nahid';
  const resolvedAnim =
    raw.subtitleStyle?.animation || (resolvedTheme === 'digital_nahid' ? 'slide_fade' : 'slide_fade');

  return {
    summary: raw.summary || 'Edited for clean talking-head clarity, tight pacing, and yellow keyword highlights.',
    detectedTopic: raw.detectedTopic || 'Email Marketing Tip',
    suggestedHookTitle: raw.suggestedHookTitle || hookHeadline,
    hookFeedback: raw.hookFeedback || 'Starts straight on the spoken hook with a subtle opening punch-in.',
    showProgressBar: raw.showProgressBar ?? true,
    brandAccentHex: raw.brandAccentHex?.trim() || '#0178FF',
    semanticBeats: semanticBeats.length > 0 ? semanticBeats : undefined,
    playbackSpeed: Number(clamp(raw.playbackSpeed ?? 1.0, 0.75, 1.5).toFixed(2)),
    aspectRatio:
      raw.aspectRatio === '4:5' || raw.aspectRatio === '1:1' ? raw.aspectRatio : '9:16',
    igSafeZone: raw.igSafeZone ?? false,
    transcriptBlocks: lockedTranscriptBlocks ?? raw.transcriptBlocks,
    comparisonHeader: { enabled: false, leftLabel: '', rightLabel: '' },
    hookPackage: {
      enabled: raw.hookPackage?.enabled ?? true,
      headline: hookHeadline.slice(0, 48),
      eyebrow: (raw.hookPackage?.eyebrow?.trim() || 'EMAIL TIP').toUpperCase().slice(0, 20),
      style: raw.hookPackage?.style || 'question_badge',
      zoomInFrom: clamp(raw.hookPackage?.zoomInFrom ?? 1.08, 1.0, 1.12),
      whooshSfx: raw.hookPackage?.whooshSfx ?? false,
      durationSec: clamp(raw.hookPackage?.durationSec ?? 2.6, 1.6, 3.5),
    },
    backgroundMusic: {
      enabled: raw.backgroundMusic?.enabled ?? false,
      track: raw.backgroundMusic?.track || 'minimal_pad',
      volume: clamp(raw.backgroundMusic?.volume ?? 0.1, 0.05, 0.35),
      autoDucking: raw.backgroundMusic?.autoDucking ?? true,
      rationale:
        raw.backgroundMusic?.rationale ||
        'Optional very subtle background bed mixed well below your original voice.',
    },
    cuts: (raw.cuts ?? [])
      .map((c, idx) => ({
        id: c.id || `cut_${idx + 1}`,
        startSec: clamp(c.startSec, 0, totalDurationSec),
        endSec: clamp(c.endSec, 0, totalDurationSec),
        reason: c.reason || 'Dead air / pause',
        category: c.category || 'silence',
        keep: Boolean(c.keep),
      }))
      .filter((c) => c.endSec - c.startSec >= 0.25),
    colorGrade: {
      presetName: raw.colorGrade?.presetName || 'Hormozi Clean Studio',
      rationale:
        raw.colorGrade?.rationale ||
        'Clean studio contrast, lifted midtones, balanced skin tones, and subtle edge vignette.',
      brightness: clamp(raw.colorGrade?.brightness ?? 0.04, -0.25, 0.25),
      contrast: clamp(raw.colorGrade?.contrast ?? 1.12, 0.75, 1.45),
      saturation: clamp(raw.colorGrade?.saturation ?? 1.03, 0.65, 1.45),
      warmth: clamp(raw.colorGrade?.warmth ?? -0.02, -0.3, 0.3),
      vignette: clamp(raw.colorGrade?.vignette ?? 0.13, 0, 0.3),
    },
    audioMastering: {
      denoiseStrength: raw.audioMastering?.denoiseStrength || 'strong',
      echoReduction: raw.audioMastering?.echoReduction || 'strong',
      removeRumble: raw.audioMastering?.removeRumble ?? true,
      voicePresenceBoost: raw.audioMastering?.voicePresenceBoost ?? true,
      loudnessTargetLufs: clamp(raw.audioMastering?.loudnessTargetLufs ?? -14, -20, -10),
      rationale:
        raw.audioMastering?.rationale ||
        'Prioritizes your original voice with echo & noise removal and consistent -14 LUFS loudness.',
    },
    subtitles,
    subtitleStyle: {
      enabled: raw.subtitleStyle?.enabled ?? true,
      theme: resolvedTheme,
      animation: resolvedAnim,
      position: raw.subtitleStyle?.position || 'center_low',
    },
    sectionIndicators,
    endingCta,
    graphics: [],
    zoomCuts,
  };
}

export async function analyzeVideoWithJuniorEditor(params: {
  proxyVideoPath: string;
  proxyAudioPath: string;
  totalDurationSec: number;
  niche: string;
  platform: 'Instagram Reels' | 'YouTube Shorts';
  scriptNotes: string;
  preferredStyle: string;
  onStage?: (stage: string) => void;
}): Promise<EditPlan> {
  const ai = getAiClient();
  const audioAi = getAudioAiClient();

  // Stage 1: Acoustic speech burst & silence detection + frame color/exposure diagnostics in parallel
  params.onStage?.('Measuring lighting, white balance, voice bursts & pauses...');
  const [{ silences, speechBursts }, colorStats] = await Promise.all([
    detectSpeechAndSilences(params.proxyAudioPath, params.totalDurationSec),
    analyzeFrameColorStats(params.proxyVideoPath),
  ]);

  // Stage 2: Transcribe each <=10s speech window in parallel batches using gemini-3.5-transcribe
  const windows = groupSpeechBursts(speechBursts);
  params.onStage?.(
    `Transcribing ${windows.length} synced voice ${windows.length === 1 ? 'segment' : 'segments'}...`
  );
  const tempDir = path.dirname(params.proxyAudioPath);
  const transcriptBlocks: TranscriptBlock[] = [];
  const alignedSubtitles: SubtitleCue[] = [];

  const nicheHint = [params.niche, params.scriptNotes].filter(Boolean).join(' — ').slice(0, 260);
  const BATCH_SIZE = 4;
  for (let i = 0; i < windows.length; i += BATCH_SIZE) {
    const batch = windows.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (win, bIdx) => {
        const wIdx = i + bIdx;
        const slicePath = path.join(tempDir, `slice_${wIdx}.mp3`);
        const b64 = await sliceAudioToBase64(
          params.proxyAudioPath,
          win.startSec,
          win.endSec,
          slicePath
        );
        const text = await transcribeSingleSlice(audioAi, ai, b64, nicheHint);
        return { wIdx, win, text };
      })
    );

    for (const r of results) {
      if (r.text.trim()) {
        transcriptBlocks.push({
          startSec: r.win.startSec,
          endSec: r.win.endSec,
          text: r.text.trim(),
        });
        const cues = buildAcousticAlignedCues(r.wIdx, r.win, r.text);
        alignedSubtitles.push(...cues);
      }
    }
  }

  // Stage 3: Grounded Junior Editor Planner using visual proxy + exact timestamped transcript + silences
  params.onStage?.('Applying Digital Nahid edit plan: pacing, subtitles & titles...');
  const videoBase64 = fs.readFileSync(params.proxyVideoPath).toString('base64');

  const transcriptLines = transcriptBlocks
    .map((b, idx) => `[Block ${idx + 1} | ${b.startSec.toFixed(2)}s - ${b.endSec.toFixed(2)}s]: ${b.text}`)
    .join('\n');

  const silenceLines = silences
    .filter((s) => s.endSec - s.startSec >= 0.55)
    .map((s) => `${s.startSec.toFixed(2)}s - ${s.endSec.toFixed(2)}s (${(s.endSec - s.startSec).toFixed(2)}s pause)`)
    .join('\n');

  const subtitleListForHighlights = alignedSubtitles
    .map((s) => `${s.id} (${s.startSec.toFixed(2)}s-${s.endSec.toFixed(2)}s): "${s.text}"`)
    .join('\n');

  const systemInstruction = `ROLE:
You are a professional short-form video editor specializing in ecommerce marketing, educational content, and personal-brand videos — editing specifically for Digital Nahid (${params.platform}, niche: ${params.niche}).

OVERALL VISUAL IDENTITY (STRICT):
- Talking-head video as the primary visual element (9:16 vertical, clean educational editing).
- White subtitles with bright yellow (#FFD60A) keyword highlights in sentence case.
- Small dark rounded topic title label near the top edge with a small yellow category label.
- Subtle dark pill-shaped section indicators with a small blue (#0178FF) numbered circle ONLY when the content has multiple distinct steps/sections.
- NO cluttered upper floating graphic cards, NO red/green VS comparison headers, NO flashy gaming/meme/glitch effects, NO unnecessary emojis or sound effects.

You are given:
1) Visual video frames (judge lighting, framing, skin tones, and exposure).
2) EXACT acoustically-verified timestamped transcriptBlocks.
3) EXACT FFmpeg-detected silence/pause windows.
4) Pre-aligned 3-7 word subtitle cues (each with an id and exact timestamps).

CRITICAL SYNC RULE:
- NEVER shift, guess, or invent timestamps. Anchor every cut, zoomCut, and sectionIndicator strictly to exact sub-second timestamps in transcriptBlocks.
- Do NOT rewrite subtitles — only return subtitleHighlights picking the genuinely important spoken keyword(s) (1 short word or exact 2-word marketing phrase like "welcome email", "customer trust", "discount", "abandoned cart", "customer retention", "repeat purchase", "conversion") from each cue id. Only highlight words that are actually spoken in that cue. Leave highlightWord empty ("") if a cue has no meaningful keyword.

1. OPENING (FIRST 1-3 SECONDS):
- Start immediately with the speaker's original hook (cut any leading dead air/breath > 0.25s).
- hookPackage: { enabled: true, eyebrow: "<short 1-2 word yellow label e.g. EMAIL TIP / WELCOME FLOW / CONVERSION>", headline: "<concise topic title <= 6 words>", style: "question_badge", zoomInFrom: 1.08, whooshSfx: false, durationSec: 2.6 }.
- NEVER add whoosh sound effects by default.

2. CAMERA & SPEAKER EDITING:
- Keep the speaker's face naturally proportioned as the main visual.
- Normal speaking: 100% scale.
- Important statements: subtle 108%-114% punch-in (zoomCuts mode='snap', scale 1.08 to 1.14) placed ONLY at natural sentence transitions, never randomly.
- Remove long pauses (> 0.35s), mistakes, repeated words, and unnecessary silence with clean jump cuts (keep=false, leave ~0.05s breath cushion).
- Zero shakes, rotations, or dramatic transitions.

3. SUBTITLE DESIGN (VERY IMPORTANT):
- Set subtitleStyle={ enabled: true, theme: 'digital_nahid', animation: 'slide_fade', position: 'center_low' }.
- Sentence case, white text with bright yellow (#FFD60A) ONLY on truly important spoken keywords.
- Smooth subtle fade — NO bouncing, spinning, or word-by-word scaling jumps.

4. SECTION INDICATORS (SUBTLE, NOT EVERY SENTENCE):
- Return sectionIndicators[] ONLY if the video genuinely has 2 or more distinct steps, tips, or sections.
- Start after the opening topic title finishes (>= 2.8s).
- Format: number="01", "02", "03"... and label="<short 2-5 word section title e.g. One Idea, One Action>".
- If the video is one single unified thought, return an empty sectionIndicators array [].

5. UPPER GRAPHICS & COMPARISON HEADER:
- Set comparisonHeader={ enabled: false, leftLabel: "", rightLabel: "" }.
- Return graphics=[] (empty array). Never emit floating upper cards or VS badges.

6. AUDIO:
- Prioritize the original voice.
- audioMastering: denoiseStrength='strong', echoReduction='strong', removeRumble=true, voicePresenceBoost=true, loudnessTargetLufs=-14.
- backgroundMusic: enabled=false by default (or subtle minimal_pad at volume=0.09, autoDucking=true if explicitly requested).

7. COLOR GRADE:
- Apply a crisp creator studio color grade matched to MEASURED COLOR & EXPOSURE DIAGNOSTICS (do NOT leave footage flat/ungraded).
- Pick the best presetName: "Hormozi Clean Studio" (default crisp high-clarity studio look: brightness ~0.04, contrast ~1.12, saturation ~1.03, warmth ~-0.02, vignette ~0.13), "Clean Creator Crisp", "Studio Daylight", or "High-Contrast Editorial".
- Balance yellow/orange indoor casts gently with slightly negative warmth while keeping skin tones healthy and natural.

8. ENDING:
- endingCta: { enabled: true, text: "Follow for practical email marketing tips.", durationSec: 2.6 }.
- Set showProgressBar=true and brandAccentHex='#0178FF'.`;

  const userPrompt = `Total duration: ${params.totalDurationSec.toFixed(2)}s
Creator Niche: ${params.niche}
Target Platform: ${params.platform}
Preferred Aesthetic: ${params.preferredStyle}
Creator Notes: ${params.scriptNotes || 'None provided'}

=== MEASURED COLOR & EXPOSURE DIAGNOSTICS ===
${colorStats.diagnosis}

=== EXACT VERBATIM TRANSCRIPT BLOCKS ===
${transcriptLines || 'No speech detected'}

=== EXACT FFMPEG DETECTED PAUSES ===
${silenceLines || 'None detected'}

=== PRE-ALIGNED SUBTITLE IDS ===
${subtitleListForHighlights || 'None'}`;

  const interaction = await runInteractionWithFallback(ai, (model) => ({
    model,
    system_instruction: systemInstruction,
    input: [
      {
        type: 'video',
        mime_type: 'video/mp4',
        data: videoBase64,
      },
      {
        type: 'text',
        text: userPrompt,
      },
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: PLANNER_SCHEMA,
    },
    store: false,
  }));

  const rawText = interaction.output_text?.trim();
  if (!rawText) {
    throw new Error('AI editor returned an empty response.');
  }

  const planned = JSON.parse(rawText) as Omit<EditPlan, 'subtitles'> & {
    subtitleHighlights?: Array<{ id: string; highlightWord?: string }>;
  };

  // Merge AI-chosen highlightWords onto the exact acoustically-aligned subtitles
  const highlightMap = new Map<string, string>();
  for (const h of planned.subtitleHighlights ?? []) {
    if (h.id && h.highlightWord) {
      highlightMap.set(h.id, h.highlightWord);
    }
  }

  const mergedSubtitles: SubtitleCue[] = alignedSubtitles.map((cue) => ({
    ...cue,
    highlightWord: highlightMap.get(cue.id) || cue.highlightWord,
  }));

  // Guardrail against double-warming footage that objectively has a strong indoor yellow/orange cast
  const warmBias = (colorStats.avgV - 128 - (colorStats.avgU - 128)) / 2;
  const correctedColorGrade = { ...planned.colorGrade };
  if (warmBias > 8.5 && correctedColorGrade.warmth > -0.01) {
    correctedColorGrade.warmth = colorStats.recommendedWarmth;
    if (correctedColorGrade.presetName !== 'Hormozi Clean Studio') {
      correctedColorGrade.presetName = 'Clean Creator Crisp';
    }
    correctedColorGrade.rationale =
      'Gently balanced warm indoor lighting for natural skin tones and clean neutral whites with crisp studio contrast.';
  } else if (correctedColorGrade.warmth < -0.07 && warmBias <= 8.5) {
    correctedColorGrade.warmth = -0.02;
  }
  if (colorStats.highY >= 205 && colorStats.avgY < 135 && correctedColorGrade.brightness < 0.03) {
    correctedColorGrade.brightness = colorStats.recommendedBrightness;
  }
  correctedColorGrade.saturation = Math.min(1.25, Math.max(0.85, correctedColorGrade.saturation));

  const mergedPlan: EditPlan = {
    ...planned,
    aspectRatio: planned.aspectRatio ?? '9:16',
    igSafeZone: planned.igSafeZone ?? params.platform === 'Instagram Reels',
    colorGrade: correctedColorGrade,
    subtitles: mergedSubtitles,
    transcriptBlocks,
  };

  return sanitizeEditPlan(mergedPlan, params.totalDurationSec, transcriptBlocks);
}

const DIRECT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    editorReply: { type: 'string' },
    appliedChanges: {
      type: 'array',
      items: { type: 'string' },
    },
    updatedPlan: FULL_EDIT_PLAN_SCHEMA,
  },
  required: ['editorReply', 'appliedChanges', 'updatedPlan'],
};

export async function directJuniorEditor(params: {
  currentPlan: EditPlan;
  instruction: string;
  niche: string;
  platform: 'Instagram Reels' | 'YouTube Shorts';
  totalDurationSec: number;
  currentTimeSec?: number;
  chatHistory: EditorChatMessage[];
}): Promise<{ editorReply: string; appliedChanges: string[]; updatedPlan: EditPlan }> {
  const ai = getAiClient();

  const historyLines = params.chatHistory
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'Creator' : 'Junior Editor'}: ${m.text}`)
    .join('\n');

  const transcriptContext = (params.currentPlan.transcriptBlocks ?? [])
    .map((b, i) => `[Block ${i + 1} | ${b.startSec.toFixed(2)}s - ${b.endSec.toFixed(2)}s]: ${b.text}`)
    .join('\n');

  const playheadNote =
    typeof params.currentTimeSec === 'number' && Number.isFinite(params.currentTimeSec)
      ? `${Math.max(0, Math.min(params.totalDurationSec, params.currentTimeSec)).toFixed(2)}s`
      : 'Not specified';

  const interaction = await runInteractionWithFallback(ai, (model) => ({
    model,
    system_instruction: `You are the creator's Level-1 Junior Video Editor for ${params.platform} (${params.niche}), editing in the clean educational Digital Nahid visual identity.
You translate plain-English creative notes into exact, clean, non-destructive edits on the EditPlan JSON.

You are given:
1) Ground-truth timestamped transcriptBlocks showing EXACTLY when each phrase was spoken.
2) The creator's current playhead timestamp (useful for phrases like "right here", "at this moment", or "from here").
3) The current EditPlan JSON.
4) Recent chat context and the new instruction.

LEVEL-1 EDITING CAPABILITIES & RULES:
- TIMESTAMP PRECISION: Always anchor cuts, zoomCuts, and sectionIndicators strictly to exact transcriptBlocks timestamps (or the playhead timestamp when the creator says "right here" / "now"). All timestamps must remain between 0 and ${params.totalDurationSec.toFixed(2)} seconds.
- CLEAN VISUAL IDENTITY: Keep the frame clean and focused on the speaker. NEVER enable comparisonHeader (VS badges) and keep graphics=[] (no cluttered upper floating cards).
- OPENING TOPIC TITLE (hookPackage): Update eyebrow (short yellow category tag), headline (short readable topic title <= 6 words), durationSec (1.6-3.5), zoomInFrom (1.00-1.12), whooshSfx (default false).
- SECTION INDICATORS: Add/update/remove sectionIndicators[] (number: "01"/"02"/"03", label: short 2-5 word title, startSec/endSec) when the video moves through distinct steps or points. Do NOT add section indicators on every sentence.
- ENDING CTA: Update endingCta (enabled, text e.g. "Follow for practical email marketing tips.", durationSec 1.5-4.5).
- COLOR GRADING: Full studio color grading is available. Adjust presetName ('Hormozi Clean Studio', 'Clean Creator Crisp', 'Studio Daylight', 'High-Contrast Editorial', or 'Custom Grade') and sliders: brightness (-0.25 to +0.25), contrast (0.75 to 1.45), saturation (0.65 to 1.45), warmth (-0.30 to +0.30), vignette (0 to 0.30). Apply requested looks accurately while keeping skin tones healthy.
- AUDIO & ECHO REMOVAL: Adjust audioMastering.echoReduction ('off' | 'light' | 'medium' | 'strong'), denoiseStrength ('off' | 'light' | 'medium' | 'strong'), removeRumble, voicePresenceBoost, and loudnessTargetLufs (-16 to -12).
- PACING, CUTS & ZOOM: Tighten pauses/mistakes with clean jump cuts (keep=false). Use subtle 108%-114% zoomCuts (mode='snap' or 'slow_push') at natural sentence transitions only. No shakes or dramatic zooms.
- SPEED & FRAMING: Update playbackSpeed (0.75 to 1.5), aspectRatio ('9:16', '4:5', or '1:1'), and igSafeZone.
- SUBTITLES: Default to theme='digital_nahid', animation='slide_fade', position='center_low'. Keep sentence case, 3-7 words per cue, white text with bright yellow (#FFD60A) highlightWord ONLY on genuinely important spoken words. Never invent words not spoken.
- MUSIC: Keep backgroundMusic subtle (enabled=false or volume 0.05-0.16 with autoDucking=true).
- OUTPUT:
  - editorReply: concise 1-2 sentence friendly summary confirming the exact creative change.
  - appliedChanges: 1 to 5 short, concrete bullet strings (under 10 words each, e.g. "Added section 01 at 0:04.2", "Set echo reduction to strong").
  - updatedPlan: complete valid EditPlan JSON with only the relevant fields modified.`,
    input: `=== GROUND-TRUTH TRANSCRIPT TIMESTAMPS ===
${transcriptContext || 'Unavailable — rely on current subtitles timestamps'}

=== CURRENT PLAYHEAD TIME ===
${playheadNote}

=== RECENT CONVERSATION ===
${historyLines || 'None'}

=== CURRENT EDITPLAN JSON ===
${JSON.stringify({ ...params.currentPlan, transcriptBlocks: undefined })}

=== CREATOR INSTRUCTION ===
"${params.instruction}"`,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: DIRECT_RESPONSE_SCHEMA,
    },
    store: false,
  }));

  const rawText = interaction.output_text?.trim();
  if (!rawText) {
    throw new Error('AI editor returned an empty revision.');
  }

  const parsed = JSON.parse(rawText) as {
    editorReply: string;
    appliedChanges?: string[];
    updatedPlan: EditPlan;
  };

  const cleanedChanges = Array.isArray(parsed.appliedChanges)
    ? parsed.appliedChanges
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean)
        .slice(0, 5)
    : [];

  return {
    editorReply: parsed.editorReply || 'Updated your edit plan.',
    appliedChanges: cleanedChanges,
    updatedPlan: sanitizeEditPlan(
      parsed.updatedPlan,
      params.totalDurationSec,
      params.currentPlan.transcriptBlocks
    ),
  };
}

const LONG_HIGHLIGHTS_SCHEMA = {
  type: 'object',
  properties: {
    clips: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          title: { type: 'string' },
          hookQuote: { type: 'string' },
          reason: { type: 'string' },
          category: {
            type: 'string',
            enum: ['Hook', 'Key Tip', 'Story', 'Stat', 'Contrarian', 'Mistake'],
          },
          priority: {
            type: 'number',
            enum: [1, 2, 3],
          },
        },
        required: ['startSec', 'endSec', 'title', 'hookQuote', 'reason', 'category', 'priority'],
      },
    },
  },
  required: ['clips'],
};

const VALID_LONG_CATEGORIES = new Set<LongClipCategory>([
  'Hook',
  'Key Tip',
  'Story',
  'Stat',
  'Contrarian',
  'Mistake',
]);

function targetLengthBounds(len: LongVideoTargetLength): { min: number; max: number; label: string } {
  switch (len) {
    case '30-45s':
      return { min: 24, max: 50, label: '30 to 45 seconds' };
    case '60-90s':
      return { min: 52, max: 96, label: '60 to 90 seconds' };
    case '45-60s':
    default:
      return { min: 36, max: 66, label: '45 to 60 seconds' };
  }
}

export async function findShortHighlightsInChunk(params: {
  chunkFilePath: string;
  chunkIndex: number;
  startOffsetSec: number;
  chunkDurationSec: number;
  niche: string;
  platform: 'Instagram Reels' | 'YouTube Shorts';
  targetLength: LongVideoTargetLength;
  maxPicksInChunk: number;
}): Promise<LongClipHighlight[]> {
  const ai = getAiClient();
  const audioBase64 = fs.readFileSync(params.chunkFilePath).toString('base64');
  const bounds = targetLengthBounds(params.targetLength);

  const interaction = await runInteractionWithFallback(ai, (model) => ({
    model,
    system_instruction: `You are a senior short-form video strategist finding the BEST standalone viral clip moments inside a segment of a longer video for ${params.platform} (${params.niche}).

STRICT RULES:
1. Listen closely to the audio segment (${params.chunkDurationSec.toFixed(1)}s long).
2. Return up to ${params.maxPicksInChunk} standalone moments that work completely on their own with zero extra context.
3. Ideal length for each clip: ${bounds.label} (hard bounds ${bounds.min}s to ${bounds.max}s unless the segment itself is shorter).
4. Start each clip strictly at the beginning of a clear opening hook or statement. End strictly AFTER a complete final thought or takeaway — never cut mid-sentence.
5. Timestamps (startSec, endSec) MUST be relative to THIS audio segment (0 to ${params.chunkDurationSec.toFixed(1)} seconds).
6. Prioritize:
   - priority 1: Strongest scroll-stopping claim, concrete metric/stat, contrarian insight, or vivid story payoff.
   - priority 2: Solid actionable tip or common mistake callout.
   - priority 3: Useful supporting moment.
7. title: punchy 4–8 word short-form title.
8. hookQuote: verbatim first sentence spoken at startSec (<= 14 words).
9. reason: 1 crisp sentence explaining why viewers would stop scrolling and finish watching.
10. If this segment has mostly filler, silence, or low-value banter, return fewer clips (or an empty clips array). Never invent timestamps beyond ${params.chunkDurationSec.toFixed(1)}s.`,
    input: [
      {
        type: 'audio',
        mime_type: 'audio/mp3',
        data: audioBase64,
      },
      {
        type: 'text',
        text: `Analyze this ${params.chunkDurationSec.toFixed(1)}-second audio segment (part ${params.chunkIndex + 1}) and extract the strongest standalone ${params.platform} clips.`,
      },
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: LONG_HIGHLIGHTS_SCHEMA,
    },
    store: false,
  }));

  const rawText = interaction.output_text?.trim();
  if (!rawText) return [];

  let parsed: {
    clips?: Array<{
      startSec?: number;
      endSec?: number;
      title?: string;
      hookQuote?: string;
      reason?: string;
      category?: string;
      priority?: number;
    }>;
  };
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }

  const results: LongClipHighlight[] = [];
  for (let i = 0; i < (parsed.clips ?? []).length; i++) {
    const c = parsed.clips![i];
    const localStart = Math.max(0, Math.min(params.chunkDurationSec - 1, Number(c.startSec) || 0));
    const localEnd = Math.max(
      localStart + 1,
      Math.min(params.chunkDurationSec, Number(c.endSec) || localStart + 35)
    );
    const dur = localEnd - localStart;
    if (dur < 15 || dur > 105) continue;

    const category = VALID_LONG_CATEGORIES.has(c.category as LongClipCategory)
      ? (c.category as LongClipCategory)
      : 'Key Tip';
    const rawPrio = Number(c.priority);
    const priority: 1 | 2 | 3 = rawPrio === 1 ? 1 : rawPrio === 3 ? 3 : 2;

    results.push({
      id: `clip_${params.chunkIndex}_${i}_${Math.round(localStart)}`,
      startSec: Number((params.startOffsetSec + localStart).toFixed(2)),
      endSec: Number((params.startOffsetSec + localEnd).toFixed(2)),
      title: (c.title || 'Highlight Moment').trim().slice(0, 90),
      hookQuote: (c.hookQuote || '').trim().slice(0, 160),
      reason: (c.reason || 'Strong standalone moment with clear value.').trim().slice(0, 220),
      category,
      priority,
    });
  }

  return results;
}

export function rankAndDedupeLongHighlights(
  candidates: LongClipHighlight[],
  targetCount: number,
  totalDurationSec: number
): LongClipHighlight[] {
  const clamped = candidates
    .map((c) => ({
      ...c,
      startSec: Math.max(0, Math.min(totalDurationSec - 10, c.startSec)),
      endSec: Math.max(0, Math.min(totalDurationSec, c.endSec)),
    }))
    .filter((c) => c.endSec - c.startSec >= 15);

  // Sort strongest first for deduplication
  clamped.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.startSec - b.startSec;
  });

  const picked: LongClipHighlight[] = [];
  for (const item of clamped) {
    const overlapsExisting = picked.some((existing) => {
      const overlap = Math.min(existing.endSec, item.endSec) - Math.max(existing.startSec, item.startSec);
      if (overlap <= 0) return false;
      const shortest = Math.min(existing.endSec - existing.startSec, item.endSec - item.startSec);
      return overlap / Math.max(1, shortest) > 0.35;
    });
    if (!overlapsExisting) {
      picked.push(item);
      if (picked.length >= targetCount) break;
    }
  }

  // Return chronologically so review feels natural against the source video
  picked.sort((a, b) => a.startSec - b.startSec);
  return picked;
}
