/**
 * 音素序列时长边界自由调整（黑箱契约）：
 * - 跨音符边界不被音符起点/终点走廊卡死；
 * - 跨休止边界挂非休止真实载体并自由移动；
 * - 相邻休止之间的边界同样可拖（位置本身即真相，不依赖休止载体）；
 * - 拖动后单调、时长守恒、渲染与 UI 同源、往返无漂移。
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
  phrasePhonemeLane,
  resolveTimeline,
  segmentPhonemeSequenceKey,
  setPhonemeSequencePositions,
  splitSegments,
  trimEdgePhonemes,
  type StudioDoc,
  type StudioNote,
} from '../src/index';

const TICKS_PER_SEC = 960; // 120 BPM / 480 PPQ
const FULL = { from: 0, to: Number.MAX_SAFE_INTEGER };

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
    ...emptyDoc('phrase-boundary-free'),
    ticksPerBeat: 480,
    tracks: [emptyVocalTrack('vocal', { id: 'v1', notes, language: 'zh' })],
  };
}

function readLane(doc: StudioDoc) {
  const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to), 10);
  if (!segment) throw new Error('expected a segment');
  const key = segmentPhonemeSequenceKey(segment);
  const stored = key ? findVocalTrack(doc, 'v1')?.phonemeSequences?.[key] : undefined;
  const detailed = buildSegmentPayloadDetailed(segment, undefined, {
    language: 'zh',
    ...(stored ? { sequencePositions: stored } : {}),
  });
  const groups = groupViews(segment, detailed.payload.syllables, detailed.payload.members);
  const lane = phrasePhonemeLane(groups, segment.notes, detailed.payload, detailed.plan, { language: 'zh' });
  return { segment, payload: detailed.payload, plan: detailed.plan, groups, ...lane };
}

function totalBlockSeconds(blocks: ReadonlyArray<{ durSec: number }>): number {
  return blocks.reduce((sum, block) => sum + block.durSec, 0);
}

function renderDurationsOf(lane: ReturnType<typeof readLane>): number[] {
  const layout = buildPhrasePhonemeLayout(lane.segment.notes, lane.payload, { language: 'zh' });
  const durations = trimEdgePhonemes(
    layout.phonemeDurations,
    layout.headPadSeconds > 0 ? 1 : 0,
    layout.tailPadSeconds > 0 ? 1 : 0,
  );
  if (!durations) throw new Error('expected trimmed render durations');
  return durations;
}

/** 与编辑器拖拽相同：只移动 positions 中对应边界位置并写入显式序列位置，重读 lane。 */
function moveSingleBoundary(
  doc: StudioDoc,
  index: number,
  target: number,
): { doc: StudioDoc; lane: ReturnType<typeof readLane>; before: ReturnType<typeof readLane> } {
  const before = readLane(doc);
  const bound = before.boundaries[index]!;
  const clamped = Math.min(Math.max(target, bound.minPositionSec), bound.maxPositionSec);
  const full = [
    before.headBoundary.positionSec,
    ...before.boundaries.map((b) => b.positionSec),
    before.tailBoundary.positionSec,
  ];
  full[index + 1] = clamped;
  const key = segmentPhonemeSequenceKey(before.segment)!;
  const nextDoc = setPhonemeSequencePositions(doc, key, full, 'v1');
  return { doc: nextDoc, lane: readLane(nextDoc), before };
}

function expectOtherBoundariesUnchanged(
  before: ReturnType<typeof readLane>,
  after: ReturnType<typeof readLane>,
  movedIndex: number,
): void {
  expect(after.boundaries).toHaveLength(before.boundaries.length);
  after.boundaries.forEach((view, i) => {
    if (i === movedIndex) return;
    expect(Math.abs(view.positionSec - before.boundaries[i]!.positionSec)).toBeLessThan(1e-8);
  });
  after.blocks.forEach((block, j) => {
    if (j === movedIndex || j === movedIndex + 1) return;
    expect(Math.abs(block.startSec - before.blocks[j]!.startSec)).toBeLessThan(1e-8);
    expect(Math.abs(block.durSec - before.blocks[j]!.durSec)).toBeLessThan(1e-8);
  });
  expect(Math.abs(totalBlockSeconds(after.blocks) - totalBlockSeconds(before.blocks))).toBeLessThan(1e-8);
}

describe('音素序列时长边界自由调整', () => {
  it('跨音符边界可拖且越出音符起止：min/max 不被音符起止卡住，落点精确且其余不动', () => {
    const a = mk('a', 0, 1.0, '先', ['zh/x', 'zh/i']);
    const b = mk('b', 1.0, 0.6, '啊', ['zh/a']);
    const c = mk('c', 1.6, 1.0, '好', ['zh/h', 'zh/ao']);
    const baseDoc = docOf([a, b, c]);
    const lane = readLane(baseDoc);
    expect(lane.blocks.map((blk) => blk.token)).toEqual(['zh/x', 'zh/i', 'zh/a', 'zh/h', 'zh/ao']);

    const noteBStart = b.start ?? 0;
    const bStartBody = lane.segment.notes[1]!.startSec;
    expect(bStartBody).toBeCloseTo(noteBStart / TICKS_PER_SEC, 9);
    const bEndBody = bStartBody + lane.segment.notes[1]!.durSec;

    // 相邻实音之间的 'next' 边界（i|a 与 a|h）均可拖、挂在真实非休止音符上
    const crossIndices: number[] = [];
    lane.boundaries.forEach((view, i) => {
      const leftBlock = lane.blocks[i]!;
      const rightBlock = lane.blocks[i + 1]!;
      if (leftBlock.rest || rightBlock.rest) return;
      if (i === 1 || i === 2) {
        expect(view.locked).toBe(false);
        crossIndices.push(i);
      }
    });
    expect(crossIndices).toEqual([1, 2]);

    // i|a（索引 1）的合法区间横跨 note B 的起点：既可退到 B 起点之前，也可越过 B 起点进入 B 内部
    const crossA = lane.boundaries[1]!;
    expect(crossA.minPositionSec).toBeLessThan(bStartBody - 0.05);
    expect(crossA.maxPositionSec).toBeGreaterThan(bStartBody + 0.05);

    const targets = [
      bStartBody + (crossA.maxPositionSec - bStartBody) * 0.5, // 越过音符起点进入原 B 时间区
      crossA.minPositionSec + (bStartBody - crossA.minPositionSec) * 0.5, // 退回音符起点之前
      crossA.maxPositionSec, // 恰好 max（夹在区间内）
    ];
    for (const target of targets) {
      const { lane: next } = moveSingleBoundary(baseDoc, 1, target);
      const clamped = Math.min(Math.max(target, crossA.minPositionSec), crossA.maxPositionSec);
      expect(Math.abs(next.boundaries[1]!.positionSec - clamped)).toBeLessThan(1e-8);
      expect(Math.abs(next.blocks[2]!.startSec - clamped)).toBeLessThan(1e-8);
      expectOtherBoundariesUnchanged(lane, next, 1);
      expect(next.boundaries.some((v) => v.positionSec < bStartBody || v.positionSec > bEndBody)).toBe(true);
    }
  });

  it('跨休止边界可拖（两侧有非休止 owner）：拖入原休止时间区、其余不动且渲染同源', () => {
    const a = mk('a', 0, 0.8, '先');
    const r = mk('r', 0.8, 0.6, ''); // 工程内真实实体休止音符（lyric ''、非合成）
    const b = mk('b', 1.4, 0.8, '好');
    let doc = docOf([a, r, b]);
    // 物化实音载体的 syllable，使 setUserBoundaryOffsets 可直接写用户层
    doc = applySyllableUnits(doc, [
      { noteIds: [a.id], phonemes: ['zh/x', 'zh/i'], language: 'zh', label: '先' },
      { noteIds: [b.id], phonemes: ['zh/h', 'zh/ao'], language: 'zh', label: '好' },
    ], 'v1');

    const lane = readLane(doc);
    expect(lane.blocks.map((blk) => blk.token)).toEqual(['zh/x', 'zh/i', 'SP', 'zh/h', 'zh/ao']);
    const restNote = lane.segment.notes.find((n) => n.rest)!;
    expect(restNote.synthetic).toBe(false);
    expect(restNote.id).toBe(r.id);
    const restStart = restNote.startSec;
    const restEnd = restNote.startSec + restNote.durSec;

    const inBoundary = lane.boundaries.findIndex((v, i) => lane.blocks[i]!.token === 'zh/i' && lane.blocks[i + 1]!.token === 'SP');
    const outBoundary = lane.boundaries.findIndex((v, i) => lane.blocks[i]!.token === 'SP' && lane.blocks[i + 1]!.token === 'zh/h');
    expect(inBoundary).toBeGreaterThanOrEqual(0);
    expect(outBoundary).toBeGreaterThan(inBoundary);

    const inView = lane.boundaries[inBoundary]!;
    const outView = lane.boundaries[outBoundary]!;
    expect(inView.locked).toBe(false);
    expect(outView.locked).toBe(false);

    // 把 voiced|SP 边界拖入原休止时间区域（越过原位置，但不越过相邻边界 outBoundary）
    const desiredIn = Math.min(
      inView.maxPositionSec,
      Math.max(inView.minPositionSec, restStart + (inView.maxPositionSec - restStart) * 0.5),
    );
    expect(desiredIn).toBeGreaterThan(restStart);
    expect(desiredIn).toBeLessThan(restEnd);
    expect(desiredIn).toBeLessThan(outView.positionSec);

    let res = moveSingleBoundary(doc, inBoundary, desiredIn);
    expect(Math.abs(res.lane.boundaries[inBoundary]!.positionSec - desiredIn)).toBeLessThan(1e-8);
    expectOtherBoundariesUnchanged(res.before, res.lane, inBoundary);
    doc = res.doc;

    // 再把 SP|voiced 边界也拖入休止区域内另一位置
    const curOut = readLane(doc).boundaries[outBoundary]!;
    const desiredOut = Math.min(
      curOut.maxPositionSec,
      Math.max(curOut.minPositionSec, (curOut.positionSec + restEnd) * 0.5),
    );
    res = moveSingleBoundary(doc, outBoundary, desiredOut);
    expect(Math.abs(res.lane.boundaries[outBoundary]!.positionSec - desiredOut)).toBeLessThan(1e-8);
    expectOtherBoundariesUnchanged(res.before, res.lane, outBoundary);
    doc = res.doc;

    // UI blocks 与渲染音素时长 1:1 同源，且段总时长守恒
    const finalLane = readLane(doc);
    const renderDurs = renderDurationsOf(finalLane);
    expect(renderDurs).toHaveLength(finalLane.blocks.length);
    finalLane.blocks.forEach((block, i) => {
      expect(Math.abs(renderDurs[i]! - block.durSec)).toBeLessThan(1e-9);
    });
    expect(Math.abs(totalBlockSeconds(finalLane.blocks) - totalBlockSeconds(lane.blocks))).toBeLessThan(1e-8);
  });

  it('相邻两休止之间的边界在序列位置模型下同样可拖：不依赖休止载体 offsets，其余位置不动', () => {
    const a = mk('a', 0, 0.5, '先', ['zh/x', 'zh/i']);
    const r1 = mk('r1', 0.5, 0.4, '');
    const r2 = mk('r2', 0.9, 0.4, '');
    const b = mk('b', 1.3, 0.5, '好', ['zh/h', 'zh/ao']);
    const doc = docOf([a, r1, r2, b]);
    const lane = readLane(doc);

    const restPairIndices = lane.blocks
      .map((blk, i) => (blk.rest && lane.blocks[i + 1]?.rest ? i : -1))
      .filter((i) => i >= 0);
    expect(restPairIndices).toHaveLength(1);
    const idx = restPairIndices[0]!;
    const view = lane.boundaries[idx]!;
    expect(view.locked).toBe(false);
    expect(view.minPositionSec).toBeLessThan(view.positionSec);
    expect(view.maxPositionSec).toBeGreaterThan(view.positionSec);

    const res = moveSingleBoundary(doc, idx, view.positionSec + 0.1);
    expect(Math.abs(res.lane.boundaries[idx]!.positionSec - (view.positionSec + 0.1))).toBeLessThan(1e-8);
    expectOtherBoundariesUnchanged(lane, res.lane, idx);
  });

  it('单调与走廊不变量：反复拖到 min/max 后块时长非负、边界单调、总时长不变', () => {
    const a = mk('a', 0, 0.9, '先', ['zh/x', 'zh/i']);
    const r = mk('r', 0.9, 0.5, '');
    const b = mk('b', 1.4, 0.9, '好', ['zh/h', 'zh/ao']);
    let doc = docOf([a, r, b]);
    doc = applySyllableUnits(doc, [
      { noteIds: [a.id], phonemes: ['zh/x', 'zh/i'], language: 'zh', label: '先' },
      { noteIds: [b.id], phonemes: ['zh/h', 'zh/ao'], language: 'zh', label: '好' },
    ], 'v1');

    const initial = readLane(doc);
    const totalSeconds = totalBlockSeconds(initial.blocks);
    // 交替把各非 locked 边界推向 min / max 极值
    const unlocked = initial.boundaries.map((v, i) => (v.locked ? -1 : i)).filter((i) => i >= 0);
    const extremes: Array<'min' | 'max'> = ['max', 'min', 'max', 'min', 'min', 'max'];
    unlocked.forEach((boundaryIndex, order) => {
      for (const side of [extremes[order % extremes.length]!, 'min' as const, 'max' as const]) {
        const cur = readLane(doc);
        const bound = cur.boundaries[boundaryIndex]!;
        const target = side === 'min' ? bound.minPositionSec : bound.maxPositionSec;
        const { doc: nextDoc, lane: next } = moveSingleBoundary(doc, boundaryIndex, target);
        doc = nextDoc;
        next.blocks.forEach((block) => expect(block.durSec).toBeGreaterThan(0));
        for (let i = 0; i < next.boundaries.length - 1; i += 1) {
          expect(next.boundaries[i + 1]!.positionSec).toBeGreaterThanOrEqual(next.boundaries[i]!.positionSec - 1e-12);
        }
        for (let i = 0; i < next.blocks.length - 1; i += 1) {
          expect(next.blocks[i]!.startSec + next.blocks[i]!.durSec).toBeCloseTo(next.blocks[i + 1]!.startSec, 9);
        }
        expect(Math.abs(totalBlockSeconds(next.blocks) - totalSeconds)).toBeLessThan(1e-8);
      }
    });
  });

  it('往返无累积漂移：跨音节/跨休止边界在 min、max、中间值间反复后回到原位', () => {
    const a = mk('a', 0, 0.8, '先', ['zh/x', 'zh/i']);
    const r = mk('r', 0.8, 0.5, '');
    const b = mk('b', 1.3, 0.8, '好', ['zh/h', 'zh/ao']);
    let doc = docOf([a, r, b]);
    doc = applySyllableUnits(doc, [
      { noteIds: [a.id], phonemes: ['zh/x', 'zh/i'], language: 'zh', label: '先' },
      { noteIds: [b.id], phonemes: ['zh/h', 'zh/ao'], language: 'zh', label: '好' },
    ], 'v1');

    const initial = readLane(doc);
    const candidates = [
      initial.boundaries.findIndex((v, i) => !v.locked && laneIsVoicedPair(initial, i)),
      initial.boundaries.findIndex((v, i) => !v.locked && i > 0 && initial.blocks[i]!.rest && !initial.blocks[i + 1]!.rest),
      initial.boundaries.findIndex((v, i) => !v.locked && !initial.blocks[i]!.rest && initial.blocks[i + 1]!.rest),
    ].filter((i) => i >= 0);
    expect(candidates.length).toBeGreaterThanOrEqual(2);

    for (const index of candidates) {
      const originPos = initial.boundaries[index]!.positionSec;
      for (const round of [0, 1, 2]) {
        const cur = readLane(doc);
        const bound = cur.boundaries[index]!;
        const mid = (bound.minPositionSec + bound.maxPositionSec) / 2;
        const targets = round % 2 === 0
          ? [bound.minPositionSec, bound.maxPositionSec, mid, originPos]
          : [bound.maxPositionSec, bound.minPositionSec, originPos + 0.05, originPos];
        for (const target of targets) {
          const res = moveSingleBoundary(doc, index, target);
          doc = res.doc;
          expect(Math.abs(res.lane.boundaries[index]!.positionSec - target)).toBeLessThan(1e-8);
        }
      }
      const restored = readLane(doc);
      restored.boundaries.forEach((view, j) => {
        expect(Math.abs(view.positionSec - initial.boundaries[j]!.positionSec)).toBeLessThan(1e-8);
      });
      restored.blocks.forEach((block, j) => {
        expect(Math.abs(block.startSec - initial.blocks[j]!.startSec)).toBeLessThan(1e-8);
        expect(Math.abs(block.durSec - initial.blocks[j]!.durSec)).toBeLessThan(1e-8);
      });
    }
  });
});

function laneIsVoicedPair(lane: ReturnType<typeof readLane>, index: number): boolean {
  return !lane.blocks[index]!.rest && !lane.blocks[index + 1]!.rest;
}
