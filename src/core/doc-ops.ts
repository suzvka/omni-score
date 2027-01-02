/**
 * 工程编辑操作（纯函数：旧 doc 进、新 doc 出，历史栈由调用方维护）。
 *
 * 撤销/重做因此不需要命令模式：每次提交压一份 StudioDoc 快照即可
 * （音符量级万以内，结构化共享数组引用，内存可控）。
 *
 * 多轨文档：音符类操作作用于某条人声轨（trackId 缺省 = 第一条人声轨）；
 * `setTempo` 与 `docSpan` 是文档级操作。
 */
import { sortNotes, tickToSec } from './timeline';
import { findVocalTrack, requireVocalTrack, updateVocalTrack } from './tracks';
import { audioClipEndTick } from './audio';
import {
  noteId,
  type StudioDoc,
  type StudioNote,
  type SyllableSpec,
  type VocalTrack,
} from './types';
import {
  isValidBoundaryKey,
  phonemeUnitSignature,
  validAutomationLayer,
  validUserOffsets,
} from './phonemes';
import {
  SEQ_MIN_STEP_SEC,
  createSyllableForLyric,
  reconcileSyllableSequences,
  type NoteSyllableLinkOptions,
} from './note-syllable-link';

export type NotePatch = Partial<Pick<StudioNote, 'start' | 'length' | 'midi' | 'lyric' | 'pinyin' | 'groupId' | 'syllable'>>;

export interface SyllableUnitInput {
  noteIds: string[];
  phonemes: string[];
  language?: string;
  /** 显示标签（写入载体 lyric，不截断）；缺省保留组内现有标签。 */
  label?: string;
}

export interface AutomationSliceInput {
  carrierId: string;
  durations: number[];
  /** 缺省按当前音节 token/显式语言现算；给出则必须与当前签名一致。 */
  signature?: string;
}

export interface BoundaryOffsetEdit {
  carrierId: string;
  /** 内部边界下标字符串或 NEXT_BOUNDARY_KEY。 */
  key: string;
  /** 相对位移比例；null 或接近 0 删除该键。 */
  offsetRatio: number | null;
}

function mapTrackNotes(
  doc: StudioDoc,
  trackId: string | undefined,
  fn: (notes: StudioNote[]) => StudioNote[],
): StudioDoc {
  return updateVocalTrack(doc, trackId, (track) => {
    const notes = fn(track.notes);
    return notes === track.notes ? track : { ...track, notes };
  });
}

function cleanLang(language: string | undefined): string | undefined {
  const clean = language?.trim().toLowerCase() ?? '';
  return clean ? clean : undefined;
}

function lyricOptions(track: VocalTrack | undefined, options: NoteSyllableLinkOptions): NoteSyllableLinkOptions {
  return { ...options, language: cleanLang(track?.language) ?? cleanLang(options.language) };
}

function startDeltaSec(prevStart: number, nextStart: number, doc: StudioDoc): number {
  return tickToSec(nextStart - prevStart, doc.tempo, doc.ticksPerBeat);
}

/**
 * 仅把“非空且 resolver 命中”的音节落盘到 note.syllable：
 * - 空歌词不落盘 → timeline 保持 rest=true（空歌词 = 休止契约）；
 * - 未命中不落盘 → buildUnits 非显式分支每次动态 resolve，词典就绪/切语言后自动恢复，
 *   红标 unknown 由段 payload 的 group.unknown 承担；setLyric 重试也不被早退拦截。
 */
function resolveLyricSyllable(
  clean: string,
  lang: string | undefined,
  options: NoteSyllableLinkOptions,
): SyllableSpec | undefined {
  if (!clean) return undefined;
  const spec = createSyllableForLyric(clean, lang, options.resolve);
  return spec.unknown ? undefined : spec;
}

function lyricNoteWith(
  note: StudioNote,
  clean: string,
  lang: string | undefined,
  options: NoteSyllableLinkOptions,
): StudioNote {
  const syllable = resolveLyricSyllable(clean, lang, options);
  if (!syllable) {
    if (!note.syllable && note.lyric === clean && note.pinyin === '') return note;
    const next: StudioNote = { ...note, lyric: clean, pinyin: '' };
    delete next.syllable;
    return next;
  }
  return { ...note, lyric: clean, pinyin: '', syllable };
}

/** 目标歌词状态已无需重写：空歌词且休止（无 syllable），或非空且已有非 unknown 音节。 */
function lyricSettled(note: StudioNote, clean: string): boolean {
  if (note.lyric !== clean) return false;
  return clean
    ? note.syllable !== undefined && note.syllable.unknown !== true
    : note.syllable === undefined;
}

export function addNotes(
  doc: StudioDoc,
  notes: StudioNote[],
  trackId?: string,
  options: NoteSyllableLinkOptions = {},
): StudioDoc {
  if (!notes.length) return doc;
  const track = requireVocalTrack(doc, trackId);
  const lang = lyricOptions(track, options).language;
  const added = notes.map((note) => {
    if (note.syllable) return note;
    const syllable = resolveLyricSyllable(note.lyric.trim(), lang, options);
    return syllable ? { ...note, syllable } : note;
  });
  const nextNotes = [...track.notes, ...added];
  const initIds = new Set(added.map((note) => note.id));
  return reconcileSyllableSequences(doc, nextNotes, track.id, initIds, options);
}

function scaleTempoTrack(track: VocalTrack, factor: number): VocalTrack {
  let notesChanged = false;
  const notes = track.notes.map((note) => {
    const automation = note.syllable?.automation;
    if (!automation) return note;
    notesChanged = true;
    return {
      ...note,
      syllable: {
        ...note.syllable!,
        automation: {
          ...automation,
          durations: automation.durations.map((value) => value * factor),
        },
      },
    };
  });
  let sequences: Record<string, number[]> | undefined;
  if (track.phonemeSequences && Object.keys(track.phonemeSequences).length) {
    sequences = {};
    for (const [key, positions] of Object.entries(track.phonemeSequences)) {
      const scaled = positions.map((value) => value * factor);
      for (let i = 1; i < scaled.length; i += 1) {
        if (scaled[i]! - scaled[i - 1]! < SEQ_MIN_STEP_SEC) scaled[i] = scaled[i - 1]! + SEQ_MIN_STEP_SEC;
      }
      sequences[key] = scaled;
    }
  }
  if (!notesChanged && !sequences) return track;
  const next: VocalTrack = { ...track, notes };
  if (sequences) next.phonemeSequences = sequences;
  return next;
}

/** 曲速（BPM）：tick↔秒换算的全局基数；automation 与 phonemeSequences 绝对秒按 oldTempo/newTempo 等比缩放，用户层比例不变。 */
export function setTempo(doc: StudioDoc, bpm: number): StudioDoc {
  const tempo = Math.round(Math.min(300, Math.max(20, bpm)) * 100) / 100;
  if (!Number.isFinite(tempo) || tempo === doc.tempo) return doc;
  const factor = doc.tempo > 0 && tempo > 0 ? doc.tempo / tempo : 1;
  const tracks = doc.tracks.map((track) => (track.kind === 'vocal' ? scaleTempoTrack(track, factor) : track));
  return { ...doc, tempo, tracks };
}

export function deleteNotes(
  doc: StudioDoc,
  ids: ReadonlySet<string>,
  trackId?: string,
  options: NoteSyllableLinkOptions = {},
): StudioDoc {
  const track = requireVocalTrack(doc, trackId);
  if (!track.notes.some((note) => ids.has(note.id))) return doc;
  const nextNotes = track.notes.filter((note) => !ids.has(note.id));
  return reconcileSyllableSequences(doc, nextNotes, track.id, new Set(), options);
}

/** 批量改属性（拖拽/缩放提交、移调、改音高）。改起点平移音节序列，改长不动音素时长。 */
export function patchNotes(
  doc: StudioDoc,
  ids: ReadonlySet<string>,
  patch: NotePatch,
  trackId?: string,
  options: NoteSyllableLinkOptions = {},
): StudioDoc {
  const track = requireVocalTrack(doc, trackId);
  const lang = lyricOptions(track, options).language;
  const initIds = new Set<string>();
  const shiftById = new Map<string, number>();
  let changed = false;
  const nextNotes = track.notes.map((note) => {
    if (!ids.has(note.id)) return note;
    let next: StudioNote = { ...note, ...patch };
    const lyricChanged = patch.lyric !== undefined && patch.lyric !== note.lyric;
    if (patch.lyric !== undefined && lyricChanged) {
      next = lyricNoteWith(next, next.lyric.trim(), lang, options);
      initIds.add(note.id);
    } else if (patch.syllable !== undefined
      && (!note.syllable || note.syllable.phonemes.length !== patch.syllable.phonemes.length)) {
      initIds.add(note.id);
    }
    if (next.start !== note.start) {
      shiftById.set(note.id, startDeltaSec(note.start, next.start, doc));
    }
    if (patch.syllable === undefined && !lyricChanged && next.start === note.start && next.length === note.length && next.midi === note.midi && next.pinyin === note.pinyin) {
      return note;
    }
    changed = true;
    return next;
  });
  if (!changed) return doc;
  return reconcileSyllableSequences(doc, nextNotes, track.id, initIds, options, shiftById);
}

/** 逐音符差异化更新（拖拽结束按吸附后的绝对位置回写）：起点变化刚性平移音节位置。 */
export function mapNotes(
  doc: StudioDoc,
  ids: ReadonlySet<string>,
  fn: (note: StudioNote) => StudioNote,
  trackId?: string,
  options: NoteSyllableLinkOptions = {},
): StudioDoc {
  const track = requireVocalTrack(doc, trackId);
  const shiftById = new Map<string, number>();
  const initIds = new Set<string>();
  let changed = false;
  const nextNotes = track.notes.map((note) => {
    if (!ids.has(note.id)) return note;
    const next = fn(note);
    if (next.start !== note.start) shiftById.set(note.id, startDeltaSec(note.start, next.start, doc));
    if (next.syllable !== note.syllable && next.syllable && note.syllable && next.syllable.phonemes.length !== note.syllable.phonemes.length) {
      initIds.add(note.id);
    }
    if (next === note) return note;
    changed = true;
    return next;
  });
  if (!changed) return doc;
  return reconcileSyllableSequences(doc, nextNotes, track.id, initIds, options, shiftById);
}

/** 位移：改起点与音高，长度不变；起点平移同步平移音节序列，音素时长不变。 */
export function shiftNotes(
  doc: StudioDoc,
  ids: ReadonlySet<string>,
  deltaTick: number,
  deltaMidi: number,
  trackId?: string,
  options: NoteSyllableLinkOptions = {},
): StudioDoc {
  return mapNotes(doc, ids, (note) => ({
    ...note,
    start: Math.max(0, note.start + deltaTick),
    midi: Math.min(127, Math.max(0, note.midi + deltaMidi)),
  }), trackId, options);
}

/** 改长（右边缘拖拽）；长度下限 1 tick。不影响已建音节的音素位置与时长。 */
export function resizeNote(doc: StudioDoc, id: string, endTick: number, trackId?: string): StudioDoc {
  return mapTrackNotes(doc, trackId, (notes) => notes.map((note) => (
    note.id === id && Math.max(1, endTick - note.start) !== note.length
      ? { ...note, length: Math.max(1, endTick - note.start) }
      : note
  )));
}

/**
 * 拖音分组合并：选中音符统一 groupId（拖音分组信息），各音符的歌词与音节保持独立不动。
 */
export function mergeSelection(doc: StudioDoc, ids: ReadonlySet<string>, trackId?: string): StudioDoc {
  return updateVocalTrack(doc, trackId, (track) => {
    const picked = sortNotes(track.notes.filter((note) => ids.has(note.id)));
    if (picked.length < 2) return track;
    const groupId = picked[0]!.groupId;
    if (picked.every((note) => note.groupId === groupId)) return track;
    return {
      ...track,
      notes: track.notes.map((note) => (ids.has(note.id) ? { ...note, groupId } : note)),
    };
  });
}

/** 拖音分组拆分：每个选中音符获得独立的新 groupId，各自 syllable 与音素序列不受影响。 */
export function splitSelection(doc: StudioDoc, ids: ReadonlySet<string>, trackId?: string): StudioDoc {
  return updateVocalTrack(doc, trackId, (track) => {
    const picked = sortNotes(track.notes.filter((note) => ids.has(note.id)));
    if (!picked.length) return track;
    const nextIds = new Map(picked.map((note) => [note.id, noteId()]));
    return {
      ...track,
      notes: track.notes.map((note) => (nextIds.has(note.id) ? { ...note, groupId: nextIds.get(note.id)! } : note)),
    };
  });
}

/**
 * 覆写歌词（音节文本）：仅作用于目标音符，清空旧拼音兼容字段并按新音节文本重建 syllable，
 * 序列位置重置为音符区间均分，同轨其它音节位置时长不变。
 */
export function setLyric(
  doc: StudioDoc,
  id: string,
  lyric: string,
  trackId?: string,
  options: NoteSyllableLinkOptions = {},
): StudioDoc {
  const clean = lyric.trim();
  const track = requireVocalTrack(doc, trackId);
  const target = track.notes.find((note) => note.id === id);
  if (!target || lyricSettled(target, clean)) return doc;
  const lang = lyricOptions(track, options).language;
  const nextNotes = track.notes.map((note) => (note.id === id
    ? lyricNoteWith(note, clean, lang, options)
    : note));
  return reconcileSyllableSequences(doc, nextNotes, track.id, new Set([id]), options);
}

/** 批量填词（音节文本）：按时间排序逐位写入目标音符并重建各自音节，未覆盖音符不受影响。 */
export function fillLyrics(
  doc: StudioDoc,
  ids: ReadonlySet<string>,
  lyrics: readonly string[],
  trackId?: string,
  options: NoteSyllableLinkOptions = {},
): StudioDoc {
  const track = requireVocalTrack(doc, trackId);
  const target = sortNotes(track.notes.filter((note) => ids.has(note.id)));
  if (!target.length || !lyrics.length) return doc;
  const byId = new Map<string, string>();
  for (let i = 0; i < Math.min(target.length, lyrics.length); i += 1) {
    byId.set(target[i]!.id, lyrics[i]!.trim());
  }
  const lang = lyricOptions(track, options).language;
  const initIds = new Set<string>();
  const nextNotes = track.notes.map((note) => {
    const lyric = byId.get(note.id);
    if (lyric === undefined || lyricSettled(note, lyric)) return note;
    initIds.add(note.id);
    return lyricNoteWith(note, lyric, lang, options);
  });
  if (!initIds.size) return doc;
  return reconcileSyllableSequences(doc, nextNotes, track.id, initIds, options);
}

/** 旧版拼音兼容字段写入：只更新字段本身，不清除也不重建音节，不改序列位置。 */
export function setPinyin(doc: StudioDoc, id: string, pinyin: string, trackId?: string): StudioDoc {
  const clean = pinyin.trim().toLowerCase();
  return mapTrackNotes(doc, trackId, (notes) => {
    const target = notes.find((note) => note.id === id);
    if (!target || target.pinyin === clean) return notes;
    return notes.map((note) => (note.id === id ? { ...note, pinyin: clean } : note));
  });
}

function normalizeLanguage(language: string | undefined): string | undefined {
  const clean = language?.trim().toLowerCase() ?? '';
  return clean ? clean : undefined;
}

/**
 * 宿主/调用方按 noteIds 写入结构化音节：每个目标音符独立持有自己的音节副本，
 * 不改动未列出的音符，也不要求整组 groupId 覆盖。签名不变时保留各音符自身有效时长/偏移层。
 */
export function applySyllableUnits(doc: StudioDoc, inputs: readonly SyllableUnitInput[], trackId?: string): StudioDoc {
  if (!inputs.length) return doc;
  return updateVocalTrack(doc, trackId, (track) => {
    const byId = new Map(track.notes.map((note) => [note.id, note]));
    const labelById = new Map<string, string>();
    const specsById = new Map<string, SyllableSpec>();
    const seenNotes = new Set<string>();

    for (const [index, input] of inputs.entries()) {
      if (!Array.isArray(input.noteIds) || input.noteIds.length === 0) {
        throw new Error(`applySyllableUnits[${index}]: noteIds must be non-empty`);
      }
      if (!Array.isArray(input.phonemes) || input.phonemes.length === 0) {
        throw new Error(`applySyllableUnits[${index}]: phonemes must be non-empty`);
      }
      if (!input.phonemes.every((token) => typeof token === 'string' && token.trim() !== '')) {
        throw new Error(`applySyllableUnits[${index}]: phonemes contains an empty token`);
      }
      for (const id of input.noteIds) {
        if (seenNotes.has(id)) throw new Error(`applySyllableUnits[${index}]: note ${id} appears in multiple units`);
        seenNotes.add(id);
        if (!byId.has(id)) throw new Error(`applySyllableUnits[${index}]: unknown note id ${id}`);
      }
      const language = normalizeLanguage(input.language);
      const phonemes = [...input.phonemes];
      const signature = phonemeUnitSignature(phonemes, language);
      for (const id of input.noteIds) {
        const oldSpec = byId.get(id)!.syllable;
        const keepAutomation = oldSpec && validAutomationLayer(oldSpec.automation, phonemes.length, signature)
          ? oldSpec.automation
          : undefined;
        const keptOffsets = oldSpec ? validUserOffsets(oldSpec.user, phonemes.length, signature) : {};
        const user = Object.keys(keptOffsets).length ? { offsets: keptOffsets, signature } : undefined;
        specsById.set(id, {
          phonemes,
          ...(language ? { language } : {}),
          ...(keepAutomation ? { automation: keepAutomation } : {}),
          ...(user ? { user } : {}),
        });
        if (input.label !== undefined) labelById.set(id, input.label);
      }
    }

    return {
      ...track,
      notes: track.notes.map((note) => {
        const spec = specsById.get(note.id);
        if (!spec) return note;
        const label = labelById.get(note.id);
        return label !== undefined
          ? { ...note, lyric: label, pinyin: '', syllable: spec }
          : { ...note, syllable: spec };
      }),
    };
  });
}

/**
 * 宿主/自动化写编辑层：按单元写绝对秒 + token/显式语言签名；不修改用户层。
 * 任一 slice 非法/陈旧即整体抛错，不产生部分写入。
 */
export function applyAutomationDurations(
  doc: StudioDoc,
  slices: readonly AutomationSliceInput[],
  trackId?: string,
): StudioDoc {
  if (!slices.length) return doc;
  const byId = new Map<string, AutomationSliceInput>();
  for (const slice of slices) {
    if (byId.has(slice.carrierId)) throw new Error(`applyAutomationDurations: duplicate carrier ${slice.carrierId}`);
    byId.set(slice.carrierId, slice);
  }
  let matched = 0;
  const nextDoc = mapTrackNotes(doc, trackId, (notes) => notes.map((note) => {
    const slice = byId.get(note.id);
    if (!slice) return note;
    matched += 1;
    if (!note.syllable || note.syllable.phonemes.length === 0) {
      throw new Error(`applyAutomationDurations: note ${note.id} has no syllable phonemes`);
    }
    const count = note.syllable.phonemes.length;
    const signature = phonemeUnitSignature(note.syllable.phonemes, note.syllable.language);
    if (slice.signature !== undefined && slice.signature !== signature) {
      throw new Error(`applyAutomationDurations: stale signature for note ${note.id}`);
    }
    if (!Array.isArray(slice.durations) || slice.durations.length !== count) {
      throw new Error(`applyAutomationDurations: duration count mismatch for note ${note.id}`);
    }
    const sum = slice.durations.reduce((total, value) => total + value, 0);
    if (slice.durations.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0) || sum <= 0) {
      throw new Error(`applyAutomationDurations: invalid durations for note ${note.id}`);
    }
    return {
      ...note,
      syllable: {
        ...note.syllable,
        automation: { durations: [...slice.durations], signature },
      },
    };
  }));
  if (matched !== slices.length) throw new Error('applyAutomationDurations: unknown carrier id');
  return nextDoc;
}

/**
 * 宿主/用户写用户层稀疏边界比例：键合法、值有限；null 或接近 0 删除键。
 * 多个 edit 指向同一载体时按顺序应用并一次提交。
 */
export function setUserBoundaryOffsets(
  doc: StudioDoc,
  edits: readonly BoundaryOffsetEdit[],
  trackId?: string,
): StudioDoc {
  if (!edits.length) return doc;
  const byCarrier = new Map<string, BoundaryOffsetEdit[]>();
  for (const edit of edits) {
    const list = byCarrier.get(edit.carrierId) ?? [];
    list.push(edit);
    byCarrier.set(edit.carrierId, list);
  }
  let matched = 0;
  return updateVocalTrack(doc, trackId, (track) => {
    let changed = false;
    const notes = track.notes.map((note) => {
      const list = byCarrier.get(note.id);
      if (!list) return note;
      matched += 1;
      if (!note.syllable || note.syllable.phonemes.length === 0) {
        throw new Error(`setUserBoundaryOffsets: note ${note.id} has no syllable phonemes`);
      }
      const count = note.syllable.phonemes.length;
      const signature = phonemeUnitSignature(note.syllable.phonemes, note.syllable.language);
      const offsets = validUserOffsets(note.syllable.user, count, signature);
      for (const edit of list) {
        if (!isValidBoundaryKey(edit.key, count)) {
          throw new Error(`setUserBoundaryOffsets: invalid boundary key ${JSON.stringify(edit.key)} for note ${note.id}`);
        }
        if (edit.offsetRatio !== null && (typeof edit.offsetRatio !== 'number' || !Number.isFinite(edit.offsetRatio))) {
          throw new Error(`setUserBoundaryOffsets: invalid offset ratio for note ${note.id}`);
        }
        if (edit.offsetRatio === null || Math.abs(edit.offsetRatio) < 1e-12) {
          delete offsets[edit.key];
        } else {
          offsets[edit.key] = edit.offsetRatio;
        }
      }
      changed = true;
      const { user: _oldUser, ...rest } = note.syllable;
      const syllable: SyllableSpec = Object.keys(offsets).length
        ? { ...rest, user: { offsets, signature } }
        : rest;
      return { ...note, syllable };
    });
    if (matched !== byCarrier.size) throw new Error('setUserBoundaryOffsets: unknown carrier id');
    return changed ? { ...track, notes } : track;
  });
}

/**
 * 写入/删除段音素序列边界位置（VocalTrack.phonemeSequences，最高权限真相源）：
 * - positions 为 null 时删除 key；否则校验 key 非空、positions 长度 >= 2、全有限数且相邻差 >= 1e-4，非法抛 Error；
 * - 若提供 unitSync，对匹配 syllable 音素数的载体写入 automation.durations 并清除 user 偏移（不合法项跳过）。
 */
export function setPhonemeSequencePositions(
  doc: StudioDoc,
  key: string,
  positions: readonly number[] | null,
  trackId?: string,
  unitSync?: ReadonlyArray<{ carrierId: string; durations: readonly number[] }>,
): StudioDoc {
  if (!findVocalTrack(doc, trackId)) return doc;
  if (positions !== null) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new Error('setPhonemeSequencePositions: key must be a non-empty string');
    }
    if (!Array.isArray(positions) || positions.length < 2) {
      throw new Error('setPhonemeSequencePositions: positions must be an array of at least 2 numbers');
    }
    for (let i = 0; i < positions.length; i += 1) {
      const value = positions[i];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error('setPhonemeSequencePositions: positions must be finite numbers');
      }
      if (i > 0 && value - positions[i - 1]! < 1e-4) {
        throw new Error('setPhonemeSequencePositions: positions must be strictly increasing (diff >= 1e-4)');
      }
    }
  }

  return updateVocalTrack(doc, trackId, (track) => {
    const nextSequences: Record<string, number[]> = { ...(track.phonemeSequences ?? {}) };
    if (positions === null) {
      delete nextSequences[key];
    } else {
      nextSequences[key] = [...positions];
    }

    let nextNotes = track.notes;
    if (unitSync && unitSync.length > 0) {
      const syncByCarrier = new Map<string, readonly number[]>();
      for (const item of unitSync) syncByCarrier.set(item.carrierId, item.durations);
      nextNotes = track.notes.map((note) => {
        const durations = syncByCarrier.get(note.id);
        const syl = note.syllable;
        if (!durations || !syl || syl.phonemes.length !== durations.length || durations.length === 0) {
          return note;
        }
        const sum = durations.reduce((total, value) => total + value, 0);
        if (durations.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0) || !(sum > 0)) {
          return note;
        }
        const signature = phonemeUnitSignature(syl.phonemes, syl.language);
        const { user: _user, ...rest } = syl;
        return {
          ...note,
          syllable: {
            ...rest,
            automation: { durations: [...durations], signature },
          },
        };
      });
    }
    return { ...track, phonemeSequences: nextSequences, notes: nextNotes };
  });
}

/** 清除指定载体（缺省=整轨）的用户层相对编辑，不影响编辑层。 */
export function clearUserPhonemeOffsets(
  doc: StudioDoc,
  carrierIds?: ReadonlySet<string>,
  trackId?: string,
): StudioDoc {
  return updateVocalTrack(doc, trackId, (track) => {
    let changed = false;
    const notes = track.notes.map((note) => {
      if (carrierIds && !carrierIds.has(note.id)) return note;
      if (!note.syllable?.user) return note;
      changed = true;
      const { user: _user, ...rest } = note.syllable;
      return { ...note, syllable: rest };
    });
    return changed ? { ...track, notes } : track;
  });
}

/** 矩形选区命中（钢琴窗框选）：指定人声轨内命中框的音符 id。 */
export function notesInBox(
  doc: StudioDoc,
  fromTick: number,
  toTick: number,
  midiLow: number,
  midiHigh: number,
  trackId?: string,
): string[] {
  const lo = Math.min(fromTick, toTick);
  const hi = Math.max(fromTick, toTick);
  const lowMidi = Math.min(midiLow, midiHigh);
  const highMidi = Math.max(midiLow, midiHigh);
  return requireVocalTrack(doc, trackId).notes
    .filter((note) => note.start < hi && note.start + note.length > lo && note.midi >= lowMidi && note.midi <= highMidi)
    .map((note) => note.id);
}

/** 文档时间轴跨度（tick）：所有人声轨音符与音频轨片段的最大终点。 */
export function docSpan(doc: StudioDoc): number {
  let max = 0;
  for (const track of doc.tracks) {
    if (track.kind === 'vocal') {
      for (const note of track.notes) max = Math.max(max, note.start + note.length);
    } else {
      for (const clip of track.clips) max = Math.max(max, audioClipEndTick(doc, clip));
    }
  }
  return max;
}