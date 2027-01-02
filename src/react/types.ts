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
import type { TickInterval } from '../core/edge-padding';
import type { AudioReadyPcm, AudioReadyStatus } from '../core/audio-ready';

export type { TickInterval, AudioReadyPcm, AudioReadyStatus };
import type { Studio } from './use-score-editor';
import type { EditorThemeMode } from './theme';

/** 画布叠加层渲染上下文：宿主用共享坐标换算出自己的曲线位置。 */
export interface PianoOverlayContext {
  /** tick → 画布内横坐标（px）。 */
  xOf: (tick: number) => number;
  /** MIDI 音高 → 画布内纵坐标（px，与钢琴键行对齐）。 */
  yOf: (midi: number) => number;
  /** 画布内纵坐标 → MIDI 音高。 */
  midiAtY: (y: number) => number;
  /** 当前钢琴键行高（px）。 */
  rowHeight: number;
  /** 网格区矩形（px，相对画布左上角）；overlay 会被裁剪到此区域内。 */
  grid: { left: number; top: number; width: number; height: number };
  /** 当前视口可见的 tick 范围（用于裁剪/抽稀）。 */
  viewportTicks: { from: number; to: number };
  /** 编辑器状态（读文档、提交等）。 */
  studio: Studio;
}

/** 宿主自定义的钢琴窗叠加层；`render` 返回 react-konva 节点（层本身 listening=false，不接收事件）。 */
export interface PianoOverlaySpec {
  id: string;
  /** `under-notes` 在背景网格之上、音符之下；`over-notes` 在音符之上。 */
  slot: 'under-notes' | 'over-notes';
  /** 叠加层整体不透明度（0..1，默认 1）。 */
  opacity?: number;
  render: (ctx: PianoOverlayContext) => ReactNode;
}

/** 内置音符钢琴窗的主窗口 id。 */
export const PIANO_ROLL_WINDOW_ID = 'piano-roll';

/** 曲线窗口绘制/取值点：横坐标 tick，纵坐标为曲线自身值域（MIDI 曲线即 MIDI 音高值）。 */
export interface CurveValuePoint {
  tick: number;
  value: number;
}

/**
 * 曲线组层（WindowGroup 归属某轨道后）提供给曲线的窄作用域。
 * 曲线层只通过它读写曲线与读取发声区间，不接触轨道对象或完整 Studio。
 */
export interface CurveGroupScope {
  readonly stepTick: number;
  readonly curves: ReadonlyArray<{ id: string; values: readonly number[] }>;
  readonly soundingIntervals: readonly TickInterval[];
  paintCurve(curveId: string, points: readonly CurveValuePoint[]): void;
  setCurveValue(curveId: string, tick: number, value: number): void;
}

/** 曲线窗口渲染上下文：x 按共享时间轴映射，y 按该曲线窗口自身的值域或音高映射。 */
export interface CurveWindowContext {
  xOf: (tick: number) => number;
  tickAtX: (x: number) => number;
  yOf: (value: number) => number;
  valueAtY: (y: number) => number;
  /** 网格区矩形（px，相对画布左上角）。 */
  grid: { left: number; top: number; width: number; height: number };
  viewportTicks: { from: number; to: number };
  focused: boolean;
  /** 曲线组层预解析好的采样（自定义 render 直接消费，无需回查轨道）。 */
  samples: { stepTick: number; values: readonly (number | null)[] };
  /** 时间轴可见区间（tick）：null = 常显；数组 = 仅在这些区间显示（默认折线已应用，自定义 render 可自行消费）。 */
  visibleIntervals: readonly TickInterval[] | null;
}

/** 子窗口基于时间轴的显示/隐藏策略：返回「要显示」的区间集合；未设置策略 = 常显。 */
export type CurveVisibilityPolicy =
  | { type: 'sounding' }
  | { type: 'intervals'; intervals: readonly TickInterval[] }
  | ((ctx: { scope: CurveGroupScope; soundingIntervals: readonly TickInterval[] }) => readonly TickInterval[]);

/**
 * 曲线窗口描述：既可作为独立主窗口占满主画布，也可作为子窗口叠加在其他主窗口上。
 * 库不理解曲线含义，不硬编码任何具体曲线 id。
 */
export interface CurveWindowSpec {
  id: string;
  /** 展示名（缺省取 CurvePreset.label 或 id）。 */
  label?: string;
  /** 曲线颜色（缺省取 CurvePreset.color 或主题色板循环色）。 */
  color?: string;
  /** 值域下限（缺省 0 或 CurvePreset.min）。 */
  min?: number;
  /** 值域上限（缺省 1 或 CurvePreset.max，保证大于 min）。 */
  max?: number;
  /** y 轴语义：'value' 按 min..max 映射网格高度（默认）；'midi' 叠加在钢琴窗上时按琴键行中心对齐。 */
  yAxis?: 'value' | 'midi';
  /** 绑定的 track.curves 曲线 id（缺省等于 id）。 */
  curveId?: string;
  /** 未传 windowGroups 自动派生默认分组时，默认并入哪些窗口所在的分组（填窗口 id，如 PIANO_ROLL_WINDOW_ID）。 */
  defaultOverlayOn?: string[];
  /** 叠加在钢琴窗时位于音符之下还是之上（默认 'over-notes'）。 */
  slot?: 'under-notes' | 'over-notes';
  /** 只读曲线：仍可作主窗口或子窗口显示，但不接收画笔写入。 */
  readonly?: boolean;
  /** 基于时间轴的显示/隐藏策略（缺省常显；默认折线在区间外断开并按边界插值收口，只影响显示不改数据）。 */
  visibility?: CurveVisibilityPolicy;
  /** 自定义采样读取（不填则读取所属曲线组绑定轨道的曲线）。 */
  readValues?: (scope: CurveGroupScope) => { stepTick: number; values: Array<number | null> } | null;
  /** 自定义画笔提交（松手一次调用；不填则写所属曲线组绑定轨道的曲线）。 */
  onPaintLine?: (points: readonly CurveValuePoint[], scope: CurveGroupScope) => void;
  /**
   * 自定义 Konva 绘制内容（不填则用内置折线/锚点渲染 readValues 采样）。
   * 返回节点应保持自身基准不透明度，焦点/非焦点不透明度由外层 Group/Layer 统一施加。
   */
  render?: (ctx: CurveWindowContext) => ReactNode;
}

/** 画布手势事件点：像素坐标已换算为 tick / MIDI，宿主自行决定值域映射。 */
export interface GesturePoint {
  x: number;
  y: number;
  tick: number;
  /** 指针位置的连续 MIDI 值（未取整/未钳制；y→音高光标映射用）。 */
  midi: number;
  /** 指针是否落在钢琴窗网格区内（非标尺/键位栏/底部 lane）。 */
  inGrid: boolean;
  button: number;
  shift: boolean;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
}

/** 宿主自定义画布手势接管接口；`onDown` 返回 true 表示本次笔画由宿主接管。 */
export interface CanvasGestureHandler {
  active: boolean;
  /** 激活时画布光标（缺省沿用编辑器默认光标）。 */
  cursor?: string;
  onDown: (e: GesturePoint, studio: Studio) => boolean;
  onMove?: (e: GesturePoint, studio: Studio) => void;
  onUp?: (e: GesturePoint, studio: Studio) => void;
  onCancel?: () => void;
}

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
  /** samples[0] 相对 segment.startSec 的偏移秒（默认 0；若波形保留了头边距 SP 以播放拍点前声母，传 -headPadSeconds）。 */
  offsetSec?: number;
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

export interface LyricInputHookInput {
  /** 用户原始输入文本（单音符歌词栏文本或批量填词整段文本）。 */
  text: string;
  /** 目标音符 id（批量填词按时间顺序排列，与返回音节数组逐位对齐）。 */
  noteIds: readonly string[];
  /** 目标人声轨 id。 */
  trackId: string;
}

/**
 * 宿主下发的音频就绪事件（类型化订阅回调）。
 * segmentIndex 在目标轨道内定位段；audio 为 null 表示撤销该段就绪。
 */
export interface AudioReadyEvent {
  /** 目标轨道 id；缺省表示当前活跃轨道。 */
  trackId?: string;
  segmentIndex: number;
  audio: AudioReadyPcm | null;
}

export interface EditorBackend {
  /**
   * 统一“音频就绪”事件源：宿主在某段可播放音频就绪或撤销时调用 listener（不在乎来源）。
   * 返回可选退订函数；未返回时由编辑器在解绑/换 backend 时释放监听引用。
   */
  onAudioReady?(listener: (event: AudioReadyEvent) => void): void | (() => void);
  /**
   * 歌词输入钩子：用户在歌词栏录入或批量填词时触发（仅覆写歌词触发，覆写音素不触发）。
   * 返回与 noteIds 一一对应的音节文本数组，核心将其写入 note.lyric（音节）并按音节→音素解析重建音节；
   * 采用「汉字→拼音」流程的宿主可在钩子内把汉字转成音节/拼音字符串返回。
   * 返回 undefined 表示不转换，按默认规则处理原始输入（单音符取 trim 原文，批量填词按空白切分）。
   */
  lyricInput?(input: LyricInputHookInput): readonly string[] | undefined;
  /** 可选 G2P（音节→音素）：音节文本 → 音素 token（同步；未就绪返回 unknown 即可）。显式 syllable 模式可不提供。 */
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
  /** 受控当前活跃轨 id：提供时编辑器以它为准，setActiveTrack 通过 onActiveTrackChange 回传。 */
  activeTrackId?: string;
  /** 非受控模式下初始活跃轨 id（缺省取 tracks[0]）。 */
  defaultActiveTrackId?: string;
  /** 用户或内部请求切换活跃轨时的回调（新增/删除/MIDI 导入导致的切轨同样触发）。 */
  onActiveTrackChange?(id: string): void;
  /**
   * 提交前变换钩子：内部每次用户编辑 commit 前同步调用一次（纯函数）。
   * 宿主可在 next 上同步修改自己的扩展数据（如 `curveLayers`）以响应音符变化；返回 prev 可取消本次提交。
   * undo/redo 直接恢复历史快照，不会触发该钩子。
   */
  transformCommit?: (prev: StudioDoc, next: StudioDoc) => StudioDoc;
  /** 为 true 时暂停自动预渲染（播放中仍按需补渲）；用于宿主连续编辑期间避免反复触发推理。 */
  suspendAutoPrewarm?: boolean;
}

/** 窗口分组配置：前台时组内窗口全部对等展示，不区分主/子，只有焦点与非焦点。 */
export interface WindowGroup {
  /** 分组 id（菜单内唯一）。 */
  id: string;
  /** 菜单展示名（如 '旋律' / '唱法'）。 */
  label: string;
  /** 分组包含的全部窗口 id（PIANO_ROLL_WINDOW_ID 或曲线窗口 id），在前台时全部展示。 */
  windowIds: string[];
  /** 主窗口：当该分组被展示时默认提供信息（默认焦点）的窗口 id。 */
  mainWindowId: string;
}

/** 宿主预置的参数曲线描述：编辑器不理解曲线含义，仅用于值域/配色/默认值与曲线窗口派生。 */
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
  /** 参数曲线预设（定义 id/值域/标签/颜色/默认值；同时作为可用曲线窗口来源）。 */
  curvePresets?: CurvePreset[];
  /** 钢琴窗叠加层（宿主自定义绘制，slot 决定在音符之上或之下）；层不接收输入事件。 */
  pianoOverlays?: PianoOverlaySpec[];
  /** 额外接入或覆盖的曲线窗口（与 track.curves / curvePresets 派生的曲线窗口合并，同 id 字段覆盖）。 */
  curveWindows?: CurveWindowSpec[];
  /**
   * 窗口分组列表（下拉菜单项）。选中某分组时其 windowIds 全部展示在画布上，
   * 焦点默认落在 mainWindowId 上，组内只有焦点与非焦点之分。
   * 缺省自动派生：音符窗分组（带 defaultOverlayOn 曲线）+ 每个曲线窗口各一组。
   */
  windowGroups?: WindowGroup[];
  /** 音符整体不透明度（0..1，默认 1）；宿主开启叠加编辑工具时可调低以突出曲线。 */
  noteOpacity?: number;
  /** 画布手势接管：active 且 onDown 返回 true 时，PianoRoll 跳过音符编辑/平移，把本次笔画路由给宿主。 */
  canvasGesture?: CanvasGestureHandler;
  /** 宿主侧错误提示（例如目录加载失败）：与编辑器自身错误一起显示在画布浮层。 */
  hostError?: string | null;
  className?: string;
  /** 编辑器视觉主题（默认 'dark'，对齐参考编辑器的深色/浅色外观）。 */
  theme?: EditorThemeMode;
  /** 根容器内联样式（宿主可用它覆盖 --os-* 主题变量）。 */
  style?: CSSProperties;
}

export type { PhonemeAutomationLayer, PhonemeUserLayer, SyllableSpec };

/** 音符右缘可改时值的水平命中宽度（px，从右边界向内计算）。 */
export const NOTE_RESIZE_ZONE_PX = 8;

/**
 * 音符右缘是否可发起改时值拖拽（hover 光标与 pointer/mouse 按下共用同一判定）。
 * 规则与按下后的选区变化一致：非追加按下会把未选音符收拢为单选；
 * 追加按下切换该音符选中态，只有最终仅剩该音符被选中时才进入 resize。
 */
export function canStartNoteResize(input: {
  pointX: number;
  rightEdge: number;
  resizeZonePx?: number;
  selectionSize: number;
  noteSelected: boolean;
  additive: boolean;
}): boolean {
  const zone = input.resizeZonePx ?? NOTE_RESIZE_ZONE_PX;
  if (input.pointX < input.rightEdge - zone) return false;
  const size = Math.max(0, input.selectionSize);
  if (input.additive) {
    if (input.noteSelected && size > 1) return false;
    return (input.noteSelected ? size : size + 1) === 1;
  }
  return (input.noteSelected ? size : 1) === 1;
}
