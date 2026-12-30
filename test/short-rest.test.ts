import { describe, expect, it } from 'vitest';
import {
  SHORT_REST_MERGE_SECONDS,
  buildPhrasePhonemeLayout,
  emptyCurveSlice,
  groupViews,
  isShortInteriorRest,
  mergeShortRestUnits,
  phrasePhonemeLane,
  type SegmentPayload,
  type TimelineNote,
} from '../src/index';

function note(
  id: string,
  startSec: number,
  durSec: number,
  rest: boolean,
  lyric = '',
  groupId = id,
): TimelineNote {
  const startTick = Math.round(startSec * 1000);
  return {
    id,
    synthetic: false,
    rest,
    startTick,
    endTick: Math.round((startSec + durSec) * 1000),
    startSec,
    durSec,
    midi: rest ? 60 : 62,
    lyric,
    pinyin: '',
    groupId,
  };
}

/** 11 个连续音符：覆盖边沿休止、内部短休止、0.2s 临界休止、AP 休止。 */
function fixture() {
  const specs: Array<[string, number, number, boolean, string, string[]]> = [
    ['r0', 0, 0.15, true, '', ['SP']],
    ['n1', 0.15, 0.5, false, '行', ['zh/h', 'zh/ang']],
    ['s1', 0.65, 0.1, true, '', ['SP']],
    ['n2', 0.75, 0.4, false, '明', ['zh/m', 'zh/a']],
    ['s2', 1.15, 0.2, true, '', ['SP']],
    ['n3', 1.35, 0.3, false, '乐', ['zh/l', 'zh/e']],
    ['ap', 1.65, 0.05, true, 'AP', ['AP']],
    ['n4', 1.7, 0.25, false, '新', ['zh/x', 'zh/in']],
    ['s3', 1.95, 0.1, true, '', ['SP']],
    ['n5', 2.05, 0.2, false, '声', ['zh/d', 'zh/ou']],
    ['rEnd', 2.25, 0.15, true, '', ['SP']],
  ];
  const effSlices = [
    [0.15], [0.2, 0.3], [0.1], [0.15, 0.25], [0.2], [0.12, 0.18], [0.05], [0.1, 0.15], [0.1], [0.08, 0.12], [0.15],
  ];
  const notes = specs.map(([id, start, dur, rest, lyric]) => note(id, start, dur, rest, lyric));
  const payload: SegmentPayload = {
    syllables: specs.map(([, , , , lyric, phonemes]) => ({
      lyric,
      pinyin: '',
      phonemes: [...phonemes],
      language: 'zh',
      unknown: false,
    })),
    members: notes.map((n) => [n.id]),
    unknown: [],
    effective: effSlices.flat(),
    baseEffective: effSlices.flat(),
    userOffsets: specs.map((_, i): Record<string, number> => (i === 1 || i === 7 ? { '0': 0.02 } : {})),
    headPadSeconds: 0.1,
    tailPadSeconds: 0.1,
    curves: emptyCurveSlice(),
  };
  return { notes, payload };
}

describe('short interior rest merge', () => {
  it('isShortInteriorRest matches the 0.2s threshold and neighbor requirements', () => {
    expect(SHORT_REST_MERGE_SECONDS).toBe(0.2);
    expect(isShortInteriorRest(0.199, true, true)).toBe(true);
    expect(isShortInteriorRest(0.2, true, true)).toBe(false);
    expect(isShortInteriorRest(0.1, false, true)).toBe(false);
    expect(isShortInteriorRest(0.1, true, false)).toBe(false);
    expect(isShortInteriorRest(-0.1, true, true)).toBe(false);
  });

  it('mergeShortRestUnits drops short pure-SP interior units and folds their budget into the previous unit', () => {
    const { notes, payload } = fixture();
    const beforeNotes = structuredClone(notes);
    const beforePayload = structuredClone(payload);
    const { notes: mergedNotes, payload: merged } = mergeShortRestUnits(notes, payload);

    expect(mergedNotes.map((n) => n.id)).toEqual(['r0', 'n1', 'n2', 's2', 'n3', 'ap', 'n4', 'n5', 'rEnd']);
    const mergedN1 = mergedNotes.find((n) => n.id === 'n1')!;
    const mergedN4 = mergedNotes.find((n) => n.id === 'n4')!;
    expect(mergedN1.durSec).toBeCloseTo(0.6, 9);
    expect(mergedN1.endTick).toBe(750);
    expect(mergedN4.durSec).toBeCloseTo(0.35, 9);
    expect(mergedN4.endTick).toBe(2050);
    for (let i = 1; i < mergedNotes.length; i += 1) {
      expect(mergedNotes[i]!.startSec).toBeCloseTo(mergedNotes[i - 1]!.startSec + mergedNotes[i - 1]!.durSec, 9);
    }

    expect(merged.members.map((ids) => ids[0])).toEqual(['r0', 'n1', 'n2', 's2', 'n3', 'ap', 'n4', 'n5', 'rEnd']);
    expect(merged.syllables.map((s) => s.phonemes)).toEqual([
      ['SP'], ['zh/h', 'zh/ang'], ['zh/m', 'zh/a'], ['SP'], ['zh/l', 'zh/e'], ['AP'], ['zh/x', 'zh/in'], ['zh/d', 'zh/ou'], ['SP'],
    ]);
    expect(merged.effective).toEqual([
      0.15, 0.2, 0.4, 0.15, 0.25, 0.2, 0.12, 0.18, 0.05, 0.1, 0.25, 0.08, 0.12, 0.15,
    ]);
    expect(merged.effective!.reduce((a, b) => a + b, 0)).toBeCloseTo(2.4, 9);
    expect(merged.baseEffective).toEqual(merged.effective);
    expect(merged.userOffsets).toEqual([{}, { '0': 0.02 }, {}, {}, {}, {}, { '0': 0.02 }, {}, {}]);

    // 不改写入参
    expect(notes).toEqual(beforeNotes);
    expect(payload).toEqual(beforePayload);
  });

  it('mergeShortRestUnits returns unchanged references when nothing matches', () => {
    const { notes, payload } = fixture();
    const pairNotes = [notes[1]!, notes[3]!];
    const pairPayload = {
      ...payload,
      syllables: [payload.syllables[1]!, payload.syllables[3]!],
      members: [['n1'], ['n2']],
      effective: [0.2, 0.3, 0.15, 0.25],
    };
    const merged = mergeShortRestUnits(pairNotes, pairPayload);
    expect(merged.notes).not.toBe(pairNotes);
    expect(merged.notes).toEqual(pairNotes);
    expect(merged.payload).toBe(pairPayload);
  });

  it('buildPhrasePhonemeLayout mergeShortRests: true removes interior SP and conserves duration', () => {
    const { notes, payload } = fixture();
    // 取 n1..n5（首尾均为实音），头/尾边距各 0.1s 正常补齐
    const bodyNotes = notes.slice(1, 10);
    const bodyEffective = [0.2, 0.3, 0.1, 0.15, 0.25, 0.2, 0.12, 0.18, 0.05, 0.1, 0.15, 0.1, 0.08, 0.12];
    const bodyPayload: SegmentPayload = {
      ...payload,
      syllables: payload.syllables.slice(1, 10),
      members: payload.members.slice(1, 10),
      effective: bodyEffective,
      baseEffective: [...bodyEffective],
      userOffsets: [{ '0': 0.02 }, {}, {}, {}, {}, { '0': 0.01 }, {}, {}],
    };

    const unmerged = buildPhrasePhonemeLayout(bodyNotes, bodyPayload);
    const merged = buildPhrasePhonemeLayout(bodyNotes, bodyPayload, { mergeShortRests: true });

    expect(unmerged.phonemes.filter((p) => p.token === 'SP')).toHaveLength(5); // head + s1 + s2 + s3 + tail
    expect(merged.phonemes.filter((p) => p.token === 'SP')).toHaveLength(3); // head + s2 + tail
    expect(merged.phonemes.filter((p) => p.token === 'AP')).toHaveLength(1);
    expect(merged.phonemes.map((p) => p.token).filter((t) => t !== 'SP' && t !== 'AP')).toEqual([
      'zh/h', 'zh/ang', 'zh/m', 'zh/a', 'zh/l', 'zh/e', 'zh/x', 'zh/in', 'zh/d', 'zh/ou',
    ]);
    expect(merged.notes).toHaveLength(9); // head pad + 7 个合并后 body 音符 + tail pad
    expect(merged.groups.reduce((sum, g) => sum + g.notes, 0)).toBe(merged.notes.length);
    expect(merged.groups.reduce((sum, g) => sum + g.phonemes, 0)).toBe(merged.phonemes.length);
    expect(merged.groups.every((g) => g.notes >= 1 && g.phonemes >= 1)).toBe(true);
    const totalDur = merged.notes.reduce((sum, n) => sum + n.duration, 0);
    expect(totalDur).toBeCloseTo(2.3, 9); // body 2.1s + 头 0.1 + 尾 0.1
    expect(merged.phonemeDurations.reduce((sum, v) => sum + v, 0)).toBeCloseTo(totalDur, 9);
    expect(merged.phonemeDurations.every((d) => d >= 0)).toBe(true);
  });

  it('phrasePhonemeLane ignores mergeShortRests so UI blocks stay aligned with payload.syllables', () => {
    const { notes, payload } = fixture();
    const segment = {
      index: 0, startTick: 0, endTick: 2400, startSec: 0, endSec: 2.4,
      headPadSeconds: 0.1, tailPadSeconds: 0.1, notes,
    };
    const groups = groupViews(segment, payload.syllables, payload.members);
    const plan = {
      units: [],
      effective: payload.effective,
      baseEffective: payload.baseEffective ?? payload.effective,
      boundaries: [],
    };
    const lane = phrasePhonemeLane(groups, notes, payload, plan, { mergeShortRests: true });
    expect(lane.blocks.map((b) => b.token)).toEqual(payload.syllables.flatMap((s) => s.phonemes));
  });
});
