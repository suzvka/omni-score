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
  type LegacyNotePhonemePlan,
  type StudioDoc,
  type StudioNote,
  type SyllableSpec,
  type VocalTrack,
} from './types';
import {
  NEXT_BOUNDARY_KEY,
  boundaryKey,
  isValidBoundaryKey,
  phonemeUnitSignature,
  validAutomationLayer,
  validUserOffsets,
} from './phonemes';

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

function stripPronunciation(note: StudioNote): StudioNote {
  const raw = note as StudioNote & { phonemes?: LegacyNotePhonemePlan };
  if (!('syllable' in raw) && !('phonemes' in raw)) return note;
  const { syllable: _syllable, phonemes: _legacy, ...rest } = raw;
  return rest;
}

function groupSeconds(notes: readonly StudioNote[], doc: StudioDoc): Map<string, number> {
  const map = new Map<string, number>();
  for (const note of notes) {
    const sec = tickToSec(note.length, doc.tempo, doc.ticksPerBeat);
    map.set(note.groupId, (map.get(note.groupId) ?? 0) + sec);
  }
  return map;
}

/**
 * 外界直接调整音符/拖音组总时长时，按新旧组总秒数比例缩放同引用音节的编辑层。
 * 只缩放“旧文档里同一个 syllable 对象引用”迁移到新组的载体：若编辑函数本身替换了
 * syllable（新写 token/层），视为调用方已按新预算写好，不重复缩放。
 */
function scaleAutomationsForDurationChange(
  doc: StudioDoc,
  oldNotes: readonly StudioNote[],
  newNotes: StudioNote[],
): StudioNote[] {
  const oldGroupSec = groupSeconds(oldNotes, doc);
  const newGroupSec = groupSeconds(newNotes, doc);
  const oldSyllableGroup = new Map<SyllableSpec, number>();
  for (const note of oldNotes) {
    if (!note.syllable) continue;
    const sec = oldGroupSec.get(note.groupId) ?? 0;
    if (!oldSyllableGroup.has(note.syllable)) oldSyllableGroup.set(note.syllable, sec);
  }
  let changed = false;
  const next = newNotes.map((note) => {
    if (!note.syllable?.automation) return note;
    const oldU = oldSyllableGroup.get(note.syllable);
    const newU = newGroupSec.get(note.groupId);
    if (oldU === undefined || newU === undefined || oldU <= 0 || newU <= 0) return note;
    if (Math.abs(newU - oldU) < 1e-12) return note;
    const factor = newU / oldU;
    if (!Number.isFinite(factor) || factor <= 0) return note;
    changed = true;
    return {
      ...note,
      syllable: {
        ...note.syllable,
        automation: {
          ...note.syllable.automation,
          durations: note.syllable.automation.durations.map((value) => value * factor),
        },
      },
    };
  });
  return changed ? next : newNotes;
}

function updateNotesWithScaling(
  doc: StudioDoc,
  trackId: string | undefined,
  fn: (notes: StudioNote[]) => StudioNote[],
): StudioDoc {
  return updateVocalTrack(doc, trackId, (track) => {
    const nextNotes = fn(track.notes);
    if (nextNotes === track.notes) return track;
    const scaled = scaleAutomationsForDurationChange(doc, track.notes, nextNotes);
    return { ...track, notes: scaled };
  });
}

export function addNotes(doc: StudioDoc, notes: StudioNote[], trackId?: string): StudioDoc {
  return updateNotesWithScaling(doc, trackId, (existing) => [...existing, ...notes]);
}

function scaleTempoAutomation(track: VocalTrack, factor: number): VocalTrack {
  let changed = false;
  const notes = track.notes.map((note) => {
    const automation = note.syllable?.automation;
    if (!automation) return note;
    changed = true;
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
  return changed ? { ...track, notes } : track;
}

/** 曲速（BPM）：tick↔秒换算的全局基数；编辑层绝对秒按 oldTempo/newTempo 等比缩放，用户层比例不变。 */
export function setTempo(doc: StudioDoc, bpm: number): StudioDoc {
  const tempo = Math.round(Math.min(300, Math.max(20, bpm)) * 100) / 100;
  if (!Number.isFinite(tempo) || tempo === doc.tempo) return doc;
  const factor = doc.tempo > 0 && tempo > 0 ? doc.tempo / tempo : 1;
  const tracks = doc.tracks.map((track) => (track.kind === 'vocal' ? scaleTempoAutomation(track, factor) : track));
  return { ...doc, tempo, tracks };
}

export function deleteNotes(doc: StudioDoc, ids: ReadonlySet<string>, trackId?: string): StudioDoc {
  return updateNotesWithScaling(doc, trackId, (notes) => notes.filter((note) => !ids.has(note.id)));
}

/** 批量改属性（拖拽/缩放提交、移调、改音高、宿主写 syllable）。 */
export function patchNotes(
  doc: StudioDoc,
  ids: ReadonlySet<string>,
  patch: NotePatch,
  trackId?: string,
): StudioDoc {
  return updateNotesWithScaling(doc, trackId, (notes) => notes.map((note) => (ids.has(note.id) ? { ...note, ...patch } : note)));
}

/** 逐音符差异化更新（拖拽结束按吸附后的绝对位置回写）。 */
export function mapNotes(
  doc: StudioDoc,
  ids: ReadonlySet<string>,
  fn: (note: StudioNote) => StudioNote,
  trackId?: string,
): StudioDoc {
  return updateNotesWithScaling(doc, trackId, (notes) => notes.map((note) => (ids.has(note.id) ? fn(note) : note)));
}

/** 位移：保持组内关系，只改起点与音高；长度不变。 */
export function shiftNotes(
  doc: StudioDoc,
  ids: ReadonlySet<string>,
  deltaTick: number,
  deltaMidi: number,
  trackId?: string,
): StudioDoc {
  return updateNotesWithScaling(doc, trackId, (notes) => notes.map((note) => (
    ids.has(note.id)
      ? {
          ...note,
          start: Math.max(0, note.start + deltaTick),
          midi: Math.min(127, Math.max(0, note.midi + deltaMidi)),
        }
      : note
  )));
}

/** 改长（右边缘拖拽）；长度下限 1 tick。 */
export function resizeNote(doc: StudioDoc, id: string, endTick: number, trackId?: string): StudioDoc {
  return updateNotesWithScaling(doc, trackId, (notes) => notes.map((note) => (
    note.id === id ? { ...note, length: Math.max(1, endTick - note.start) } : note
  )));
}

/**
 * 合并拖音：选中音符共用首音符的 groupId，歌词/结构化音节移到组首（拖音组首载体），
 * 其余 lyric/pinyin/syllable 清空。全无可发音歌词/音节的选区不合。
 */
export function mergeSelection(doc: StudioDoc, ids: ReadonlySet<string>, trackId?: string): StudioDoc {
  return updateVocalTrack(doc, trackId, (track) => {
    const picked = sortNotes(track.notes.filter((note) => ids.has(note.id)));
    if (picked.length < 2) return track;
    const source = picked.find((note) => note.lyric.trim() !== '' || note.syllable !== undefined);
    if (!source) return track;
    const leader = picked[0]!;
    const groupId = leader.groupId;
    const sourceSyllable = source.syllable;
    const nextNotes = track.notes.map((note) => {
      if (!ids.has(note.id)) return note;
      if (note.id === leader.id) {
        const base = stripPronunciation(note);
        return {
          ...base,
          groupId,
          lyric: source.lyric,
          pinyin: source.pinyin,
          ...(sourceSyllable ? { syllable: sourceSyllable } : {}),
        };
      }
      const base = stripPronunciation(note);
      return { ...base, groupId, lyric: '', pinyin: '' };
    });
    return { ...track, notes: scaleAutomationsForDurationChange(doc, track.notes, nextNotes) };
  });
}

/** 拆分：每个选中音符重获独立组；每个旧组选区里按时间首音保留自身携带的发音信息。 */
export function splitSelection(doc: StudioDoc, ids: ReadonlySet<string>, trackId?: string): StudioDoc {
  return updateVocalTrack(doc, trackId, (track) => {
    const byGroup = new Map<string, StudioNote[]>();
    for (const note of sortNotes(track.notes)) {
      if (!ids.has(note.id)) continue;
      const list = byGroup.get(note.groupId) ?? [];
      list.push(note);
      byGroup.set(note.groupId, list);
    }
    const nextNotes = track.notes.map((note) => {
      if (!ids.has(note.id)) return note;
      const group = byGroup.get(note.groupId) ?? [note];
      const leader = group[0];
      if (leader && leader.id === note.id) {
        return { ...note, groupId: noteId() };
      }
      const base = stripPronunciation(note);
      return { ...base, groupId: noteId(), lyric: '', pinyin: '' };
    });
    return { ...track, notes: scaleAutomationsForDurationChange(doc, track.notes, nextNotes) };
  });
}

/** 歌词录入：保留完整 trim 文本（不再截成单码点），改字复位拼音覆写并清整组旧音节/旧时长层。 */
export function setLyric(doc: StudioDoc, id: string, lyric: string, trackId?: string): StudioDoc {
  const clean = lyric.trim();
  return mapTrackNotes(doc, trackId, (notes) => {
    const target = notes.find((note) => note.id === id);
    if (!target || target.lyric === clean) return notes;
    return notes.map((note) => {
      if (note.groupId === target.groupId) {
        if (note.id === id) return { ...stripPronunciation(note), lyric: clean, pinyin: '' };
        return { ...stripPronunciation(note), lyric: '', pinyin: '' };
      }
      return note;
    });
  });
}

/** 批量填词：选区音符按时间排序与歌词逐位对齐；保留完整词/音节文本，清旧音节与拼音覆写。 */
export function fillLyrics(doc: StudioDoc, ids: ReadonlySet<string>, lyrics: readonly string[], trackId?: string): StudioDoc {
  return updateVocalTrack(doc, trackId, (track) => {
    const target = sortNotes(track.notes.filter((note) => ids.has(note.id)));
    if (!target.length || !lyrics.length) return track;
    const byId = new Map<string, string>();
    for (let i = 0; i < Math.min(target.length, lyrics.length); i += 1) {
      byId.set(target[i]!.id, lyrics[i]!.trim());
    }
    let changed = false;
    const nextNotes = track.notes.map((note) => {
      const lyric = byId.get(note.id);
      if (lyric === undefined) return note;
      const hasPronunciation = note.syllable !== undefined || 'phonemes' in note;
      if (note.lyric === lyric && note.pinyin === '' && !hasPronunciation) return note;
      changed = true;
      return { ...stripPronunciation(note), lyric, pinyin: '' };
    });
    return changed ? { ...track, notes: nextNotes } : track;
  });
}

export function setPinyin(doc: StudioDoc, id: string, pinyin: string, trackId?: string): StudioDoc {
  const clean = pinyin.trim().toLowerCase();
  return mapTrackNotes(doc, trackId, (notes) => {
    const target = notes.find((note) => note.id === id);
    if (!target || target.pinyin === clean) return notes;
    return notes.map((note) => {
      if (note.groupId === target.groupId) {
        if (note.id === id) return { ...stripPronunciation(note), pinyin: clean };
        return stripPronunciation(note);
      }
      return note;
    });
  });
}

function normalizeLanguage(language: string | undefined): string | undefined {
  const clean = language?.trim().toLowerCase() ?? '';
  return clean ? clean : undefined;
}

/**
 * 宿主批量写入结构化音节（按既有拖音组完整覆盖 noteIds）：
 * - 校验非空 token、同组、时间连续且覆盖整组；
 * - 音节挂组首载体；其余成员清 lyric/pinyin/syllable；
 * - token/显式语言签名不变时保留有效时长层；首音素变化时清理前一相邻单元的 next 偏移。
 */
export function applySyllableUnits(doc: StudioDoc, inputs: readonly SyllableUnitInput[], trackId?: string): StudioDoc {
  if (!inputs.length) return doc;
  return updateVocalTrack(doc, trackId, (track) => {
    const sorted = sortNotes(track.notes);
    const byId = new Map(sorted.map((note) => [note.id, note]));
    const groupsById = new Map<string, StudioNote[]>();
    for (const note of sorted) {
      const list = groupsById.get(note.groupId) ?? [];
      list.push(note);
      groupsById.set(note.groupId, list);
    }

    interface PreparedInput {
      carrierId: string;
      groupId: string;
      memberIds: string[];
      phonemes: string[];
      language?: string;
      label?: string;
      spec: SyllableSpec;
      enteringChanged: boolean;
    }

    const prepared: PreparedInput[] = [];
    const seenNotes = new Set<string>();
    const seenGroups = new Set<string>();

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
      if (new Set(input.noteIds).size !== input.noteIds.length) {
        throw new Error(`applySyllableUnits[${index}]: duplicate note id in noteIds`);
      }
      for (const id of input.noteIds) {
        if (seenNotes.has(id)) throw new Error(`applySyllableUnits[${index}]: note ${id} appears in multiple units`);
        seenNotes.add(id);
        if (!byId.has(id)) throw new Error(`applySyllableUnits[${index}]: unknown note id ${id}`);
      }
      const members = sortNotes(input.noteIds.map((id) => byId.get(id)!));
      const groupId = members[0]!.groupId;
      if (members.some((note) => note.groupId !== groupId)) {
        throw new Error(`applySyllableUnits[${index}]: noteIds must share one groupId`);
      }
      if (seenGroups.has(groupId)) throw new Error(`applySyllableUnits[${index}]: group ${groupId} appears multiple times`);
      seenGroups.add(groupId);
      const completeGroup = groupsById.get(groupId) ?? [];
      const completeIds = completeGroup.map((note) => note.id);
      if (completeIds.length !== members.length || completeIds.some((id, i) => id !== members[i]!.id)) {
        throw new Error(`applySyllableUnits[${index}]: noteIds must cover the whole contiguous group ${groupId}`);
      }
      const language = normalizeLanguage(input.language);
      const phonemes = [...input.phonemes];
      const signature = phonemeUnitSignature(phonemes, language);
      const oldSpec = completeGroup.find((note) => note.syllable)?.syllable;
      const keepAutomation = oldSpec && validAutomationLayer(oldSpec.automation, phonemes.length, signature)
        ? oldSpec.automation
        : undefined;
      const keptOffsets = oldSpec ? validUserOffsets(oldSpec.user, phonemes.length, signature) : {};
      const user = Object.keys(keptOffsets).length ? { offsets: keptOffsets, signature } : undefined;
      const spec: SyllableSpec = {
        phonemes,
        ...(language ? { language } : {}),
        ...(keepAutomation ? { automation: keepAutomation } : {}),
        ...(user ? { user } : {}),
      };
      const enteringChanged = !oldSpec
        || oldSpec.phonemes[0] !== phonemes[0]
        || normalizeLanguage(oldSpec.language) !== language;
      prepared.push({
        carrierId: members[0]!.id,
        groupId,
        memberIds: completeIds,
        phonemes,
        language,
        ...(input.label !== undefined ? { label: input.label } : {}),
        spec,
        enteringChanged,
      });
    }

    const byCarrier = new Map(prepared.map((item) => [item.carrierId, item]));
    const sortedTrackNotes = sortNotes(track.notes);
    const groupMembers = new Map<string, StudioNote[]>();
    for (const note of sortedTrackNotes) {
      const list = groupMembers.get(note.groupId) ?? [];
      list.push(note);
      groupMembers.set(note.groupId, list);
    }
    let nextNotes = track.notes.map((note) => {
      const item = byCarrier.get(note.id);
      if (item) {
        const members = groupMembers.get(item.groupId) ?? [note];
        const existingVoice = members.find((member) => member.lyric.trim() !== '');
        const lyric = item.label !== undefined ? item.label : existingVoice?.lyric ?? note.lyric;
        const pinyin = item.label !== undefined ? '' : existingVoice?.pinyin ?? note.pinyin;
        return { ...stripPronunciation(note), lyric, pinyin, syllable: item.spec };
      }
      const members = groupMembers.get(note.groupId) ?? [];
      if (members.length > 1 && members.some((member) => byCarrier.has(member.id))) {
        return { ...stripPronunciation(note), lyric: '', pinyin: '' };
      }
      return note;
    });

    // 音素序列首音/显式语言变化：清前一相邻发音单元的跨音节 next 偏移。
    const groupOrder: string[] = [];
    const seenOrder = new Set<string>();
    for (const note of sortNotes(nextNotes)) {
      if (seenOrder.has(note.groupId)) continue;
      seenOrder.add(note.groupId);
      groupOrder.push(note.groupId);
    }
    const changedEntering = new Set(
      prepared.filter((item) => item.enteringChanged).map((item) => item.groupId),
    );
    const clearNextForGroup = new Set<string>();
    groupOrder.forEach((groupId, orderIndex) => {
      if (!changedEntering.has(groupId) || orderIndex === 0) return;
      clearNextForGroup.add(groupOrder[orderIndex - 1]!);
    });
    if (clearNextForGroup.size) {
      nextNotes = nextNotes.map((note) => {
        if (!clearNextForGroup.has(note.groupId) || !note.syllable?.user) return note;
        const spec = note.syllable;
        const sig = phonemeUnitSignature(spec.phonemes, spec.language);
        if (!spec.user || spec.user.signature !== sig) return note;
        const offsets = validUserOffsets(spec.user, spec.phonemes.length, sig);
        if (!(NEXT_BOUNDARY_KEY in offsets)) return note;
        delete offsets[NEXT_BOUNDARY_KEY];
        const { user: _oldUser, ...rest } = spec;
        return {
          ...note,
          syllable: Object.keys(offsets).length ? { ...rest, user: { offsets, signature: sig } } : rest,
        };
      });
    }

    const scaled = scaleAutomationsForDurationChange(doc, track.notes, nextNotes);
    return { ...track, notes: scaled };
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