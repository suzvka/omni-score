/**
 * 段 → 中立音节/音素契约载荷（纯函数，零宿主/零协议依赖）。
 *
 * 编辑器按「发音单元」（音符或拖音组）把音符解析为音素 token，并计算
 * 每个音节的音素时长（原始 / 编辑 / 用户三层，见 phonemes.ts）。
 * 显式 syllable.phonemes 优先，不调用宿主 resolver；无显式音节才回退词典解析。
 * 宿主渲染适配器在此之上生成自己的请求契约（如 RenderState 等）。
 *
 * SegmentPayload 只含渲染契约字段（syllables/members/unknown/effective/baseEffective/userOffsets/pads/curves），
 * 不含 UI 派生视图或可推导标量；UI 边界元数据由 buildSegmentPayloadDetailed 的 plan 返回。
 */
import { phonemeUnitSignature, planPhonemeDurations, validUserOffsets, type PhonemeBoundaryView, type SegmentPhonemePlanResult } from './phonemes';
import {
  emptyCurveSlice,
  REST_PHONEME,
  type CurveSlice,
  type LegacyNotePhonemePlan,
  type Segment,
  type SparseCurve,
  type Syllable,
  type SyllableSpec,
} from './types';

export interface PhonemeResolution {
  pinyin: string;
  tokens: string[];
  unknown: boolean;
}

export type SyllableResolver = (lyric: string, pinyin: string) => PhonemeResolution;

/** 音节计划覆盖查找：返回完整 SyllableSpec（含显式 token/language 与时长层）。 */
export type SyllablePlanLookup = (carrierId: string) => SyllableSpec | null | undefined;
/** @deprecated 使用 SyllablePlanLookup；保留别名兼容旧调用。 */
export type PhonemePlanLookup = SyllablePlanLookup;

export interface SegmentPayload {
  /** 与 members 同序（休止组也占位，tokens=[SP]）。 */
  syllables: Syllable[];
  /** 与 syllables 同序的成员音符 id（拖音组会含多个）。 */
  members: string[][];
  /** 未解析/非法音节的展示标签（需要宿主 G2P 或显式音素）。 */
  unknown: string[];
  /** 段内逐音素有效时长（三层规划结果，不含边距垫片，Σ 即段总秒）。 */
  effective: number[];
  /** 不含用户层的下层扁平基准时长（DS 词布局基线权重；缺省回退 effective）。 */
  baseEffective?: number[];
  /** 与 syllables 同序的已校验稀疏用户边界键值（含 'next'/'head'，供扁平 DS 时间线直接叠加）。 */
  userOffsets?: Array<Record<string, number>>;
  /** 首/尾边距（秒，0 = 段首/段尾本身是休止）。 */
  headPadSeconds: number;
  tailPadSeconds: number;
  /** 段内参数曲线切片（与笔记同一 tick 时间轴；无曲线时为空）。 */
  curves: CurveSlice;
  /** 宿主自定义曲线层快照（活动人声轨 `VocalTrack.curveLayers`；编辑器不解释其含义，供宿主后端消费）。 */
  curveLayers?: Record<string, SparseCurve>;
}

/** 详版构建结果：契约载荷 + 边界元数据（UI 拖拽/预览派生视图，不进默认指纹）。 */
export interface DetailedSegmentPayload {
  payload: SegmentPayload;
  plan: SegmentPhonemePlanResult;
}

/** 一组的时轴表现（UI 派生视图，由 groupViews 构造，不进 SegmentPayload 与默认指纹）。startSec/endSec 为段内相对秒。 */
export interface GroupView {
  ids: string[];
  startSec: number;
  endSec: number;
  lyric: string;
  pinyin: string;
  phonemes: string[];
  unknown: boolean;
  rest: boolean;
  /** 时间轴补出的合成休止（无工程实体）：计划不可挂载，边界锁死。 */
  synthetic: boolean;
}

/** 逐音素时长条的一块（UI 派生视图，由 phonemeBlocks 构造；startSec 段内相对）。 */
export interface PhonemeBlock {
  token: string;
  /** 所属组在 groups 数组中的下标（与 GroupView 对应）。 */
  groupIndex: number;
  startSec: number;
  durSec: number;
  unknown: boolean;
  rest: boolean;
  /** 计划载体（组首音符 id）；合成休止组无载体。 */
  carrierId: string | null;
  /** 合成休止块：不可编辑，两侧边界锁死（与 carrierId === null 恒等价）。 */
  locked: boolean;
}

export interface BuildSegmentPayloadOptions {
  /** 缺省语言（低于 syllable.language、note.language 与 trackLanguage，高于内置 'zh'）。 */
  language?: string;
  /** 当前人声轨缺省语言（低于 syllable.language 与 note.language，高于 options.language）。 */
  trackLanguage?: string;
  /** 未给时取 segment.headPadSeconds / segment.tailPadSeconds。 */
  headPadSeconds?: number;
  tailPadSeconds?: number;
  /** 可选覆盖音节计划查找（未给则直接读 TimelineNote.syllable）。 */
  planOf?: SyllablePlanLookup;
  /** 活动人声轨的自定义曲线层（原样进 payload.curveLayers）。 */
  curveLayers?: Record<string, SparseCurve>;
}

interface Unit {
  tokens: string[];
  ids: string[];
  carrierId: string;
  language: string;
  rest: boolean;
  lyric: string;
  pinyin: string;
  unknown: boolean;
  spec?: SyllableSpec;
  legacyPlan?: LegacyNotePhonemePlan;
}

function cleanLanguage(language: string | undefined): string | undefined {
  const clean = language?.trim().toLowerCase() ?? '';
  return clean ? clean : undefined;
}

function validTokens(tokens: unknown): tokens is string[] {
  return Array.isArray(tokens)
    && tokens.length > 0
    && tokens.every((token) => typeof token === 'string' && token.trim() !== '');
}

/**
 * 按音节单元构建 units：显式 syllable.phonemes 优先且不调用 resolver；
 * 拖音（同 groupId）并入组首；休止自成单元（SP）；未命中/非法不能留空组 →
 * 占位 SP 并标记待修。
 */
function buildUnits(
  notes: Segment['notes'],
  resolve: SyllableResolver | undefined,
  options: BuildSegmentPayloadOptions,
): { units: Unit[]; unknown: string[] } {
  const unknown: string[] = [];
  const units: Unit[] = [];
  const defaultLanguage = cleanLanguage(options.trackLanguage) ?? cleanLanguage(options.language) ?? 'zh';
  let open: { groupId: string; unit: Unit } | null = null;

  for (const note of notes) {
    if (note.rest) {
      units.push({
        tokens: [REST_PHONEME],
        ids: [note.id],
        carrierId: note.id,
        language: defaultLanguage,
        rest: true,
        lyric: '',
        pinyin: '',
        unknown: false,
      });
      open = null;
      continue;
    }
    if (open && open.groupId === note.groupId) {
      open.unit.ids.push(note.id);
      continue;
    }

    const spec = options.planOf ? options.planOf(note.id) : note.syllable;
    const explicit = spec !== null && spec !== undefined;
    const language = cleanLanguage(spec?.language) ?? cleanLanguage(note.language) ?? defaultLanguage;
    let tokens: string[] = [REST_PHONEME];
    let pinyin = note.pinyin;
    let isUnknown = false;
    let plannerSpec: SyllableSpec | undefined;
    let legacyPlan: LegacyNotePhonemePlan | undefined;

    if (explicit) {
      if (validTokens(spec.phonemes)) {
        tokens = [...spec.phonemes];
        plannerSpec = spec;
      } else {
        isUnknown = true;
      }
    } else {
      const hit = resolve?.(note.lyric, note.pinyin);
      if (hit && !hit.unknown && validTokens(hit.tokens)) {
        tokens = [...hit.tokens];
        pinyin = hit.pinyin;
        legacyPlan = note.legacyPlan;
      } else {
        isUnknown = true;
        if (hit) pinyin = hit.pinyin;
      }
    }

    if (isUnknown) unknown.push(note.lyric || note.pinyin || note.id);
    const unit: Unit = {
      tokens,
      ids: [note.id],
      carrierId: note.id,
      language,
      rest: false,
      lyric: note.lyric,
      pinyin,
      unknown: isUnknown,
      ...(plannerSpec ? { spec: plannerSpec } : {}),
      ...(legacyPlan ? { legacyPlan } : {}),
    };
    units.push(unit);
    open = { groupId: note.groupId, unit };
  }
  return { units, unknown };
}

/**
 * 详版构建：音节/成员/未命中/有效音素时长/边距/曲线 + 边界元数据。
 * 不涉及任何合成协议（pad SP 音符、模型分组、曲线由宿主适配器自行组装）。
 */
export function buildSegmentPayloadDetailed(
  segment: Segment,
  resolve: SyllableResolver | undefined,
  options: BuildSegmentPayloadOptions = {},
): DetailedSegmentPayload {
  const notes = segment.notes;
  const byId = new Map(notes.map((note) => [note.id, note]));
  const { units, unknown } = buildUnits(notes, resolve, options);

  const syllables: Syllable[] = units.map((unit) => ({
    lyric: unit.lyric,
    pinyin: unit.pinyin,
    phonemes: unit.tokens,
    language: unit.language,
    unknown: unit.unknown,
  }));
  const members = units.map((unit) => [...unit.ids]);

  const headRequest = options.headPadSeconds ?? segment.headPadSeconds ?? 0;
  const tailRequest = options.tailPadSeconds ?? segment.tailPadSeconds ?? 0;
  const headPad = notes.length && !notes[0]!.rest ? Math.max(0, headRequest) : 0;
  const tailPad = notes.length && !notes[notes.length - 1]!.rest ? Math.max(0, tailRequest) : 0;

  const plan = planPhonemeDurations(units.map((unit) => ({
    carrierId: unit.carrierId,
    phonemes: unit.tokens,
    unitSeconds: unit.ids.reduce((sum, id) => sum + (byId.get(id)?.durSec ?? 0), 0),
    rest: unit.rest,
    ...(unit.spec ? { plan: unit.spec } : {}),
    ...(unit.legacyPlan ? { legacyPlan: unit.legacyPlan } : {}),
  })));

  return {
    payload: {
      syllables,
      members,
      unknown,
      effective: plan.effective,
      baseEffective: plan.baseEffective,
      userOffsets: units.map((unit) => (
        unit.rest || !unit.spec
          ? {}
          : validUserOffsets(unit.spec.user, unit.tokens.length, phonemeUnitSignature(unit.tokens, unit.spec.language))
      )),
      headPadSeconds: headPad,
      tailPadSeconds: tailPad,
      curves: segment.curves ?? emptyCurveSlice(),
      ...(options.curveLayers && Object.keys(options.curveLayers).length
        ? { curveLayers: options.curveLayers }
        : {}),
    },
    plan,
  };
}

/** 构建段的中立契约载荷（详版去掉边界元数据）。 */
export function buildSegmentPayload(
  segment: Segment,
  resolve?: SyllableResolver,
  options: BuildSegmentPayloadOptions = {},
): SegmentPayload {
  return buildSegmentPayloadDetailed(segment, resolve, options).payload;
}

/** 组 → 时轴表现（段内相对秒）。members 与 syllables 同序。 */
export function groupViews(
  segment: Pick<Segment, 'notes'>,
  syllables: readonly Syllable[],
  members: readonly (readonly string[])[],
): GroupView[] {
  const byId = new Map(segment.notes.map((note) => [note.id, note]));
  return members.map((ids, index) => {
    const syllable = syllables[index];
    // 起点必须从成员自身推，不能拿段首音符兜底——否则每组的 startSec 都会被压到 0
    let startSec = Number.POSITIVE_INFINITY;
    let endSec = 0;
    let rest = true;
    for (const id of ids) {
      const note = byId.get(id);
      if (!note) continue;
      startSec = Math.min(startSec, note.startSec);
      endSec = Math.max(endSec, note.startSec + note.durSec);
      rest = rest && note.rest;
    }
    if (!Number.isFinite(startSec)) startSec = 0;
    return {
      ids: [...ids],
      startSec,
      endSec,
      lyric: syllable?.lyric ?? '',
      pinyin: syllable?.pinyin ?? '',
      phonemes: syllable?.phonemes ?? [],
      unknown: syllable?.unknown ?? true,
      rest,
      synthetic: ids.length > 0 && ids.every((id) => byId.get(id)?.synthetic === true),
    };
  });
}

/**
 * 逐音素时长条：按段内有效时长（三层规划结果）顺序累加铺排——
 * 块从中段起可漂移于音符矩形（音符只是视觉参考），段尾对齐段总长。
 */
export function phonemeBlocks(groups: readonly GroupView[], effective: readonly number[]): PhonemeBlock[] {
  const blocks: PhonemeBlock[] = [];
  const total = groups.reduce((sum, group) => sum + group.phonemes.length, 0);
  const usable = effective.length === total ? effective : null;
  let cursor = 0;
  let at = 0;
  groups.forEach((group, groupIndex) => {
    const locked = group.synthetic;
    const carrierId = locked ? null : group.ids[0] ?? null;
    const fallback = (group.endSec - group.startSec) / Math.max(1, group.phonemes.length);
    for (let i = 0; i < group.phonemes.length; i += 1) {
      const durSec = usable?.[cursor] ?? fallback;
      blocks.push({
        token: group.phonemes[i]!,
        groupIndex,
        startSec: at,
        durSec,
        unknown: group.unknown,
        rest: group.rest,
        carrierId,
        locked,
      });
      at += durSec;
      cursor += 1;
    }
  });
  return blocks;
}

export type { PhonemeBoundaryView };
