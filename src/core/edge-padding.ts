/**
 * 乐句首尾自动 SP 边距（Web 钢琴窗与 DSSP 适配层同口径）。
 *
 * 对齐宿主 PieceDivider：piece 首边界 = 首音符 − λ、尾边界 = 末音符尾 + ρ，
 * λ/ρ 的取值由段切分（timeline.splitSegments）按组算好并挂在 Segment 上；
 * 休止音符侧为 0（studio 无 onset 表，λ 取 paddingBase）。
 *
 * 边距只进契约 state：钢琴窗的音素行/歌词行由未垫的段构建，否则会整体偏移；
 * 波形与逐音素时长必须裁回段长——段按整轴绝对秒排程，超长会与下一段错位。
 */
import { PADDING_BASE, REST_PHONEME, type TimelineNote } from './types';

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