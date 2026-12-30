import React from 'react';
import {
  Gauge,
  ListOrdered,
  Maximize2,
  Music,
  Plus,
  RefreshCw,
  Scissors,
  Sliders,
  Subtitles,
  Trash2,
  Volume2,
  Zap,
  ZoomIn,
} from 'lucide-react';
import type {
  ColorGradeSettings,
  EditPlan,
  ExportAspectRatio,
  MusicMoodTrack,
  SectionIndicator,
  SubtitleAnimation,
  SubtitlePosition,
  SubtitleTheme,
} from '../types/editor.ts';

export type InspectorTab = 'cuts' | 'color_audio' | 'captions_graphics';

interface InspectorPanelsProps {
  activeTab: InspectorTab;
  editPlan: EditPlan;
  totalDurationSec: number;
  currentTime: number;
  onUpdatePlan: (nextPlan: EditPlan) => void;
  onSeekTo: (sec: number) => void;
  onReanalyzeVoice?: () => void;
  isReanalyzing?: boolean;
}

const COLOR_PRESETS: Array<{
  name: string;
  values: Omit<ColorGradeSettings, 'presetName' | 'rationale'>;
}> = [
  {
    name: 'Hormozi Clean Studio',
    values: { brightness: 0.04, contrast: 1.12, saturation: 1.03, warmth: -0.02, vignette: 0.13 },
  },
  {
    name: 'Clean Creator Crisp',
    values: { brightness: 0.04, contrast: 1.08, saturation: 1.06, warmth: -0.02, vignette: 0.08 },
  },
  {
    name: 'Studio Daylight',
    values: { brightness: 0.05, contrast: 1.06, saturation: 1.05, warmth: 0.0, vignette: 0.05 },
  },
  {
    name: 'High-Contrast Editorial',
    values: { brightness: 0.02, contrast: 1.15, saturation: 1.06, warmth: 0.0, vignette: 0.12 },
  },
];

const MUSIC_TRACK_OPTIONS: Array<{
  id: Exclude<MusicMoodTrack, 'none'>;
  label: string;
  desc: string;
}> = [
  { id: 'modern_tech', label: 'Modern Business Tech', desc: '104 BPM · Clean marketing & SaaS groove' },
  { id: 'lofi_creator', label: 'Lo-Fi Creator Groove', desc: '88 BPM · Warm personal-brand Rhodes' },
  { id: 'upbeat_pulse', label: 'Upbeat Reels Pulse', desc: '116 BPM · High-energy hook & tips beat' },
  { id: 'minimal_pad', label: 'Minimal Focus Pad', desc: '76 BPM · Calm storytelling ambient bed' },
];

function formatRange(start: number, end: number): string {
  const fmt = (s: number) => {
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
  };
  return `${fmt(start)} – ${fmt(end)}`;
}

export function InspectorPanels({
  activeTab,
  editPlan,
  totalDurationSec,
  currentTime,
  onUpdatePlan,
  onSeekTo,
  onReanalyzeVoice,
  isReanalyzing,
}: InspectorPanelsProps) {
  const toggleCut = (id: string) => {
    onUpdatePlan({
      ...editPlan,
      cuts: editPlan.cuts.map((c) => (c.id === id ? { ...c, keep: !c.keep } : c)),
    });
  };

  const removeCutEntry = (id: string) => {
    onUpdatePlan({
      ...editPlan,
      cuts: editPlan.cuts.filter((c) => c.id !== id),
    });
  };

  const addCutAtPlayhead = () => {
    const start = Math.max(0, Number(currentTime.toFixed(2)));
    const end = Math.min(totalDurationSec, Number((start + 1.5).toFixed(2)));
    if (end - start < 0.25) return;
    onUpdatePlan({
      ...editPlan,
      cuts: [
        ...editPlan.cuts,
        {
          id: `cut_manual_${Date.now()}`,
          startSec: start,
          endSec: end,
          reason: 'Manual trim',
          category: 'off_topic' as const,
          keep: false,
        },
      ].sort((a, b) => a.startSec - b.startSec),
    });
  };

  const addSectionAtPlayhead = () => {
    const existing = editPlan.sectionIndicators ?? [];
    const nextNum = String(existing.length + 1).padStart(2, '0');
    const start = Math.max(0, Number(currentTime.toFixed(2)));
    const end = Math.min(totalDurationSec, Number((start + 4.5).toFixed(2)));
    const nextSec: SectionIndicator = {
      id: `sec_manual_${Date.now()}`,
      startSec: start,
      endSec: Math.max(start + 1.0, end),
      number: nextNum,
      label: 'One Idea, One Action',
      enabled: true,
    };
    onUpdatePlan({
      ...editPlan,
      sectionIndicators: [...existing, nextSec].sort((a, b) => a.startSec - b.startSec),
    });
  };

  if (activeTab === 'cuts') {
    const cutCount = editPlan.cuts.filter((c) => !c.keep).length;
    const savedSec = editPlan.cuts
      .filter((c) => !c.keep)
      .reduce((sum, c) => sum + (c.endSec - c.startSec), 0);

    const editedSec = Math.max(0.5, totalDurationSec - savedSec);
    const playbackSpeed = Math.max(0.75, Math.min(1.5, editPlan.playbackSpeed ?? 1.0));
    const speedAdjustedSec = editedSec / playbackSpeed;
    const aspectRatio: ExportAspectRatio = editPlan.aspectRatio ?? '9:16';
    const igSafeZone = aspectRatio === '9:16' && Boolean(editPlan.igSafeZone);

    const hp = editPlan.hookPackage;

    return (
      <div className="space-y-6">
        {/* Platform Export Format & Instagram Safe Zone */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 pb-3">
            <div className="flex items-center gap-2">
              <Maximize2 className="h-4 w-4 text-amber-400" />
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Platform Export Ratio &amp; Instagram Safe Zone
                </h2>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Switch ratios in 1 click without re-editing, or enable IG 4:5 Safe on 9:16 so 1 video fits both platforms
                </p>
              </div>
            </div>
            <span className="font-mono text-xs font-semibold text-amber-300">
              {aspectRatio === '4:5' ? '1080×1350' : aspectRatio === '1:1' ? '1080×1080' : '1080×1920'}
            </span>
          </div>

          <div className="mt-3.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
            {(
              [
                {
                  id: '9:16',
                  title: '9:16 Vertical',
                  desc: 'YouTube Shorts & IG Reels',
                },
                {
                  id: '4:5',
                  title: '4:5 Instagram Feed',
                  desc: 'Zero top/bottom feed crop',
                },
                {
                  id: '1:1',
                  title: '1:1 Square',
                  desc: 'Instagram Grid & Carousel',
                },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() =>
                  onUpdatePlan({
                    ...editPlan,
                    aspectRatio: opt.id,
                    igSafeZone: opt.id === '9:16' ? editPlan.igSafeZone ?? false : false,
                  })
                }
                className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  aspectRatio === opt.id
                    ? 'border-amber-400/60 bg-amber-500/15 text-amber-100'
                    : 'border-white/10 bg-[#0F1218] text-slate-300 hover:border-white/25'
                }`}
              >
                <p className="text-xs font-semibold">{opt.title}</p>
                <p className="mt-0.5 text-[11px] text-slate-400">{opt.desc}</p>
              </button>
            ))}
          </div>

          {aspectRatio === '9:16' && (
            <button
              type="button"
              onClick={() =>
                onUpdatePlan({
                  ...editPlan,
                  igSafeZone: !igSafeZone,
                })
              }
              className={`mt-3 flex w-full items-center justify-between rounded-lg border px-3.5 py-2.5 text-xs font-medium transition-colors ${
                igSafeZone
                  ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-200'
                  : 'border-white/10 bg-[#0F1218] text-slate-300 hover:border-white/25'
              }`}
            >
              <span className="text-left">
                One-Upload Mode: Keep animations &amp; captions inside IG 4:5 Feed Safe Zone
              </span>
              <span className="ml-3 shrink-0 font-semibold">{igSafeZone ? 'On' : 'Off'}</span>
            </button>
          )}
        </div>

        {/* Video Speed & Export Pace Control */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 pb-3">
            <div className="flex items-center gap-2">
              <Gauge className="h-4 w-4 text-amber-400" />
              <div>
                <h2 className="text-sm font-semibold text-slate-100">Video Speed &amp; Export Pace</h2>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Speeds up preview &amp; MP4 download together while keeping natural voice pitch
                </p>
              </div>
            </div>
            <span className="font-mono text-xs font-semibold text-amber-300 tabular-nums">
              {playbackSpeed.toFixed(2).replace(/\.?0+$/, '')}x · Est. {speedAdjustedSec.toFixed(1)}s
            </span>
          </div>

          <div className="mt-3.5 grid grid-cols-3 gap-2 sm:grid-cols-6">
            {[0.85, 1.0, 1.1, 1.2, 1.35, 1.5].map((spd) => {
              const active = Math.abs(playbackSpeed - spd) < 0.025;
              return (
                <button
                  key={spd}
                  type="button"
                  onClick={() =>
                    onUpdatePlan({
                      ...editPlan,
                      playbackSpeed: spd,
                    })
                  }
                  className={`rounded-lg border px-2 py-2 font-mono text-xs font-medium transition-colors ${
                    active
                      ? 'border-amber-400/60 bg-amber-500/15 text-amber-200'
                      : 'border-white/10 bg-[#0F1218] text-slate-300 hover:border-white/25'
                  }`}
                >
                  {spd === 1.0 ? '1.0x Norm' : `${spd}x`}
                </button>
              );
            })}
          </div>

          <div className="mt-4">
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <span className="text-slate-300">Fine Speed Multiplier</span>
              <span className="font-mono text-slate-400 tabular-nums">
                {playbackSpeed.toFixed(2)}x
              </span>
            </div>
            <input
              type="range"
              min={0.75}
              max={1.5}
              step={0.05}
              value={playbackSpeed}
              onChange={(e) =>
                onUpdatePlan({
                  ...editPlan,
                  playbackSpeed: Number(e.target.value),
                })
              }
              className="studio-slider w-full"
            />
          </div>
        </div>

        {/* Opening Topic Title (first 1-3 seconds, subtle dark rounded rectangle + yellow tag) */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex items-center justify-between border-b border-white/8 pb-3">
            <div className="flex items-center gap-2">
              <Zap className="h-4 w-4 text-[#FFD60A]" />
              <h2 className="text-sm font-semibold text-slate-100">
                Opening Topic Title (1–3s)
              </h2>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onSeekTo(0)}
                className="rounded-md border border-white/10 bg-[#1A1E27] px-2.5 py-1 text-[11px] font-medium text-amber-300 hover:border-amber-400/50"
              >
                Preview 0–3s
              </button>
              <button
                type="button"
                onClick={() =>
                  onUpdatePlan({
                    ...editPlan,
                    hookPackage: { ...hp, enabled: !hp.enabled },
                  })
                }
                className={`rounded-md border px-2.5 py-1 text-xs font-medium ${
                  hp.enabled
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                    : 'border-white/10 bg-[#1A1E27] text-slate-400'
                }`}
              >
                {hp.enabled ? 'Title On' : 'Title Off'}
              </button>
            </div>
          </div>

          <p className="mt-2.5 text-xs leading-relaxed text-slate-400">{editPlan.hookFeedback}</p>

          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-[11px] text-slate-400">Yellow Category Label</label>
              <input
                type="text"
                value={hp.eyebrow}
                onChange={(e) =>
                  onUpdatePlan({
                    ...editPlan,
                    hookPackage: { ...hp, eyebrow: e.target.value },
                  })
                }
                placeholder="EMAIL TIP"
                className="mt-1 w-full rounded-lg border border-white/12 bg-[#0B0D11] px-3 py-2 text-xs font-semibold text-[#FFD60A] focus:border-amber-400 focus:outline-none"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-[11px] text-slate-400">Short Topic Title</label>
              <input
                type="text"
                value={hp.headline}
                onChange={(e) =>
                  onUpdatePlan({
                    ...editPlan,
                    hookPackage: { ...hp, headline: e.target.value },
                  })
                }
                placeholder="Welcome Email Mistake"
                className="mt-1 w-full rounded-lg border border-white/12 bg-[#0B0D11] px-3 py-2 text-xs font-medium text-slate-100 focus:border-amber-400 focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>Opening Punch-In</span>
                <span className="font-mono tabular-nums">{Math.round(hp.zoomInFrom * 100)}%</span>
              </div>
              <input
                type="range"
                min={1.0}
                max={1.12}
                step={0.01}
                value={Math.min(1.12, hp.zoomInFrom)}
                onChange={(e) =>
                  onUpdatePlan({
                    ...editPlan,
                    hookPackage: { ...hp, zoomInFrom: Number(e.target.value) },
                  })
                }
                className="studio-slider mt-3 w-full"
              />
            </div>
            <div>
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>Display Duration</span>
                <span className="font-mono tabular-nums">{hp.durationSec.toFixed(1)}s</span>
              </div>
              <input
                type="range"
                min={1.6}
                max={3.5}
                step={0.1}
                value={Math.max(1.6, Math.min(3.5, hp.durationSec))}
                onChange={(e) =>
                  onUpdatePlan({
                    ...editPlan,
                    hookPackage: { ...hp, durationSec: Number(e.target.value) },
                  })
                }
                className="studio-slider mt-3 w-full"
              />
            </div>
            <div className="flex items-end gap-2">
              <button
                type="button"
                onClick={() =>
                  onUpdatePlan({
                    ...editPlan,
                    hookPackage: { ...hp, whooshSfx: !hp.whooshSfx },
                  })
                }
                className={`flex-1 rounded-lg border px-2.5 py-2 text-xs font-medium ${
                  hp.whooshSfx
                    ? 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                    : 'border-white/10 bg-[#0F1218] text-slate-400'
                }`}
              >
                Whoosh {hp.whooshSfx ? 'On' : 'Off'}
              </button>
              <button
                type="button"
                onClick={() =>
                  onUpdatePlan({
                    ...editPlan,
                    showProgressBar: !editPlan.showProgressBar,
                  })
                }
                className={`flex-1 rounded-lg border px-2.5 py-2 text-xs font-medium ${
                  editPlan.showProgressBar
                    ? 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                    : 'border-white/10 bg-[#0F1218] text-slate-400'
                }`}
              >
                Top Bar {editPlan.showProgressBar ? 'On' : 'Off'}
              </button>
            </div>
          </div>
        </div>

        {/* Junior Editor Overview */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-white/8 pb-3">
            <h2 className="text-base font-semibold text-slate-100">{editPlan.detectedTopic}</h2>
            <span className="font-mono text-xs text-slate-400 tabular-nums">
              {cutCount} cuts · {savedSec.toFixed(1)}s trimmed
            </span>
          </div>
          <p className="mt-3 text-sm leading-relaxed text-slate-300">{editPlan.summary}</p>
        </div>

        {/* Detected Unwanted Parts / Pauses / Retakes */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex items-center justify-between border-b border-white/8 pb-3">
            <div className="flex items-center gap-2">
              <Scissors className="h-4 w-4 text-amber-400" />
              <h3 className="text-sm font-semibold text-slate-100">
                Smart Cuts &amp; Unwanted Parts
              </h3>
            </div>
            <button
              type="button"
              onClick={addCutAtPlayhead}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-[#1A1E27] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-400/50 whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Cut 1.5s at Playhead</span>
            </button>
          </div>

          {editPlan.cuts.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-400">
              No pauses or retakes flagged. You can add manual cuts at the playhead anytime.
            </p>
          ) : (
            <div className="mt-3 divide-y divide-white/8">
              {editPlan.cuts.map((cut) => (
                <div
                  key={cut.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <button
                    type="button"
                    onClick={() => onSeekTo(cut.startSec)}
                    className="min-w-0 flex-1 text-left hover:opacity-85"
                  >
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-mono font-medium text-slate-200 tabular-nums">
                        {formatRange(cut.startSec, cut.endSec)}
                      </span>
                      <span className="text-slate-500">·</span>
                      <span className="capitalize text-slate-400">
                        {cut.category.replace('_', ' ')}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-slate-400">{cut.reason}</p>
                  </button>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => toggleCut(cut.id)}
                      className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                        cut.keep
                          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                          : 'border-red-500/40 bg-red-500/15 text-red-300'
                      }`}
                    >
                      {cut.keep ? 'Kept' : 'Cut Out'}
                    </button>
                    <button
                      type="button"
                      onClick={() => removeCutEntry(cut.id)}
                      aria-label="Delete cut rule"
                      className="rounded p-1.5 text-slate-500 hover:bg-white/5 hover:text-slate-200"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Zoom Punch Cues */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex items-center gap-2 border-b border-white/8 pb-3">
            <ZoomIn className="h-4 w-4 text-amber-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              Dynamic Zoom Emphasis ({editPlan.zoomCuts.filter((z) => z.enabled).length})
            </h3>
          </div>
          {editPlan.zoomCuts.length === 0 ? (
            <p className="py-4 text-xs text-slate-400">No zoom punches scheduled.</p>
          ) : (
            <div className="mt-3 divide-y divide-white/8">
              {editPlan.zoomCuts.map((z) => (
                <div key={z.id} className="flex items-center justify-between gap-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => onSeekTo(z.startSec)}
                    className="min-w-0 text-left hover:opacity-85"
                  >
                    <p className="font-mono text-xs text-slate-200 tabular-nums">
                      {formatRange(z.startSec, z.endSec)} · {Math.round((z.scale - 1) * 100)}% zoom
                    </p>
                    <p className="truncate text-xs text-slate-400">{z.reason}</p>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onUpdatePlan({
                        ...editPlan,
                        zoomCuts: editPlan.zoomCuts.map((item) =>
                          item.id === z.id ? { ...item, enabled: !item.enabled } : item
                        ),
                      })
                    }
                    className={`rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap ${
                      z.enabled
                        ? 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                        : 'border-white/10 bg-[#1A1E27] text-slate-400'
                    }`}
                  >
                    {z.enabled ? 'Enabled' : 'Off'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (activeTab === 'color_audio') {
    const cg = editPlan.colorGrade;
    const am = editPlan.audioMastering;
    const bgm = editPlan.backgroundMusic;

    return (
      <div className="space-y-6">
        {/* Color Grading */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex items-center justify-between border-b border-white/8 pb-3">
            <div className="flex items-center gap-2">
              <Sliders className="h-4 w-4 text-amber-400" />
              <h3 className="text-sm font-semibold text-slate-100">Color Grading</h3>
            </div>
            <span className="text-xs text-slate-400">{cg.presetName}</span>
          </div>

          <p className="mt-3 text-xs leading-relaxed text-slate-400">{cg.rationale}</p>

          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {COLOR_PRESETS.map((preset) => (
              <button
                key={preset.name}
                type="button"
                onClick={() =>
                  onUpdatePlan({
                    ...editPlan,
                    colorGrade: {
                      ...cg,
                      presetName: preset.name,
                      ...preset.values,
                    },
                  })
                }
                className={`rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors ${
                  cg.presetName === preset.name
                    ? 'border-amber-400/60 bg-amber-500/15 text-amber-200'
                    : 'border-white/10 bg-[#0F1218] text-slate-300 hover:border-white/25'
                }`}
              >
                {preset.name}
              </button>
            ))}
          </div>

          <div className="mt-5 space-y-4">
            {[
              {
                label: 'Midtone Exposure',
                key: 'brightness' as const,
                min: -0.25,
                max: 0.25,
                step: 0.01,
                display: `${cg.brightness >= 0 ? '+' : ''}${Math.round(cg.brightness * 100)}`,
              },
              {
                label: 'Contrast',
                key: 'contrast' as const,
                min: 0.75,
                max: 1.45,
                step: 0.02,
                display: `${cg.contrast.toFixed(2)}x`,
              },
              {
                label: 'Saturation',
                key: 'saturation' as const,
                min: 0.65,
                max: 1.45,
                step: 0.02,
                display: `${cg.saturation.toFixed(2)}x`,
              },
              {
                label: 'White Balance (Cool ↔ Warm)',
                key: 'warmth' as const,
                min: -0.3,
                max: 0.3,
                step: 0.01,
                display: `${cg.warmth >= 0 ? '+' : ''}${Math.round(cg.warmth * 100)}`,
              },
              {
                label: 'Edge Vignette',
                key: 'vignette' as const,
                min: 0,
                max: 0.3,
                step: 0.01,
                display: `${Math.round((cg.vignette / 0.3) * 100)}%`,
              },
            ].map((slider) => (
              <div key={slider.key}>
                <div className="mb-1.5 flex items-center justify-between text-xs">
                  <span className="text-slate-300">{slider.label}</span>
                  <span className="font-mono text-slate-400 tabular-nums">{slider.display}</span>
                </div>
                <input
                  type="range"
                  min={slider.min}
                  max={slider.max}
                  step={slider.step}
                  value={cg[slider.key]}
                  onChange={(e) =>
                    onUpdatePlan({
                      ...editPlan,
                      colorGrade: {
                        ...cg,
                        presetName: 'Custom Grade',
                        [slider.key]: Number(e.target.value),
                      },
                    })
                  }
                  className="studio-slider w-full"
                />
              </div>
            ))}
          </div>
        </div>

        {/* Topic-Matched Background Music & Auto-Ducking */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex items-center justify-between border-b border-white/8 pb-3">
            <div className="flex items-center gap-2">
              <Music className="h-4 w-4 text-amber-400" />
              <h3 className="text-sm font-semibold text-slate-100">
                Background Music &amp; Auto-Ducking
              </h3>
            </div>
            <button
              type="button"
              onClick={() =>
                onUpdatePlan({
                  ...editPlan,
                  backgroundMusic: { ...bgm, enabled: !bgm.enabled },
                })
              }
              className={`rounded-md border px-2.5 py-1 text-xs font-medium ${
                bgm.enabled && bgm.track !== 'none'
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                  : 'border-white/10 bg-[#1A1E27] text-slate-400'
              }`}
            >
              {bgm.enabled && bgm.track !== 'none' ? 'Music On' : 'Music Off'}
            </button>
          </div>

          <p className="mt-3 text-xs leading-relaxed text-slate-400">{bgm.rationale}</p>

          <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {MUSIC_TRACK_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() =>
                  onUpdatePlan({
                    ...editPlan,
                    backgroundMusic: { ...bgm, enabled: true, track: opt.id },
                  })
                }
                className={`rounded-lg border px-3.5 py-2.5 text-left transition-colors ${
                  bgm.enabled && bgm.track === opt.id
                    ? 'border-amber-400/60 bg-amber-500/15 text-amber-100'
                    : 'border-white/10 bg-[#0F1218] text-slate-300 hover:border-white/25'
                }`}
              >
                <p className="text-xs font-semibold">{opt.label}</p>
                <p className="mt-0.5 text-[11px] text-slate-400">{opt.desc}</p>
              </button>
            ))}
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 items-center">
            <div>
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="text-slate-300">Music Level Under Voice</span>
                <span className="font-mono text-slate-400 tabular-nums">
                  {Math.round(bgm.volume * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0.05}
                max={0.45}
                step={0.01}
                value={bgm.volume}
                onChange={(e) =>
                  onUpdatePlan({
                    ...editPlan,
                    backgroundMusic: { ...bgm, volume: Number(e.target.value) },
                  })
                }
                className="studio-slider w-full"
              />
            </div>

            <button
              type="button"
              onClick={() =>
                onUpdatePlan({
                  ...editPlan,
                  backgroundMusic: { ...bgm, autoDucking: !bgm.autoDucking },
                })
              }
              className={`flex items-center justify-between rounded-lg border px-3.5 py-2.5 text-xs font-medium ${
                bgm.autoDucking
                  ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-200'
                  : 'border-white/10 bg-[#0F1218] text-slate-400'
              }`}
            >
              <span>Auto-Duck Music When Speaking</span>
              <span>{bgm.autoDucking ? 'On' : 'Off'}</span>
            </button>
          </div>
        </div>

        {/* Audio Cleanup & Mastering */}
        <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
          <div className="flex items-center justify-between border-b border-white/8 pb-3">
            <div className="flex items-center gap-2">
              <Volume2 className="h-4 w-4 text-emerald-400" />
              <h3 className="text-sm font-semibold text-slate-100">
                Audio Cleanup &amp; Voice Mastering
              </h3>
            </div>
            <span className="font-mono text-xs text-slate-400 tabular-nums">
              {am.loudnessTargetLufs} LUFS
            </span>
          </div>

          <p className="mt-3 text-xs leading-relaxed text-slate-400">
            {am.rationale} Applies automatically to both live preview and final MP4 download.
          </p>

          <div className="mt-4">
            <label className="block text-xs font-medium text-slate-300">
              Room Echo &amp; Reverb Removal (De-Box EQ + Downward Expander)
            </label>
            <div className="mt-2 grid grid-cols-4 gap-1.5 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
              {(['off', 'light', 'medium', 'strong'] as const).map((level) => {
                const active = (am.echoReduction ?? 'strong') === level;
                return (
                  <button
                    key={level}
                    type="button"
                    onClick={() =>
                      onUpdatePlan({
                        ...editPlan,
                        audioMastering: { ...am, echoReduction: level },
                      })
                    }
                    className={`rounded-md py-1.5 text-xs font-medium capitalize transition-colors ${
                      active
                        ? 'bg-[#1F2430] text-emerald-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {level}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-4">
            <label className="block text-xs font-medium text-slate-300">
              Background Noise Reduction (FFmpeg Adaptive FFT Denoiser)
            </label>
            <div className="mt-2 grid grid-cols-4 gap-1.5 rounded-lg border border-white/10 bg-[#0B0D11] p-1">
              {(['off', 'light', 'medium', 'strong'] as const).map((level) => (
                <button
                  key={level}
                  type="button"
                  onClick={() =>
                    onUpdatePlan({
                      ...editPlan,
                      audioMastering: { ...am, denoiseStrength: level },
                    })
                  }
                  className={`rounded-md py-1.5 text-xs font-medium capitalize transition-colors ${
                    am.denoiseStrength === level
                      ? 'bg-[#1F2430] text-emerald-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {level}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <button
              type="button"
              onClick={() =>
                onUpdatePlan({
                  ...editPlan,
                  audioMastering: { ...am, removeRumble: !am.removeRumble },
                })
              }
              className={`flex items-center justify-between rounded-lg border px-3.5 py-2.5 text-xs font-medium ${
                am.removeRumble
                  ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-200'
                  : 'border-white/10 bg-[#0F1218] text-slate-400'
              }`}
            >
              <span>High-Pass Rumble Cut (85Hz)</span>
              <span>{am.removeRumble ? 'On' : 'Off'}</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdatePlan({
                  ...editPlan,
                  audioMastering: { ...am, voicePresenceBoost: !am.voicePresenceBoost },
                })
              }
              className={`flex items-center justify-between rounded-lg border px-3.5 py-2.5 text-xs font-medium ${
                am.voicePresenceBoost
                  ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-200'
                  : 'border-white/10 bg-[#0F1218] text-slate-400'
              }`}
            >
              <span>Studio Voice Presence EQ</span>
              <span>{am.voicePresenceBoost ? 'On' : 'Off'}</span>
            </button>
          </div>

          <div className="mt-4">
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <span className="text-slate-300">Social Broadcast Loudness Target</span>
              <span className="font-mono text-slate-400 tabular-nums">
                {am.loudnessTargetLufs} LUFS
              </span>
            </div>
            <input
              type="range"
              min={-18}
              max={-11}
              step={1}
              value={am.loudnessTargetLufs}
              onChange={(e) =>
                onUpdatePlan({
                  ...editPlan,
                  audioMastering: { ...am, loudnessTargetLufs: Number(e.target.value) },
                })
              }
              className="studio-slider w-full"
            />
          </div>
        </div>
      </div>
    );
  }

  // Tab: captions_graphics
  const ss = editPlan.subtitleStyle;
  const sections = editPlan.sectionIndicators ?? [];
  const endingCta = editPlan.endingCta ?? {
    enabled: true,
    text: 'Follow for practical email marketing tips.',
    durationSec: 2.6,
  };

  return (
    <div className="space-y-6">
      {/* Subtitle Styling */}
      <div className="rounded-xl border border-white/10 bg-[#13161D] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 pb-3">
          <div className="flex items-center gap-2">
            <Subtitles className="h-4 w-4 text-amber-400" />
            <h3 className="text-sm font-semibold text-slate-100">Dynamic Subtitles</h3>
          </div>
          <div className="flex items-center gap-2">
            {onReanalyzeVoice && (
              <button
                type="button"
                disabled={isReanalyzing}
                onClick={onReanalyzeVoice}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/12 bg-[#1A1E27] px-2.5 py-1 text-xs font-medium text-amber-300 hover:border-amber-400/50 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${isReanalyzing ? 'animate-spin' : ''}`} />
                <span>Re-Sync Voice &amp; Graphics</span>
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                onUpdatePlan({
                  ...editPlan,
                  subtitleStyle: { ...ss, enabled: !ss.enabled },
                })
              }
              className={`rounded-md border px-2.5 py-1 text-xs font-medium ${
                ss.enabled
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                  : 'border-white/10 bg-[#1A1E27] text-slate-400'
              }`}
            >
              {ss.enabled ? 'Captions On' : 'Captions Off'}
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <label className="block text-xs text-slate-400">Theme</label>
            <select
              value={ss.theme}
              onChange={(e) =>
                onUpdatePlan({
                  ...editPlan,
                  subtitleStyle: { ...ss, theme: e.target.value as SubtitleTheme },
                })
              }
              className="mt-1.5 w-full rounded-lg border border-white/12 bg-[#0B0D11] px-2.5 py-2 text-xs text-slate-100 focus:border-amber-400 focus:outline-none"
            >
              <option value="digital_nahid">Digital Nahid (White + Yellow)</option>
              <option value="semantic_blue">Semantic Blue (#0178FF)</option>
              <option value="hormozi_clean">Hormozi Studio White</option>
              <option value="bold_yellow">Bold Yellow Pop</option>
              <option value="clean_white">Clean Minimal White</option>
              <option value="neon_emerald">Emerald Highlight</option>
              <option value="editorial_dark">Editorial Dark Box</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400">Animation</label>
            <select
              value={ss.animation}
              onChange={(e) =>
                onUpdatePlan({
                  ...editPlan,
                  subtitleStyle: { ...ss, animation: e.target.value as SubtitleAnimation },
                })
              }
              className="mt-1.5 w-full rounded-lg border border-white/12 bg-[#0B0D11] px-2.5 py-2 text-xs text-slate-100 focus:border-amber-400 focus:outline-none"
            >
              <option value="pop">Word-by-Word Pop</option>
              <option value="karaoke">Word Highlight Sweep</option>
              <option value="slide_fade">Smooth Fade Phrase</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400">Placement</label>
            <select
              value={ss.position}
              onChange={(e) =>
                onUpdatePlan({
                  ...editPlan,
                  subtitleStyle: { ...ss, position: e.target.value as SubtitlePosition },
                })
              }
              className="mt-1.5 w-full rounded-lg border border-white/12 bg-[#0B0D11] px-2.5 py-2 text-xs text-slate-100 focus:border-amber-400 focus:outline-none"
            >
              <option value="center_chest">Chest Safe Low</option>
              <option value="center_low">Center-Low Safe Zone</option>
              <option value="lower_third">Lower Third</option>
            </select>
          </div>
        </div>

        {/* Editable Caption Cues */}
        <div className="mt-4 max-h-56 space-y-2 overflow-y-auto pr-1">
          {editPlan.subtitles.map((cue) => (
            <div
              key={cue.id}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-white/8 bg-[#0F1218] px-3 py-2"
            >
              <button
                type="button"
                onClick={() => onSeekTo(cue.startSec)}
                className="font-mono text-[11px] text-amber-300 hover:underline tabular-nums shrink-0"
              >
                {formatRange(cue.startSec, cue.endSec)}
              </button>
              <input
                type="text"
                value={cue.text}
                onChange={(e) =>
                  onUpdatePlan({
                    ...editPlan,
                    subtitles: editPlan.subtitles.map((s) =>
                      s.id === cue.id ? { ...s, text: e.target.value } : s
                    ),
                  })
                }
                className="min-w-[160px] flex-1 bg-transparent text-xs text-slate-100 focus:outline-none"
              />
              <input
                type="text"
                value={cue.highlightWord ?? ''}
                placeholder="Highlight word"
                onChange={(e) =>
                  onUpdatePlan({
                    ...editPlan,
                    subtitles: editPlan.subtitles.map((s) =>
                      s.id === cue.id ? { ...s, highlightWord: e.target.value } : s
                    ),
                  })
                }
                className="w-28 rounded border border-white/10 bg-[#151922] px-2 py-1 text-[11px] text-amber-200 placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
              />
            </div>
          ))}
        </div>

        {/* Synced Voice Transcript Reference */}
        {editPlan.transcriptBlocks && editPlan.transcriptBlocks.length > 0 && (
          <details className="mt-4 rounded-lg border border-white/8 bg-[#0F1218] p-3">
            <summary className="cursor-pointer text-xs font-medium text-slate-300 select-none">
              Acoustic Voice Transcript ({editPlan.transcriptBlocks.length} synced segments)
            </summary>
            <div className="mt-2.5 max-h-40 space-y-1.5 overflow-y-auto pr-1">
              {editPlan.transcriptBlocks.map((blk, i) => (
                <button
                  key={`tb_${i}`}
                  type="button"
                  onClick={() => onSeekTo(blk.startSec)}
                  className="flex w-full items-start gap-2.5 rounded px-2 py-1 text-left text-xs hover:bg-white/5"
                >
                  <span className="font-mono text-[11px] text-amber-300 tabular-nums shrink-0">
                    {formatRange(blk.startSec, blk.endSec)}
                  </span>
                  <span className="text-slate-300 leading-snug">{blk.text}</span>
                </button>
              ))}
            </div>
          </details>
        )}
      </div>

      {/* Subtle Section Indicators (dark pill + blue numbered circle) */}
      <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 pb-3">
          <div className="flex items-center gap-2">
            <ListOrdered className="h-4 w-4 text-[#0178FF]" />
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                Section Indicators ({sections.filter((s) => s.enabled).length} active)
              </h3>
              <p className="text-[11px] text-slate-400">
                Small dark pills with a blue numbered circle — use only when moving to a new step or section
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={addSectionAtPlayhead}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-[#1A1E27] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-400/50 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Add Section at Playhead</span>
          </button>
        </div>

        {sections.length === 0 ? (
          <p className="py-5 text-center text-xs text-slate-400">
            No section indicators added. Add one only when the video has distinct steps (for example: &ldquo;01 | One Idea, One Action&rdquo;).
          </p>
        ) : (
          <div className="mt-3 space-y-2.5">
            {sections.map((sec) => (
              <div
                key={sec.id}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-white/8 bg-[#0F1218] p-3"
              >
                <button
                  type="button"
                  onClick={() => onSeekTo(sec.startSec)}
                  className="font-mono text-[11px] text-[#60A5FA] hover:underline tabular-nums shrink-0"
                >
                  {formatRange(sec.startSec, sec.endSec)}
                </button>
                <input
                  type="text"
                  value={sec.number}
                  maxLength={2}
                  onChange={(e) =>
                    onUpdatePlan({
                      ...editPlan,
                      sectionIndicators: sections.map((item) =>
                        item.id === sec.id ? { ...item, number: e.target.value } : item
                      ),
                    })
                  }
                  className="w-12 rounded border border-[#0178FF]/40 bg-[#151922] px-2 py-1 text-center font-mono text-xs font-bold text-white focus:border-[#0178FF] focus:outline-none"
                />
                <input
                  type="text"
                  value={sec.label}
                  onChange={(e) =>
                    onUpdatePlan({
                      ...editPlan,
                      sectionIndicators: sections.map((item) =>
                        item.id === sec.id ? { ...item, label: e.target.value } : item
                      ),
                    })
                  }
                  placeholder="One Idea, One Action"
                  className="min-w-[160px] flex-1 rounded border border-white/10 bg-[#151922] px-2.5 py-1 text-xs font-medium text-slate-100 focus:border-amber-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() =>
                    onUpdatePlan({
                      ...editPlan,
                      sectionIndicators: sections.map((item) =>
                        item.id === sec.id ? { ...item, enabled: !item.enabled } : item
                      ),
                    })
                  }
                  className={`rounded border px-2 py-1 text-[11px] font-medium ${
                    sec.enabled
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                      : 'border-white/10 bg-[#1A1E27] text-slate-400'
                  }`}
                >
                  {sec.enabled ? 'On' : 'Off'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onUpdatePlan({
                      ...editPlan,
                      sectionIndicators: sections.filter((item) => item.id !== sec.id),
                    })
                  }
                  aria-label="Remove section indicator"
                  className="rounded p-1 text-slate-500 hover:text-red-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Subtle Ending CTA */}
      <div className="rounded-xl border border-white/10 bg-[#11141B] p-5">
        <div className="flex items-center justify-between border-b border-white/8 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Ending Follow Line</h3>
            <p className="text-[11px] text-slate-400">
              Clean, subtle text shown in the final seconds — no long outro or animated logo
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              onUpdatePlan({
                ...editPlan,
                endingCta: { ...endingCta, enabled: !endingCta.enabled },
              })
            }
            className={`rounded-md border px-2.5 py-1 text-xs font-medium shrink-0 ${
              endingCta.enabled
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                : 'border-white/10 bg-[#1A1E27] text-slate-400'
            }`}
          >
            {endingCta.enabled ? 'CTA On' : 'CTA Off'}
          </button>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label className="block text-[11px] text-slate-400">Ending Text</label>
            <input
              type="text"
              value={endingCta.text}
              onChange={(e) =>
                onUpdatePlan({
                  ...editPlan,
                  endingCta: { ...endingCta, text: e.target.value },
                })
              }
              className="mt-1 w-full rounded-lg border border-white/12 bg-[#0B0D11] px-3 py-2 text-xs text-slate-100 focus:border-amber-400 focus:outline-none"
            />
          </div>
          <div>
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>Show Final</span>
              <span className="font-mono tabular-nums">{endingCta.durationSec.toFixed(1)}s</span>
            </div>
            <input
              type="range"
              min={1.5}
              max={4.5}
              step={0.1}
              value={endingCta.durationSec}
              onChange={(e) =>
                onUpdatePlan({
                  ...editPlan,
                  endingCta: { ...endingCta, durationSec: Number(e.target.value) },
                })
              }
              className="studio-slider mt-3 w-full"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
