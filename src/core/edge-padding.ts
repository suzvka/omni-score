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
import { HEAD_BOUNDARY_KEY, MIN_PHONEME_SEC, NEXT_BOUNDARY_KEY, type PhonemeBoundaryView, type SegmentPhonemePlanResult } from './phonemes';
import { mergeShortRestUnits, phonemeBlocks, type GroupView, type PhonemeBlock } from './segment';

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
  /** 不含用户层的下层扁平基准时长（缺省回退 effective 作为基线权重）。 */
  baseEffective?: readonly number[];
  /** 与 syllables 同序的已校验稀疏用户边界键值（键 '0'.. / 'next' / 'head'）。 */
  userOffsets?: readonly (Record<string, number> | undefined)[];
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
  /**
   * 是否在构建布局前合并内部短休止（mergeShortRestUnits，<0.2s 且左右非休止的纯 SP 休止并入前一音符）。
   * 渲染 state 传 true；predictDurations 保持 false/缺省，保证与未合并 payload.syllables 扁平音素 1:1。
   * 缺省 false；UI 音素条（phrasePhonemeLane / phrasePhonemeBlocks）始终按未合并视图构建，忽略此项。
   */
  mergeShortRests?: boolean;
}

/**
 * 乐句 → 补好首尾 SP 的 DS 词/音素时间线（供 RenderState 等逐音素契约使用）。
 *
 * 口径（参考 DCsynth PieceDivider / padEdgeSp 与 words.ts）：
 * - 每句首/尾非休止时各补 PADDING_BASE（100ms）的 SP 休止音符；本身已是休止侧为 0，不叠补；
 * - 分词按「韵母开词、声母随前词」，首词 = [SP, 首音节声母…]、预算 = 头边距休止音符时长；
 * - 基线 phonemeDurations 以不含用户层的 baseEffective（缺省 effective）为权重、按每个 DS 词覆盖的
 *   音符总时长归一：无用户偏移时韵母起点精确落在主音符拍点、声母在拍点前发声；
 * - 用户边界偏移（userOffsets）随后直接叠加在未垫扁平时间线上：移动某边界只转移左右相邻两音素的秒数，
 *   其余边界位置不动，全部时长非负且段总时长严格守恒（与声学 RenderState 逐音素排程同源）。
 */
/** 未垫音素序列上的边界（索引 i = 左侧未垫音素下标，与 blocks[i]/blocks[i+1] 对应）。 */
export interface PhraseUnpaddedBoundary {
  ownerCarrierId: string | null;
  key: string;
  refSeconds: number;
  offsetRatio: number;
  basePositionSec: number;
  positionSec: number;
  minDurationSec: number;
  minPositionSec: number;
  maxPositionSec: number;
  locked: boolean;
}

export interface PhrasePhonemeLayout {
  /** 实际补出的边距秒（0 = 该侧原本是休止、未补）。 */
  headPadSeconds: number;
  tailPadSeconds: number;
  /** 含首尾 SP 边距休止的 wire 音符（duration 单位秒，不含 startSec）。 */
  notes: Array<{ midi: number; duration: number; rest: boolean }>;
  phonemes: Array<{ token: string; language: string }>;
  groups: Array<{ phonemes: number; notes: number }>;
  /** 最终逐音素时长：DS 词基线 + 扁平时间线上的用户边界偏移（总和恒等于垫片音符总秒）。 */
  phonemeDurations: number[];
  /** 未垫音素间的共享边界（段体相对秒，positionSec = 未垫块 i+1 起点）。 */
  boundaries: PhraseUnpaddedBoundary[];
}

export function buildPhrasePhonemeLayout(
  segmentNotes: readonly TimelineNote[],
  inputPayload: PhrasePhonemePayloadView,
  options: BuildPhrasePhonemeLayoutOptions = {},
): PhrasePhonemeLayout {
  const merged = options.mergeShortRests ? mergeShortRestUnits(segmentNotes, inputPayload) : null;
  const payload: PhrasePhonemePayloadView = merged ? merged.payload : inputPayload;
  const notes = merged ? merged.notes : [...segmentNotes];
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
    rest: boolean;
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
        rest: true,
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
      rest: false,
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
      ? [{ unitIndex: -1, tokens: [REST_PHONEME], language: defaultLanguage, firstNoteIndex: 0, rest: true }]
      : []),
    ...bodyUnits.map((unit) => ({ ...unit, firstNoteIndex: unit.firstNoteIndex + headOffset })),
    ...(tailPad > 0
      ? [{ unitIndex: -1, tokens: [REST_PHONEME], language: defaultLanguage, firstNoteIndex: bodyWireNotes.length + headOffset, rest: true }]
      : []),
  ];

  const phonemes: PhrasePhonemeLayout['phonemes'] = [];
  const unitOf: number[] = [];
  const unitLanguages: string[] = [];
  const tokenUnitIndex: number[] = [];
  const tokenLocalIndex: number[] = [];
  const unitTokenStart: number[] = [];
  units.forEach((unit) => {
    unitTokenStart.push(phonemes.length);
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

  // 自然基线权重：取不含用户层的 baseEffective（缺省 effective）；用户偏移稍后直接在扁平时间线上叠加。
  const syllableTokenCount = payload.syllables.reduce((sum, syllable) => sum + syllable.phonemes.length, 0);
  const weightSource = Array.isArray(payload.baseEffective) ? payload.baseEffective : payload.effective;
  const effective = Array.isArray(weightSource)
    && weightSource.length === syllableTokenCount
    && weightSource.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    ? weightSource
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

  const headCount = headPad > 0 ? 1 : 0;
  const tailCount = tailPad > 0 ? 1 : 0;
  const unpaddedCount = phonemes.length - headCount - tailCount;
  const boundaryCount = Math.max(0, unpaddedCount - 1);
  const baseCum: number[] = [];
  let running = 0;
  for (const value of phonemeDurations) {
    running += value;
    baseCum.push(running);
  }
  const posAfterPaddedToken = (index: number): number => (index < 0 ? -headPad : -headPad + baseCum[index]!);

  // 每个未垫边界 i 对应垫片后边界 p = i + headCount；优先挂左侧非休止单元（内部键 / 'next'），
  // 休止块右侧的入口边界挂右侧非休止单元的 'head' 键，避免给休止音符写 syllable。
  const ownerUnitOf: Array<number | undefined> = new Array<number | undefined>(boundaryCount).fill(undefined);
  const keyOf: string[] = new Array<string>(boundaryCount).fill('');
  const unitSecondsOf = units.map((unit, ui) => {
    const from = unit.firstNoteIndex;
    const to = units[ui + 1]?.firstNoteIndex ?? padded.length;
    return padded.slice(from, to).reduce((sum, note) => sum + note.durSec, 0);
  });
  units.forEach((unit, ui) => {
    if (unit.unitIndex < 0 || unit.rest) return;
    const start = unitTokenStart[ui]!;
    for (let k = 0; k < unit.tokens.length - 1; k += 1) {
      const i = start + k - headCount;
      if (i >= 0 && i < boundaryCount) {
        ownerUnitOf[i] = ui;
        keyOf[i] = String(k);
      }
    }
    const nextI = start + unit.tokens.length - 1 - headCount;
    if (nextI >= 0 && nextI < boundaryCount) {
      ownerUnitOf[nextI] = ui;
      keyOf[nextI] = NEXT_BOUNDARY_KEY;
    }
  });
  units.forEach((unit, ui) => {
    if (unit.unitIndex < 0 || unit.rest) return;
    const headI = unitTokenStart[ui]! - 1 - headCount;
    if (headI >= 0 && headI < boundaryCount && ownerUnitOf[headI] === undefined) {
      ownerUnitOf[headI] = ui;
      keyOf[headI] = HEAD_BOUNDARY_KEY;
    }
  });

  const boundaries: PhraseUnpaddedBoundary[] = [];
  for (let i = 0; i < boundaryCount; i += 1) {
    const ui = ownerUnitOf[i];
    const basePositionSec = posAfterPaddedToken(i + headCount);
    const unit = ui !== undefined ? units[ui]! : undefined;
    const carrierId = unit && unit.unitIndex >= 0 ? payload.members[unit.unitIndex]?.[0] ?? null : null;
    const refSeconds = ui !== undefined ? unitSecondsOf[ui]! : 0;
    if (!unit || carrierId === null || !(refSeconds > 0)) {
      boundaries.push({
        ownerCarrierId: null, key: '', refSeconds: 0, offsetRatio: 0,
        basePositionSec, positionSec: basePositionSec, minDurationSec: 0,
        minPositionSec: basePositionSec, maxPositionSec: basePositionSec, locked: true,
      });
      continue;
    }
    const key = keyOf[i]!;
    const rawRatio = payload.userOffsets?.[unit.unitIndex]?.[key] ?? 0;
    const ratio = Number.isFinite(rawRatio) ? rawRatio : 0;
    boundaries.push({
      ownerCarrierId: carrierId, key, refSeconds, offsetRatio: ratio,
      basePositionSec, positionSec: basePositionSec, minDurationSec: 0,
      minPositionSec: basePositionSec, maxPositionSec: basePositionSec, locked: false,
    });
  }

  // 相邻锁定边界之间的连通块做左到右最小音素走廊投影，用户偏移只在该连通块内转移时长。
  let index = 0;
  while (index < boundaryCount) {
    if (boundaries[index]!.locked) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < boundaryCount && !boundaries[end]!.locked) end += 1;
    const bStart = index;
    const bEnd = end - 1;
    const bCount = bEnd - bStart + 1;
    const leftAnchor = posAfterPaddedToken(bStart + headCount - 1);
    const rightAnchor = posAfterPaddedToken(bEnd + 1 + headCount);
    const runSeconds = Math.max(0, rightAnchor - leftAnchor);
    const minDur = Math.min(MIN_PHONEME_SEC, runSeconds / (bCount + 1));

    const projected: number[] = [];
    const desiredAll: number[] = [];
    let prev = leftAnchor;
    for (let b = 0; b < bCount; b += 1) {
      const entry = boundaries[bStart + b]!;
      const desired = entry.basePositionSec + entry.offsetRatio * entry.refSeconds;
      desiredAll.push(desired);
      const lowerBound = prev + minDur;
      const upperBound = leftAnchor + runSeconds - (bCount - 1 - b) * minDur;
      const pos = Math.min(Math.max(desired, lowerBound), Math.max(lowerBound, upperBound));
      projected.push(pos);
      prev = pos;
    }

    for (let b = 0; b < bCount; b += 1) {
      const entry = boundaries[bStart + b]!;
      const prevPos = b > 0 ? projected[b - 1]! : leftAnchor;
      const nextPos = b + 1 < bCount ? projected[b + 1]! : leftAnchor + runSeconds;
      const rawMin = prevPos + minDur;
      const rawMax = Math.max(rawMin, nextPos - minDur);
      // 下一边界若被左邻顶起，避免拖当前边界连带释放它：该情形钉在当前点。
      const nextDesired = b + 1 < bCount ? desiredAll[b + 1]! : nextPos;
      const pos = projected[b]!;
      const minPositionSec = nextDesired < nextPos - 1e-9 ? pos : rawMin;
      const maxPositionSec = nextDesired < nextPos - 1e-9 ? pos : Math.max(minPositionSec, rawMax);
      entry.positionSec = pos;
      entry.minDurationSec = minDur;
      entry.minPositionSec = minPositionSec;
      entry.maxPositionSec = maxPositionSec;
    }

    const points = [leftAnchor, ...projected, leftAnchor + runSeconds];
    for (let t = 0; t <= bCount; t += 1) {
      phonemeDurations[bStart + headCount + t] = Math.max(0, points[t + 1]! - points[t]!);
    }
    index = end;
  }

  return {
    headPadSeconds: headPad,
    tailPadSeconds: tailPad,
    notes: padded.map((note) => ({ midi: note.midi, duration: note.durSec, rest: note.rest })),
    phonemes,
    groups,
    phonemeDurations,
    boundaries,
  };
}

/**
 * 默认音素条的未垫音素块：1:1 对应 payload.syllables 扁平音素（不含补出的首尾 SP token），
 * 位置取 buildPhrasePhonemeLayout 最终 phonemeDurations 的连续累加（段体起点为 0 的相对秒，与渲染同源）：
 * - 无用户偏移时即 DS 词时间线：首声母位于首音符起点之前、韵母对齐拍点、后续声母收于下一拍前；
 * - 叠加用户边界偏移后，边界落在扁平投影后的位置（拖拽预览与松手结果一致）。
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
    // 音素条块必须与未合并的 groups / payload.effective 一一对应，忽略 mergeShortRests。
    layout = buildPhrasePhonemeLayout(segmentNotes, payload, { ...options, mergeShortRests: false });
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

/**
 * 扁平时间线上的音素块 + 边界元数据同源构建。
 *
 * blocks 由最终 phonemeDurations 累加铺排，boundaries[i].positionSec 即 blocks[i+1].startSec；
 * 非 locked 边界的 [minPositionSec, maxPositionSec] 保证区间内任意落点只转移相邻两音素时长，
 * 其余边界与音素块位置严格不变（拖拽预览与松手提交共用同一映射）。
 */
function buildPhraseLane(
  groups: readonly GroupView[],
  segmentNotes: readonly TimelineNote[],
  payload: PhrasePhonemePayloadView,
  plan: SegmentPhonemePlanResult,
  options: BuildPhrasePhonemeLayoutOptions,
): PhrasePhonemeLane {
  const blocks = phrasePhonemeBlocks(groups, segmentNotes, payload, options);
  let layout: PhrasePhonemeLayout;
  try {
    layout = buildPhrasePhonemeLayout(segmentNotes, payload, { ...options, mergeShortRests: false });
  } catch {
    return { blocks, boundaries: plan.boundaries };
  }
  if (
    layout.boundaries.length !== Math.max(0, blocks.length - 1)
    || blocks.length !== plan.effective.length
  ) {
    return { blocks, boundaries: plan.boundaries };
  }
  const boundaries: PhonemeBoundaryView[] = layout.boundaries.map((b, i): PhonemeBoundaryView => ({
    ...b,
    phonemeIndex: i,
    positionSec: blocks[i + 1]!.startSec,
  }));
  return { blocks, boundaries };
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
 * 把目标边界位置换算成用户层偏移比例（交给 setUserBoundaryOffsets）。
 * 与 phrasePhonemeLane 的 min/maxPositionSec 使用同一扁平投影基准，保证松手落点 = 拖拽预览落点。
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
  const { boundaries } = buildPhraseLane(groups, segmentNotes, payload, plan, options);
  const view = boundaries[blockIndex];
  if (!view || view.locked || !view.ownerCarrierId || !view.key || !(view.refSeconds > 0)) {
    return null;
  }
  const desired = Math.min(Math.max(boundarySec, view.minPositionSec), view.maxPositionSec);
  const ratio = (desired - view.basePositionSec) / view.refSeconds;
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