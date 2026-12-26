/**
 * omni-score 纯文档内核测试（timeline / doc-ops / edge-padding / segment / fingerprint）。
 * 全部在 Node 环境直接 import `omni-score` 入口（零 React / DOM）。
 */
import { describe, expect, it } from 'vitest';
import {
  PADDING_BASE,
  REST_PHONEME,
  buildPhrasePhonemeLayout,
  buildSegmentPayload,
  buildSegmentPayloadDetailed,
  cropEdgeSamples,
  defaultFingerprint,
  deleteNotes,
  docSpan,
  emptyDoc,
  emptyVocalTrack,
  fillLyrics,
  groupViews,
  mergeSelection,
  notesInBox,
  phonemeBlocks,
  phrasePhonemeBlocks,
  phrasePhonemeLane,
  planPhraseBoundaryOffset,
  setUserBoundaryOffsets,
  phonemeUnitSignature,
  playbackWindow,
  resolveTimeline,
  resizeNote,
  secToTick,
  setLyric,
  setPinyin,
  shiftNotes,
  snapTick,
  splitSelection,
  splitSegments,
  tickToSec,
  trimEdgePhonemes,
  type SegmentPayload,
  type StudioDoc,
  type StudioNote,
  type SyllableResolver,
} from '../src/index';
import { canStartNoteResize } from '../src/react/types';

let seq = 0;

/** 固定 id/groupId 的音符构造（不依赖 noteId 的随机性）。 */
function mk(start: number, length: number, midi: number, lyric = '', groupId?: string): StudioNote {
  seq += 1;
  return { id: `t${seq}`, start, length, midi, lyric, pinyin: '', groupId: groupId ?? `g${seq}` };
}

function studioDoc(...notes: StudioNote[]): StudioDoc {
  return {
    ...emptyDoc('fixture'),
    ticksPerBeat: 480,
    tracks: [emptyVocalTrack('vocal', { id: 'v1', stepTick: 30, notes })],
  };
}

function notesOf(doc: StudioDoc): StudioNote[] {
  const track = doc.tracks[0];
  return track?.kind === 'vocal' ? track.notes : [];
}

const FULL = { from: 0, to: Number.MAX_SAFE_INTEGER };

const table = { ni: ['zh/n', 'zh/i'], lv: ['zh/l', 'zh/v'], hao: ['zh/h', 'zh/ao'] };
const READINGS: Record<string, string> = { 你: 'nǐ', 好: 'hǎo', 绿: 'lǜ' };
const resolver: SyllableResolver = (lyric, pinyin) => {
  const raw = pinyin || READINGS[lyric] || lyric;
  const key = raw === 'nǐ' ? 'ni' : raw === 'hǎo' ? 'hao' : raw === 'lǜ' ? 'lv' : raw;
  const tokens = table[key as keyof typeof table] ?? null;
  return { pinyin: key, tokens: tokens ?? [], unknown: tokens === null };
};

describe('tick ↔ second', () => {
  it('converts both ways at the doc tempo', () => {
    expect(tickToSec(480, 120, 480)).toBeCloseTo(0.5, 9);
    expect(tickToSec(0, 120, 480)).toBe(0);
    expect(secToTick(0.5, 120, 480)).toBeCloseTo(480, 9);
    expect(tickToSec(480, 60, 480)).toBeCloseTo(1, 9);
  });

  it('snaps to the grid and treats division<=0 as off', () => {
    expect(snapTick(250, 480, 4)).toBe(240);
    expect(snapTick(250, 480, 16)).toBe(240);
    expect(snapTick(250, 480, 0)).toBe(250);
  });
});

describe('playback window', () => {
  it('plays a selection at its absolute position', () => {
    expect(playbackWindow({
      totalSeconds: 3,
      tempo: 120,
      ticksPerBeat: 480,
      selection: { from: 960, to: 1920 },
      currentSec: 2,
    })).toEqual({ fromSec: 1, toSec: 2 });
  });

  it('resumes from the playhead and restarts at the end', () => {
    const base = { totalSeconds: 3, tempo: 120, ticksPerBeat: 480, selection: null };
    expect(playbackWindow({ ...base, currentSec: 1.25 })).toEqual({ fromSec: 1.25, toSec: 3 });
    expect(playbackWindow({ ...base, currentSec: 3 })).toEqual({ fromSec: 0, toSec: 3 });
  });
});

describe('timeline resolution', () => {
  it('drops the later overlapping note as if it never existed', () => {
    const first = mk(0, 480, 60, '苗');
    const intruder = mk(240, 480, 62, '早');
    const resolved = resolveTimeline(studioDoc(first, intruder), FULL.from, FULL.to);
    expect(resolved.dropped).toEqual([intruder.id]);
    expect(resolved.notes.map((n) => n.lyric)).toEqual(['苗']);
    expect(resolved.notes.at(-1)?.endTick).toBe(480);
  });

  it('fills the gap with a synthetic rest note', () => {
    const first = mk(0, 480, 60, 'a');
    const later = mk(1440, 480, 62, 'c');
    const resolved = resolveTimeline(studioDoc(first, later), FULL.from, FULL.to);
    expect(resolved.dropped).toEqual([]);
    expect(resolved.notes.map((n) => n.rest)).toEqual([false, true, false]);
    expect(resolved.notes[1].synthetic).toBe(true);
    expect(resolved.notes[1].durSec).toBeCloseTo(1, 9);
  });

  it('空隙休止继承相邻实音的音高：ph_midi 不能是 0', () => {
    const first = mk(0, 480, 60, 'a');
    const later = mk(1440, 480, 62, 'c');
    const resolved = resolveTimeline(studioDoc(first, later), FULL.from, FULL.to);
    expect(resolved.notes[1].synthetic).toBe(true);
    expect(resolved.notes[1].midi).toBe(60);
  });

  it('keeps a drag group voiced on its carrier note only', () => {
    const carrier = mk(0, 480, 60, '长', 'group');
    const held = mk(480, 480, 62, '', 'group');
    const resolved = resolveTimeline(studioDoc(carrier, held), FULL.from, FULL.to);
    expect(resolved.notes.map((n) => n.rest)).toEqual([false, false]);
    expect(resolved.notes.map((n) => n.lyric)).toEqual(['长', '']);
    expect(resolved.notes.map((n) => n.groupId)).toEqual(['group', 'group']);
  });

  it('treats an empty-lyric group as silence', () => {
    const a = mk(0, 480, 60, '', 'silent');
    const b = mk(480, 480, 60, '', 'silent');
    const resolved = resolveTimeline(studioDoc(a, b), FULL.from, FULL.to);
    expect(resolved.notes.every((n) => n.rest)).toBe(true);
  });

  it('limits the sequence to the selection window and anchors seconds at the window start', () => {
    const inside = mk(960, 480, 60, 'a');
    const outside = mk(4800, 480, 62, 'b');
    const resolved = resolveTimeline(studioDoc(outside, inside), 900, 1500);
    expect(resolved.notes.map((n) => n.id)).toEqual(['gap:900', inside.id]);
    expect(resolved.notes[0].synthetic).toBe(true);
    expect(resolved.notes[1].startSec).toBeCloseTo(0.0625, 9);
    expect(resolved.notes[1].startTick).toBe(960);
  });
});

describe('segment splitting', () => {
  it('cuts only at rests reaching the threshold', () => {
    const a = mk(0, 480, 60, 'a');
    const b = mk(2400, 480, 60, 'b');
    const segments = splitSegments(resolveTimeline(studioDoc(a, b), FULL.from, FULL.to), 1);
    expect(segments).toHaveLength(2);
    expect(segments[0].notes.map((n) => n.lyric)).toEqual(['a']);
    expect(segments[1].notes.map((n) => n.lyric)).toEqual(['b']);
    expect(segments[0].headPadSeconds).toBeCloseTo(PADDING_BASE, 9);
    expect(segments[0].tailPadSeconds).toBeCloseTo(PADDING_BASE, 9);
    expect(segments[0].startTick).toBe(0);
    expect(segments[0].endTick).toBe(480);
    expect(segments[0].endSec - segments[0].startSec).toBeCloseTo(0.5, 9);
    expect(segments[1].startSec).toBeCloseTo(2.5, 9);
    expect(segments[1].endSec - segments[1].startSec).toBeCloseTo(0.5, 9);
  });

  it('断段阈值取 max(paddingGap, ρ+λ)：λ 可被 layout 覆盖', () => {
    const layout = { lambdaOf: () => 0.2 };
    const cut = splitSegments(resolveTimeline(studioDoc(mk(0, 480, 60, '你'), mk(800, 480, 60, '好')), FULL.from, FULL.to), 0.2, layout);
    expect(cut).toHaveLength(2);
    expect(cut[1].headPadSeconds).toBeCloseTo(0.2, 9);
    const keep = splitSegments(resolveTimeline(studioDoc(mk(0, 480, 60, '你'), mk(720, 480, 60, '好')), FULL.from, FULL.to), 0.2, layout);
    expect(keep).toHaveLength(1);
    expect(keep[0].notes).toHaveLength(3);
  });

  it('keeps short gaps inside one segment', () => {
    const a = mk(0, 480, 60, 'a');
    const b = mk(960, 480, 60, 'b');
    const segments = splitSegments(resolveTimeline(studioDoc(a, b), FULL.from, FULL.to), 1);
    expect(segments).toHaveLength(1);
    expect(segments[0].notes).toHaveLength(3);
  });

  it('produces no task for pure silence', () => {
    const segments = splitSegments(resolveTimeline(studioDoc(mk(0, 4800, 60)), FULL.from, FULL.to), 1);
    expect(segments).toEqual([]);
  });
});

describe('edge padding helpers', () => {
  it('裁剪波形与逐音素时长，回到段时长', () => {
    const samples = Float32Array.from({ length: 1000 }, (_, i) => i);
    const cropped = cropEdgeSamples(samples, 1000, PADDING_BASE, PADDING_BASE);
    expect(cropped.length).toBe(800);
    expect(cropped[0]).toBe(100);
    expect(cropped[cropped.length - 1]).toBe(899);
    expect(cropEdgeSamples(samples, 1000, 0, 0)).toBe(samples);
    expect(trimEdgePhonemes([0.1, 0.1, 0.4, 0.1], 1, 1)).toEqual([0.1, 0.4]);
    expect(trimEdgePhonemes([0.1, 0.4], 1, 0)).toEqual([0.4]);
    expect(trimEdgePhonemes([0.2], 1, 1)).toEqual([0.2]);
    expect(trimEdgePhonemes(null, 1, 1)).toBeNull();
  });

  it('乐句默认补首尾 SP：DS 词收首声母、韵母精确落在拍点、逐词预算守恒', () => {
    const a = mk(0, 480, 60, '你');
    const b = mk(480, 480, 62, '好');
    const [segment] = splitSegments(resolveTimeline(studioDoc(a, b), FULL.from, FULL.to), 1);
    const resolver: SyllableResolver = (lyric) => (
      lyric === '你'
        ? { pinyin: 'ni', tokens: ['zh/n', 'zh/i'], unknown: false }
        : { pinyin: 'hao', tokens: ['zh/h', 'zh/ao'], unknown: false }
    );
    const payload = buildSegmentPayload(segment, resolver);
    const layout = buildPhrasePhonemeLayout(segment.notes, payload);

    expect(layout.headPadSeconds).toBeCloseTo(PADDING_BASE, 9);
    expect(layout.tailPadSeconds).toBeCloseTo(PADDING_BASE, 9);
    expect(layout.notes.map((n) => [n.rest, n.duration])).toEqual([
      [true, 0.1], [false, 0.5], [false, 0.5], [true, 0.1],
    ]);
    expect(layout.phonemes.map((p) => p.token)).toEqual(['SP', 'zh/n', 'zh/i', 'zh/h', 'zh/ao', 'SP']);
    // 头 SP 词收首声母 n；i 与下一声母 h 同词；ao 与尾 SP 各自成词
    expect(layout.groups).toEqual([
      { phonemes: 2, notes: 1 },
      { phonemes: 2, notes: 1 },
      { phonemes: 1, notes: 1 },
      { phonemes: 1, notes: 1 },
    ]);

    // 每组音素时长之和 = 该组覆盖音符总预算（累计起点对齐下一主音符起点）
    let noteCursor = 0;
    let phCursor = 0;
    let elapsed = 0;
    for (const group of layout.groups) {
      const budget = layout.notes.slice(noteCursor, noteCursor + group.notes).reduce((sum, n) => sum + n.duration, 0);
      let groupSum = 0;
      for (let k = 0; k < group.phonemes; k += 1) groupSum += layout.phonemeDurations[phCursor + k]!;
      expect(groupSum).toBeCloseTo(budget, 9);
      elapsed += groupSum;
      noteCursor += group.notes;
      phCursor += group.phonemes;
    }
    // 韵母 zh/i（音素下标 2）在头组之后开始 → 恰为 wire 0.1s = 首音符拍点（边距起点之后）
    const startOf = (token: string): number => {
      const idx = layout.phonemes.findIndex((p) => p.token === token);
      return layout.phonemeDurations.slice(0, idx).reduce((sum, value) => sum + value, 0);
    };
    expect(startOf('zh/i')).toBeCloseTo(0.1, 9);
    // 韵母 zh/ao 落在第二音符起点（头边距 0.1 + 首音符 0.5 = 0.6）
    expect(startOf('zh/ao')).toBeCloseTo(0.6, 9);
    expect(phCursor).toBe(layout.phonemes.length);
    // 时长预测回传时裁掉首尾各 1 个边距 SP 音素，剩余即未垫音素序列
    expect(trimEdgePhonemes(layout.phonemeDurations, 1, 1)).toHaveLength(4);
  });

  it('段首/段尾已是休止时不叠补边距，拖音组音符预算覆盖完整', () => {
    const r0 = mk(0, 240, 60, '');
    const a = mk(240, 240, 60, '你');
    const aTail = mk(480, 240, 62, '', a.groupId);
    const endRest = mk(720, 240, 62, '');
    const [segment] = splitSegments(resolveTimeline(studioDoc(r0, a, aTail, endRest), FULL.from, FULL.to), 1);
    const resolver: SyllableResolver = () => ({ pinyin: 'ni', tokens: ['zh/n', 'zh/i'], unknown: false });
    const payload = buildSegmentPayload(segment, resolver);
    const layout = buildPhrasePhonemeLayout(segment.notes, payload);
    expect(layout.headPadSeconds).toBe(0);
    expect(layout.tailPadSeconds).toBe(0);
    expect(layout.phonemes.map((p) => p.token)).toEqual(['SP', 'zh/n', 'zh/i', 'SP']);
    expect(layout.groups).toEqual([
      { phonemes: 2, notes: 1 }, // 原有首休止 SP 同样收首声母 n，n 在首唱音符拍点前结束
      { phonemes: 1, notes: 2 }, // [i] 词覆盖拖音两音符，时长预算为两音符之和
      { phonemes: 1, notes: 1 },
    ]);
    expect(layout.notes[1]!.duration + layout.notes[2]!.duration).toBeCloseTo(0.5, 9);
    expect(layout.phonemeDurations.reduce((sum, v) => sum + v, 0)).toBeCloseTo(1.0, 9);
  });
});

describe('phrasePhonemeBlocks', () => {
  it('首声母在音符起点之前、韵母精确对齐首音符拍点，后续声母收于下一拍前', () => {
    const a = { ...mk(480, 480, 60, '心'), pinyin: 'xin', syllable: { phonemes: ['x', 'in'], language: 'zh' } };
    const b = { ...mk(960, 480, 62, '跳'), pinyin: 'tiao', syllable: { phonemes: ['t', 'iao'], language: 'zh' } };
    const [segment] = splitSegments(resolveTimeline(studioDoc(a, b), FULL.from, FULL.to), 1);
    const payload = buildSegmentPayload(segment!, undefined);
    const groups = groupViews(segment!, payload.syllables, payload.members);
    const blocks = phrasePhonemeBlocks(groups, segment!.notes, payload);
    expect(blocks.map((blk) => blk.token)).toEqual(['x', 'in', 't', 'iao']);
    expect(blocks).toHaveLength(4);
    // 首声母 x 完全位于音符起点（段体相对 0）之前，且恰好收在拍点上
    expect(blocks[0]!.startSec).toBeLessThan(0);
    expect(blocks[0]!.startSec + blocks[0]!.durSec).toBeCloseTo(0, 9);
    // 韵母 in 起点精确对齐音符起点 0
    expect(blocks[1]!.startSec).toBeCloseTo(0, 9);
    // 下一音节声母 t 随前词结束于跳音符起点之前；韵母 iao 对齐跳音符起点
    const secondStart = segment!.notes[1]!.startSec;
    expect(blocks[2]!.startSec + blocks[2]!.durSec).toBeCloseTo(secondStart, 9);
    expect(blocks[3]!.startSec).toBeCloseTo(secondStart, 9);
    // 最后一个未垫音素收在段体末（段尾 SP 不挤进未垫序列）
    expect(blocks[3]!.startSec + blocks[3]!.durSec).toBeCloseTo(segment!.endSec - segment!.startSec, 9);
  });
});

describe('DS 词时间线音素边界拖拽（松手落点 = 预览落点）', () => {
  function phraseFixture() {
    const a = {
      ...mk(480, 960, 60, '先'), pinyin: 'xian', groupId: 'ga',
      syllable: { phonemes: ['zh/x', 'zh/ian'], language: 'zh' },
    };
    const b = {
      ...mk(1440, 480, 62, '扫'), pinyin: 'sao', groupId: 'gb',
      syllable: { phonemes: ['zh/s', 'zh/t', 'zh/ao'], language: 'zh' },
    };
    const c = {
      ...mk(1920, 720, 64, '好'), pinyin: 'hao', groupId: 'gc',
      syllable: { phonemes: ['zh/h', 'zh/ao'], language: 'zh' },
    };
    return { doc: studioDoc(a, b, c), ids: [a.id, b.id, c.id] };
  }

  function readLane(doc: StudioDoc) {
    const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to), 10);
    const detailed = buildSegmentPayloadDetailed(segment!, undefined, { language: 'zh' });
    const groups = groupViews(segment!, detailed.payload.syllables, detailed.payload.members);
    const lane = phrasePhonemeLane(groups, segment!.notes, detailed.payload, detailed.plan, { language: 'zh' });
    return { segment: segment!, payload: detailed.payload, plan: detailed.plan, groups, ...lane };
  }

  function commitOffset(doc: StudioDoc, trackId: string | undefined, lane: ReturnType<typeof readLane>, index: number, desired: number): StudioDoc {
    const edit = planPhraseBoundaryOffset(
      lane.groups, lane.segment.notes, lane.payload, lane.plan, index, desired, { language: 'zh' },
    );
    expect(edit).not.toBeNull();
    return setUserBoundaryOffsets(doc, [edit!], trackId);
  }

  it('全部非休止相邻边界均可拖（含声母｜韵母与跨词拍点边界）；松手落点精确且只改相邻两音素', () => {
    const { doc } = phraseFixture();
    const lane = readLane(doc);
    // 音素序列：x, ian, s, t, ao, h, ao（7 个未垫块、6 条边界）
    expect(lane.blocks.map((b) => b.token)).toEqual(['zh/x', 'zh/ian', 'zh/s', 'zh/t', 'zh/ao', 'zh/h', 'zh/ao']);
    expect(lane.boundaries.map((b) => b.locked)).toEqual([false, false, false, false, false, false]);

    const originalStarts = lane.blocks.map((b) => b.startSec);
    // 默认（无用户偏移）下仍保持 DS 词基线：韵母起点精确对齐主音符拍点（段内相对秒）
    expect(lane.blocks[1]!.startSec).toBeCloseTo(0, 9);
    expect(lane.blocks[4]!.startSec).toBeCloseTo(lane.segment.notes[1]!.startSec, 9);
    expect(lane.blocks[6]!.startSec).toBeCloseTo(lane.segment.notes[2]!.startSec, 9);

    for (const index of [0, 1, 2, 3, 4, 5]) {
      const { minPositionSec, maxPositionSec, positionSec } = lane.boundaries[index]!;
      expect(maxPositionSec - minPositionSec).toBeGreaterThan(0.01);
      expect(minPositionSec).toBeLessThanOrEqual(positionSec);
      expect(positionSec).toBeLessThanOrEqual(maxPositionSec);
      for (const frac of [0, 0.17, 0.5, 0.83, 1]) {
        const desired = minPositionSec + (maxPositionSec - minPositionSec) * frac;
        const nextDoc = commitOffset(doc, 'v1', lane, index, desired);
        const next = readLane(nextDoc);
        const movedEnd = next.blocks[index]!.startSec + next.blocks[index]!.durSec;
        expect(movedEnd).toBeCloseTo(desired, 8);
        expect(next.blocks[index + 1]!.startSec).toBeCloseTo(desired, 8);
        // 除 i、i+1 外所有块的位置与时长严格不变
        for (let j = 0; j < lane.blocks.length; j += 1) {
          if (j === index || j === index + 1) continue;
          expect(next.blocks[j]!.startSec).toBeCloseTo(originalStarts[j]!, 9);
          expect(next.blocks[j]!.durSec).toBeCloseTo(lane.blocks[j]!.durSec, 9);
        }
        // 右音素尾端不动，整段总时长守恒
        expect(next.blocks[index + 1]!.startSec + next.blocks[index + 1]!.durSec)
          .toBeCloseTo(lane.blocks[index + 1]!.startSec + lane.blocks[index + 1]!.durSec, 9);
        expect(next.payload.effective.reduce((s, v) => s + v, 0))
          .toBeCloseTo(lane.payload.effective.reduce((s, v) => s + v, 0), 9);
        // 渲染 state 的 phonemeDurations 与界面块时长 1:1 同源
        const renderLayout = buildPhrasePhonemeLayout(next.segment.notes, next.payload, { language: 'zh' });
        const audioDurs = trimEdgePhonemes(
          renderLayout.phonemeDurations,
          renderLayout.headPadSeconds > 0 ? 1 : 0,
          renderLayout.tailPadSeconds > 0 ? 1 : 0,
        )!;
        next.blocks.forEach((blk, j) => expect(audioDurs[j]!).toBeCloseTo(blk.durSec, 9));
      }
    }
  });

  it('连续多次大幅拖动再拖回原位：无累积漂移、偏离随位移线性且不放大', () => {
    const { doc } = phraseFixture();
    const lane = readLane(doc);
    const index = 1;
    const initialPos = lane.boundaries[index]!.positionSec;

    // 在远离原位的大偏移点之间反复切换
    const targets = [
      lane.boundaries[index]!.maxPositionSec,
      lane.boundaries[index]!.minPositionSec,
      initialPos + 0.15,
      initialPos - 0.08,
      initialPos,
    ];
    let currentDoc = doc;
    for (const target of targets) {
      const prev = readLane(currentDoc);
      const desired = Math.min(Math.max(target, prev.boundaries[index]!.minPositionSec), prev.boundaries[index]!.maxPositionSec);
      currentDoc = commitOffset(currentDoc, 'v1', prev, index, desired);
      const next = readLane(currentDoc);
      const landed = next.blocks[index]!.startSec + next.blocks[index]!.durSec;
      expect(landed).toBeCloseTo(desired, 8);
      // 每次只动相邻两块
      for (let j = 0; j < prev.blocks.length; j += 1) {
        if (j === index || j === index + 1) continue;
        expect(next.blocks[j]!.startSec).toBeCloseTo(prev.blocks[j]!.startSec, 9);
      }
    }
    // 回到原位后用户层键被清理、音素条完全复位
    const restored = readLane(currentDoc);
    restored.blocks.forEach((blk, j) => {
      expect(blk.startSec).toBeCloseTo(lane.blocks[j]!.startSec, 8);
      expect(blk.durSec).toBeCloseTo(lane.blocks[j]!.durSec, 8);
    });
    const editedNotes = notesOf(currentDoc);
    for (const note of editedNotes) expect(note.syllable?.user).toBeUndefined();

    // 同一起点上移动 Δ 与 2Δ：实际边界位移严格为 Δ 与 2Δ（偏离不随移动幅度放大）
    for (const delta of [0.03, 0.06, 0.12]) {
      const target = Math.min(Math.max(initialPos + delta, lane.boundaries[index]!.minPositionSec), lane.boundaries[index]!.maxPositionSec);
      const moved = readLane(commitOffset(doc, 'v1', lane, index, target));
      expect(moved.blocks[index]!.startSec + moved.blocks[index]!.durSec - initialPos).toBeCloseTo(target - initialPos, 8);
    }
  });

  it('空隙休止进入音素条时边界位置与 blocks 严格对齐', () => {
    const a = {
      ...mk(0, 480, 60, '你'), syllable: { phonemes: ['zh/n', 'zh/i'], language: 'zh' }, groupId: 'g1',
    };
    const b = {
      ...mk(960, 480, 62, '好'), syllable: { phonemes: ['zh/h', 'zh/ao'], language: 'zh' }, groupId: 'g2',
    };
    const [segment] = splitSegments(resolveTimeline(studioDoc(a, b), FULL.from, FULL.to), 10);
    const detailed = buildSegmentPayloadDetailed(segment!, undefined, { language: 'zh' });
    const groups = groupViews(segment!, detailed.payload.syllables, detailed.payload.members);
    const lane = phrasePhonemeLane(groups, segment!.notes, detailed.payload, detailed.plan, { language: 'zh' });
    for (const boundary of lane.boundaries) {
      if (boundary.locked) {
        expect(boundary.minPositionSec).toBe(boundary.positionSec);
        expect(boundary.maxPositionSec).toBe(boundary.positionSec);
      }
    }
    expect(lane.blocks.some((blk) => blk.rest)).toBe(true);
    for (let i = 0; i < lane.blocks.length - 1; i += 1) {
      expect(lane.boundaries[i]!.positionSec).toBeCloseTo(lane.blocks[i + 1]!.startSec, 12);
    }
  });

  it('休止两侧边界（含跨休止 head/next 键）自由拖动：落点精确、不动其余块且可持久化', () => {
    const a = {
      ...mk(0, 480, 60, '你'), syllable: { phonemes: ['zh/n', 'zh/i'], language: 'zh' }, groupId: 'g1',
    };
    // 480..960 留空，resolveTimeline 自动补 SP 休止块
    const b = {
      ...mk(960, 480, 62, '好'), syllable: { phonemes: ['zh/h', 'zh/ao'], language: 'zh' }, groupId: 'g2',
    };
    const readRestLane = (doc: StudioDoc) => {
      const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to), 10);
      const detailed = buildSegmentPayloadDetailed(segment!, undefined, { language: 'zh' });
      const groups = groupViews(segment!, detailed.payload.syllables, detailed.payload.members);
      const lane = phrasePhonemeLane(groups, segment!.notes, detailed.payload, detailed.plan, { language: 'zh' });
      return { segment: segment!, payload: detailed.payload, plan: detailed.plan, groups, ...lane };
    };
    let doc = studioDoc(a, b);
    const lane0 = readRestLane(doc);
    // 未垫块：[n, i, SP, h, ao] → 4 条边界：n|i、i|SP（next 键）、SP|h（head 键）、h|ao。
    expect(lane0.blocks.map((blk) => blk.token)).toEqual(['zh/n', 'zh/i', 'SP', 'zh/h', 'zh/ao']);
    expect(lane0.boundaries.map((b) => b.locked)).toEqual([false, false, false, false]);
    expect(lane0.boundaries.map((b) => b.key)).toEqual(['0', 'next', 'head', '0']);

    for (const index of [0, 1, 2, 3]) {
      const baseLane = readRestLane(doc);
      const before = baseLane.blocks.map((blk) => ({ start: blk.startSec, dur: blk.durSec }));
      for (const frac of [0, 0.35, 0.75, 1]) {
        const cur = readRestLane(doc);
        const bound = cur.boundaries[index]!;
        const desired = bound.minPositionSec + (bound.maxPositionSec - bound.minPositionSec) * frac;
        const edit = planPhraseBoundaryOffset(cur.groups, cur.segment.notes, cur.payload, cur.plan, index, desired, { language: 'zh' });
        expect(edit).not.toBeNull();
        doc = setUserBoundaryOffsets(doc, [edit!], 'v1');
        const next = readRestLane(doc);
        expect(next.blocks[index]!.startSec + next.blocks[index]!.durSec).toBeCloseTo(desired, 8);
        expect(next.blocks[index + 1]!.startSec).toBeCloseTo(desired, 8);
        for (let j = 0; j < next.blocks.length; j += 1) {
          if (j === index || j === index + 1) continue;
          expect(next.blocks[j]!.startSec).toBeCloseTo(cur.blocks[j]!.startSec, 8);
          expect(next.blocks[j]!.durSec).toBeCloseTo(cur.blocks[j]!.durSec, 8);
        }
        // 渲染端 phonemeDurations 总和守恒，与音符总预算一致
        const layout = buildPhrasePhonemeLayout(next.segment.notes, next.payload, { language: 'zh' });
        expect(layout.phonemeDurations.reduce((s, v) => s + v, 0))
          .toBeCloseTo(layout.notes.reduce((s, n) => s + n.duration, 0), 9);
        expect(layout.phonemeDurations.every((v) => v >= 0)).toBe(true);
      }
      expect(before.length).toBe(5);
    }
  });
});

describe('note resize hit policy', () => {
  it('按下与光标共用同一判定：未选中收拢单选、多选/追加按实际结果判定、与工具无关', () => {
    const rightEdge = 200;
    const inside = rightEdge - 3;
    expect(canStartNoteResize({ pointX: inside, rightEdge, selectionSize: 0, noteSelected: false, additive: false })).toBe(true);
    // 多选中按下未选中的音符 → 非追加会收拢成单选并可改时值
    expect(canStartNoteResize({ pointX: inside, rightEdge, selectionSize: 3, noteSelected: false, additive: false })).toBe(true);
    // 多选中按下已选音符 → 移动整组，不是改时值
    expect(canStartNoteResize({ pointX: inside, rightEdge, selectionSize: 3, noteSelected: true, additive: false })).toBe(false);
    // Shift/Ctrl 切换后只剩该音符选中 → resize
    expect(canStartNoteResize({ pointX: inside, rightEdge, selectionSize: 2, noteSelected: true, additive: true })).toBe(false);
    expect(canStartNoteResize({ pointX: inside, rightEdge, selectionSize: 1, noteSelected: true, additive: true })).toBe(true);
    expect(canStartNoteResize({ pointX: rightEdge - 9, rightEdge, selectionSize: 1, noteSelected: true, additive: false })).toBe(false);
  });
});

describe('doc operations', () => {
  it('merges a selection onto one group and can split it back', () => {
    const a = mk(0, 480, 60, '长');
    const b = mk(480, 480, 62, '长');
    const doc = studioDoc(a, b);
    const merged = mergeSelection(doc, new Set([a.id, b.id]));
    expect(notesOf(merged).map((n) => n.groupId)).toEqual([a.groupId, a.groupId]);
    expect(notesOf(merged).map((n) => n.lyric)).toEqual(['长', '']);
    const resolved = resolveTimeline(merged, FULL.from, FULL.to);
    expect(resolved.notes.every((n) => !n.rest)).toBe(true);

    const split = splitSelection(merged, new Set([a.id, b.id]));
    expect(new Set(notesOf(split).map((n) => n.groupId)).size).toBe(2);
    expect(notesOf(split).map((n) => n.lyric)).toEqual(['长', '']);
  });

  it('refuses to merge a silent selection', () => {
    const a = mk(0, 480, 60);
    const b = mk(480, 480, 60);
    const doc = studioDoc(a, b);
    expect(mergeSelection(doc, new Set([a.id, b.id]))).toBe(doc);
  });

  it('keeps the full trimmed lyric and resets override and syllable', () => {
    const note = mk(0, 480, 60, '你');
    const doc = studioDoc({
      ...note,
      pinyin: 'ni',
      syllable: { phonemes: ['zh/n', 'zh/i'], language: 'zh' },
    });
    const next = setLyric(doc, note.id, '  很好  ');
    expect(notesOf(next)[0].lyric).toBe('很好');
    expect(notesOf(next)[0].pinyin).toBe('');
    expect(notesOf(next)[0].syllable).toBeUndefined();
    expect(setLyric(doc, note.id, note.lyric)).toBe(doc);

    const overridden = setPinyin(doc, note.id, ' Hǎo ');
    expect(notesOf(overridden)[0].pinyin).toBe('hǎo');
    expect(notesOf(overridden)[0].syllable).toBeUndefined();
  });

  it('fills lyrics in timeline order regardless of selection order', () => {
    const a = mk(1000, 480, 60);
    const b = mk(0, 480, 62);
    const doc = studioDoc(a, b);
    const next = fillLyrics(doc, new Set([a.id, b.id]), ['你', '好']);
    expect(notesOf(next).find((n) => n.id === b.id)!.lyric).toBe('你');
    expect(notesOf(next).find((n) => n.id === a.id)!.lyric).toBe('好');
  });

  it('fills full trimmed lyrics without single-char truncation, ignores surplus and keeps uncovered notes', () => {
    const a = mk(0, 480, 60, '旧', 'g1');
    const b = mk(480, 480, 62, '词', 'g2');
    const c = mk(960, 480, 64, '留', 'g3');
    const doc = studioDoc(
      { ...a, pinyin: 'jiu', syllable: { phonemes: ['j', 'iu'], language: 'zh' } },
      { ...b, syllable: { phonemes: ['c', 'i'], language: 'zh' } },
      c,
    );
    const next = fillLyrics(doc, new Set([a.id, b.id, c.id]), [' 很好 ', '呵']);
    expect(notesOf(next).find((n) => n.id === a.id)).toMatchObject({ lyric: '很好', pinyin: '' });
    expect(notesOf(next).find((n) => n.id === a.id)!.syllable).toBeUndefined();
    expect(notesOf(next).find((n) => n.id === b.id)).toMatchObject({ lyric: '呵', pinyin: '' });
    expect(notesOf(next).find((n) => n.id === b.id)!.syllable).toBeUndefined();
    expect(notesOf(next).find((n) => n.id === c.id)).toMatchObject({ lyric: '留', pinyin: '' });
  });

  it('returns the same doc for empty lyrics or empty selection', () => {
    const note = mk(0, 480, 60);
    const doc = studioDoc(note);
    expect(fillLyrics(doc, new Set([note.id]), [])).toBe(doc);
    expect(fillLyrics(doc, new Set<string>(), ['你'])).toBe(doc);
  });

  it('shifts within the midi range and resizes with a one tick floor', () => {
    const note = mk(100, 480, 1);
    const doc = studioDoc(note);
    expect(notesOf(shiftNotes(doc, new Set([note.id]), -50, -2))[0]).toMatchObject({ start: 50, midi: 0 });
    expect(notesOf(resizeNote(doc, note.id, note.start - 10))[0].length).toBe(1);
  });

  it('deletes notes, selects a box and reports the span', () => {
    const a = mk(0, 480, 60);
    const b = mk(1000, 480, 62);
    const c = mk(2000, 480, 72);
    const doc = studioDoc(a, b, c);
    expect(notesOf(deleteNotes(doc, new Set([b.id]))).map((n) => n.id)).toEqual([a.id, c.id]);
    expect(notesInBox(doc, 900, 2100, 60, 80)).toEqual([b.id, c.id]);
    expect(notesInBox(doc, 900, 2100, 70, 80)).toEqual([c.id]);
    expect(docSpan(doc)).toBe(2480);
    expect(docSpan(studioDoc())).toBe(0);
  });
});

/** 中立段契约载荷：syllables/members/unknown/effective/headPadSeconds/tailPadSeconds/curves（不含 UI 视图与合成协议）。 */
describe('segment payload layer', () => {
  const payloadOf = (doc: StudioDoc): { segment: ReturnType<typeof splitSegments>[number]; payload: SegmentPayload } => {
    const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to), 1);
    const payload = buildSegmentPayload(segment, resolver, { language: 'zh' });
    return { segment, payload };
  };

  it('emits only contract fields (no UI views or derivable totals)', () => {
    const notes = [mk(0, 480, 60, '你')];
    const { payload } = payloadOf(studioDoc(...notes));
    expect(Object.keys(payload).sort()).toEqual([
      'baseEffective',
      'curves',
      'effective',
      'headPadSeconds',
      'members',
      'syllables',
      'tailPadSeconds',
      'unknown',
      'userOffsets',
    ]);
  });

  it('maps a drag group onto both member notes', () => {
    const notes = [mk(0, 480, 60, '你', 'drag'), mk(480, 480, 62, '', 'drag')];
    const { segment, payload } = payloadOf(studioDoc(...notes));
    const views = groupViews(segment, payload.syllables, payload.members);
    expect(views).toHaveLength(1);
    expect(views[0].ids).toEqual([notes[0].id, notes[1].id]);
    expect(views[0].lyric).toBe('你');
    expect(views[0].phonemes).toEqual(['zh/n', 'zh/i']);
    expect(views[0].startSec).toBeCloseTo(0, 9);
    expect(views[0].endSec).toBeCloseTo(1, 9);
    expect(views[0].rest).toBe(false);
  });

  it('marks rests with the SP phoneme and keeps groups aligned', () => {
    const notes = [mk(0, 480, 60, '你'), mk(960, 480, 60, '好')];
    const { segment, payload } = payloadOf(studioDoc(...notes));
    expect(payload.syllables.filter((s) => s.phonemes[0] === REST_PHONEME)).toHaveLength(1);
    expect(payload.members).toHaveLength(3);
    expect(payload.unknown).toEqual([]);
    expect(payload.effective).toHaveLength(5);
    expect(payload.effective.reduce((a, b) => a + b, 0)).toBeCloseTo(1.5, 9);
    const views = groupViews(segment, payload.syllables, payload.members);
    expect(views.map((v) => v.rest)).toEqual([false, true, false]);
  });

  it('placeholders an unknown syllable instead of leaving an empty group', () => {
    const broken: SyllableResolver = (lyric) => ({ pinyin: lyric, tokens: [], unknown: true });
    const notes = [mk(0, 480, 60, '囧')];
    const [segment] = splitSegments(resolveTimeline(studioDoc(...notes), FULL.from, FULL.to), 1);
    const payload = buildSegmentPayload(segment, broken, { language: 'zh' });
    expect(payload.unknown).toEqual(['囧']);
    expect(payload.syllables[0].phonemes).toEqual([REST_PHONEME]);
    expect(payload.syllables[0].unknown).toBe(true);
  });

  it('prefers server durations and falls back to an even split', () => {
    const notes = [mk(0, 480, 60, '你'), mk(480, 480, 62, '好')];
    const { segment, payload } = payloadOf(studioDoc(...notes));
    const groups = groupViews(segment, payload.syllables, payload.members);
    expect(groups[1].startSec).toBeCloseTo(0.5, 9);
    expect(groups[1].endSec).toBeCloseTo(1, 9);
    const even = phonemeBlocks(groups, []);
    expect(even.map((b) => b.token)).toEqual(['zh/n', 'zh/i', 'zh/h', 'zh/ao']);
    expect(even[0].durSec).toBeCloseTo(0.25, 9);
    expect(even[2].groupIndex).toBe(1);
    expect(even[3].startSec).toBeCloseTo(0.75, 9);

    const real = phonemeBlocks(groups, [0.1, 0.4, 0.2, 0.3]);
    expect(real[1].startSec).toBeCloseTo(0.1, 9);
    expect(real[2].startSec).toBeCloseTo(0.5, 9);
    expect(real[3].startSec + real[3].durSec).toBeCloseTo(1, 9);
    expect(phonemeBlocks(groups, [0.1])[0].durSec).toBeCloseTo(0.25, 9);
  });

  it('keeps gap rests on the same origin as the voiced notes', () => {
    const a = mk(960, 480, 60, '你');
    const b = mk(2400, 480, 60, '好');
    const resolved = resolveTimeline(studioDoc(a, b), FULL.from, FULL.to);
    expect(resolved.notes.map((n) => n.rest)).toEqual([true, false, true, false]);
    expect(resolved.notes[0].synthetic).toBe(true);
    expect(resolved.notes[0].startSec).toBeCloseTo(0, 9);
    expect(resolved.notes[1].startSec).toBeCloseTo(1, 9);
    expect(resolved.notes[2].startSec).toBeCloseTo(resolved.notes[1].startSec + resolved.notes[1].durSec, 9);
    expect(resolved.notes[2].durSec).toBeCloseTo(1, 9);
    expect(resolved.notes[3].startSec).toBeCloseTo(2.5, 9);
  });
});

describe('default fingerprint', () => {
  it('is stable for equal payload+config and changes with either side', () => {
    const notes = [mk(0, 480, 60, '你')];
    const [segment] = splitSegments(resolveTimeline(studioDoc(...notes), FULL.from, FULL.to), 1);
    const payload = buildSegmentPayload(segment, resolver, { language: 'zh' });
    const config = { steps: 10, depth: 1 };
    expect(defaultFingerprint(payload, config)).toBe(defaultFingerprint(payload, { ...config }));
    expect(defaultFingerprint(payload, config)).not.toBe(defaultFingerprint(payload, { ...config, steps: 11 }));
    const other = buildSegmentPayload(segment, resolver, {
      language: 'zh',
      planOf: () => ({
        phonemes: ['zh/n', 'zh/i'],
        automation: {
          durations: [0.3, 0.2],
          signature: phonemeUnitSignature(['zh/n', 'zh/i']),
        },
      }),
    });
    expect(defaultFingerprint(other, config)).not.toBe(defaultFingerprint(payload, config));
  });
});
