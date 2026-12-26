/**
 * 乐句首尾自动 SP 边距（Web 钢琴窗与 DSSP 适配层同口径）。
 *
 * 对齐宿主 PieceDivider：piece 首边界 = 首音符 − λ、尾边界 = 末音符尾 + ρ，
 * λ/ρ 的取值由段切分（timeline.splitSegments）按组算好并挂在 Segment 上；
 * 休止音符侧为 0（studio 无 onset 表，λ 取 paddingBase）。
 *
 * 音素行（phrasePhonemeBlocks）与契约 state 共用同一 DS 词时间线：声母落在拍点前、韵母对齐主音符起点；
 * 波形若保留头边距以容纳拍点前声母，宿主用 SegmentRenderResult.offsetSec = -headPadSeconds 标出起点偏移。
 */
import { PADDING_BASE, REST_PHONEME, type TimelineNote } from './types';
import type { PhonemeBoundaryView, SegmentPhonemePlanResult } from './phonemes';
import { phonemeBlocks, type GroupView, type PhonemeBlock } from './segment';

/**
 * 段首尾各补一个 SP 休止音符（各自独立成组）。
 * 句首用中性 C4（镜像适配层：首位置给常数音高）；句尾沿用末音符高。
 * 段首/段尾本身是休止时不补（对齐 PieceDivider：rest 侧 padding 为 0，空白已由休止音符表达）。
 */
export function padSegmentNotes(notes: TimelineNote[], headSeconds: number, tailSeconds: number): TimelineNote[] {
  if (!notes.length) return notes;
  const head = notes[0].rest ? 0 : Math.max(0, headSeconds);
  const tail = notes[notes.length - 1].rest ? 0 : Math.max(0, tailSeconds);
  if (head <= 0 && tail <= 0) return notes;
  const first = notes[0];
  const last = notes[notes.length - 1];
  return [
    ...(head > 0
      ? [{
          id: 'pad:head',
          synthetic: true,
          rest: true,
          startTick: first.startTick,
          endTick: first.startTick,
          startSec: first.startSec - head,
          durSec: head,
          midi: 60,
          lyric: '',
          pinyin: '',
          groupId: 'pad:head',
        }]
      : []),
    ...notes,
    ...(tail > 0
      ? [{
          id: 'pad:tail',
          synthetic: true,
          rest: true,
          startTick: last.endTick,
          endTick: last.endTick,
          startSec: last.startSec + last.durSec,
          durSec: tail,
          midi: last.midi,
          lyric: '',
          pinyin: '',
          groupId: 'pad:tail',
        }]
      : []),
  ];
}

/** DS 分词中文元音表（韵母 + SP/AP，对齐 dsmusic Vowel / DCsynth VOWELS）。 */
const ZH_WORD_VOWELS: ReadonlySet<string> = new Set([
  'a', 'ai', 'ao', 'an', 'ang',
  'o', 'ou', 'ong',
  'e', 'ei', 'er', 'en', 'eng', 'E', 'En',
  'u', 'ui', 'uo', 'un', 'ua', 'uai', 'uan', 'uang',
  'i', 'iu', 'ie', 'in', 'ing', 'iao', 'ian', 'iang', 'iong', 'ia', 'ir', 'i0',
  'v', 'van', 'vn', 've',
  REST_PHONEME, 'AP',
]);

/** DS 分词英文元音表（ARPAbet，剥掉 lang/ 前缀匹配）。 */
const EN_WORD_VOWELS: ReadonlySet<string> = new Set([
  'aa', 'ae', 'ah', 'ao', 'aw', 'ay', 'eh', 'er', 'ey', 'ih', 'iy', 'ow', 'oy', 'uh', 'uw',
]);

function phonemeBareName(token: string): string {
  const slash = token.indexOf('/');
  return slash >= 0 ? token.slice(slash + 1) : token;
}

function cleanLanguageCode(language: string | undefined): string | undefined {
  const clean = language?.trim().toLowerCase() ?? '';
  return clean || undefined;
}

/** SP/AP（允许 lang/ 前缀）：休止/呼吸边界。 */
export function isPhrasePauseToken(token: string): boolean {
  const name = phonemeBareName(token);
  return name === REST_PHONEME || name === 'AP';
}

/**
 * DS 元音边界判定：韵母、SP、AP 开新词；声母并入前一词。
 * 语言优先取 token 的 `lang/` 前缀，缺省回退 fallbackLanguage（默认 zh）。
 */
export function isPhraseVowelToken(token: string, fallbackLanguage = 'zh'): boolean {
  const bare = phonemeBareName(token);
  if (bare === REST_PHONEME || bare === 'AP') return true;
  const slash = token.indexOf('/');
  const lang = cleanLanguageCode(slash > 0 ? token.slice(0, slash) : fallbackLanguage) ?? 'zh';
  return (lang === 'en' ? EN_WORD_VOWELS : ZH_WORD_VOWELS).has(bare);
}

export interface PhonemeWordSpan {
  /** 词首音素下标（含）。 */
  start: number;
  /** 词内音素数（≥1）。 */
  count: number;
  /** 词首元音所属主音符在 wire notes 中的下标。 */
  unit: number;
}

/**
 * DS 分词：韵母/SP/AP 开词、其后声母并入本词直到下一个元音前；
 * 词首不是元音时（段首裸声母兜底）并入第一个元音词。
 * 由此「头休止 SP 词」天然收进首个音节的声母，使其在拍点前发声。
 */
export function splitPhonemeWords(
  tokens: readonly string[],
  unitOf: readonly number[],
  isVowel: (token: string, index: number) => boolean,
): PhonemeWordSpan[] {
  if (tokens.length === 0) return [];
  const spans: PhonemeWordSpan[] = [];
  let start = 0;
  let lead = !isVowel(tokens[0]!, 0);
  for (let i = 1; i < tokens.length; i += 1) {
    if (!isVowel(tokens[i]!, i)) continue;
    if (lead) {
      lead = false;
      continue;
    }
    spans.push({ start, count: i - start, unit: unitOf[start]! });
    start = i;
  }
  spans.push({ start, count: tokens.length - start, unit: unitOf[start]! });
  return spans;
}

/** 构建乐句发音时间线所需的最小载荷视图（SegmentPayload 直接满足）。 */
export interface PhrasePhonemePayloadView {
  syllables: readonly { phonemes: readonly string[]; language?: string }[];
  members: readonly (readonly string[])[];
  effective?: readonly number[];
  headPadSeconds?: number;
  tailPadSeconds?: number;
}

export interface BuildPhrasePhonemeLayoutOptions {
  /** 缺省语言（低于 syllable.language 与 trackLanguage，高于内置 'zh'）。 */
  language?: string;
  trackLanguage?: string;
  /** 未给时取 payload.headPadSeconds / tailPadSeconds（其缺省来自 segment）。 */
  headPadSeconds?: number;
  tailPadSeconds?: number;
  /** 自定义元音判定；缺省按 token 前缀/单元语言查中英元音表（SP/AP 恒为边界）。 */
  isVowel?: (token: string, index: number, unitLanguage: string) => boolean;
}

/**
 * 乐句 → 补好首尾 SP 的 DS 词/音素时间线（供 RenderState 等逐音素契约使用）。
 *
 * 口径（参考 DCsynth PieceDivider / padEdgeSp 与 words.ts）：
 * - 每句首/尾非休止时各补 PADDING_BASE（100ms）的 SP 休止音符；本身已是休止侧为 0，不叠补；
 * - 分词按「韵母开词、声母随前词」，首词 = [SP, 首音节声母…]、预算 = 头边距休止音符时长；
 * - phonemeDurations 以三层计划 effective 为权重、按每个 DS 词覆盖的音符总时长归一：
 *   每组音素时长之和 = 该组音符预算，因此前一组末尾声母恰在下一主音符起点前结束，
 *   韵母（下一组首音素）起点精确落在其主音符拍点上。
 */
export interface PhrasePhonemeLayout {
  /** 实际补出的边距秒（0 = 该侧原本是休止、未补）。 */
  headPadSeconds: number;
  tailPadSeconds: number;
  /** 含首尾 SP 边距休止的 wire 音符（duration 单位秒，不含 startSec）。 */
  notes: Array<{ midi: number; duration: number; rest: boolean }>;
  phonemes: Array<{ token: string; language: string }>;
  groups: Array<{ phonemes: number; notes: number }>;
  phonemeDurations: number[];
}

export function buildPhrasePhonemeLayout(
  segmentNotes: readonly TimelineNote[],
  payload: PhrasePhonemePayloadView,
  options: BuildPhrasePhonemeLayoutOptions = {},
): PhrasePhonemeLayout {
  const notes = [...segmentNotes];
  if (!notes.length || payload.members.length !== payload.syllables.length) {
    throw new Error('乐句发音时间线：segment.notes 非空且 payload.members/syllables 等长是必需条件');
  }
  const defaultLanguage = cleanLanguageCode(options.trackLanguage) ?? cleanLanguageCode(options.language) ?? 'zh';
  const memberInfo = new Map<string, { unitIndex: number; memberIndex: number }>();
  payload.members.forEach((ids, unitIndex) => {
    if (!Array.isArray(ids) || ids.length === 0) throw new Error(`payload.members[${unitIndex}] 为空`);
    ids.forEach((id, memberIndex) => {
      if (memberInfo.has(id)) throw new Error(`音符 ${id} 在 payload.members 中重复`);
      memberInfo.set(id, { unitIndex, memberIndex });
    });
  });

  interface Unit {
    unitIndex: number; // -1 = 首尾补出的 pad SP 单元
    tokens: string[];
    language: string;
    firstNoteIndex: number;
  }
  const bodyWireNotes: TimelineNote[] = [];
  const bodyUnits: Unit[] = [];
  let openGroupId: string | null = null;
  let openUnit: Unit | null = null;

  for (const note of notes) {
    const info = memberInfo.get(note.id);
    if (note.rest) {
      const syllable = info !== undefined ? payload.syllables[info.unitIndex] : undefined;
      const unit: Unit = {
        unitIndex: info?.unitIndex ?? -1,
        tokens: syllable && syllable.phonemes.length ? [...syllable.phonemes] : [REST_PHONEME],
        language: cleanLanguageCode(syllable?.language) ?? defaultLanguage,
        firstNoteIndex: bodyWireNotes.length,
      };
      bodyUnits.push(unit);
      bodyWireNotes.push(note);
      openGroupId = null;
      openUnit = null;
      continue;
    }
    if (!info) throw new Error(`发音音符 ${note.id} 缺少对应的 payload 分组信息`);
    if (info.memberIndex > 0 && openUnit && openGroupId === note.groupId) {
      bodyWireNotes.push(note);
      continue;
    }
    const syllable = payload.syllables[info.unitIndex]!;
    const tokens = syllable.phonemes.map((token) => token.trim()).filter(Boolean);
    if (!tokens.length) throw new Error(`音符 ${note.id} 的发音音素为空`);
    const unit: Unit = {
      unitIndex: info.unitIndex,
      tokens,
      language: cleanLanguageCode(syllable.language) ?? defaultLanguage,
      firstNoteIndex: bodyWireNotes.length,
    };
    bodyUnits.push(unit);
    openGroupId = note.groupId;
    openUnit = unit;
    bodyWireNotes.push(note);
  }

  const headRequest = options.headPadSeconds ?? payload.headPadSeconds ?? PADDING_BASE;
  const tailRequest = options.tailPadSeconds ?? payload.tailPadSeconds ?? PADDING_BASE;
  const headPad = !notes[0]!.rest ? Math.max(0, headRequest) : 0;
  const tailPad = !notes[notes.length - 1]!.rest ? Math.max(0, tailRequest) : 0;
  const padded = padSegmentNotes(notes, headPad, tailPad);
  const headOffset = headPad > 0 ? 1 : 0;

  const units: Unit[] = [
    ...(headPad > 0
      ? [{ unitIndex: -1, tokens: [REST_PHONEME], language: defaultLanguage, firstNoteIndex: 0 }]
      : []),
    ...bodyUnits.map((unit) => ({ ...unit, firstNoteIndex: unit.firstNoteIndex + headOffset })),
    ...(tailPad > 0
      ? [{ unitIndex: -1, tokens: [REST_PHONEME], language: defaultLanguage, firstNoteIndex: bodyWireNotes.length + headOffset }]
      : []),
  ];

  const phonemes: PhrasePhonemeLayout['phonemes'] = [];
  const unitOf: number[] = [];
  const unitLanguages: string[] = [];
  const tokenUnitIndex: number[] = [];
  const tokenLocalIndex: number[] = [];
  units.forEach((unit) => {
    unit.tokens.forEach((token, localIndex) => {
      tokenLocalIndex.push(localIndex);
      const slash = token.indexOf('/');
      const prefix = slash > 0 ? cleanLanguageCode(token.slice(0, slash)) : undefined;
      phonemes.push({ token, language: prefix ?? unit.language });
      unitOf.push(unit.firstNoteIndex);
      unitLanguages.push(unit.language);
      tokenUnitIndex.push(unit.unitIndex);
    });
  });

  const isVowel = options.isVowel
    ? (token: string, index: number) => options.isVowel!(token, index, unitLanguages[index] ?? defaultLanguage)
    : (token: string, index: number) => isPhraseVowelToken(token, unitLanguages[index] ?? defaultLanguage);
  const spans = splitPhonemeWords(phonemes.map((p) => p.token), unitOf, isVowel);
  const groups = spans.map((span, index) => ({
    phonemes: span.count,
    notes: (spans[index + 1]?.unit ?? padded.length) - span.unit,
  }));
  const coveredPhonemes = groups.reduce((sum, group) => sum + group.phonemes, 0);
  const coveredNotes = groups.reduce((sum, group) => sum + group.notes, 0);
  if (
    coveredPhonemes !== phonemes.length
    || coveredNotes !== padded.length
    || groups.some((group) => group.phonemes < 1 || group.notes < 1)
  ) {
    throw new Error('同一发音单元被切分为多个词：请先将该单元拆分为独立音节');
  }

  // 自然权重：非 pad 单元取 payload.effective 对应切片（不可用时等权），pad SP 用组内其余音素的均权。
  const syllableTokenCount = payload.syllables.reduce((sum, syllable) => sum + syllable.phonemes.length, 0);
  const effective = Array.isArray(payload.effective)
    && payload.effective.length === syllableTokenCount
    && payload.effective.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    ? payload.effective
    : null;
  const unitEffective = new Map<number, number[]>();
  if (effective) {
    let cursor = 0;
    payload.syllables.forEach((syllable, unitIndex) => {
      unitEffective.set(unitIndex, effective.slice(cursor, cursor + syllable.phonemes.length));
      cursor += syllable.phonemes.length;
    });
  }

  const phonemeDurations = new Array<number>(phonemes.length).fill(0);
  let noteCursor = 0;
  let phonemeCursor = 0;
  for (const group of groups) {
    const budget = padded.slice(noteCursor, noteCursor + group.notes).reduce((sum, note) => sum + note.durSec, 0);
    noteCursor += group.notes;
    const rawWeights: number[] = [];
    const isBody: boolean[] = [];
    for (let offset = 0; offset < group.phonemes; offset += 1) {
      const index = phonemeCursor + offset;
      const uid = tokenUnitIndex[index]!;
      isBody.push(uid >= 0);
      const planned = uid >= 0 ? unitEffective.get(uid) : undefined;
      rawWeights.push(planned ? planned[tokenLocalIndex[index]!]! : 1);
    }
    const bodyWeights = rawWeights.filter((_, offset) => isBody[offset]!);
    const meanBody = bodyWeights.length
      ? bodyWeights.reduce((sum, value) => sum + value, 0) / bodyWeights.length
      : budget / group.phonemes;
    const weights = rawWeights.map((value, offset) => (isBody[offset] ? value : meanBody));
    const weightSum = weights.reduce((sum, value) => sum + value, 0);
    let assigned = 0;
    for (let k = 0; k < group.phonemes; k += 1) {
      const value = k === group.phonemes - 1
        ? Math.max(0, budget - assigned)
        : weightSum > 0
          ? (weights[k]! / weightSum) * budget
          : budget / group.phonemes;
      phonemeDurations[phonemeCursor + k] = value;
      assigned += value;
    }
    phonemeCursor += group.phonemes;
  }

  return {
    headPadSeconds: headPad,
    tailPadSeconds: tailPad,
    notes: padded.map((note) => ({ midi: note.midi, duration: note.durSec, rest: note.rest })),
    phonemes,
    groups,
    phonemeDurations,
  };
}

/**
 * 默认音素条的未垫音素块：1:1 对应 payload.syllables 扁平音素（不含补出的首尾 SP token），
 * 但位置直接取 buildPhrasePhonemeLayout 的 DS 词时间线（段体起点为 0 的相对秒）：
 * - 每块 durSec 为所在 DS 词组预算归一化后的时长（与渲染 state.phonemeDurations 同源）；
 * - 起点从 `-headPadSeconds + 头 SP 时长` 连续铺排到段体末，因此首音节声母位于首音符起点之前
 *   （首块 startSec < 0），其韵母块起点精确为 0（音符拍点）；后续声母随前词结束于下一主音符起点前。
 * 结构异常无法构建词布局时回退旧的逐音节 phonemeBlocks 平铺。
 */
export function phrasePhonemeBlocks(
  groups: readonly GroupView[],
  segmentNotes: readonly TimelineNote[],
  payload: PhrasePhonemePayloadView,
  options: BuildPhrasePhonemeLayoutOptions = {},
): PhonemeBlock[] {
  const base = phonemeBlocks(groups, payload.effective ?? []);
  let layout: PhrasePhonemeLayout;
  try {
    layout = buildPhrasePhonemeLayout(segmentNotes, payload, options);
  } catch {
    return base;
  }
  const headCount = layout.headPadSeconds > 0 ? 1 : 0;
  const tailCount = layout.tailPadSeconds > 0 ? 1 : 0;
  const durations = trimEdgePhonemes(layout.phonemeDurations, headCount, tailCount) ?? [];
  if (durations.length !== base.length) return base;
  let at = headCount > 0 ? -layout.headPadSeconds + layout.phonemeDurations[0]! : 0;
  return base.map((block, index) => {
    const durSec = durations[index]!;
    const placed: PhonemeBlock = { ...block, startSec: at, durSec };
    at += durSec;
    return placed;
  });
}

interface PhraseLanePlan {
  blocks: PhonemeBlock[];
  boundaries: PhonemeBoundaryView[];
  /** 每条边界所在 DS 词的「effective 权重 → DS 秒」比例尺（不可拖边界为 0）。 */
  scales: number[];
}

/**
 * DS 词时间线的音素块 + 边界元数据同源构建。
 *
 * 与 plan.boundaries 的分工：DS 词预算由音符时值固定，跨词边界（韵母对齐拍点）不可移动；
 * 词内相邻边界只改变左右两音素的权重分配，且保持两音素 effective 之和不变（词权重总和不变），
 * 因此预览中的目标位置就是松手后的落点，其余所有块位置与时长严格不变。
 */
function buildPhraseLane(
  groups: readonly GroupView[],
  segmentNotes: readonly TimelineNote[],
  payload: PhrasePhonemePayloadView,
  plan: SegmentPhonemePlanResult,
  options: BuildPhrasePhonemeLayoutOptions,
): PhraseLanePlan {
  const blocks = phrasePhonemeBlocks(groups, segmentNotes, payload, options);
  let layout: PhrasePhonemeLayout;
  try {
    layout = buildPhrasePhonemeLayout(segmentNotes, payload, options);
  } catch {
    return { blocks, boundaries: plan.boundaries, scales: new Array<number>(plan.boundaries.length).fill(0) };
  }
  const headCount = layout.headPadSeconds > 0 ? 1 : 0;
  const tailCount = layout.tailPadSeconds > 0 ? 1 : 0;
  if (
    blocks.length !== plan.effective.length
    || plan.boundaries.length !== Math.max(0, blocks.length - 1)
    || layout.phonemeDurations.length - headCount - tailCount !== blocks.length
  ) {
    return { blocks, boundaries: plan.boundaries, scales: new Array<number>(plan.boundaries.length).fill(0) };
  }

  // 未垫块下标 ↔ 垫片后 phonemeDurations 下标相差 headCount；记录每块所属 DS 词组。
  const groupOfBlock: Array<number | undefined> = new Array<number | undefined>(blocks.length).fill(undefined);
  const firstBlockOfGroup: Array<number | undefined> = new Array<number | undefined>(layout.groups.length).fill(undefined);
  let padCursor = 0;
  layout.groups.forEach((group, gi) => {
    for (let p = padCursor; p < padCursor + group.phonemes; p += 1) {
      const ub = p - headCount;
      if (ub >= 0 && ub < blocks.length) {
        groupOfBlock[ub] = gi;
        if (firstBlockOfGroup[gi] === undefined) firstBlockOfGroup[gi] = ub;
      }
    }
    padCursor += group.phonemes;
  });

  const scaleOfGroup: number[] = layout.groups.map((_, gi) => {
    const first = firstBlockOfGroup[gi];
    if (first === undefined) return 0;
    const weight = payload.effective?.[first] ?? 0;
    if (!(weight > 0)) return 0;
    // 含 ≥2 个未垫块的组内，首个未垫音素必非组内末项，其布局时长严格等于线性权重项。
    const dur = layout.phonemeDurations[first + headCount]!;
    return dur / weight;
  });

  const boundaries: PhonemeBoundaryView[] = [];
  const scales: number[] = [];
  for (let i = 0; i < Math.max(0, blocks.length - 1); i += 1) {
    const b = plan.boundaries[i]!;
    const posDS = blocks[i + 1]!.startSec;
    const gi = groupOfBlock[i];
    const k = gi !== undefined && gi === groupOfBlock[i + 1] ? scaleOfGroup[gi]! : 0;
    const movable = !b.locked && b.ownerCarrierId !== null && b.key !== '' && b.refSeconds > 0 && k > 0 && Number.isFinite(k);
    if (!movable) {
      boundaries.push({
        ...b,
        locked: true,
        positionSec: posDS,
        basePositionSec: posDS,
        minPositionSec: posDS,
        maxPositionSec: posDS,
      });
      scales.push(0);
      continue;
    }
    const minPositionSec = posDS + k * (b.minPositionSec - b.positionSec);
    const maxPositionSec = Math.max(minPositionSec, posDS + k * (b.maxPositionSec - b.positionSec));
    boundaries.push({
      ...b,
      positionSec: posDS,
      basePositionSec: posDS + k * (b.basePositionSec - b.positionSec),
      minPositionSec,
      maxPositionSec,
    });
    scales.push(k);
  }
  return { blocks, boundaries, scales };
}

export interface PhrasePhonemeLane {
  blocks: PhonemeBlock[];
  boundaries: PhonemeBoundaryView[];
}

/** 钢琴窗默认音素条与其可拖边界（与 phrasePhonemeBlocks 同源，位置与 blocks 严格对齐）。 */
export function phrasePhonemeLane(
  groups: readonly GroupView[],
  segmentNotes: readonly TimelineNote[],
  payload: PhrasePhonemePayloadView,
  plan: SegmentPhonemePlanResult,
  options: BuildPhrasePhonemeLayoutOptions = {},
): PhrasePhonemeLane {
  const { blocks, boundaries } = buildPhraseLane(groups, segmentNotes, payload, plan, options);
  return { blocks, boundaries };
}

/**
 * 把 DS 词时间线上的目标边界位置换算成用户层偏移比例（交给 setUserBoundaryOffsets）。
 * 返回值与 phrasePhonemeLane 的 min/maxPositionSec 使用同一映射，保证松手落点 = 拖拽预览落点。
 */
export function planPhraseBoundaryOffset(
  groups: readonly GroupView[],
  segmentNotes: readonly TimelineNote[],
  payload: PhrasePhonemePayloadView,
  plan: SegmentPhonemePlanResult,
  blockIndex: number,
  boundarySec: number,
  options: BuildPhrasePhonemeLayoutOptions = {},
): { carrierId: string; key: string; offsetRatio: number | null } | null {
  const { boundaries, scales } = buildPhraseLane(groups, segmentNotes, payload, plan, options);
  const view = boundaries[blockIndex];
  const planBoundary = plan.boundaries[blockIndex];
  const k = scales[blockIndex] ?? 0;
  if (!view || !planBoundary || view.locked || !view.ownerCarrierId || !view.key || !(k > 0) || planBoundary.refSeconds <= 0) {
    return null;
  }
  const desired = Math.min(Math.max(boundarySec, view.minPositionSec), view.maxPositionSec);
  const newPlanX = planBoundary.positionSec + (desired - view.positionSec) / k;
  const ratio = (newPlanX - planBoundary.basePositionSec) / planBoundary.refSeconds;
  return {
    carrierId: view.ownerCarrierId,
    key: view.key,
    offsetRatio: Math.abs(ratio) < 1e-12 ? null : ratio,
  };
}

/** 逐音素时长去掉头/尾的边距音素（每侧至多一个 SP；缺席侧传 0）。 */
export function trimEdgePhonemes(durations: number[] | null, headCount: number, tailCount: number): number[] | null {
  const head = Math.max(0, headCount);
  const tail = Math.max(0, tailCount);
  if (!durations || head + tail <= 0 || durations.length <= head + tail) return durations;
  return durations.slice(head, durations.length - tail);
}

/** 裁掉波形头尾边距，回到段时长；过短波形（异常上游）原样返回。 */
export function cropEdgeSamples(
  samples: Float32Array,
  sampleRate: number,
  headSeconds: number,
  tailSeconds: number,
): Float32Array {
  const head = Math.max(0, Math.round(headSeconds * sampleRate));
  const tail = Math.max(0, Math.round(tailSeconds * sampleRate));
  if (head + tail <= 0) return samples;
  return samples.length > head + tail ? samples.slice(head, samples.length - tail) : samples;
}