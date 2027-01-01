import { describe, expect, it } from 'vitest';
import {
  applySyllableUnits,
  buildPhrasePhonemeLayout,
  buildSegmentPayloadDetailed,
  emptyDoc,
  emptyVocalTrack,
  findVocalTrack,
  groupViews,
  phonemeDisplayLabel,
  phrasePhonemeLane,
  resolveTimeline,
  rewriteGroupPhonemeToken,
  segmentPhonemeSequenceKey,
  setPhonemeSequencePositions,
  splitPhonemeTokenPrefix,
  splitSegments,
  trimEdgePhonemes,
  type StudioDoc,
  type StudioNote,
  type SyllableResolver,
} from '../src/index';

let seq = 0;
function mk(start: number, length: number, midi: number, lyric = '', groupId?: string): StudioNote {
  seq += 1;
  return { id: `r${seq}`, start, length, midi, lyric, pinyin: '', groupId: groupId ?? `rg${seq}` };
}

function studioDoc(...notes: StudioNote[]): StudioDoc {
  return {
    ...emptyDoc('rewrite-flow'),
    ticksPerBeat: 480,
    tracks: [emptyVocalTrack('vocal', { id: 'v1', stepTick: 30, notes })],
  };
}

const FULL = { from: 0, to: Number.MAX_SAFE_INTEGER };

function readLane(doc: StudioDoc, resolve?: SyllableResolver) {
  const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to, 'v1'), 10);
  const key = segmentPhonemeSequenceKey(segment!);
  const stored = key ? findVocalTrack(doc, 'v1')?.phonemeSequences?.[key] : undefined;
  const detailed = buildSegmentPayloadDetailed(segment!, resolve, {
    language: 'zh', trackLanguage: 'zh',
    ...(stored ? { sequencePositions: stored } : {}),
  });
  const groups = groupViews(segment!, detailed.payload.syllables, detailed.payload.members);
  const lane = phrasePhonemeLane(groups, segment!.notes, detailed.payload, detailed.plan, { language: 'zh', trackLanguage: 'zh' });
  return { segment: segment!, payload: detailed.payload, plan: detailed.plan, groups, ...lane };
}

type Lane = ReturnType<typeof readLane>;

function positionsOf(lane: Lane): number[] {
  return [lane.headBoundary.positionSec, ...lane.boundaries.map((b) => b.positionSec), lane.tailBoundary.positionSec];
}

function unitSyncOf(lane: Lane, full: readonly number[]) {
  const out: Array<{ carrierId: string; durations: number[] }> = [];
  let cursor = 0;
  lane.groups.forEach((group, gi) => {
    const size = lane.payload.syllables[gi]!.phonemes.length;
    if (!group.rest && group.ids[0]) {
      out.push({
        carrierId: group.ids[0],
        durations: Array.from({ length: size }, (_, k) => full[cursor + k + 1]! - full[cursor + k]!),
      });
    }
    cursor += size;
  });
  return out;
}

function applyPositions(doc: StudioDoc, lane: Lane, targetPositions: readonly number[], head = lane.headBoundary.positionSec, tail = lane.tailBoundary.positionSec): StudioDoc {
  const fullSeq = [head, ...targetPositions, tail];
  const key = segmentPhonemeSequenceKey(lane.segment)!;
  return setPhonemeSequencePositions(doc, key, fullSeq, 'v1', unitSyncOf(lane, fullSeq));
}

/** 与 studio.rewritePhoneme 相同的纯函数调用顺序（显式序列位置保持整段时长不变）。 */
function runRewriteFlow(
  doc: StudioDoc,
  lane: Lane,
  blockIndex: number,
  nextToken: string,
  resolve?: SyllableResolver,
): StudioDoc {
  const block = lane.blocks[blockIndex]!;
  const carrierId = block.carrierId!;
  const groupIndex = block.groupIndex;
  const group = lane.groups[groupIndex]!;
  let localIndex = 0;
  for (const b of lane.blocks) {
    if (b === block) break;
    if (b.groupIndex === groupIndex) localIndex += 1;
  }
  const unitDurations = lane.blocks.filter((b) => b.groupIndex === groupIndex).map((b) => b.durSec);
  const targetPositions = positionsOf(lane);

  let next = rewriteGroupPhonemeToken(doc, {
    carrierId,
    tokenIndex: localIndex,
    token: nextToken,
    basePhonemes: [...group.phonemes],
    language: lane.payload.syllables[groupIndex]?.language,
    automationDurations: unitDurations,
  }, 'v1');
  const key = segmentPhonemeSequenceKey(lane.segment)!;
  next = setPhonemeSequencePositions(next, key, targetPositions, 'v1', unitSyncOf(lane, targetPositions));
  const l2 = readLane(next, resolve);
  expect(l2.blocks.length).toBe(lane.blocks.length);
  return next;
}

describe('跨休止边界偏移 + 音素 token 重写的时长保持组合流程', () => {
  function restSplitFixture() {
    const a = {
      ...mk(480, 720, 60, '先', 'ga'), pinyin: 'xian',
      syllable: { phonemes: ['zh/x', 'zh/ian'], language: 'zh' },
    };
    const r = mk(1200, 480, 60, '', 'rest1');
    const b = {
      ...mk(1680, 960, 62, '扫', 'gb'), pinyin: 'sao',
      syllable: { phonemes: ['zh/s', 'zh/ao'], language: 'zh' },
    };
    const c = {
      ...mk(2640, 960, 64, '好', 'gc'), pinyin: 'hao',
      syllable: { phonemes: ['zh/h', 'zh/ao'], language: 'zh' },
    };
    return studioDoc(a, r, b, c);
  }

  it('voiced|SP 与 SP|voiced 边界可跨音符/休止调整，松手后渲染时长与 UI 块同源', () => {
    const doc = restSplitFixture();
    const lane = readLane(doc);
    expect(lane.blocks.map((b) => b.token)).toEqual([
      'zh/x', 'zh/ian', 'SP', 'zh/s', 'zh/ao', 'zh/h', 'zh/ao',
    ]);
    const unlocked = lane.boundaries.map((b, i) => ({ b, i })).filter(({ b }) => !b.locked);
    const positions = lane.blocks.map((b) => b.startSec);
    const restIndex = lane.blocks.findIndex((b) => b.rest);
    expect(restIndex).toBeGreaterThan(0);
    // 休止块左侧边界（voiced|SP）与右侧边界（SP|voiced）均可拖
    expect(lane.boundaries[restIndex - 1]!.locked).toBe(false);
    expect(lane.boundaries[restIndex]!.locked).toBe(false);

    const leftBoundary = lane.boundaries[restIndex - 1]!;
    const originalPositions = lane.boundaries.map((b) => b.positionSec);
    const desired = leftBoundary.minPositionSec + (leftBoundary.maxPositionSec - leftBoundary.minPositionSec) * 0.3;
    const nextDoc = applyPositions(doc, lane, originalPositions.map((p, i) => (i === restIndex - 1 ? desired : p)));
    const next = readLane(nextDoc);
    expect(next.boundaries[restIndex - 1]!.positionSec).toBeCloseTo(desired, 7);
    // 其余边界未被连带改变
    originalPositions.forEach((p, i) => {
      if (i !== restIndex - 1) expect(next.boundaries[i]!.positionSec).toBeCloseTo(p, 7);
    });
    // 段总时长守恒、渲染 phonemeDurations 与 lane 块一致
    expect(next.blocks[next.blocks.length - 1]!.startSec + next.blocks[next.blocks.length - 1]!.durSec)
      .toBeCloseTo(lane.blocks[lane.blocks.length - 1]!.startSec + lane.blocks[lane.blocks.length - 1]!.durSec, 8);
    const layout = buildPhrasePhonemeLayout(next.segment.notes, next.payload, { language: 'zh' });
    const audioDurs = trimEdgePhonemes(layout.phonemeDurations, layout.headPadSeconds > 0 ? 1 : 0, layout.tailPadSeconds > 0 ? 1 : 0)!;
    next.blocks.forEach((blk, j) => expect(audioDurs[j]!).toBeCloseTo(blk.durSec, 8));
    expect(unlocked.length).toBeGreaterThan(0);
    expect(positions.length).toBe(lane.blocks.length);
  });

  it('非平凡跨边界偏移下重写音素（改前缀/去前缀/改本体），整段所有音素时长保持且标签显隐正确', () => {
    const doc = restSplitFixture();
    const baseLane = readLane(doc);
    // 先制造包含 'next'、'head' 的复杂用户偏移
    const positions = baseLane.boundaries.map((b) => b.positionSec);
    const first = baseLane.boundaries[0]!;
    positions[0] = first.minPositionSec + (first.maxPositionSec - first.minPositionSec) * 0.25;
    const secondBoundary = baseLane.boundaries[3]!;
    positions[3] = secondBoundary.minPositionSec + (secondBoundary.maxPositionSec - secondBoundary.minPositionSec) * 0.7;
    const editedDoc = applyPositions(doc, baseLane, positions);
    const editedLane = readLane(editedDoc);

    for (const [blockIndex, nextToken] of [[0, 'en/ɕ'], [3, 's'], [1, 'zh/a'], [4, 'en/oʊ']] as const) {
      const before = readLane(editedDoc);
      const nextDoc = runRewriteFlow(editedDoc, before, blockIndex, nextToken);
      const after = readLane(nextDoc);
      after.blocks.forEach((blk, j) => {
        expect(blk.startSec).toBeCloseTo(before.blocks[j]!.startSec, 7);
        expect(blk.durSec).toBeCloseTo(before.blocks[j]!.durSec, 7);
      });
      const expectedToken = nextToken.trim();
      expect(after.blocks[blockIndex]!.token).toBe(expectedToken);
      // 单元 language 保持 zh；带 en/ 前缀的块标签显前缀，zh/ 或无前缀只显本体
      expect(after.payload.syllables[after.blocks[blockIndex]!.groupIndex]!.language).toBe('zh');
      const label = phonemeDisplayLabel(expectedToken, 'zh');
      const { prefix, name } = splitPhonemeTokenPrefix(expectedToken);
      if (prefix && prefix !== 'zh') expect(label).toBe(`${prefix}/${name}`);
      else expect(label).toBe(name);

      // 渲染 state 时长同步保持
      const layout = buildPhrasePhonemeLayout(after.segment.notes, after.payload, { language: 'zh' });
      const audioDurs = trimEdgePhonemes(layout.phonemeDurations, layout.headPadSeconds > 0 ? 1 : 0, layout.tailPadSeconds > 0 ? 1 : 0)!;
      after.blocks.forEach((blk, j) => expect(audioDurs[j]!).toBeCloseTo(blk.durSec, 8));
    }
  });

  it('尚未物化 syllable 的解析歌词组也可重写：物化后替换对应音素并保留原时长', () => {
    const a = mk(0, 960, 60, '你', 'ga');
    const b = mk(960, 960, 62, '好', 'gb');
    let doc = studioDoc(a, b);
    doc = applySyllableUnits(doc, [
      { noteIds: [b.id], phonemes: ['zh/h', 'zh/ao'], language: 'zh' },
    ], 'v1');
    const resolve: SyllableResolver = (lyric) =>
      lyric === '你' ? { pinyin: 'ni', tokens: ['zh/n', 'zh/i'], unknown: false } : { pinyin: lyric, tokens: ['SP'], unknown: true };
    const lane = readLane(doc, resolve);
    // 第一组（来自 resolver，未落盘 syllable）在流中先物化再重写（对应 ensureItemSyllables）
    const materialized = applySyllableUnits(doc, [{
      noteIds: [a.id],
      phonemes: [...lane.groups[0]!.phonemes],
      language: lane.payload.syllables[0]!.language,
    }], 'v1');
    const lane1 = readLane(materialized, resolve);
    const targetBlockIndex = lane1.blocks.findIndex((blk) => blk.groupIndex === 0 && blk.token === 'zh/n');
    const nextDoc = runRewriteFlow(materialized, lane1, targetBlockIndex, 'en/n', resolve);
    const next = readLane(nextDoc, resolve);
    expect(next.blocks[targetBlockIndex]!.token).toBe('en/n');
    next.blocks.forEach((blk, j) => expect(blk.durSec).toBeCloseTo(lane1.blocks[j]!.durSec, 7));
  });

  it('句首/句尾外边缘有用户偏移时重写首末单元音素：首尾与内部边界位置、所有块时长全部保持', () => {
    const a = {
      ...mk(480, 960, 60, '先', 'ga'), pinyin: 'xian',
      syllable: { phonemes: ['zh/x', 'zh/ian'], language: 'zh' },
    };
    const b = {
      ...mk(1440, 960, 62, '扫', 'gb'), pinyin: 'sao',
      syllable: { phonemes: ['zh/s', 'zh/ao'], language: 'zh' },
    };
    const doc = studioDoc(a, b);
    const lane = readLane(doc);
    expect(lane.headBoundary.locked).toBe(false);
    expect(lane.tailBoundary.locked).toBe(false);

    const headTarget = lane.headBoundary.minPositionSec + (lane.headBoundary.maxPositionSec - lane.headBoundary.minPositionSec) * 0.3;
    const tailTarget = lane.tailBoundary.minPositionSec + (lane.tailBoundary.maxPositionSec - lane.tailBoundary.minPositionSec) * 0.65;
    const moved = applyPositions(doc, lane, lane.boundaries.map((x) => x.positionSec), headTarget, tailTarget);
    const movedLane = readLane(moved);
    expect(movedLane.headBoundary.positionSec).toBeCloseTo(headTarget, 7);
    expect(movedLane.tailBoundary.positionSec).toBeCloseTo(tailTarget, 7);

    // 重写首单元与末单元的音素
    const firstBlockIdx = 0;
    const afterHead = readLane(runRewriteFlow(moved, movedLane, firstBlockIdx, 'en/ɕ'));
    afterHead.blocks.forEach((blk, j) => {
      expect(blk.startSec).toBeCloseTo(movedLane.blocks[j]!.startSec, 7);
      expect(blk.durSec).toBeCloseTo(movedLane.blocks[j]!.durSec, 7);
    });
    expect(afterHead.headBoundary.positionSec).toBeCloseTo(movedLane.headBoundary.positionSec, 7);
    expect(afterHead.tailBoundary.positionSec).toBeCloseTo(movedLane.tailBoundary.positionSec, 7);

    const lastBlockIdx = afterHead.blocks.length - 1;
    const afterTail = readLane(runRewriteFlow(runRewriteFlow(moved, movedLane, firstBlockIdx, 'en/ɕ'), afterHead, lastBlockIdx, 'en/ɔ'));
    afterTail.blocks.forEach((blk, j) => {
      expect(blk.startSec).toBeCloseTo(movedLane.blocks[j]!.startSec, 7);
      expect(blk.durSec).toBeCloseTo(movedLane.blocks[j]!.durSec, 7);
    });
    expect(afterTail.headBoundary.positionSec).toBeCloseTo(movedLane.headBoundary.positionSec, 7);
    expect(afterTail.tailBoundary.positionSec).toBeCloseTo(movedLane.tailBoundary.positionSec, 7);
  });
});
