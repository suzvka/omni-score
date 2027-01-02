/**
 * 单个音素 token（含 `lang/` 语言前缀）的解析、显示标签与纯函数重写。
 *
 * 重写只替换目标非休止音节载体 `phonemes` 中的一个下标（音素个数不变），
 * 并按新 signature 重签保留合法的 automation / user 层；不修改 lyric、pinyin、
 * groupId 或组内其他成员音符。本模块零 React/DOM 依赖。
 */
import type { StudioDoc, SyllableSpec } from './types';
import { phonemeUnitSignature, validUserOffsets } from './phonemes';
import { findVocalTrack } from './tracks';

export interface PhonemeTokenParts {
  /** 语言前缀（首个 '/' 前非空部分，trim 后转小写）；无前缀时缺省。 */
  prefix?: string;
  /** 音素本体（trim 后字符串）。 */
  name: string;
}

/**
 * 解析 token 的语言前缀：按第一个 '/' 切分；仅当 '/' 下标 > 0 且前半段 trim 非空时视为有效前缀。
 * 例：'en/h' -> { prefix: 'en', name: 'h' }；'h' -> { name: 'h' }；' zh/a ' -> { prefix: 'zh', name: 'a' }。
 */
export function splitPhonemeTokenPrefix(token: string): PhonemeTokenParts {
  const slash = token.indexOf('/');
  if (slash < 0) return { name: token.trim() };
  const head = token.slice(0, slash).trim();
  const name = token.slice(slash + 1).trim();
  if (slash > 0 && head !== '') return { prefix: head.toLowerCase(), name };
  return { name };
}

/**
 * 音素 lane 显示标签：token 有有效前缀且 prefix !== (unitLanguage?.trim().toLowerCase()) 时显示 `${prefix}/${name}`，
 * 否则只显示 `name`（若解析后 name 为空则回退 token.trim()）。
 */
export function phonemeDisplayLabel(token: string, unitLanguage?: string): string {
  const parts = splitPhonemeTokenPrefix(token);
  if (parts.name === '') return token.trim();
  const unitLang = unitLanguage?.trim().toLowerCase();
  if (parts.prefix !== undefined && parts.prefix !== unitLang) {
    return `${parts.prefix}/${parts.name}`;
  }
  return parts.name;
}

export interface RewriteGroupPhonemeTokenInput {
  /** 目标音节的载体音符 id（组首音符 id）。 */
  carrierId: string;
  /** 在该音节 phonemes 数组中的下标（0..length-1）。 */
  tokenIndex: number;
  /** 新的完整 token（可带 `lang/` 前缀）；会 trim，要求非空、不含任何空白字符且音素本体非空。 */
  token: string;
  /** 载体尚无 syllable（未物化的实音组）时提供当前完整音素序列以物化；已有 syllable 时可作长度一致性校验。 */
  basePhonemes?: readonly string[];
  /** 仅在新建 syllable 时使用的显式语言（会 trim+toLowerCase，空则省略）；已有 syllable 时永远保留原 syllable.language。 */
  language?: string;
  /**
   * 可选：同步写入并绑定到新签名的编辑层绝对秒时长。要求长度 === 新音素数、每项有限且 >= 0、总和 > 0，否则抛错。
   * 不传时：原 automation.durations 若满足长度一致、有限非负且总和 > 0，则按新 signature 重签保留；否则省略 automation。
   */
  automationDurations?: readonly number[];
}

function normalizeLanguage(language: string | undefined): string | undefined {
  const clean = language?.trim().toLowerCase() ?? '';
  return clean ? clean : undefined;
}

function isUsableDurations(value: readonly number[] | undefined, count: number): value is readonly number[] {
  return (
    Array.isArray(value)
    && value.length === count
    && value.every((item) => typeof item === 'number' && Number.isFinite(item) && item >= 0)
    && value.reduce((sum, item) => sum + item, 0) > 0
  );
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameOffsets(a: Record<string, number>, b: Record<string, number>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return keysA.length === keysB.length && keysA.every((key) => a[key] === b[key]);
}

function sameSyllable(a: SyllableSpec, b: SyllableSpec): boolean {
  if (!sameStringArray(a.phonemes, b.phonemes) || a.language !== b.language) return false;
  if (Boolean(a.unknown) !== Boolean(b.unknown)) return false;
  const autoA = a.automation;
  const autoB = b.automation;
  if ((autoA === undefined) !== (autoB === undefined)) return false;
  if (autoA && autoB) {
    if (autoA.signature !== autoB.signature || !sameNumberArray(autoA.durations, autoB.durations)) return false;
  }
  const userA = a.user;
  const userB = b.user;
  if ((userA === undefined) !== (userB === undefined)) return false;
  if (userA && userB) {
    if (userA.signature !== userB.signature || !sameOffsets(userA.offsets, userB.offsets)) return false;
  }
  return true;
}

/**
 * 纯函数：替换指定非休止音节载体的一个音素 token（音素个数不变）。
 * 校验失败抛 Error（不写坏文档）；无实际变化时返回原 doc 引用。
 */
export function rewriteGroupPhonemeToken(
  doc: StudioDoc,
  input: RewriteGroupPhonemeTokenInput,
  trackId?: string,
): StudioDoc {
  const track = findVocalTrack(doc, trackId);
  if (!track) {
    throw new Error(trackId === undefined
      ? 'the document has no vocal track'
      : `track ${JSON.stringify(trackId)} is not a vocal track`);
  }
  const carrier = track.notes.find((note) => note.id === input.carrierId);
  if (!carrier) {
    throw new Error(`carrier note ${JSON.stringify(input.carrierId)} not found on track ${JSON.stringify(track.id)}`);
  }

  const oldSpec = carrier.syllable;
  if (carrier.lyric.trim() === '' && !oldSpec && !(input.basePhonemes?.length)) {
    throw new Error(`note ${JSON.stringify(carrier.id)} is a pure rest without phonemes`);
  }

  const baseTokens = oldSpec?.phonemes ?? input.basePhonemes;
  if (!baseTokens || baseTokens.length === 0) {
    throw new Error(`carrier ${JSON.stringify(carrier.id)} has no base phonemes`);
  }
  if (oldSpec && input.basePhonemes && input.basePhonemes.length !== oldSpec.phonemes.length) {
    throw new Error(`basePhonemes length ${input.basePhonemes.length} does not match syllable length ${oldSpec.phonemes.length}`);
  }

  if (!Number.isInteger(input.tokenIndex) || input.tokenIndex < 0 || input.tokenIndex >= baseTokens.length) {
    throw new Error(`tokenIndex ${input.tokenIndex} out of range [0, ${baseTokens.length})`);
  }

  const clean = input.token.trim();
  if (clean === '' || /\s/.test(clean) || splitPhonemeTokenPrefix(clean).name === '') {
    throw new Error(`invalid phoneme token ${JSON.stringify(input.token)}`);
  }

  const nextPhonemes = [...baseTokens];
  nextPhonemes[input.tokenIndex] = clean;
  const language = oldSpec ? oldSpec.language : normalizeLanguage(input.language);
  const signature = phonemeUnitSignature(nextPhonemes, language);
  const count = nextPhonemes.length;

  let automation: SyllableSpec['automation'];
  if (input.automationDurations !== undefined) {
    if (!isUsableDurations(input.automationDurations, count)) {
      throw new Error(`automationDurations must have length ${count}, finite non-negative items and positive sum`);
    }
    automation = { durations: [...input.automationDurations], signature };
  } else if (oldSpec && isUsableDurations(oldSpec.automation?.durations, count)) {
    automation = { durations: [...oldSpec.automation!.durations], signature };
  }

  const rawOffsets = oldSpec?.user?.offsets ?? {};
  const keptOffsets = validUserOffsets({ offsets: rawOffsets, signature }, count, signature);
  const user: SyllableSpec['user'] = Object.keys(keptOffsets).length > 0
    ? { offsets: keptOffsets, signature }
    : undefined;

  const nextSpec: SyllableSpec = {
    phonemes: nextPhonemes,
    ...(language !== undefined ? { language } : {}),
    ...(automation ? { automation } : {}),
    ...(user ? { user } : {}),
  };

  if (oldSpec && sameSyllable(oldSpec, nextSpec)) return doc;

  const nextNotes = track.notes.map((note) => (
    note.id === carrier.id ? { ...note, syllable: nextSpec } : note
  ));
  return {
    ...doc,
    tracks: doc.tracks.map((item) => (item.id === track.id ? { ...track, notes: nextNotes } : item)),
  };
}
