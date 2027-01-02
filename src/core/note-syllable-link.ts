/**
 * 音符级音节链接组件（纯函数，零 React / DOM 依赖）：
 * - 一音符一音节：note.syllable 只归属当前音符，跨音符互不合并、互不共享；
 * - groupId 只作为拖音分组信息保留与查询（slurGroupsOf），不影响音节归属；
 * - 统一维护 VocalTrack.phonemeSequences（音素序列位置真相源）：新建音节按音符区间均分，
 *   移动音符起点时音节整体平移（时长不变），删除音符时剔除其音素且存活音节位置不动，
 *   改词重建音节在其目标区间均分（仅触及相邻共享边界，不改邻居内部边界）。
 */
import {
  DEFAULT_REST_SPLIT,
  REST_PHONEME,
  type StudioDoc,
  type StudioNote,
  type SyllableSpec,
  type VocalTrack,
} from './types';
import { resolveTimeline, splitSegments } from './timeline';
import {
  buildSegmentPayloadDetailed,
  groupViews,
  segmentPhonemeSequenceKey,
  type SyllableResolver,
} from './segment';
import { phrasePhonemeLane } from './edge-padding';
import { phonemeUnitSignature } from './phonemes';

export const SEQ_MIN_STEP_SEC = 1e-4;
const FULL_TO = Number.MAX_SAFE_INTEGER;

export interface NoteSyllableLinkOptions {
  /** 音节→音素解析器（严格传入音节文本与空拼音，不走汉字拼音字段）。 */
  resolve?: SyllableResolver;
  /** 轨道缺省语言之外的编辑器缺省语言。 */
  language?: string;
  /** 断段 gap 阈值（缺省 DEFAULT_REST_SPLIT，与编辑器一致）。 */
  restSplitSeconds?: number;
}

export interface SlurGroupInfo {
  groupId: string;
  /** 组内音符 id（按时间顺序）；每个音符独立持有自己的 syllable。 */
  noteIds: string[];
}

/** 拖音分组信息查询：仅聚合分组标签与成员音符，不改动/合并音节。 */
export function slurGroupsOf(notes: readonly StudioNote[]): SlurGroupInfo[] {
  const groups = new Map<string, StudioNote[]>();
  for (const note of notes) {
    const list = groups.get(note.groupId) ?? [];
    list.push(note);
    groups.set(note.groupId, list);
  }
  const entries = [...groups.entries()].map(([groupId, list]) => {
    const sorted = [...list].sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { groupId, firstStart: sorted[0]?.start ?? 0, noteIds: sorted.map((note) => note.id) };
  });
  return entries
    .sort((a, b) => a.firstStart - b.firstStart || (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0))
    .map(({ groupId, noteIds }) => ({ groupId, noteIds }));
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

/** 由音节文本生成独立 SyllableSpec：优先 resolver 音节→音素结果，未命中用 SP 兜底并标 unknown。 */
export function createSyllableForLyric(
  syllableText: string,
  language?: string,
  resolve?: SyllableResolver,
): SyllableSpec {
  const lang = cleanLanguage(language);
  let phonemes: string[] | null = null;
  if (resolve) {
    try {
      const hit = resolve(syllableText, '');
      if (hit && !hit.unknown && validTokens(hit.tokens)) phonemes = hit.tokens.map((token) => token.trim());
    } catch {
      phonemes = null;
    }
  }
  if (phonemes) {
    return { phonemes, ...(lang ? { language: lang } : {}) };
  }
  return { phonemes: [REST_PHONEME], ...(lang ? { language: lang } : {}), unknown: true };
}

type NoteIntervals = Map<string, Array<[number, number]>>;

/** 读取当前轨道各非休止音节每个音素的绝对起止秒区间（已包含 phonemeSequences 覆盖结果）。 */
function collectNoteIntervals(
  doc: StudioDoc,
  track: VocalTrack,
  options: NoteSyllableLinkOptions,
): NoteIntervals {
  const result: NoteIntervals = new Map();
  const restSplit = options.restSplitSeconds ?? DEFAULT_REST_SPLIT;
  const segments = splitSegments(resolveTimeline(doc, 0, FULL_TO, track.id), restSplit);
  for (const segment of segments) {
    const key = segmentPhonemeSequenceKey(segment);
    const stored = key ? track.phonemeSequences?.[key] : undefined;
    const detailed = buildSegmentPayloadDetailed(segment, options.resolve, {
      language: options.language,
      trackLanguage: track.language,
      ...(stored ? { sequencePositions: stored } : {}),
    });
    const groups = groupViews(segment, detailed.payload.syllables, detailed.payload.members);
    const lane = phrasePhonemeLane(groups, segment.notes, detailed.payload, detailed.plan, {
      language: options.language,
      trackLanguage: track.language,
    });
    for (const block of lane.blocks) {
      const group = groups[block.groupIndex];
      if (!group || group.rest) continue;
      const noteId = group.ids[0];
      if (!noteId) continue;
      const list = result.get(noteId) ?? [];
      const startAbs = segment.startSec + block.startSec;
      list.push([startAbs, startAbs + block.durSec]);
      result.set(noteId, list);
    }
  }
  return result;
}

/**
 * 在 nextNotes 上协调 phonemeSequences，并只对本次新建/改词/移动的音符同步 automation：
 * - initIds 中的音符按音符区间 [startSec, startSec+durSec] 均分边界（改词覆盖旧位置层）；
 * - 其余未删且音素数未变的非休止音节保留每个音素位置（加上 shiftById 平移秒数）；
 * - 休止 SP 边界槽位在相邻已定位锚点之间插值填充；清理孤儿/旧段 key。
 */
export function reconcileSyllableSequences(
  prevDoc: StudioDoc,
  nextNotes: readonly StudioNote[],
  trackId: string | undefined,
  initIds: ReadonlySet<string>,
  options: NoteSyllableLinkOptions = {},
  shiftById: ReadonlyMap<string, number> = new Map(),
): StudioDoc {
  const track = prevDoc.tracks.find((item): item is VocalTrack => item.kind === 'vocal' && item.id === trackId)
    ?? prevDoc.tracks.find((item): item is VocalTrack => item.kind === 'vocal');
  if (!track) return prevDoc;

  const prevIntervals = collectNoteIntervals(prevDoc, track, options);
  const nextTrack: VocalTrack = { ...track, notes: nextNotes as StudioNote[] };
  const nextDoc: StudioDoc = {
    ...prevDoc,
    tracks: prevDoc.tracks.map((item) => (item.id === track.id ? nextTrack : item)),
  };
  const restSplit = options.restSplitSeconds ?? DEFAULT_REST_SPLIT;
  const nextSegments = splitSegments(resolveTimeline(nextDoc, 0, FULL_TO, track.id), restSplit);
  const byNoteId = new Map<string, StudioNote>(nextNotes.map((note) => [note.id, note]));

  const nextSequences: Record<string, number[]> = {};
  const syncedAutomation = new Map<string, { durations: number[]; signature: string }>();

  for (const seg of nextSegments) {
    const detailed = buildSegmentPayloadDetailed(seg, options.resolve, {
      language: options.language,
      trackLanguage: track.language,
    });
    const groups = groupViews(seg, detailed.payload.syllables, detailed.payload.members);
    const totalTokens = detailed.payload.syllables.reduce((sum, s) => sum + s.phonemes.length, 0);
    if (!totalTokens || groups.length !== detailed.payload.syllables.length) continue;

    const pos: Array<number | undefined> = new Array<number | undefined>(totalTokens + 1).fill(undefined);
    let slot = 0;
    for (let gi = 0; gi < groups.length; gi += 1) {
      const group = groups[gi]!;
      const count = detailed.payload.syllables[gi]!.phonemes.length;
      if (group.rest || !group.ids[0]) {
        slot += Math.max(1, count);
        continue;
      }
      const noteId = group.ids[0]!;
      const shift = shiftById.get(noteId) ?? 0;
      const flat = prevIntervals.get(noteId);
      const keep = !initIds.has(noteId) && flat && flat.length === count && count > 0;
      const bounds: number[] = [];
      if (keep && flat) {
        bounds.push(flat[0]![0] + shift - seg.startSec);
        for (const [, end] of flat) bounds.push(end + shift - seg.startSec);
      } else {
        // Segment 内 TimelineNote.startSec 已相对段起点（splitSegments 重锚）。
        const timelineNote = seg.notes.find((n) => n.id === noteId);
        const startRel = timelineNote ? timelineNote.startSec : 0;
        const durSec = timelineNote ? timelineNote.durSec : 0.1;
        const span = Math.max(count * SEQ_MIN_STEP_SEC, durSec);
        for (let k = 0; k <= count; k += 1) bounds.push(startRel + (span * k) / count);
      }

      // 左外缘槽位：首个组必写；后续非休止组若是本次重建/平移则写自己的左缘，否则共享左邻已写边界。
      if (slot === 0 || initIds.has(noteId) || shift !== 0 || pos[slot] === undefined) {
        pos[slot] = bounds[0]!;
      }
      for (let k = 1; k <= count; k += 1) {
        pos[slot + k] = bounds[k]!;
      }
      slot += count;
    }

    fillFlexSlots(pos);
    const positions = pos as number[];
    if (!validPositions(positions, totalTokens)) continue;

    const key = segmentPhonemeSequenceKey(seg);
    if (!key) continue;
    nextSequences[key] = positions;

    let cursor = 0;
    for (let gi = 0; gi < groups.length; gi += 1) {
      const group = groups[gi]!;
      const count = detailed.payload.syllables[gi]!.phonemes.length;
      const noteId = group.ids[0];
      if (!group.rest && noteId && count > 0 && (initIds.has(noteId) || shiftById.has(noteId))) {
        const note = byNoteId.get(noteId);
        if (note?.syllable) {
          const durations = Array.from({ length: count }, (_, k) => positions[cursor + k + 1]! - positions[cursor + k]!);
          syncedAutomation.set(noteId, {
            durations,
            signature: phonemeUnitSignature(note.syllable.phonemes, note.syllable.language),
          });
        }
      }
      cursor += count;
    }
  }

  let allKeysMatch = Object.keys(track.phonemeSequences ?? {}).length === Object.keys(nextSequences).length;
  if (allKeysMatch) {
    for (const [key, value] of Object.entries(nextSequences)) {
      if (!sameNumbers(track.phonemeSequences![key] ?? [], value)) {
        allKeysMatch = false;
        break;
      }
    }
  }

  const finalNotes = nextNotes.map((note) => {
    const sync = syncedAutomation.get(note.id);
    if (!sync || !note.syllable) return note;
    const prevAuto = note.syllable.automation;
    if (!note.syllable.user && prevAuto && prevAuto.signature === sync.signature && sameNumbers(prevAuto.durations, sync.durations)) {
      return note;
    }
    return {
      ...note,
      syllable: {
        phonemes: note.syllable.phonemes,
        ...(note.syllable.language !== undefined ? { language: note.syllable.language } : {}),
        ...(note.syllable.unknown !== undefined ? { unknown: note.syllable.unknown } : {}),
        automation: { durations: [...sync.durations], signature: sync.signature },
      },
    };
  });

  const notesIdentitySame = finalNotes.length === track.notes.length
    && finalNotes.every((note, index) => note === track.notes[index]);
  if (allKeysMatch && notesIdentitySame) return prevDoc;

  const finalTrack: VocalTrack = { ...track, notes: finalNotes };
  if (Object.keys(nextSequences).length) finalTrack.phonemeSequences = nextSequences;
  else delete finalTrack.phonemeSequences;

  return {
    ...prevDoc,
    tracks: prevDoc.tracks.map((item) => (item.id === track.id ? finalTrack : item)),
  };
}

/** 填充休止 SP 对应的未定位内部边界槽位：在相邻已定位锚点之间等分，两端锚点不动。 */
function fillFlexSlots(pos: Array<number | undefined>): void {
  const n = pos.length;
  if (!n) return;
  const firstDefined = pos.findIndex((value) => value !== undefined);
  if (firstDefined < 0) return;
  if (firstDefined > 0) {
    const right = pos[firstDefined]!;
    const step = right >= firstDefined * SEQ_MIN_STEP_SEC ? right / firstDefined : SEQ_MIN_STEP_SEC;
    const leftOuter = right - step * firstDefined;
    for (let i = 0; i < firstDefined; i += 1) pos[i] = leftOuter + step * i;
  }
  let anchor = firstDefined;
  for (let i = firstDefined + 1; i < n; i += 1) {
    if (pos[i] === undefined) continue;
    const left = pos[anchor]!;
    const right = pos[i]!;
    const span = i - anchor;
    for (let k = 1; k < span; k += 1) pos[anchor + k] = left + ((right - left) * k) / span;
    anchor = i;
  }
  if (anchor < n - 1) {
    const tailCount = n - 1 - anchor;
    const step = Math.max(SEQ_MIN_STEP_SEC, 0.05);
    const left = pos[anchor]!;
    for (let k = 1; k <= tailCount; k += 1) pos[anchor + k] = left + step * k;
  }
  for (let i = 1; i < n; i += 1) {
    if (pos[i]! - pos[i - 1]! < SEQ_MIN_STEP_SEC) pos[i] = pos[i - 1]! + SEQ_MIN_STEP_SEC;
  }
}

function validPositions(positions: readonly number[], tokenCount: number): boolean {
  if (positions.length !== tokenCount + 1 || tokenCount < 1) return false;
  if (!positions.every((value) => typeof value === 'number' && Number.isFinite(value))) return false;
  for (let i = 1; i < positions.length; i += 1) {
    if (positions[i]! - positions[i - 1]! < SEQ_MIN_STEP_SEC - 1e-12) return false;
  }
  return true;
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => Math.abs(value - b[index]!) < 1e-9);
}
