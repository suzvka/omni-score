/**
 * 句首/句尾外边缘 = 序列首尾边界位置（黑箱契约）：
 * - headBoundary / tailBoundary 始终与 blocks 首起点/末右端严格对齐且可拖（即使无垫片 SP、首/尾为休止）；
 * - 可跨垫片窗口伸入句间空隙大幅伸缩，撞到相邻序列边界（外部上下限）即停，序列间不重叠；
 * - 拖外缘只改变首/末一个音素的时长，其余所有块位置与时长不动；渲染与 UI 块同源；
 * - 写入序列位置后同步覆写音节 automation.durations 并清除旧 user 比例偏移（最高权限），往返复位无漂移。
 */
import { describe, expect, it } from 'vitest';
import {
  applySyllableUnits,
  buildPhrasePhonemeLayout,
  buildSegmentPayloadDetailed,
  emptyDoc,
  emptyVocalTrack,
  findVocalTrack,
  groupViews,
  phonemeUnitSignature,
  phrasePhonemeLane,
  resolveTimeline,
  segmentPhonemeSequenceKey,
  setPhonemeSequencePositions,
  splitSegments,
  trimEdgePhonemes,
  type BuildPhrasePhonemeLayoutOptions,
  type StudioDoc,
  type StudioNote,
} from '../src/index';

const TICKS_PER_SEC = 960; // 120 BPM / 480 PPQ
const FULL = { from: 0, to: Number.MAX_SAFE_INTEGER };
const LANE_OPTIONS: BuildPhrasePhonemeLayoutOptions = { language: 'zh', headPadSeconds: 0.12, tailPadSeconds: 0.2 };

function mk(id: string, startSec: number, durSec: number, lyric: string, syllable?: string[]): StudioNote {
  return {
    id,
    start: Math.round(startSec * TICKS_PER_SEC),
    length: Math.round(durSec * TICKS_PER_SEC),
    midi: 60,
    lyric,
    pinyin: '',
    groupId: `g-${id}`,
    ...(syllable ? { syllable: { phonemes: syllable, language: 'zh' } } : {}),
  };
}

function docOf(notes: StudioNote[]): StudioDoc {
  return {
    ...emptyDoc('phrase-edge-boundaries'),
    ticksPerBeat: 480,
    tracks: [emptyVocalTrack('vocal', { id: 'v1', notes, language: 'zh' })],
  };
}

function readLane(doc: StudioDoc, options: BuildPhrasePhonemeLayoutOptions = LANE_OPTIONS) {
  const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to, 'v1'), 10);
  if (!segment) throw new Error('expected a segment');
  const key = segmentPhonemeSequenceKey(segment);
  const stored = key ? findVocalTrack(doc, 'v1')?.phonemeSequences?.[key] : undefined;
  const detailed = buildSegmentPayloadDetailed(segment, undefined, {
    language: 'zh',
    ...(stored ? { sequencePositions: stored } : {}),
  });
  const groups = groupViews(segment, detailed.payload.syllables, detailed.payload.members);
  const lane = phrasePhonemeLane(groups, segment.notes, detailed.payload, detailed.plan, options);
  return { segment, payload: detailed.payload, plan: detailed.plan, groups, options, ...lane };
}

type Lane = ReturnType<typeof readLane>;

function positionsOf(lane: Lane): number[] {
  return [lane.headBoundary.positionSec, ...lane.boundaries.map((b) => b.positionSec), lane.tailBoundary.positionSec];
}

function unitSyncOf(lane: Lane, positions: readonly number[]) {
  const out: Array<{ carrierId: string; durations: number[] }> = [];
  let cursor = 0;
  lane.groups.forEach((group, gi) => {
    const size = lane.payload.syllables[gi]!.phonemes.length;
    if (!group.rest && group.ids[0]) {
      out.push({
        carrierId: group.ids[0],
        durations: Array.from({ length: size }, (_, k) => positions[cursor + k + 1]! - positions[cursor + k]!),
      });
    }
    cursor += size;
  });
  return out;
}

function applyFullPositions(
  doc: StudioDoc,
  lane: Lane,
  full: readonly number[],
  options: BuildPhrasePhonemeLayoutOptions = lane.options,
) {
  const key = segmentPhonemeSequenceKey(lane.segment)!;
  const nextDoc = setPhonemeSequencePositions(doc, key, full, 'v1', unitSyncOf(lane, full));
  return { doc: nextDoc, lane: readLane(nextDoc, options) };
}

function expectRenderMatchesBlocks(lane: Lane): void {
  const layout = buildPhrasePhonemeLayout(lane.segment.notes, lane.payload, lane.options);
  const trimmed = trimEdgePhonemes(
    layout.phonemeDurations,
    layout.headPadSeconds > 0 ? 1 : 0,
    layout.tailPadSeconds > 0 ? 1 : 0,
  );
  expect(trimmed).not.toBeNull();
  expect(trimmed!).toHaveLength(lane.blocks.length);
  lane.blocks.forEach((block, i) => {
    expect(Math.abs(trimmed![i]! - block.durSec)).toBeLessThan(1e-9);
  });
  const paddedNoteSum = layout.notes.reduce((sum, note) => sum + note.duration, 0);
  const phonemeSum = layout.phonemeDurations.reduce((sum, value) => sum + value, 0);
  expect(Math.abs(paddedNoteSum - phonemeSum)).toBeLessThan(1e-8);
  expect(layout.headPadSeconds).toBeGreaterThanOrEqual(0);
  expect(layout.tailPadSeconds).toBeGreaterThanOrEqual(0);
}

describe('句首/句尾序列外边缘自由伸缩模型', () => {
  it('外缘可跨出垫片窗口伸入句间空隙大幅移动，精确落点、只改相邻首/末音素时长、其余块不动、渲染同源', () => {
    const notes = [
      mk('a', 2.0, 1.0, '先', ['zh/x', 'zh/i']),
      mk('b', 3.0, 0.8, '啊', ['zh/a']),
      mk('c', 3.8, 1.0, '好', ['zh/h', 'zh/ao']),
    ];
    let doc = docOf(notes);
    const lane = readLane(doc);
    expect(lane.headBoundary.locked).toBe(false);
    expect(lane.tailBoundary.locked).toBe(false);
    expect(lane.headBoundary.positionSec).toBeCloseTo(lane.blocks[0]!.startSec, 12);

    // 句首左缘向左大幅伸入段前 0.9s 空隙（远超默认 ~0.12s 垫片窗），随后向右推进 0.4s
    for (const target of [-0.9, -0.35]) {
      const before = readLane(doc, { ...LANE_OPTIONS, headMinPositionSec: -1.5 });
      const next = { ...before.headBoundary, minPositionSec: -1.5 };
      expect(next.minPositionSec).toBeLessThan(target);
      const full = positionsOf(before);
      full[0] = target;
      const res = applyFullPositions(doc, before, full, { ...LANE_OPTIONS, headMinPositionSec: -1.5 });
      doc = res.doc;
      expect(Math.abs(res.lane.headBoundary.positionSec - target)).toBeLessThan(1e-9);
      expect(Math.abs(res.lane.blocks[0]!.startSec - target)).toBeLessThan(1e-9);
      for (let i = 1; i < res.lane.blocks.length; i += 1) {
        expect(Math.abs(res.lane.blocks[i]!.startSec - before.blocks[i]!.startSec)).toBeLessThan(1e-9);
        expect(Math.abs(res.lane.blocks[i]!.durSec - before.blocks[i]!.durSec)).toBeLessThan(1e-9);
      }
      expect(Math.abs(res.lane.tailBoundary.positionSec - before.tailBoundary.positionSec)).toBeLessThan(1e-9);
      expectRenderMatchesBlocks(res.lane);
    }

    // 句尾右缘向右伸入段后空隙 1.1s，随后收回 0.5s
    for (const delta of [1.1, 0.6]) {
      const before = readLane(doc, LANE_OPTIONS);
      const target = before.tailBoundary.positionSec + delta;
      const full = positionsOf(before);
      full[full.length - 1] = target;
      const res = applyFullPositions(doc, before, full);
      doc = res.doc;
      expect(Math.abs(res.lane.tailBoundary.positionSec - target)).toBeLessThan(1e-9);
      const last = res.lane.blocks[res.lane.blocks.length - 1]!;
      expect(Math.abs(last.startSec + last.durSec - target)).toBeLessThan(1e-9);
      for (let i = 0; i < res.lane.blocks.length - 1; i += 1) {
        expect(Math.abs(res.lane.blocks[i]!.startSec - before.blocks[i]!.startSec)).toBeLessThan(1e-9);
        expect(Math.abs(res.lane.blocks[i]!.durSec - before.blocks[i]!.durSec)).toBeLessThan(1e-9);
      }
      expectRenderMatchesBlocks(res.lane);
    }
  });

  it('邻句边界上限约束：headMinPositionSec / tailMaxPositionSec 直接给出「撞到另一句音素即停」的极限', () => {
    const a = mk('a', 1.0, 1.0, '先', ['zh/x', 'zh/i']);
    const b = mk('b', 3.0, 1.0, '好', ['zh/h', 'zh/ao']);
    const doc = docOf([a, b]);
    const lane = readLane(doc);
    // 上一句序列末端在全局 0.7s（相对本段起点 = -0.3s），下一句序列起点在全局 4.4s（相对本段末块右端之外）
    const prevEndRel = 0.7 - lane.segment.startSec;
    const nextStartRel = 4.4 - lane.segment.startSec;
    const bounded = readLane(doc, { ...LANE_OPTIONS, headMinPositionSec: prevEndRel, tailMaxPositionSec: nextStartRel });
    expect(bounded.headBoundary.locked).toBe(false);
    expect(bounded.tailBoundary.locked).toBe(false);
    expect(bounded.headBoundary.minPositionSec).toBeCloseTo(prevEndRel, 12);
    expect(bounded.tailBoundary.maxPositionSec).toBeCloseTo(nextStartRel, 12);
    expect(bounded.headBoundary.minPositionSec).toBeLessThan(bounded.headBoundary.positionSec);
    expect(bounded.tailBoundary.maxPositionSec).toBeGreaterThan(bounded.tailBoundary.positionSec);

    // 顶到邻句边界：序列起点恰好落在上一句末端，序列末端恰好落在下一句起点，互不重叠
    const full = positionsOf(bounded);
    full[0] = prevEndRel;
    full[full.length - 1] = nextStartRel;
    const res = applyFullPositions(doc, bounded, full, { ...LANE_OPTIONS, headMinPositionSec: prevEndRel, tailMaxPositionSec: nextStartRel });
    expect(Math.abs(res.lane.headBoundary.positionSec - prevEndRel)).toBeLessThan(1e-9);
    expect(Math.abs(res.lane.tailBoundary.positionSec - nextStartRel)).toBeLessThan(1e-9);
    expect(res.lane.headBoundary.minPositionSec).toBeLessThanOrEqual(res.lane.headBoundary.positionSec);
    expect(res.lane.tailBoundary.maxPositionSec).toBeGreaterThanOrEqual(res.lane.tailBoundary.positionSec);
    expectRenderMatchesBlocks(res.lane);
  });

  it('首/尾本身是休止（无垫片 SP）时首尾外缘依然可拖，且只改变首/末块时长', () => {
    const r0 = mk('r0', 0, 0.5, '');
    const a = mk('a', 0.5, 0.8, '先', ['zh/x', 'zh/i']);
    const r1 = mk('r1', 1.3, 0.5, '');
    const doc = docOf([r0, a, r1]);
    const lane = readLane(doc);
    expect(lane.segment.headPadSeconds).toBe(0);
    expect(lane.segment.tailPadSeconds).toBe(0);
    expect(lane.headBoundary.locked).toBe(false);
    expect(lane.tailBoundary.locked).toBe(false);

    const full = positionsOf(lane);
    const headTarget = full[0]! - 0.35;
    const tailTarget = full[full.length - 1]! + 0.42;
    full[0] = headTarget;
    full[full.length - 1] = tailTarget;
    const res = applyFullPositions(doc, lane, full);
    expect(res.lane.headBoundary.locked).toBe(false);
    expect(res.lane.tailBoundary.locked).toBe(false);
    expect(Math.abs(res.lane.headBoundary.positionSec - headTarget)).toBeLessThan(1e-9);
    expect(Math.abs(res.lane.tailBoundary.positionSec - tailTarget)).toBeLessThan(1e-9);
    // 中间所有块位置不动；首块右端（boundary 0）不动、左端左移 0.35 -> 首块时长精确增加 0.35
    expect(res.lane.boundaries[0]!.positionSec).toBeCloseTo(lane.boundaries[0]!.positionSec, 9);
    expect(Math.abs(res.lane.blocks[0]!.durSec - (lane.blocks[0]!.durSec + 0.35))).toBeLessThan(1e-9);
    expectRenderMatchesBlocks(res.lane);
  });

  it('写入序列位置对乐谱时长记录有最高权限：覆盖冲突的 automation/user 层，并把当前时长写回 syllable 记录', () => {
    const a = mk('a', 0, 1.0, '先', ['zh/x', 'zh/i']);
    const b = mk('b', 1.0, 1.0, '好', ['zh/h', 'zh/ao']);
    let doc = docOf([a, b]);
    // 人为写入互相冲突的旧 automation 与 user 比例层
    doc = applySyllableUnits(doc, [
      { noteIds: [a.id], phonemes: ['zh/x', 'zh/i'], language: 'zh' },
      { noteIds: [b.id], phonemes: ['zh/h', 'zh/ao'], language: 'zh' },
    ], 'v1');
    const track0 = findVocalTrack(doc, 'v1')!;
    const conflicted: StudioDoc = {
      ...doc,
      tracks: [{
        ...track0,
        notes: track0.notes.map((n) => n.id === a.id || n.id === b.id
          ? {
              ...n,
              syllable: {
                ...n.syllable!,
                automation: { durations: [9, 1], signature: phonemeUnitSignature(n.syllable!.phonemes, n.syllable!.language) },
                user: { offsets: { next: 0.4 }, signature: phonemeUnitSignature(n.syllable!.phonemes, n.syllable!.language) },
              },
            }
          : n),
      }],
    };
    const initial = readLane(conflicted);
    const full = positionsOf(initial);
    full[0] = full[0]! - 0.5;
    full[1] = full[1]! + 0.3;
    const res = applyFullPositions(conflicted, initial, full);
    // full[0] 左移 0.5、full[1]（块0|块1 内部边界）右移 0.3：块0 时长 +0.8、块1 时长 -0.3、块2 起全部不动
    expect(Math.abs(res.lane.blocks[0]!.durSec - (initial.blocks[0]!.durSec + 0.8))).toBeLessThan(1e-9);
    expect(Math.abs(res.lane.blocks[1]!.durSec - (initial.blocks[1]!.durSec - 0.3))).toBeLessThan(1e-9);
    for (let i = 2; i < res.lane.blocks.length; i += 1) {
      expect(Math.abs(res.lane.blocks[i]!.startSec - initial.blocks[i]!.startSec)).toBeLessThan(1e-9);
      expect(Math.abs(res.lane.blocks[i]!.durSec - initial.blocks[i]!.durSec)).toBeLessThan(1e-9);
    }

    // syllable 记录本身同步为序列真值：automation.durations = 该音节各块序列时长、user 被清除
    const track1 = findVocalTrack(res.doc, 'v1')!;
    const noteA = track1.notes.find((n) => n.id === a.id)!;
    const noteB = track1.notes.find((n) => n.id === b.id)!;
    expect(noteA.syllable!.user).toBeUndefined();
    expect(noteB.syllable!.user).toBeUndefined();
    expect(noteA.syllable!.automation!.durations[0]).toBeCloseTo(res.lane.blocks[0]!.durSec, 10);
    expect(noteA.syllable!.automation!.durations[1]).toBeCloseTo(res.lane.blocks[1]!.durSec, 10);
    expect(noteB.syllable!.automation!.durations).toHaveLength(2);
    expectRenderMatchesBlocks(res.lane);
  });

  it('外缘与内部同时改再复位回原位置：所有块位置与时长回到初始（<1e-9，无累积漂移）', () => {
    const notes = [
      mk('a', 0.5, 1.0, '先', ['zh/x', 'zh/i']),
      mk('b', 1.5, 0.7, '啊', ['zh/a']),
      mk('c', 2.2, 1.0, '好', ['zh/h', 'zh/ao']),
    ];
    let doc = docOf(notes);
    const initial = readLane(doc);
    const origin = positionsOf(initial);

    for (let round = 0; round < 3; round += 1) {
      const cur = readLane(doc);
      const shift = round % 2 === 0 ? 1 : -1;
      const full = positionsOf(cur);
      full[0] = full[0]! - 0.25;
      full[full.length - 1] = full[full.length - 1]! + 0.27;
      full[2] = full[2]! + shift * 0.02;
      const moved = applyFullPositions(doc, cur, full);
      doc = moved.doc;
      expect(Math.abs(moved.lane.headBoundary.positionSec - full[0]!)).toBeLessThan(1e-9);
      expect(Math.abs(moved.lane.tailBoundary.positionSec - full[full.length - 1]!)).toBeLessThan(1e-9);

      const reset = applyFullPositions(doc, moved.lane, origin);
      doc = reset.doc;
      origin.forEach((p, k) => {
        expect(Math.abs(positionsOf(reset.lane)[k]! - p)).toBeLessThan(1e-9);
      });
      reset.lane.blocks.forEach((blk, i) => {
        expect(Math.abs(blk.startSec - initial.blocks[i]!.startSec)).toBeLessThan(1e-9);
        expect(Math.abs(blk.durSec - initial.blocks[i]!.durSec)).toBeLessThan(1e-9);
      });
      expectRenderMatchesBlocks(reset.lane);
    }
  });
});
