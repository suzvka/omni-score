/**
 * 音素序列边界位置（VocalTrack.phonemeSequences / payload.sequencePositions）作为最高权限真相源的黑箱契约：
 * - 文档写入、unitSync 同步与 .osr 序列化往返保留、非法输入拒绝；
 * - 显式 sequencePositions 下 lane 块位置/时长严格由相邻位置差决定，不受 automation/userOffsets/音符总秒约束；
 * - layout.phonemeDurations 裁边后与 blocks 同源、时长和守恒且逐项 > 0；
 * - 未显式段 lane 边界全部解锁且范围自洽，支持外部 headMinPositionSec / tailMaxPositionSec；
 * - 单点修改只影响相邻两个块。
 */
import { describe, expect, it } from 'vitest';
import {
  buildPhrasePhonemeLayout,
  buildSegmentPayloadDetailed,
  deserializeOsr,
  emptyDoc,
  emptyVocalTrack,
  groupViews,
  mergeShortRestUnits,
  phonemeUnitSignature,
  phrasePhonemeLane,
  resolveTimeline,
  segmentPhonemeSequenceKey,
  serializeOsr,
  setPhonemeSequencePositions,
  splitSegments,
  trimEdgePhonemes,
  validSequencePositions,
  type PhrasePhonemeLane,
  type Segment,
  type StudioDoc,
  type StudioNote,
  type SyllableSpec,
} from '../src/index';

const TICKS_PER_SEC = 960; // tempo 120 / ticksPerBeat 480
const FULL = { from: 0, to: Number.MAX_SAFE_INTEGER };

interface NoteSeed {
  id: string;
  startSec: number;
  durSec: number;
  rest?: boolean;
  syllable?: SyllableSpec;
}

function makeStudioNote(seed: NoteSeed): StudioNote {
  return {
    id: seed.id,
    start: Math.round(seed.startSec * TICKS_PER_SEC),
    length: Math.round(seed.durSec * TICKS_PER_SEC),
    midi: seed.rest ? 60 : 62,
    lyric: seed.rest ? '' : '字',
    pinyin: '',
    groupId: `g-${seed.id}`,
    ...(!seed.rest ? { syllable: seed.syllable ?? { phonemes: ['zh/a'], language: 'zh' } } : {}),
  };
}

function baseSeeds(): NoteSeed[] {
  return [
    { id: 'n1', startSec: 10, durSec: 0.5, syllable: { phonemes: ['zh/h', 'zh/ang'], language: 'zh' } },
    { id: 'n2', startSec: 10.5, durSec: 0.45, syllable: { phonemes: ['zh/l', 'zh/a'], language: 'zh' } },
    { id: 'r1', startSec: 10.95, durSec: 0.35, rest: true },
    { id: 'n3', startSec: 11.3, durSec: 0.55, syllable: { phonemes: ['zh/x', 'zh/ao'], language: 'zh' } },
  ];
}

function makeDoc(extraNotes: StudioNote[] = [], secondTrack = true): StudioDoc {
  const notes = baseSeeds().map(makeStudioNote).concat(extraNotes);
  const v2Notes: StudioNote[] = [{
    id: 'other-1',
    start: 0,
    length: 960,
    midi: 60,
    lyric: '他',
    pinyin: '',
    groupId: 'g-other-1',
    syllable: { phonemes: ['zh/t', 'zh/a'], language: 'zh' },
  }];
  return {
    ...emptyDoc('seq-truth'),
    tempo: 120,
    ticksPerBeat: 480,
    tracks: [
      emptyVocalTrack('v1-name', { id: 'v1', notes, language: 'zh' }),
      ...(secondTrack ? [emptyVocalTrack('v2-name', { id: 'v2', notes: v2Notes, language: 'zh' })] : []),
    ],
  };
}

function getVocal(doc: StudioDoc, id: string) {
  const track = doc.tracks.find((item) => item.id === id);
  if (!track || track.kind !== 'vocal') throw new Error(`missing vocal track ${id}`);
  return track;
}

function readSegment(doc: StudioDoc, trackId = 'v1'): Segment {
  const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to, trackId), 10);
  if (!segment) throw new Error('expected one segment');
  return segment;
}

function readLane(
  segment: Segment,
  positions?: readonly number[],
  extraOptions: { headMinPositionSec?: number; tailMaxPositionSec?: number; headPadSeconds?: number } = {},
) {
  const { headPadSeconds, ...laneOnly } = extraOptions;
  const detailed = buildSegmentPayloadDetailed(segment, undefined, {
    language: 'zh',
    ...(positions ? { sequencePositions: positions } : {}),
    ...(headPadSeconds !== undefined ? { headPadSeconds } : {}),
  });
  const groups = groupViews(segment, detailed.payload.syllables, detailed.payload.members);
  const lane = phrasePhonemeLane(groups, segment.notes, detailed.payload, detailed.plan, {
    language: 'zh',
    ...(headPadSeconds !== undefined ? { headPadSeconds } : {}),
    ...laneOnly,
  });
  return { ...detailed, groups, lane };
}

function sum(values: readonly number[]): number {
  return values.reduce((acc, value) => acc + value, 0);
}

describe('setPhonemeSequencePositions + osr roundtrip', () => {
  it('writes track positions, syncs carrier automation/clears user, preserves other tracks and survives serialize/deserialize', () => {
    const signatureN1 = phonemeUnitSignature(['zh/h', 'zh/ang'], 'zh');
    const signatureN2 = phonemeUnitSignature(['zh/l', 'zh/a'], 'zh');
    const doc = makeDoc();
    // 给 n1/n2 预置旧 user 偏移与非平凡 automation
    const docWithLayers: StudioDoc = {
      ...doc,
      tracks: doc.tracks.map((track) => track.kind !== 'vocal' || track.id !== 'v1' ? track : {
        ...track,
        notes: track.notes.map((note) => {
          if (note.id === 'n1') {
            return {
              ...note,
              syllable: {
                ...note.syllable!,
                automation: { durations: [0.4, 0.1], signature: signatureN1 },
                user: { offsets: { '0': 0.2, next: -0.1 }, signature: signatureN1 },
              },
            };
          }
          if (note.id === 'n2') {
            return {
              ...note,
              syllable: {
                ...note.syllable!,
                user: { offsets: { '0': -0.15 }, signature: signatureN2 },
              },
            };
          }
          return note;
        }),
      }),
    };
    const segment = readSegment(docWithLayers);
    const key = segmentPhonemeSequenceKey(segment);
    expect(key).toBe(segment.notes[0]!.id);

    // N = 7 个未垫音素（2+2+1+2），positions 长度 8
    const positions = [-0.4, 0.05, 0.33, 0.71, 1.05, 1.42, 1.9, 2.4];
    const n1Slice = [positions[1]! - positions[0]!, positions[2]! - positions[1]!];
    const n2Slice = [positions[3]! - positions[2]!, positions[4]! - positions[3]!];
    const v2Before = getVocal(docWithLayers, 'v2');
    const n3Before = getVocal(docWithLayers, 'v1').notes.find((n) => n.id === 'n3')!;

    const next = setPhonemeSequencePositions(docWithLayers, key!, positions, 'v1', [
      { carrierId: 'n1', durations: n1Slice },
      { carrierId: 'n2', durations: n2Slice },
      // 非法 durations / 无 syllable 或长度不匹配项应跳过而非抛错
      { carrierId: 'n3', durations: [0.1, -0.2] },
      { carrierId: 'missing-note', durations: [0.2] },
    ]);

    expect(next).not.toBe(docWithLayers);
    expect(getVocal(next, 'v2')).toBe(v2Before);
    const v1Next = getVocal(next, 'v1');
    expect(v1Next.phonemeSequences?.[key!]).toEqual(positions);
    expect(v1Next.phonemeSequences?.[key!]).not.toBe(positions);

    const noteN1 = v1Next.notes.find((n) => n.id === 'n1')!;
    expect(noteN1.syllable?.automation?.durations).toEqual(n1Slice);
    expect(noteN1.syllable?.automation?.signature).toBe(phonemeUnitSignature(noteN1.syllable!.phonemes, noteN1.syllable!.language));
    expect(noteN1.syllable?.user).toBeUndefined();

    const noteN2 = v1Next.notes.find((n) => n.id === 'n2')!;
    expect(noteN2.syllable?.automation?.durations).toEqual(n2Slice);
    expect(noteN2.syllable?.user).toBeUndefined();

    const noteN3 = v1Next.notes.find((n) => n.id === 'n3')!;
    expect(noteN3.syllable?.automation).toBeUndefined();
    expect(noteN3).toBe(n3Before);

    const text = serializeOsr(next);
    const restored = deserializeOsr(text);
    expect(getVocal(restored, 'v1').phonemeSequences).toEqual(v1Next.phonemeSequences);

    // 删除与 null 清理
    const deleted = setPhonemeSequencePositions(next, key!, null, 'v1');
    expect(getVocal(deleted, 'v1').phonemeSequences?.[key!]).toBeUndefined();

    // 找不到轨道返回原 doc
    expect(setPhonemeSequencePositions(docWithLayers, key!, positions, 'no-such-track')).toBe(docWithLayers);

    // 非法 positions 抛错
    const invalid: Array<readonly number[]> = [
      [0],
      [],
      [0, 0.00005],
      [0.5, 0.2],
      [0, Number.NaN, 1],
      [0, Number.POSITIVE_INFINITY],
    ];
    for (const bad of invalid) {
      expect(() => setPhonemeSequencePositions(docWithLayers, key!, bad, 'v1')).toThrow();
    }
    expect(() => setPhonemeSequencePositions(docWithLayers, '', positions, 'v1')).toThrow();

    // osr 层校验：相邻差过小/非有限数抛错
    const badOsrDoc: StudioDoc = {
      ...next,
      tracks: next.tracks.map((t) => t.id === 'v1' && t.kind === 'vocal'
        ? { ...t, phonemeSequences: { [key!]: [0, 0.00001, 1] } }
        : t),
    };
    expect(() => serializeOsr(badOsrDoc)).toThrow();
    expect(() => deserializeOsr(JSON.stringify({
      ...JSON.parse(text),
      tracks: [{ ...JSON.parse(text).tracks[0], phonemeSequences: { [key!]: [0, 'x'] } }, ...JSON.parse(text).tracks.slice(1)],
    }))).toThrow();
  });

  it('validSequencePositions and mergeShortRestUnits guard sequence block alignment', () => {
    expect(validSequencePositions([0, 0.2, 0.5], 2)).toBe(true);
    expect(validSequencePositions([0, 0.2], 2)).toBe(false);
    expect(validSequencePositions([0, 0.00009, 1], 2)).toBe(false);
    expect(validSequencePositions([0, 1], 0)).toBe(false);

    // 带短内部休止（<0.2s）的段：有 sequencePositions 时禁止合并休止单元
    const seeds = [
      { id: 'a', startSec: 0, durSec: 0.4, syllable: { phonemes: ['zh/a'], language: 'zh' } },
      { id: 's', startSec: 0.4, durSec: 0.08, rest: true },
      { id: 'b', startSec: 0.48, durSec: 0.4, syllable: { phonemes: ['zh/e'], language: 'zh' } },
    ];
    const doc: StudioDoc = {
      ...emptyDoc('merge-guard'),
      tracks: [emptyVocalTrack('v', { id: 'v', notes: seeds.map(makeStudioNote) })],
    };
    const segment = readSegment(doc, 'v');
    const positions = [0, 0.2, 0.4, 0.7];
    const detailed = buildSegmentPayloadDetailed(segment, undefined, { sequencePositions: positions });
    const merged = mergeShortRestUnits(segment.notes, detailed.payload);
    expect(merged.payload).toBe(detailed.payload);
    expect(merged.notes.length).toBe(segment.notes.length);
    expect(merged.payload.syllables.length).toBe(detailed.payload.syllables.length);
  });
});

describe('explicit sequencePositions layout & lane', () => {
  it('lays blocks strictly at positions across wide gaps, overriding automation/userOffsets and matching render durations', () => {
    const segment0 = readSegment(makeDoc());
    const baseDetailed = buildSegmentPayloadDetailed(segment0, undefined, { language: 'zh' });
    const n = baseDetailed.payload.effective.length;
    expect(n).toBe(7);

    // 序列跨度远超音符总秒：左伸 -1.1s 入段前空隙，右伸到段音符总长 + 3s
    const spanEnd = sum(segment0.notes.map((note) => note.durSec)) + 3;
    const positions: number[] = [-1.1];
    for (let i = 1; i <= n; i += 1) {
      positions.push(-1.1 + (spanEnd + 1.1) * (i / n) + (i % 2 === 0 ? 0.07 : -0.04));
    }
    positions[n] = spanEnd;
    expect(validSequencePositions(positions, n)).toBe(true);

    // 构造带复杂 automation.durations 与 user.offsets 的段音符
    const seg: Segment = {
      ...segment0,
      notes: segment0.notes.map((note) => {
        if (note.rest || !note.syllable) return note;
        const count = note.syllable.phonemes.length;
        const signature = phonemeUnitSignature(note.syllable.phonemes, note.syllable.language);
        return {
          ...note,
          syllable: {
            ...note.syllable,
            automation: { durations: Array.from({ length: count }, (_, k) => 0.07 + 0.19 * ((k + 1) % 3)), signature },
            user: { offsets: { '0': 0.23, next: -0.11 }, signature },
          },
        };
      }),
    };
    const baseline = readLane(seg);
    const { payload, lane } = readLane(seg, positions);

    expect(payload.sequencePositions).toEqual(positions);
    expect(payload.effective).toHaveLength(n);
    payload.effective.forEach((value, i) => expect(value).toBeCloseTo(positions[i + 1]! - positions[i]!, 12));
    expect(payload.userOffsets?.every((offsets) => Object.keys(offsets).length === 0)).toBe(true);

    expect(lane.blocks).toHaveLength(n);
    lane.blocks.forEach((block, i) => {
      expect(Math.abs(block.startSec - positions[i]!)).toBeLessThan(1e-8);
      expect(Math.abs(block.durSec - (positions[i + 1]! - positions[i]!))).toBeLessThan(1e-8);
    });

    // 与未显式旧布局时长不同（确认测试非空泛），且即使手工塞入 userOffsets 也完全不影响 blocks
    const baselineDurs = baseline.lane.blocks.map((b) => b.durSec);
    const explicitDurs = lane.blocks.map((b) => b.durSec);
    expect(explicitDurs.some((value, i) => Math.abs(value - baselineDurs[i]!) > 0.05)).toBe(true);

    const staleOffsetsPayload = {
      ...payload,
      userOffsets: payload.syllables.map(() => ({ '0': 0.45, next: -0.3, head: 0.2 })),
      effective: payload.syllables.map(() => 0.01).flat().concat(payload.effective.slice(2)),
    };
    const laneWithStale = phrasePhonemeLane(baseline.groups, seg.notes, staleOffsetsPayload, baseline.plan, { language: 'zh' });
    laneWithStale.blocks.forEach((block, i) => {
      expect(Math.abs(block.startSec - positions[i]!)).toBeLessThan(1e-8);
      expect(Math.abs(block.durSec - (positions[i + 1]! - positions[i]!))).toBeLessThan(1e-8);
    });

    // layout.phonemeDurations 与 blocks 同源、时长和守恒、逐项 > 0
    const layout = buildPhrasePhonemeLayout(seg.notes, payload, { language: 'zh' });
    const headCount = layout.headPadSeconds > 0 ? 1 : 0;
    const tailCount = layout.tailPadSeconds > 0 ? 1 : 0;
    const trimmed = trimEdgePhonemes(layout.phonemeDurations, headCount, tailCount)!;
    expect(trimmed).toHaveLength(lane.blocks.length);
    trimmed.forEach((value, i) => {
      expect(value).toBeGreaterThan(0);
      expect(Math.abs(value - lane.blocks[i]!.durSec)).toBeLessThan(1e-8);
    });
    expect(layout.phonemeDurations.every((value) => value > 0)).toBe(true);
    expect(Math.abs(sum(layout.phonemeDurations) - sum(layout.notes.map((note) => note.duration)))).toBeLessThan(1e-8);

    // layout 自身边界视图自洽
    expect(layout.headBoundary.positionSec).toBeCloseTo(positions[0]!, 10);
    expect(layout.tailBoundary.positionSec).toBeCloseTo(positions[n]!, 10);
    layout.boundaries.forEach((b, i) => {
      expect(b.positionSec).toBeCloseTo(positions[i + 1]!, 10);
      expect(b.minPositionSec).toBeLessThanOrEqual(b.positionSec);
      expect(b.positionSec).toBeLessThanOrEqual(b.maxPositionSec);
      expect(b.locked).toBe(false);
    });

    // mergeShortRests: true 也不得破坏显式序列（本段无 <0.2s 休止时同样成立）
    const mergedLayout = buildPhrasePhonemeLayout(seg.notes, payload, { language: 'zh', mergeShortRests: true });
    expect(mergedLayout.phonemeDurations).toEqual(layout.phonemeDurations);
  });

  it('also supports headCount === 0 (no head pad SP)', () => {
    const segment = readSegment(makeDoc());
    const count = 7;
    const pos = [-0.5, 0.15, 0.8, 1.4, 1.95, 2.5, 3.1, 3.9];
    const { payload, lane } = readLane(segment, pos, { headPadSeconds: 0 });
    expect(lane.blocks).toHaveLength(count);
    lane.blocks.forEach((block, i) => {
      expect(Math.abs(block.startSec - pos[i]!)).toBeLessThan(1e-8);
      expect(Math.abs(block.durSec - (pos[i + 1]! - pos[i]!))).toBeLessThan(1e-8);
    });
    const layout = buildPhrasePhonemeLayout(segment.notes, payload, { language: 'zh', headPadSeconds: 0 });
    expect(layout.headPadSeconds).toBe(0);
    expect(layout.phonemeDurations.every((d) => d > 0)).toBe(true);
    expect(Math.abs(sum(layout.phonemeDurations) - sum(layout.notes.map((note) => note.duration)))).toBeLessThan(1e-8);
  });
});

describe('unified lane boundary view and local edits', () => {
  it('unlocks all boundaries and honors external head/tail limits even without explicit sequencePositions', () => {
    const segment = readSegment(makeDoc());
    const { lane: defaultLane } = readLane(segment);
    const allViews = [defaultLane.headBoundary, ...defaultLane.boundaries, defaultLane.tailBoundary];
    expect(defaultLane.boundaries).toHaveLength(defaultLane.blocks.length - 1);
    for (const view of allViews) {
      expect(view.locked).toBe(false);
      expect(view.minPositionSec).toBeLessThanOrEqual(view.positionSec);
      expect(view.positionSec).toBeLessThanOrEqual(view.maxPositionSec);
    }
    expect(defaultLane.headBoundary.positionSec).toBeCloseTo(defaultLane.blocks[0]!.startSec, 12);

    // 外部限制 -0.8：位置为 Math.min(-0.8, positionSec)，且 <= positionSec
    const externalLimit = -0.8;
    const bounded = phrasePhonemeLane(
      readLane(segment).groups,
      segment.notes,
      readLane(segment).payload,
      readLane(segment).plan,
      { language: 'zh', headMinPositionSec: externalLimit, tailMaxPositionSec: 12.5 },
    );
    expect(bounded.headBoundary.minPositionSec).toBeLessThanOrEqual(bounded.headBoundary.positionSec);
    expect(bounded.headBoundary.minPositionSec).toBeCloseTo(Math.min(externalLimit, bounded.headBoundary.positionSec), 12);
    expect(bounded.tailBoundary.maxPositionSec).toBeGreaterThanOrEqual(bounded.tailBoundary.positionSec);
    expect(bounded.tailBoundary.maxPositionSec).toBeCloseTo(Math.max(12.5, bounded.tailBoundary.positionSec), 12);

    // 当外部限制小于默认 min 时，minPositionSec 严格小于默认
    const tighter = readLane(segment, undefined, { headMinPositionSec: defaultLane.headBoundary.minPositionSec - 5 }).lane;
    expect(tighter.headBoundary.minPositionSec).toBeLessThan(defaultLane.headBoundary.minPositionSec);
  });

  it('moving one stored position changes only the two adjacent block durations', () => {
    const doc0 = makeDoc();
    const segment0 = readSegment(doc0);
    const key = segmentPhonemeSequenceKey(segment0)!;
    const initialPositions = [-0.25, 0.1, 0.42, 0.9, 1.2, 1.65, 2.1, 2.6];

    const doc1 = setPhonemeSequencePositions(doc0, key, initialPositions, 'v1');
    const seg1 = readSegment(doc1);
    const pos1 = getVocal(doc1, 'v1').phonemeSequences?.[key]!;
    const lane1: PhrasePhonemeLane = readLane(seg1, pos1).lane;

    // 移动内部第 k 个位置（对应 blocks[k-1] 右缘 / blocks[k] 左缘）
    const k = 3;
    const delta = 0.17;
    const nextPositions = initialPositions.map((value, index) => (index === k ? value + delta : value));
    const doc2 = setPhonemeSequencePositions(doc1, key, nextPositions, 'v1');
    const seg2 = readSegment(doc2);
    const pos2 = getVocal(doc2, 'v1').phonemeSequences?.[key]!;
    const lane2 = readLane(seg2, pos2).lane;

    expect(lane2.blocks).toHaveLength(lane1.blocks.length);
    lane2.blocks.forEach((block, i) => {
      const before = lane1.blocks[i]!;
      if (i !== k - 1 && i !== k) {
        expect(Math.abs(block.startSec - before.startSec)).toBeLessThan(1e-9);
        expect(Math.abs(block.durSec - before.durSec)).toBeLessThan(1e-9);
      } else if (i === k - 1) {
        expect(Math.abs(block.startSec - before.startSec)).toBeLessThan(1e-9);
        expect(Math.abs(block.durSec - (before.durSec + delta))).toBeLessThan(1e-9);
      } else {
        expect(Math.abs(block.startSec - (before.startSec + delta))).toBeLessThan(1e-9);
        expect(Math.abs(block.durSec - (before.durSec - delta))).toBeLessThan(1e-9);
      }
    });
  });
});
