export type CutCategory = 'silence' | 'filler' | 'retake' | 'off_topic';

export interface VideoCutSegment {
  id: string;
  startSec: number;
  endSec: number;
  reason: string;
  category: CutCategory;
  /** true = keep this segment in final video, false = cut/remove it */
  keep: boolean;
}

export interface ColorGradeSettings {
  presetName: string;
  rationale: string;
  /** -0.30 to +0.30 */
  brightness: number;
  /** 0.70 to 1.50 */
  contrast: number;
  /** 0.60 to 1.60 */
  saturation: number;
  /** -0.35 (cool) to +0.35 (warm) */
  warmth: number;
  /** 0 to 0.35 */
  vignette: number;
}

export interface AudioMasteringSettings {
  denoiseStrength: 'off' | 'light' | 'medium' | 'strong';
  echoReduction?: 'off' | 'light' | 'medium' | 'strong';
  removeRumble: boolean;
  voicePresenceBoost: boolean;
  loudnessTargetLufs: number;
  rationale: string;
}

export type MusicMoodTrack =
  | 'lofi_creator'
  | 'modern_tech'
  | 'upbeat_pulse'
  | 'minimal_pad'
  | 'none';

export interface BackgroundMusicSettings {
  enabled: boolean;
  track: MusicMoodTrack;
  /** 0.05 to 0.45 */
  volume: number;
  autoDucking: boolean;
  rationale: string;
}

export type HookStyle = 'kinetic_slam' | 'alert_card' | 'question_badge';

export interface HookPackage {
  enabled: boolean;
  headline: string;
  eyebrow: string;
  style: HookStyle;
  zoomInFrom: number;
  whooshSfx: boolean;
  durationSec: number;
}

export interface ComparisonHeader {
  enabled: boolean;
  leftLabel: string;
  rightLabel: string;
}

export type SubtitleTheme =
  | 'digital_nahid'
  | 'semantic_blue'
  | 'hormozi_clean'
  | 'bold_yellow'
  | 'clean_white'
  | 'neon_emerald'
  | 'editorial_dark';
export type SubtitleAnimation = 'pop' | 'slide_fade' | 'karaoke';
export type SubtitlePosition = 'center_chest' | 'center_low' | 'lower_third';

export interface SubtitleCue {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
  highlightWord?: string;
}

export interface SubtitleStyle {
  enabled: boolean;
  theme: SubtitleTheme;
  animation: SubtitleAnimation;
  position: SubtitlePosition;
}

export type SemanticIntent =
  | 'HOOK'
  | 'STAT_METRIC'
  | 'LIST_STEP'
  | 'CONTRAST_MYTH'
  | 'PROCESS_CONCEPT'
  | 'WARNING_EXPOSE'
  | 'EMOTIONAL_STORY';

export type CameraAction = 'cut' | 'hold' | 'snap_zoom_110' | 'slow_push_104';

export type GraphicType =
  | 'hook_banner'
  | 'stat_card'
  | 'bullet_callout'
  | 'email_badge'
  | 'cta_card'
  | 'step_pill'
  | 'contrast_split'
  | 'process_flow'
  | 'warning_stamp';
export type GraphicIcon =
  | 'mail'
  | 'trending'
  | 'check'
  | 'spark'
  | 'alert'
  | 'list'
  | 'clock'
  | 'eye'
  | 'gear'
  | 'code_doc'
  | 'device_mobile';
export type GraphicPosition = 'top_center' | 'middle_banner' | 'bottom_card';
export type GraphicVisualStyle = 'vector_icon' | 'glass_card' | 'semantic_card';
export type GraphicSide = 'left' | 'center' | 'right';
export type GraphicAccentTone = 'brand' | 'alert';

export interface MotionGraphicOverlay {
  id: string;
  startSec: number;
  endSec: number;
  type: GraphicType;
  headline: string;
  subtext: string;
  icon: GraphicIcon;
  position: GraphicPosition;
  visualStyle?: GraphicVisualStyle;
  side?: GraphicSide;
  semanticIntent?: SemanticIntent;
  badgeValue?: string;
  compareWrong?: string;
  compareRight?: string;
  processNodes?: string[];
  accentTone?: GraphicAccentTone;
  enterMs?: number;
  exitMs?: number;
  enabled: boolean;
}

export interface ZoomCue {
  id: string;
  startSec: number;
  endSec: number;
  scale: number;
  reason: string;
  mode?: 'snap' | 'slow_push';
  enabled: boolean;
}

export interface SectionIndicator {
  id: string;
  startSec: number;
  endSec: number;
  /** Short 2-digit number label such as "01", "02", "03" */
  number: string;
  /** Short section title such as "One Idea, One Action" */
  label: string;
  enabled: boolean;
}

export interface EndingCtaSettings {
  enabled: boolean;
  text: string;
  durationSec: number;
}

export interface SemanticBeatGraphicSpec {
  enabled: boolean;
  type: string;
  onScreenText: string;
  positionZone: string;
  colorToken: string;
  animationDesc: string;
  enterMs: number;
  holdMs: number;
  exitMs: number;
}

export interface SemanticBeat {
  id: string;
  startSec: number;
  endSec: number;
  spokenLine: string;
  semanticIntent: SemanticIntent;
  cameraAction: CameraAction;
  subtitleChunk: string;
  highlightWord?: string;
  graphicSpec: SemanticBeatGraphicSpec;
}

export interface TranscriptBlock {
  startSec: number;
  endSec: number;
  text: string;
}

export type ExportAspectRatio = '9:16' | '4:5' | '1:1';

export interface EditPlan {
  summary: string;
  detectedTopic: string;
  suggestedHookTitle: string;
  hookFeedback: string;
  playbackSpeed?: number;
  aspectRatio?: ExportAspectRatio;
  igSafeZone?: boolean;
  brandAccentHex?: string;
  semanticBeats?: SemanticBeat[];
  hookPackage: HookPackage;
  comparisonHeader?: ComparisonHeader;
  backgroundMusic: BackgroundMusicSettings;
  showProgressBar: boolean;
  transcriptBlocks?: TranscriptBlock[];
  cuts: VideoCutSegment[];
  colorGrade: ColorGradeSettings;
  audioMastering: AudioMasteringSettings;
  subtitles: SubtitleCue[];
  subtitleStyle: SubtitleStyle;
  sectionIndicators?: SectionIndicator[];
  endingCta?: EndingCtaSettings;
  graphics: MotionGraphicOverlay[];
  zoomCuts: ZoomCue[];
}

export interface UploadedClipMeta {
  id: string;
  originalName: string;
  durationSec: number;
  width: number;
  height: number;
  sizeBytes: number;
  startOffsetSec: number;
}

export interface VideoProject {
  id: string;
  createdAt: string;
  niche: string;
  platform: 'Instagram Reels' | 'YouTube Shorts';
  scriptNotes: string;
  totalDurationSec: number;
  width: number;
  height: number;
  clips: UploadedClipMeta[];
  editPlan: EditPlan | null;
}

export interface EditorChatMessage {
  id: string;
  role: 'user' | 'editor';
  text: string;
  timestamp: string;
  appliedChanges?: string[];
}

export interface ExportJobState {
  status: 'idle' | 'rendering' | 'done' | 'error';
  progressPct: number;
  stage: string;
  error?: string;
  downloadUrl?: string;
  outputDurationSec?: number;
  outputSizeBytes?: number;
}

export type LongVideoTargetLength = '30-45s' | '45-60s' | '60-90s';

export type LongClipCategory = 'Hook' | 'Key Tip' | 'Story' | 'Stat' | 'Contrarian' | 'Mistake';

export interface LongClipHighlight {
  id: string;
  startSec: number;
  endSec: number;
  title: string;
  hookQuote: string;
  reason: string;
  category: LongClipCategory;
  /** 1 = strongest pick, 3 = good pick */
  priority: 1 | 2 | 3;
  sentProjectId?: string;
}

export interface LongVideoJob {
  id: string;
  createdAt: string;
  originalName: string;
  sizeBytes: number;
  totalDurationSec: number;
  width: number;
  height: number;
  niche: string;
  platform: 'Instagram Reels' | 'YouTube Shorts';
  framingMode: 'crop' | 'pad';
  preferredStyle: string;
  targetClipCount: 3 | 5 | 8;
  targetLength: LongVideoTargetLength;
  status: 'uploaded' | 'analyzing' | 'done' | 'error';
  stage: string;
  progressPct: number;
  error?: string;
  clips: LongClipHighlight[];
}

export interface LongVideoSummary {
  id: string;
  createdAt: string;
  originalName: string;
  sizeBytes: number;
  totalDurationSec: number;
  platform: 'Instagram Reels' | 'YouTube Shorts';
  status: 'uploaded' | 'analyzing' | 'done' | 'error';
  clipCount: number;
}
