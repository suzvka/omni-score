/**
 * 音符-音节单向链接契约测试（黑盒：断言最终 lane 位置/时长、音节字段与序列完整性，不绑内部实现细节）。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REST_SPLIT,
  REST_PHONEME,
  addNotes,
  buildSegmentPayloadDetailed,
  createSyllableForLyric,
  deleteNotes,
  emptyDoc,
  emptyVocalTrack,
  fillLyrics,
  findVocalTrack,
  groupViews,
  mergeSelection,
  patchNotes,
  phrasePhonemeLane,
  resizeNote,
  resolveTimeline,
  rewriteGroupPhonemeToken,
  segmentPhonemeSequenceKey,
  setLyric,
  setPhonemeSequencePositions,
  setPinyin,
  shiftNotes,
  slurGroupsOf,
  splitSegments,
  splitSelection,
  tickToSec,
  validSequencePositions,
  type StudioDoc,
  type StudioNote,
  type SyllableResolver,
} from '../src/index';
import { resolveLyricInput, type LyricInputHook } from '../src/react/index';

const TRACK_ID = 'v1';

/** 测试 resolver：按音节文本长度给出可区分 token 数（'多' -> 3 音素，默认 2 音素）。 */
const resolver: SyllableResolver = (syllable) => {
  const clean = syllable.trim().toLowerCase();
  if (!clean || clean === '未知') return { pinyin: clean, tokens: [], unknown: true };
  if (clean === '多') return { pinyin: clean, tokens: ['t', 'uo', 'n'], unknown: false };
  return { pinyin: clean, tokens: [`${clean}_0`, `${clean}_1`], unknown: false };
};

function mk(id: string, startTick: number, lengthTick: number, lyric = 'la'): StudioNote {
  return { id, start: startTick, length: lengthTick, midi: 60, lyric, pinyin: '', groupId: id };
}

function studioDoc(...notes: StudioNote[]): StudioDoc {
  const base = emptyDoc('link-test');
  return {
    ...base,
    tempo: 120,
    ticksPerBeat: 480,
    tracks: [emptyVocalTrack('vocal', { id: TRACK_ID, notes })],
  };
}

function readLanes(doc: StudioDoc) {
  const track = findVocalTrack(doc, TRACK_ID)!;
  const segments = splitSegments(resolveTimeline(doc, 0, Number.MAX_SAFE_INTEGER, TRACK_ID), DEFAULT_REST_SPLIT);
  return segments.map((segment) => {
    const key = segmentPhonemeSequenceKey(segment)!;
    const stored = track.phonemeSequences?.[key];
    const detailed = buildSegmentPayloadDetailed(segment, resolver, {
      language: 'zh',
      trackLanguage: track.language,
      ...(stored ? { sequencePositions: stored } : {}),
    });
    const groups = groupViews(segment, detailed.payload.syllables, detailed.payload.members);
    const lane = phrasePhonemeLane(groups, segment.notes, detailed.payload, detailed.plan, {
      language: 'zh',
      trackLanguage: track.language,
    });
    return { segment, groups, syllables: detailed.payload.syllables, stored, key, ...lane };
  });
}

/** 某音符每个音素的绝对 [startSec, endSec] 区间（跨段稳定可比）。 */
function noteIntervals(doc: StudioDoc, noteId: string): Array<[number, number]> | undefined {
  for (const lane of readLanes(doc)) {
    for (let gi = 0; gi < lane.groups.length; gi += 1) {
      const group = lane.groups[gi]!;
      if (!group.rest && group.ids.includes(noteId)) {
        return lane.blocks
          .filter((b) => b.groupIndex === gi)
          .map((b) => {
            const s = lane.segment.startSec + b.startSec;
            return [s, s + b.durSec] as [number, number];
          });
      }
    }
  }
  return undefined;
}

function assertCleanSequences(doc: StudioDoc): void {
  const track = findVocalTrack(doc, TRACK_ID)!;
  const lanes = readLanes(doc);
  const validKeys = new Set(lanes.map((l) => l.key));
  for (const key of Object.keys(track.phonemeSequences ?? {})) {
    expect(validKeys.has(key)).toBe(true);
  }
  for (const lane of lanes) {
    const totalTokens = lane.syllables.reduce((sum, s) => sum + s.phonemes.length, 0);
    expect(validSequencePositions(lane.stored, totalTokens)).toBe(true);
  }
}

function expectIntervalsNear(actual: Array<[number, number]> | undefined, expected: Array<[number, number]>): void {
  expect(actual).toHaveLength(expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    expect(actual![i]![0]).toBeCloseTo(expected[i]![0], 7);
    expect(actual![i]![1]).toBeCloseTo(expected[i]![1], 7);
  }
}

describe('规则 1：音符创建同步创建位置与时长相等的音节', () => {
  it('新建音符即有 syllable，且序列位置区间等于音符起止区间', () => {
    const a = mk('a', 0, 480, 'la');
    const b = mk('b', 960, 960, '多');
    let doc = studioDoc();
    doc = addNotes(doc, [a, b], TRACK_ID, { resolve: resolver });

    expect(findVocalTrack(doc, TRACK_ID)!.notes.find((n) => n.id === 'a')!.syllable?.phonemes).toEqual(['la_0', 'la_1']);
    expect(findVocalTrack(doc, TRACK_ID)!.notes.find((n) => n.id === 'b')!.syllable?.phonemes).toEqual(['t', 'uo', 'n']);

    const durA = tickToSec(480, 120, 480);
    const startB = tickToSec(960, 120, 480);
    const durB = tickToSec(960, 120, 480);
    const absA = noteIntervals(doc, 'a')!;
    expectIntervalsNear(absA, [[0, durA / 2], [durA / 2, durA]]);
    expectIntervalsNear(noteIntervals(doc, 'b'), [
      [startB, startB + durB / 3],
      [startB + durB / 3, startB + (2 * durB) / 3],
      [startB + (2 * durB) / 3, startB + durB],
    ]);
    assertCleanSequences(doc);
  });

  it('G2P 未命中时不把占位 SP 落盘到 syllable，payload 仍标 unknown 且区间等于音符', () => {
    const doc = addNotes(studioDoc(), [mk('u', 0, 480, '未知')], TRACK_ID, { resolve: resolver });
    const note = findVocalTrack(doc, TRACK_ID)!.notes[0]!;
    expect(note.syllable).toBeUndefined();
    const lane = readLanes(doc)[0]!;
    const detailed = buildSegmentPayloadDetailed(lane.segment, resolver);
    expect(detailed.payload.unknown).toEqual(['未知']);
    expect(lane.groups.find((g) => g.ids.includes('u'))?.unknown).toBe(true);
    expectIntervalsNear(noteIntervals(doc, 'u'), [[0, 0.5]]);
    assertCleanSequences(doc);
  });
});

describe('规则 2：音素时长自由调整，音符起点平移则整体平移、改长不影响时长', () => {
  it('拖边界改时长后改音符 length：所有音素位置与时长不变', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la'), mk('b', 480, 480, '多')], TRACK_ID, { resolve: resolver });
    const lane0 = readLanes(doc)[0]!;
    const custom = [0, 0.08, 0.31, 0.55, 0.72, 0.95];
    doc = setPhonemeSequencePositions(doc, lane0.key, custom, TRACK_ID);
    const beforePositions = readLanes(doc)[0]!.blocks.map((b) => [b.startSec, b.durSec] as [number, number]);

    const resized = resizeNote(doc, 'b', 480 + 1920, TRACK_ID);
    const after = readLanes(resized)[0]!;
    expect(after.blocks.map((b) => [b.startSec, b.durSec])).toEqual(beforePositions);
    expect(resized.tracks[0]).toMatchObject({
      phonemeSequences: { [lane0.key]: custom },
    });
    assertCleanSequences(resized);
  });

  it('移动音符 start 时其音节整体刚性平移且其它音节位置不变', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la'), mk('b', 960, 480, '多')], TRACK_ID, { resolve: resolver });
    const lane0 = readLanes(doc)[0]!;
    doc = setPhonemeSequencePositions(doc, lane0.key, [0, 0.12, 0.35, 0.62, 0.88, 1.0], TRACK_ID);
    const beforeA = noteIntervals(doc, 'a')!;

    const deltaTick = 240; // +0.25s
    const deltaSec = tickToSec(deltaTick, 120, 480);
    const moved = shiftNotes(doc, new Set(['b']), deltaTick, 2, TRACK_ID);
    const beforeB = noteIntervals(doc, 'b')!;

    expectIntervalsNear(noteIntervals(moved, 'a'), beforeA);
    const afterB = noteIntervals(moved, 'b')!;
    expectIntervalsNear(afterB, beforeB.map(([s, e]) => [s + deltaSec, e + deltaSec]));
    assertCleanSequences(moved);
  });
});

describe('规则 3：删除绑定音符连带删除其音节音素，其它音素位置时长不动', () => {
  it('删除中间音符：被删音节消失、其余音节原位置保留；短空隙补 SP，超阈值断段不残留旧序列', () => {
    // 0.15s 音符：删中间后空隙 0.15s < 0.2s 断段阈值，空隙留在段内显示休止 SP
    const shortBase = [mk('s1', 0, 72, 'la'), mk('s2', 72, 72, '多'), mk('s3', 144, 72, 'ma')];
    const shortDoc = addNotes(studioDoc(...shortBase.map((n) => ({ ...n }))), shortBase, TRACK_ID, { resolve: resolver });
    const afterShort = deleteNotes(shortDoc, new Set(['s2']), TRACK_ID, { resolve: resolver });
    expect(readLanes(afterShort).some((l) => l.groups.some((g) => g.rest))).toBe(true);
    expect(noteIntervals(afterShort, 's2')).toBeUndefined();
    assertCleanSequences(afterShort);

    let doc = addNotes(
      studioDoc(),
      [mk('a', 0, 480, 'la'), mk('b', 480, 480, '多'), mk('c', 960, 480, 'ma')],
      TRACK_ID,
      { resolve: resolver },
    );
    const lane0 = readLanes(doc)[0]!;
    doc = setPhonemeSequencePositions(doc, lane0.key, [0, 0.07, 0.19, 0.41, 0.63, 0.81, 1.05, 1.5], TRACK_ID);
    const beforeA = noteIntervals(doc, 'a')!;
    const beforeC = noteIntervals(doc, 'c')!;
    const bPhonemes = findVocalTrack(doc, TRACK_ID)!.notes.find((n) => n.id === 'b')!.syllable!.phonemes;

    const deleted = deleteNotes(doc, new Set(['b']), TRACK_ID, { resolve: resolver });
    expect(findVocalTrack(deleted, TRACK_ID)!.notes.some((n) => n.id === 'b')).toBe(false);
    expect(noteIntervals(deleted, 'b')).toBeUndefined();
    expectIntervalsNear(noteIntervals(deleted, 'a'), beforeA);
    expectIntervalsNear(noteIntervals(deleted, 'c'), beforeC);

    const allTokens = readLanes(deleted).flatMap((l) => l.blocks.map((b) => b.token));
    expect(allTokens.filter((t) => bPhonemes.includes(t))).toHaveLength(0);
    assertCleanSequences(deleted);
  });

  it('删除段首音符后 key 迁移到新段首且无孤儿 key，存活音节位置不变', () => {
    let doc = addNotes(
      studioDoc(),
      [mk('a', 0, 480, 'la'), mk('b', 480, 480, 'ma'), mk('c', 960, 480, 'do')],
      TRACK_ID,
      { resolve: resolver },
    );
    doc = setPhonemeSequencePositions(doc, 'a', [0, 0.11, 0.27, 0.45, 0.62, 0.8, 1.02], TRACK_ID);
    const beforeB = noteIntervals(doc, 'b')!;
    const beforeC = noteIntervals(doc, 'c')!;

    const deleted = deleteNotes(doc, new Set(['a']), TRACK_ID, { resolve: resolver });
    expect(findVocalTrack(deleted, TRACK_ID)!.phonemeSequences).not.toHaveProperty('a');
    expectIntervalsNear(noteIntervals(deleted, 'b'), beforeB);
    expectIntervalsNear(noteIntervals(deleted, 'c'), beforeC);
    assertCleanSequences(deleted);
  });
});

describe('规则 4：覆写歌词重新初始化该音节，其它音节不受影响', () => {
  it('改词后目标音节严格重置为音符区间均分（同音素数也不继承旧偏移），被 SP 隔开的其它音节完全不动', () => {
    // a(0..0.5s) + 0.05s 间隙(不触发 0.2s 断段) + b(0.55..1.05s)
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la'), mk('b', 528, 480, 'ma')], TRACK_ID, { resolve: resolver });
    // 5 个 body token（a 2 + SP 1 + b 2）→ 6 个边界位置
    doc = setPhonemeSequencePositions(doc, 'a', [0, 0.05, 0.44, 0.55, 0.72, 1.0], TRACK_ID);
    const beforeB = noteIntervals(doc, 'b')!;

    // la(2 音素) -> do(同为 2 音素)：旧实现会保留 [0,0.05,0.44] 的内部偏移
    const next = setLyric(doc, 'a', 'do', TRACK_ID, { resolve: resolver });
    expectIntervalsNear(noteIntervals(next, 'a'), [[0, 0.25], [0.25, 0.5]]);
    expectIntervalsNear(noteIntervals(next, 'b'), beforeB);
    expect(findVocalTrack(next, TRACK_ID)!.notes.find((n) => n.id === 'a')!.syllable?.phonemes).toEqual(['do_0', 'do_1']);

    // 再改成 3 音素音节：token 与区间同步更新，b 仍纹丝不动
    const three = setLyric(next, 'a', '多', TRACK_ID, { resolve: resolver });
    const noteA = findVocalTrack(three, TRACK_ID)!.notes.find((n) => n.id === 'a')!;
    expect(noteA.syllable?.phonemes).toEqual(['t', 'uo', 'n']);
    expectIntervalsNear(noteIntervals(three, 'a'), [
      [0, 0.5 / 3],
      [0.5 / 3, 1 / 3],
      [1 / 3, 0.5],
    ]);
    expectIntervalsNear(noteIntervals(three, 'b'), beforeB);
    assertCleanSequences(three);
  });

  it('fillLyrics 重置目标音符音节到音符区间均分（仅对齐相邻共享边界，不改邻居内部边界），setPinyin 不动音节', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la'), mk('b', 480, 480, 'ma'), mk('c', 960, 480, 'do')], TRACK_ID, { resolve: resolver });
    doc = setPhonemeSequencePositions(doc, 'a', [0, 0.08, 0.45, 0.52, 0.98, 1.1, 1.45], TRACK_ID);

    const filled = fillLyrics(doc, new Set(['b']), ['xi'], TRACK_ID, { resolve: resolver });
    expectIntervalsNear(noteIntervals(filled, 'b'), [[0.5, 0.75], [0.75, 1.0]]);
    // a 内部边界 0.08 不变（末界为共享槽位对齐到 0.5）；c 内部边界 1.1 与末界 1.45 不变（首界为共享槽位对齐到 1.0）
    expectIntervalsNear(noteIntervals(filled, 'a'), [[0, 0.08], [0.08, 0.5]]);
    expectIntervalsNear(noteIntervals(filled, 'c'), [[1.0, 1.1], [1.1, 1.45]]);
    expect(findVocalTrack(filled, TRACK_ID)!.notes.find((n) => n.id === 'a')!.syllable?.phonemes).toEqual(['la_0', 'la_1']);
    expect(findVocalTrack(filled, TRACK_ID)!.notes.find((n) => n.id === 'b')!.syllable?.phonemes).toEqual(['xi_0', 'xi_1']);

    const pinyin = setPinyin(filled, 'b', 'xiii', TRACK_ID);
    expectIntervalsNear(noteIntervals(pinyin, 'b'), [[0.5, 0.75], [0.75, 1.0]]);
    expect(findVocalTrack(pinyin, TRACK_ID)!.notes.find((n) => n.id === 'b')!.syllable?.phonemes).toEqual(['xi_0', 'xi_1']);
    assertCleanSequences(pinyin);
  });
});

describe('规则 5：覆写音素只改音素本身，无任何其它影响', () => {
  it('写入序列位置后改 token（含改成双韵母导致跨词的组合），位置/时长/歌词/序列记录全不变', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la'), mk('b', 480, 480, 'ma')], TRACK_ID, { resolve: resolver });
    // 赋予某音节 2 个音素，准备把第 0 个改成韵母形成双韵母结构
    doc = rewriteGroupPhonemeToken(doc, { carrierId: 'a', tokenIndex: 0, token: 'k' }, TRACK_ID);
    const lane0 = readLanes(doc)[0]!;
    doc = setPhonemeSequencePositions(doc, lane0.key, [0, 0.13, 0.29, 0.51, 0.77], TRACK_ID, [
      { carrierId: 'a', durations: [0.13, 0.16] },
      { carrierId: 'b', durations: [0.22, 0.26] },
    ]);
    const before = readLanes(doc)[0]!;
    const beforePositions = before.blocks.map((b) => [b.startSec, b.durSec] as [number, number]);
    const beforeDoc = doc;
    const noteBBefore = findVocalTrack(doc, TRACK_ID)!.notes.find((n) => n.id === 'b')!;
    const noteABefore = findVocalTrack(doc, TRACK_ID)!.notes.find((n) => n.id === 'a')!;

    // 模拟 hook 逻辑：已有合法序列时不写 phonemeSequences，只换 token
    const next = rewriteGroupPhonemeToken(beforeDoc, { carrierId: 'a', tokenIndex: 0, token: 'zh/ang' }, TRACK_ID);
    const noteAAfter = findVocalTrack(next, TRACK_ID)!.notes.find((n) => n.id === 'a')!;
    expect(noteAAfter.lyric).toBe(noteABefore.lyric);
    expect(noteAAfter.pinyin).toBe(noteABefore.pinyin);
    expect(noteAAfter.groupId).toBe(noteABefore.groupId);
    expect(noteAAfter.syllable?.phonemes).toEqual(['zh/ang', 'la_1']);
    expect(noteAAfter.syllable?.automation?.durations).toEqual(noteABefore.syllable?.automation?.durations);
    expect(findVocalTrack(next, TRACK_ID)!.phonemeSequences).toBe(findVocalTrack(beforeDoc, TRACK_ID)!.phonemeSequences);
    expect(findVocalTrack(next, TRACK_ID)!.notes.find((n) => n.id === 'b')).toBe(noteBBefore);

    const after = readLanes(next)[0]!;
    expect(after.blocks).toHaveLength(before.blocks.length);
    after.blocks.forEach((b, i) => {
      expect(b.startSec).toBeCloseTo(beforePositions[i]![0], 9);
      expect(b.durSec).toBeCloseTo(beforePositions[i]![1], 9);
    });

    // 即使 tokens 形成单音节跨词（两个韵母），显式序列块仍优先保持原位置不抛错
    const twoVowels = rewriteGroupPhonemeToken(next, { carrierId: 'a', tokenIndex: 1, token: 'a' }, TRACK_ID);
    const laneTwoVowels = readLanes(twoVowels)[0]!;
    laneTwoVowels.blocks.forEach((b, i) => {
      expect(b.startSec).toBeCloseTo(beforePositions[i]![0], 9);
      expect(b.durSec).toBeCloseTo(beforePositions[i]![1], 9);
    });
  });
});

describe('拖音分组信息（保持音符独立）', () => {
  it('mergeSelection 提供共同分组但不合并音节，删其中一个不影响另一个的音节与位置', () => {
    let doc = addNotes(studioDoc(), [mk('a', 0, 480, 'la'), mk('b', 480, 480, 'ma')], TRACK_ID, { resolve: resolver });
    const merged = mergeSelection(doc, new Set(['a', 'b']), TRACK_ID);
    expect(slurGroupsOf(findVocalTrack(merged, TRACK_ID)!.notes)).toEqual([{ groupId: 'a', noteIds: ['a', 'b'] }]);
    expect(findVocalTrack(merged, TRACK_ID)!.notes.map((n) => n.lyric)).toEqual(['la', 'ma']);

    const beforeB = noteIntervals(merged, 'b')!;
    const afterDelete = deleteNotes(merged, new Set(['a']), TRACK_ID, { resolve: resolver });
    expect(noteIntervals(afterDelete, 'a')).toBeUndefined();
    expectIntervalsNear(noteIntervals(afterDelete, 'b'), beforeB);

    const split = splitSelection(merged, new Set(['a', 'b']), TRACK_ID);
    expect(slurGroupsOf(findVocalTrack(split, TRACK_ID)!.notes)).toHaveLength(2);
  });
});

describe('宿主歌词输入钩子（lyricInput）契约', () => {
  it('钩子收到原始输入与目标音符上下文并返回音节数组；未返回时按默认规则回退', () => {
    const calls: Array<{ text: string; noteIds: readonly string[]; trackId: string }> = [];
    const hanziToSyllable: LyricInputHook = (input) => {
      calls.push(input);
      if (input.text === '你好') return ['ni', 'hao'];
      return undefined;
    };
    expect(resolveLyricInput(hanziToSyllable, '  啊  ', ['n1'], TRACK_ID)).toEqual(['啊']);
    expect(calls[0]).toEqual({ text: '  啊  ', noteIds: ['n1'], trackId: TRACK_ID });
    expect(resolveLyricInput(hanziToSyllable, '你好', ['n1', 'n2'], TRACK_ID)).toEqual(['ni', 'hao']);
    expect(resolveLyricInput(undefined, ' la   la2 ', ['n1', 'n2'], TRACK_ID)).toEqual(['la', 'la2']);

    // 经钩子返回的音节可直接进入核心 setLyric 建立音节-音素映射
    const [syllable] = resolveLyricInput(hanziToSyllable, '你好', ['a', 'b'], TRACK_ID);
    expect(syllable).toBe('ni');
    const bound = setLyric(studioDoc(mk('a', 0, 480, '旧')), 'a', syllable!, TRACK_ID, {
      resolve: (s) => ({ pinyin: s, tokens: s === 'ni' ? ['n', 'i'] : ['SP'], unknown: s !== 'ni' }),
    });
    expect(findVocalTrack(bound, TRACK_ID)!.notes[0]!.lyric).toBe('ni');
    expect(findVocalTrack(bound, TRACK_ID)!.notes[0]!.syllable?.phonemes).toEqual(['n', 'i']);
    expect(createSyllableForLyric('ni', 'zh', resolver).phonemes).toEqual(['ni_0', 'ni_1']);
  });

  it('patchNotes 直接改 lyric 或长度也不破坏序列完整性', () => {
    const base = addNotes(studioDoc(), [mk('a', 0, 480, 'la'), mk('b', 480, 480, 'ma')], TRACK_ID, { resolve: resolver });
    const patched = patchNotes(base, new Set(['a']), { length: 240 }, TRACK_ID, { resolve: resolver });
    expectIntervalsNear(noteIntervals(patched, 'b'), noteIntervals(base, 'b')!);
    assertCleanSequences(patched);
  });
});
