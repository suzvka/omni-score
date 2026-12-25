/**
 * React 编辑器宿主适配契约（`@yungui/omni-score/react`）。
 *
 * 编辑器不认识认证、网络端点、词典与语音库；这些能力全部由宿主通过
 * `EditorBackend` 注入。未提供可选能力时，编辑器进入对应的降级模式
 * （无渲染后端 → 纯编辑模式；无词典准备 → 发音解析视为就绪）。
 */
import type { CSSProperties, ReactNode } from 'react';
import type { PhonemeAutomationLayer, PhonemeUserLayer, Segment, StudioDoc, SyllableSpec } from '../core/types';
import type { SegmentPayload, SyllableResolver } from '../core/segment';

export interface RenderStageEvent {
  stage: string;
  status?: string;
  percent?: number;
}

export interface SegmentRenderInput {
  segment: Segment;
  payload: SegmentPayload;
  /** 宿主自有渲染配置（声库/音色/步数等，编辑器原样透传）。 */
  config: unknown;
  signal?: AbortSignal;
  onEvent: (event: RenderStageEvent) => void;
}

export interface SegmentRenderResult {
  samples: Float32Array;
  sampleRate: number;
  /** 可选日志行（编辑器写入调试日志）。 */
  log?: string;
}

export interface VoicePrepStatus {
  busy?: boolean;
  text?: string;
  error?: string;
  ready?: boolean;
  entries?: number;
}

export interface EditorBackend {
  /** 可选 G2P：歌词/覆写 → 音素 token（同步；未就绪返回 unknown 即可）。显式 syllable 模式可不提供。 */
  resolveSyllable?: SyllableResolver;
  /** 多音字候选（有则歌词编辑器显示候选；仅依赖 resolveSyllable 的宿主使用）。 */
  pinyinCandidates?(lyric: string): string[];
  /** 声库/词典准备：voiceId 变化时调用；通过 report 上报进度与就绪态。 */
  prepareVoice?(
    voiceId: string,
    language: string,
    report: (status: VoicePrepStatus) => void,
  ): Promise<void>;
  /** 宿主渲染配置校验（返回错误文案；null = 通过）。 */
  validateConfig?(config: unknown): string | null;
  /** 当前配置是否允许发起渲染（缺省依据 renderSegment 是否存在）。 */
  canRender?(config: unknown): boolean;
  /** 不可渲染时的提示文案。 */
  renderDisabledReason?(config: unknown, kind: 'play' | 'predict'): string;
  /** 段渲染（缺席即纯编辑模式）。 */
  renderSegment?(input: SegmentRenderInput): Promise<SegmentRenderResult>;
  /** 音素时长预测（缺席则隐藏/拒绝“音素时长预测”操作）。 */
  predictDurations?(input: SegmentRenderInput): Promise<number[] | null>;
  /** 段指纹（缺省按 payload + config 的规范 JSON 哈希）。 */
  fingerprint?(input: { segment: Segment; payload: SegmentPayload; config: unknown }): string;
}

export interface UseScoreEditorOptions {
  backend: EditorBackend;
  initialDoc?: StudioDoc;
  /** 受控文档（提供时渲染以它为准，编辑通过 onDocChange 回传）。 */
  doc?: StudioDoc;
  onDocChange?(doc: StudioDoc): void;
  /** 当前声库/语言（变化时触发 backend.prepareVoice）。 */
  voiceId?: string;
  language?: string;
  /** 宿主渲染配置（原样透传给 backend）。 */
  renderConfig?: unknown;
  /** 断段休止阈值（秒），缺省 DEFAULT_REST_SPLIT。 */
  restSplitSeconds?: number;
  /** 本地偏好键前缀（默认 'omni-score'）。 */
  storagePrefix?: string;
}

/** 宿主预置的参数曲线描述：编辑器不理解曲线含义，仅用于值域/配色/默认值。 */
export interface CurvePreset {
  /** 曲线标识（宿主约定，如 'pitch' / 'breathiness'）。 */
  id: string;
  /** 展示名（缺省显示 id）。 */
  label?: string;
  /** 显示/编辑值域（缺省 0..1）。 */
  min?: number;
  max?: number;
  /** 新建曲线时的缺省采样值（缺省 0）。 */
  value?: number;
  color?: string;
}

export interface ScoreEditorProps extends UseScoreEditorOptions {
  /** 抽屉“渲染”分组的宿主自定义内容（声库/音色/高级设置等）。 */
  renderSettingsSlot?: ReactNode;
  /** 参数曲线预设（宿主可定义 id/值域/标签/颜色；缺省用 0..1 与自动配色）。 */
  curvePresets?: CurvePreset[];
  /** 宿主侧错误提示（例如目录加载失败）：与编辑器自身错误一起显示在画布浮层。 */
  hostError?: string | null;
  className?: string;
  /** 根容器内联样式（宿主可用它覆盖 --os-* 主题变量）。 */
  style?: CSSProperties;
}

export type { PhonemeAutomationLayer, PhonemeUserLayer, SyllableSpec };
