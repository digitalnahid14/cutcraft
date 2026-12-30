import type { ColorGradeSettings } from '../types/editor.ts';

export interface ColorChannelLut {
  pointsX: number[];
  redY: number[];
  greenY: number[];
  blueY: number[];
  saturation: number;
  vignetteAlpha: number;
  ffmpegVignetteAngle: number;
  ffmpegCurveExpr: string;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function clampRange(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Computes a clean, neutral-preserving tone & temperature LUT shared 1:1
 * between the live browser SVG preview filter and FFmpeg's `curves` filter.
 *
 * Unlike stacking separate YUV `curves` + `eq` + `colorbalance` (which over-crushed
 * contrast and injected blue shadow cast into whites and skin tones), every tonal
 * and temperature adjustment lives in one unified sRGB transfer curve per channel.
 */
export function computeColorGradeLut(
  grade: ColorGradeSettings,
  steps = 17
): ColorChannelLut {
  const b = clampRange(grade.brightness, -0.25, 0.25);
  const c = clampRange(grade.contrast, 0.75, 1.45);
  const s = clampRange(grade.saturation, 0.6, 1.5);
  const w = clampRange(grade.warmth, -0.35, 0.35);
  const v = clampRange(grade.vignette, 0, 0.35);
  const isHormoziStudio = grade.presetName === 'Hormozi Clean Studio';

  // Gamma lift for brightness so faces brighten without milky raised blacks
  const gamma = clampRange(1 + b * 1.15, 0.72, 1.38);

  // Subtle contrast S-curve strength blended cleanly with user contrast slider
  const sCurveMix = isHormoziStudio ? 0.16 : 0.1;

  const count = Math.max(9, steps);
  const pointsX: number[] = [];
  const redY: number[] = [];
  const greenY: number[] = [];
  const blueY: number[] = [];

  for (let i = 0; i < count; i++) {
    const x = i / (count - 1);
    pointsX.push(x);

    // 1. Apply exposure gamma
    let luma = Math.pow(x, 1 / gamma);

    // 2. Apply contrast centered cleanly around 0.5
    luma = clamp01((luma - 0.5) * c + 0.5);

    // 3. Apply gentle smooth studio S-curve (sinusoidal waist with soft toe & shoulder)
    const smoothS = luma - sCurveMix * 0.18 * Math.sin(2 * Math.PI * luma);
    luma = clamp01(smoothS);

    // 4. Symmetric, white-preserving color temperature shift:
    //    Bell weight 4*x*(1-x) peaks in skin/midtones and tapers cleanly to 0 at 0 & 1
    //    so pure blacks never turn tinted and white highlights stay clean white.
    const midBell = 4 * luma * (1 - luma);
    const softShoulder = 0.25 + 0.75 * midBell;
    const toneEnv = luma * (1 - luma) === 0 ? 0 : softShoulder * Math.min(1, 3.2 * Math.min(luma, 1 - luma));

    // Gentle warmth coefficients: +/-0.02 produces subtle balance cleanup, never blue skin
    const rOut = clamp01(luma + w * 0.22 * toneEnv);
    const gOut = clamp01(luma + w * 0.03 * toneEnv);
    const bOut = clamp01(luma - w * 0.24 * toneEnv);

    redY.push(Number(rOut.toFixed(4)));
    greenY.push(Number(gOut.toFixed(4)));
    blueY.push(Number(bOut.toFixed(4)));
  }

  const fmtPts = (ys: number[]) =>
    pointsX.map((x, idx) => `${x.toFixed(4)}/${ys[idx].toFixed(4)}`).join(' ');

  const ffmpegCurveExpr = `curves=r='${fmtPts(redY)}':g='${fmtPts(greenY)}':b='${fmtPts(blueY)}'`;

  // Match FFmpeg `vignette=angle=...` darkening corner curve (~1 - cos^4(angle))
  const ffmpegVignetteAngle = (Math.PI / 5.5) * Math.min(1, v / 0.35);
  const cosAngle = Math.cos(ffmpegVignetteAngle);
  const vignetteAlpha = v > 0.02 ? clamp01(1 - Math.pow(cosAngle, 4)) * 1.15 : 0;

  return {
    pointsX,
    redY,
    greenY,
    blueY,
    saturation: s,
    vignetteAlpha: Number(vignetteAlpha.toFixed(3)),
    ffmpegVignetteAngle: Number(ffmpegVignetteAngle.toFixed(3)),
    ffmpegCurveExpr,
  };
}
