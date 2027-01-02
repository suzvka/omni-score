/**
 * 乐谱工程模型（浏览器侧与节点侧共用的事实源）。
 *
 * 位置用 tick 表达：渲染只消费「顺序 + 秒」序列，绝对位置属于编辑层，
 * 序列化/编译时才折成序列。
 *
 * 文档 v2 为多轨结构：`tracks` 是唯一真相，轨道分为人声轨与音频轨；
 * 人声轨的音符、歌词与参数曲线共用文档的 tick 时间轴。
 */

/** 导出/缺省工程的 PPQ；导入 MIDI 时按源文件头改写。 */
export const TICKS_PER_BEAT = 480;
/** 休止占位音素（声库音素表实测存在，与 AP 同族）。 */
export const REST_PHONEME = 'SP';
/** 自动生成条件曲线的供值帧率约定（外部宿主如 DCsynth 的 RenderCurve.sampleRate 直接引用）；
 * 服务端 resampleCurve 会重采样到模型 fps。 */
export const CURVE_RATE = 100;
/** 默认断段 gap 阈值（秒）。宿主 PieceDivider 的 paddingGap。 */
export const DEFAULT_REST_SPLIT = 0.2;
/** 段首 padding λ 与段尾 padding ρ 的基数（秒）。宿主默认 paddingBase = 100ms；
 * studio 无 onset 表（前导非 onset 音素恒为 0），λ 取该基数。 */
export const PADDING_BASE = 0.1;
/** 参数曲线默认网格密度：每拍采样点数（tick 步长 = ticksPerBeat / 该值）。 */
export const CURVE_STEPS_PER_BEAT = 16;

/**
 * 音节的编辑层（automation）：绝对秒数组 + token/显式语言签名。
 * 宿主重新写入只覆盖本层，不覆盖用户层。
 */
export interface PhonemeAutomationLayer {
  durations: number[];
  signature: string;
}

/**
 * 音节的用户层：稀疏边界位移比例表（边界键 → 偏移秒 / 所属左侧单元当前 unitSeconds）。
 * 内部边界键 = 左侧音素下标字符串；跨音节共享边界键固定为 NEXT_BOUNDARY_KEY。
 */
export interface PhonemeUserLayer {
  offsets: Record<string, number>;
  signature: string;
}

/**
 * 结构化音节（只挂在拖音组首载体音符上）。
 * phonemes 为有序音素 token（有效音节要求非空）；原始层时长由当前音符时长纯派生，
 * 不落盘；automation/user 为可选持久化层。
 */
export interface SyllableSpec {
  phonemes: string[];
  /** 单元默示语言（带 lang/ 前缀的 token 由宿主按前缀解析 wire language）。 */
  language?: string;
  /** 音节→音素解析未命中的兜底占位标记（显式覆写音素后清除）。 */
  unknown?: boolean;
  automation?: PhonemeAutomationLayer;
  user?: PhonemeUserLayer;
}

/** 旧版时长计划：仅用于运行时读取历史 JSON 的兼容迁移，新数据写 SyllableSpec。 */
export interface LegacyNotePhonemePlan {
  auto?: number[];
  edited?: number[];
}

export interface StudioNote {
  id: string;
  /** 起始 tick（绝对）。 */
  start: number;
  /** 长度 tick，>0。 */
  length: number;
  midi: number;
  /** 音节文本（音节-音素体系的音节输入）/ 显示标签。 */
  lyric: string;
  /** 旧版汉字-拼音流程兼容字段；核心音节-音素解析不读取。 */
  pinyin: string;
  /** 音符级语言覆写（低于 syllable.language，高于 track.language）。 */
  language?: string;
  /** 拖音分组信息（仅分组标签，不合并音节）。 */
  groupId: string;
  /** 该音符独立绑定的结构化音节（一音符一音节）。 */
  syllable?: SyllableSpec;
}

/** 中性命名别名（与 StudioNote 完全同形，序列化字段一致）。 */
export type ScoreNote = StudioNote;

/**
 * 一条人声参数曲线。
 *
 * 编辑器不理解曲线含义：`id` 与数值范围由宿主约定，本工程只保证存储与编辑。
 */
export interface ParamCurve {
  /** 曲线标识（宿主定义，如 'pitch' / 'breathiness'）。 */
  id: string;
  /** 采样值；索引 i 对应时间轴 tick = i × stepTick（同轨所有曲线共用同一网格）。 */
  values: number[];
}

/**
 * 人声轨的参数曲线网格：同一起点（tick 0）、同一步长，且所有曲线 `values` 等长
 * （网格点数由各曲线的 `values.length` 推导，不再单独存 length）。
 * 同一索引在每条曲线上都对齐同一时刻，所有曲线的时间轴由此对齐。
 */
export interface VocalCurves {
  /** 相邻采样点的 tick 间隔（> 0）。 */
  stepTick: number;
  curves: ParamCurve[];
}

/** 段内的曲线切片：所有曲线仍共用同一步长与起点（都在段的时间窗内）。 */
export interface CurveSlice {
  stepTick: number;
  /** 段内第一个采样点的绝对 tick（= 网格索引 × stepTick）。
   * 切片只覆盖段的 [startTick, endTick]，不含段首/尾 padding（headPad/tailPad）；
   * 因 sliceCurves 按 floor(fromTick / stepTick) 对齐网格，fromTick 可能早于 segment.startTick。 */
  fromTick: number;
  /** 段内各曲线；所有 values 等长。 */
  curves: ParamCurve[];
}

export interface VocalTrack {
  id: string;
  kind: 'vocal';
  name: string;
  /** 轨道缺省语言（低于 syllable.language，高于选项/编辑器缺省语言）。 */
  language?: string;
  notes: StudioNote[];
  /** 参数曲线（所有曲线共享同一 tick 网格，时间轴对齐）。 */
  curves: VocalCurves;
  /** 宿主自定义曲线容器（key 由宿主约定，如 'pitch'）；编辑器不解释其含义。 */
  curveLayers?: Record<string, SparseCurve>;
  /**
   * 音素序列边界位置（最高权限真相源）：键为段首音符 id（段标识），值为 N+1 个相对段起点的秒位置，严格递增；
   * 存在时音素序列时长由相邻位置差决定，优先级高于 `syllable.automation.durations` 与 `syllable.user.offsets`。
   */
  phonemeSequences?: Record<string, number[]>;
}

/** 宿主自定义的稀疏曲线：独立步长网格，从 tick 0 起算；`null` 为空洞（宿主自行决定回退语义）。 */
export interface SparseCurve {
  /** 相邻采样点的 tick 间隔（> 0），每条曲线独立维护。 */
  stepTick: number;
  /** 采样值；索引 i 对应 tick = i × stepTick；`null` 表示该网格点无值。 */
  values: (number | null)[];
}

/**
 * 音频片段：只引用宿主资产（assetId），文档内不嵌 PCM。
 * 位置用时间轴 tick，素材内部偏移/时长用秒（音频本身是时间量）。
 */
export interface AudioClip {
  id: string;
  /** 宿主资产 id；真实 PCM 由宿主按此 id 提供。 */
  assetId: string;
  /** 展示名（可选）。 */
  name?: string;
  /** 时间轴起点（tick）。 */
  startTick: number;
  /** 素材内起点偏移（秒，>= 0）。 */
  offsetSec: number;
  /** 播放时长（秒，> 0）。 */
  durationSec: number;
  /** 线性增益（缺省 1）。 */
  gain?: number;
}

export interface AudioTrack {
  id: string;
  kind: 'audio';
  name: string;
  clips: AudioClip[];
}

export type StudioTrack = VocalTrack | AudioTrack;

export interface StudioDoc {
  /** 持久化文档格式版本标识（当前恒为 2，供外部序列化识别；包内暂无旧版本迁移逻辑）。 */
  version: 2;
  name: string;
  /** BPM；无 tempo 事件时的缺省，也用于导出。 */
  tempo: number;
  ticksPerBeat: number;
  tracks: StudioTrack[];
}

/** 中性命名别名（与 StudioDoc 完全同形，序列化字段一致）。 */
export type ScoreDoc = StudioDoc;

/** 时间轴解析产物：重叠已剔除、空隙已补休止的有序序列项。 */
export interface TimelineNote {
  id: string;
  /** 空隙补出的休止（非用户实体音符）。 */
  synthetic: boolean;
  rest: boolean;
  startTick: number;
  endTick: number;
  startSec: number;
  durSec: number;
  midi: number;
  lyric: string;
  pinyin: string;
  groupId: string;
  /** 组首载体的音符级语言覆写（低于 syllable.language，高于 track.language）。 */
  language?: string;
  /** 组首载体携带的结构化音节（含三层时长计划）；非载体无此字段。 */
  syllable?: SyllableSpec;
  /** 旧版 JSON 的 note.phonemes 计划（仅兼容读取，不落新数据）。 */
  legacyPlan?: LegacyNotePhonemePlan;
}

export interface ResolvedTimeline {
  notes: TimelineNote[];
  /** 因重叠而不发音的原音符 id（UI 灰显）。 */
  dropped: string[];
  /** 该人声轨的参数曲线网格（resolveTimeline 按轨带入）。 */
  curves: VocalCurves;
}

/** 一次渲染任务 = 一个选区片段（契约的 state 无绝对位置，段内从 0 起算）。 */
export interface Segment {
  /** 稳定段序号（恒等于 segments 数组下标，供渲染队列/选中集/播放器排程作 key）。 */
  index: number;
  startTick: number;
  endTick: number;
  startSec: number;
  endSec: number;
  notes: TimelineNote[];
  /** 段首/尾 padding（λ/ρ，秒）：只进 state 的 SP 上下文，渲染后按它裁掉（不属于段的可听范围）。 */
  headPadSeconds: number;
  tailPadSeconds: number;
  /** 与该段 tick 窗口重叠的参数曲线切片（无曲线时为空）。 */
  curves?: CurveSlice;
}

/** 音节 → 音素（显式音节或词典命中情况）。 */
export interface Syllable {
  lyric: string;
  pinyin: string;
  phonemes: string[];
  /** 该单元生效语言（显式/轨道/选项回退），进入默认指纹。 */
  language?: string;
  /** 无显式音节且宿主解析无该发音（含未解析 fallback 歌词）。 */
  unknown: boolean;
}

/** 参数曲线默认步长（tick）：每拍 CURVE_STEPS_PER_BEAT 个采样点，至少 1 tick。 */
export function defaultCurveStep(ticksPerBeat: number): number {
  const ppq = Number.isFinite(ticksPerBeat) && ticksPerBeat > 0 ? ticksPerBeat : TICKS_PER_BEAT;
  return Math.max(1, Math.round(ppq / CURVE_STEPS_PER_BEAT));
}

function safeStep(stepTick: number | undefined): number {
  return typeof stepTick === 'number' && Number.isFinite(stepTick) && stepTick > 0
    ? stepTick
    : defaultCurveStep(TICKS_PER_BEAT);
}

/** 空的曲线网格（无曲线、长度为 0）。 */
export function emptyCurves(stepTick?: number): VocalCurves {
  return { stepTick: safeStep(stepTick), curves: [] };
}

/** 空的段内曲线切片。 */
export function emptyCurveSlice(stepTick?: number): CurveSlice {
  return { stepTick: safeStep(stepTick), fromTick: 0, curves: [] };
}

function randomPart(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function noteId(): string {
  return `n${randomPart()}`;
}

/** 轨道 id：人声轨 `vt_…`，音频轨 `at_…`。 */
export function trackId(kind: StudioTrack['kind']): string {
  return `${kind === 'audio' ? 'at' : 'vt'}_${randomPart()}`;
}

/** 音频片段 id。 */
export function clipId(): string {
  return `ac_${randomPart()}`;
}

export function emptyVocalTrack(
  name = '人声轨',
  options: { id?: string; stepTick?: number; notes?: StudioNote[]; curves?: VocalCurves; language?: string } = {},
): VocalTrack {
  return {
    id: options.id ?? trackId('vocal'),
    kind: 'vocal',
    name,
    ...(options.language ? { language: options.language } : {}),
    notes: options.notes ?? [],
    curves: options.curves ?? emptyCurves(options.stepTick),
  };
}

export function emptyAudioTrack(name = '音频轨', options: { id?: string; clips?: AudioClip[] } = {}): AudioTrack {
  return {
    id: options.id ?? trackId('audio'),
    kind: 'audio',
    name,
    clips: options.clips ?? [],
  };
}

/** 新工程：一条空人声轨。 */
export function emptyDoc(name = 'untitled'): StudioDoc {
  return {
    version: 2,
    name,
    tempo: 120,
    ticksPerBeat: TICKS_PER_BEAT,
    tracks: [emptyVocalTrack('人声轨')],
  };
}
