/**
 * 0.3.0 推送前审查回归测试：
 * 1. 空歌词始终保持休止（不落盘 syllable、不进入 payload.unknown）；
 * 2. 词典未命中/未就绪不落盘占位 syllable，词典就绪后自动恢复，同文本 setLyric 可重试；
 * 3. setTempo 同步缩放 phonemeSequences，序列总长随段长缩放且不跌破最小步长；
 * 4. patchNotes 仅音素数量变化才重置序列均分；
 * 5. lyricInput 返回长度不匹配时回退默认规则。
 */
import { describe, expect, it } from 'vitest';
import {
  SEQ_MIN_STEP_SEC,
  addNotes,
  buildSegmentPayloadDetailed,
  emptyDoc,
  emptyVocalTrack,
  fillLyrics,
  findVocalTrack,
  groupViews,
  patchNotes,
  resolveTimeline,
  setLyric,
  setPhonemeSequencePositions,
  setTempo,
  splitSegments,
  DEFAULT_REST_SPLIT,
  validSequencePositions,
  type StudioDoc,
  type StudioNote,
  type SyllableResolver,
} from '../src/index';
import { resolveLyricInput, type LyricInputHook } from '../src/react/index';

const TRACK_ID = 'v1';

const readyResolve: SyllableResolver = (syllable) => {
  const clean = syllable.trim().toLowerCase();
  if (!clean) return { pinyin: clean, tokens: [], unknown: true };
  return { pinyin: clean, tokens: [`${clean}_0`, `${clean}_1`], unknown: false };
};

const offlineResolve: SyllableResolver = (syllable) => ({
  pinyin: syllable,
  tokens: [],
  unknown: true,
});

function mk(id: string, startTick: number, lengthTick: number, lyric = 'la'): StudioNote {
  return { id, start: startTick, length: lengthTick, midi: 60, lyric, pinyin: '', groupId: id };
}

function studioDoc(...notes: StudioNote[]): StudioDoc {
  return {
    ...emptyDoc('regression'),
    tempo: 120,
    ticksPerBeat: 480,
    tracks: [emptyVocalTrack('vocal', { id: TRACK_ID, notes })],
  };
}

function firstSegmentDetailed(doc: StudioDoc, resolve: SyllableResolver) {
  const track = findVocalTrack(doc, TRACK_ID)!;
  const segment = splitSegments(
    resolveTimeline(doc, 0, Number.MAX_SAFE_INTEGER, TRACK_ID),
    DEFAULT_REST_SPLIT,
  )[0];
  if (!segment) throw new Error('expected at least one segment');
  const key = segment.notes[0]!.id;
  const stored = track.phonemeSequences?.[key];
  const detailed = buildSegmentPayloadDetailed(segment, resolve, {
    ...(stored ? { sequencePositions: stored } : {}),
  });
  const groups = groupViews(segment, detailed.payload.syllables, detailed.payload.members);
  return { segment, detailed, groups };
}

describe('回归 P0-1：空歌词保持休止', () => {
  it('addNotes 空歌词不写 syllable，纯休止不生成任务，夹在实音间也不进 unknown', () => {
    const onlyRest = addNotes(studioDoc(), [mk('r', 0, 480, '   ')], TRACK_ID, { resolve: readyResolve });
    expect(findVocalTrack(onlyRest, TRACK_ID)!.notes[0]!.syllable).toBeUndefined();
    const restSegments = splitSegments(
      resolveTimeline(onlyRest, 0, Number.MAX_SAFE_INTEGER, TRACK_ID),
      DEFAULT_REST_SPLIT,
    );
    expect(restSegments).toHaveLength(0);

    const mixed = addNotes(onlyRest, [mk('v', 480, 480, 'la')], TRACK_ID, { resolve: readyResolve });
    const { segment, detailed, groups } = firstSegmentDetailed(mixed, readyResolve);
    expect(segment.notes.find((n) => n.id === 'r')?.rest).toBe(true);
    expect(detailed.payload.unknown).toEqual([]);
    const group = groups.find((g) => g.ids.includes('r'))!;
    expect(group.rest).toBe(true);
    expect(group.unknown).toBe(false);
  });

  it('setLyric / fillLyrics / patchNotes 清空歌词时移除 syllable 回到休止', () => {
    const base = addNotes(studioDoc(), [
      mk('a', 0, 480, 'la'),
      mk('b', 480, 480, 'la'),
      mk('c', 960, 480, 'la'),
    ], TRACK_ID, { resolve: readyResolve });

    const viaSet = setLyric(base, 'a', '  ', TRACK_ID, { resolve: readyResolve });
    expect(findVocalTrack(viaSet, TRACK_ID)!.notes.find((n) => n.id === 'a')?.syllable).toBeUndefined();
    expect(viaSet === setLyric(viaSet, 'a', '', TRACK_ID, { resolve: readyResolve })).toBe(true);

    const viaFill = fillLyrics(viaSet, new Set(['b']), [''], TRACK_ID, { resolve: readyResolve });
    expect(findVocalTrack(viaFill, TRACK_ID)!.notes.find((n) => n.id === 'b')?.syllable).toBeUndefined();

    const viaPatch = patchNotes(viaFill, new Set(['c']), { lyric: '' }, TRACK_ID, { resolve: readyResolve });
    expect(findVocalTrack(viaPatch, TRACK_ID)!.notes.every((n) => n.syllable === undefined)).toBe(true);

    const withVoice = addNotes(viaPatch, [mk('d', 1440, 480, 'ma')], TRACK_ID, { resolve: readyResolve });
    const { detailed } = firstSegmentDetailed(withVoice, readyResolve);
    expect(detailed.payload.unknown).toEqual([]);
  });
});

describe('回归 P0-2：未命中不固化，词典就绪后自动恢复', () => {
  it('词典未就绪时 addNotes/setLyric 不落盘 unknown syllable，就绪后动态解析命中', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, '你')], TRACK_ID, { resolve: offlineResolve });
    expect(findVocalTrack(doc, TRACK_ID)!.notes[0]!.syllable).toBeUndefined();
    expect(firstSegmentDetailed(doc, offlineResolve).detailed.payload.unknown).toEqual(['你']);

    const readyView = firstSegmentDetailed(doc, readyResolve);
    expect(readyView.detailed.payload.unknown).toEqual([]);
    expect(readyView.detailed.payload.syllables[0]!.phonemes).toEqual(['你_0', '你_1']);

    doc = setLyric(doc, 'a', '好', TRACK_ID, { resolve: offlineResolve });
    expect(findVocalTrack(doc, TRACK_ID)!.notes[0]!.lyric).toBe('好');
    expect(firstSegmentDetailed(doc, readyResolve).detailed.payload.syllables[0]!.phonemes).toEqual(['好_0', '好_1']);
  });

  it('历史已落盘 unknown syllable 的音符同文本 setLyric 不被早退拦截，可重试恢复', () => {
    const stale: StudioNote = {
      ...mk('a', 0, 480, '你'),
      syllable: { phonemes: ['SP'], unknown: true },
    };
    const doc = setLyric(studioDoc(stale), 'a', '你', TRACK_ID, { resolve: readyResolve });
    const syllable = findVocalTrack(doc, TRACK_ID)!.notes[0]!.syllable;
    expect(syllable?.unknown).toBeUndefined();
    expect(syllable?.phonemes).toEqual(['你_0', '你_1']);
  });
});

describe('回归 P0-3：setTempo 同步缩放 phonemeSequences', () => {
  it('BPM 翻倍后序列位置与 payload.effective 同步减半且不超出段长', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la')], TRACK_ID, { resolve: readyResolve });
    doc = setPhonemeSequencePositions(doc, 'a', [0, 0.1, 0.25, 0.5], TRACK_ID);
    const before = firstSegmentDetailed(doc, readyResolve);
    const beforeTotal = before.detailed.payload.effective.reduce((s, v) => s + v, 0);
    expect(beforeTotal).toBeCloseTo(0.5, 9);

    const scaled = setTempo(doc, 240);
    const positions = findVocalTrack(scaled, TRACK_ID)!.phonemeSequences?.a;
    expect(positions).toEqual([0, 0.05, 0.125, 0.25]);
    expect(validSequencePositions(positions, 3)).toBe(true);

    const after = firstSegmentDetailed(scaled, readyResolve);
    const segDur = after.segment.notes.reduce((s, n) => s + n.durSec, 0);
    const afterTotal = after.detailed.payload.effective.reduce((s, v) => s + v, 0);
    expect(segDur).toBeCloseTo(0.25, 9);
    expect(afterTotal).toBeCloseTo(beforeTotal / 2, 9);
    expect(afterTotal).toBeCloseTo(segDur, 9);
  });

  it('极端降速拉伸导致间距过小时钳制到最小步长，序列仍通过有效性校验', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la')], TRACK_ID, { resolve: readyResolve });
    doc = setPhonemeSequencePositions(doc, 'a', [0, 0.00011, 0.00025], TRACK_ID);
    const slow = setTempo(doc, 20); // factor = 6，再反向高速压缩验证下侧
    expect(validSequencePositions(findVocalTrack(slow, TRACK_ID)!.phonemeSequences?.a, 2)).toBe(true);

    const back = setTempo(slow, 300);
    const positions = findVocalTrack(back, TRACK_ID)!.phonemeSequences?.a!;
    expect(validSequencePositions(positions, 2)).toBe(true);
    expect(positions).toHaveLength(3);
    for (let i = 1; i < positions.length; i += 1) {
      expect(positions[i]! - positions[i - 1]!).toBeGreaterThanOrEqual(SEQ_MIN_STEP_SEC - 1e-12);
    }
  });
});

describe('回归 P2：patchNotes 序列重置条件与 lyricInput 长度校验', () => {
  it('patchNotes 传同音素数 syllable 不重置已调序列，改音素数才重置均分', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la')], TRACK_ID, { resolve: readyResolve });
    const custom = [0, 0.07, 0.33];
    doc = setPhonemeSequencePositions(doc, 'a', custom, TRACK_ID);
    const note = findVocalTrack(doc, TRACK_ID)!.notes[0]!;

    const sameCount = patchNotes(doc, new Set(['a']), {
      syllable: { ...note.syllable!, automation: { durations: [0.07, 0.26], signature: 'x' } },
    }, TRACK_ID, { resolve: readyResolve });
    expect(findVocalTrack(sameCount, TRACK_ID)!.phonemeSequences?.a).toEqual(custom);

    const diffCount = patchNotes(sameCount, new Set(['a']), {
      syllable: { phonemes: ['l', 'a', '1'] },
    }, TRACK_ID, { resolve: readyResolve });
    const nextPos = findVocalTrack(diffCount, TRACK_ID)!.phonemeSequences?.a!;
    expect(nextPos).toHaveLength(4);
    expect(nextPos[1]).toBeCloseTo(nextPos[0]! + 0.5 / 3, 7);
  });

  it('lyricInput 返回空数组或短数组时回退默认规则，单音符输入不被清空', () => {
    const emptyHook: LyricInputHook = () => [];
    const shortHook: LyricInputHook = () => ['ni'];
    expect(resolveLyricInput(emptyHook, ' 啊 ', ['n1'], TRACK_ID)).toEqual(['啊']);
    expect(resolveLyricInput(shortHook, '你好 世界', ['n1', 'n2'], TRACK_ID)).toEqual(['你好', '世界']);
    expect(resolveLyricInput(() => [' ni ', ' hao '], '你好', ['n1', 'n2'], TRACK_ID)).toEqual(['ni', 'hao']);
  });
});
