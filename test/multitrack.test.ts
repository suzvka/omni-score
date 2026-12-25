/**
 * 多轨 v2 文档：轨道管理、参数曲线协议（统一 tick 网格）、音频片段编辑。
 */
import { describe, expect, it } from 'vitest';
import {
  addAudioClip,
  addNotes,
  addTrack,
  audioClipEndTick,
  buildSegmentPayload,
  curveGridLength,
  curveValueAt,
  defaultCurveStep,
  defaultFingerprint,
  docSpan,
  emptyAudioTrack,
  emptyCurveSlice,
  emptyDoc,
  emptyVocalTrack,
  ensureCurve,
  groupViews,
  moveAudioClip,
  moveTrack,
  paintCurve,
  paintCurveLine,
  patchAudioClip,
  phonemeBlocks,
  removeAudioClip,
  removeCurve,
  removeTrack,
  renameTrack,
  resolveTimeline,
  setCurveStep,
  setCurveValue,
  setCurveValueAtTick,
  setCurveValues,
  sliceCurves,
  splitAudioClip,
  splitSegments,
  suggestTrackName,
  trimAudioClip,
  type StudioDoc,
  type StudioNote,
  type SyllableResolver,
  type VocalTrack,
} from '../src/index';

let seq = 0;
function mk(start: number, length: number, midi: number, lyric = 'a'): StudioNote {
  seq += 1;
  return { id: `n${seq}`, start, length, midi, lyric, pinyin: '', groupId: `g${seq}` };
}

const resolver: SyllableResolver = () => ({ pinyin: 'a', tokens: ['a'], unknown: false });
const FULL = { from: 0, to: Number.MAX_SAFE_INTEGER };

function vocalOf(doc: StudioDoc, id?: string): VocalTrack {
  const track = id === undefined
    ? doc.tracks.find((item) => item.kind === 'vocal')
    : doc.tracks.find((item) => item.id === id);
  if (!track || track.kind !== 'vocal') throw new Error('missing vocal track');
  return track;
}

describe('track management', () => {
  it('emptyDoc is a v2 document with one vocal track and aligned empty curves', () => {
    const doc = emptyDoc('song');
    expect(doc.version).toBe(2);
    expect(doc.tracks).toHaveLength(1);
    const track = vocalOf(doc);
    expect(track.kind).toBe('vocal');
    expect(track.curves).toEqual({ stepTick: defaultCurveStep(480), curves: [] });
  });

  it('adds, renames, reorders and removes tracks', () => {
    let doc = emptyDoc('song');
    const vocal2 = emptyVocalTrack('和声');
    const audio = emptyAudioTrack('伴奏');
    doc = addTrack(doc, vocal2);
    doc = addTrack(doc, audio);
    expect(doc.tracks.map((track) => track.name)).toEqual(['人声轨', '和声', '伴奏']);
    expect(suggestTrackName(doc, 'vocal')).toBe('人声轨 2');
    expect(suggestTrackName(doc, 'audio')).toBe('音频轨');

    doc = renameTrack(doc, vocal2.id, ' 副歌 ');
    expect(vocalOf(doc, vocal2.id).name).toBe('副歌');
    expect(() => renameTrack(doc, vocal2.id, '   ')).toThrow();

    doc = moveTrack(doc, audio.id, 0);
    expect(doc.tracks.map((track) => track.name)).toEqual(['伴奏', '人声轨', '副歌']);

    doc = removeTrack(doc, audio.id);
    doc = removeTrack(doc, vocal2.id);
    expect(doc.tracks).toHaveLength(1);
    expect(() => removeTrack(doc, doc.tracks[0].id)).toThrow();
    expect(() => addTrack(doc, emptyVocalTrack('x', { id: doc.tracks[0].id }))).toThrow();
  });

  it('isolates note operations per vocal track', () => {
    const base = emptyDoc('song');
    const first = vocalOf(base);
    const second = emptyVocalTrack('第二轨', { id: 'vocal-2', notes: [mk(0, 480, 60, '你')] });
    const doc = addTrack(base, second);

    const edited = addNotes(doc, [mk(480, 480, 64, '好')], second.id);
    expect(vocalOf(edited, first.id).notes).toHaveLength(0);
    expect(vocalOf(edited, second.id).notes).toHaveLength(2);
    expect(() => addNotes(doc, [mk(0, 1, 60)], 'no-such-track')).toThrow();

    const t1 = resolveTimeline(edited, FULL.from, FULL.to, first.id);
    const t2 = resolveTimeline(edited, FULL.from, FULL.to, second.id);
    expect(t1.notes).toHaveLength(0);
    expect(t2.notes.map((note) => note.lyric)).toEqual(['你', '好']);
  });

  it('docSpan accounts for notes and audio clips', () => {
    const base = emptyDoc('song');
    const vocal = vocalOf(base);
    let doc = addNotes(base, [mk(0, 960, 60)], vocal.id);
    const audio = emptyAudioTrack('伴奏', { id: 'audio-1' });
    doc = addTrack(doc, audio);
    // 120 BPM / 480 PPQ: 1 s = 960 tick
    doc = addAudioClip(doc, audio.id, { assetId: 'asset-1', durationSec: 3, startTick: 0 });
    expect(docSpan(doc)).toBe(2880);
  });
});

describe('parameter curves (shared tick grid)', () => {
  const setup = (): StudioDoc => ({
    ...emptyDoc('curves'),
    tracks: [emptyVocalTrack('vocal', { id: 'v1', stepTick: 30, notes: [mk(0, 480, 60), mk(480, 480, 62)] })],
  });

  it('ensureCurve pads the shared grid and keeps every curve aligned', () => {
    let doc = setup();
    doc = ensureCurve(doc, undefined, 'pitch', { value: 0, length: 16 });
    doc = ensureCurve(doc, undefined, 'breath', { value: 0.5 });
    const grid = vocalOf(doc).curves;
    expect(curveGridLength(grid)).toBe(16);
    expect(grid.curves.map((curve) => curve.id)).toEqual(['pitch', 'breath']);
    expect(grid.curves.every((curve) => curve.values.length === 16)).toBe(true);
    // 已存在时是无操作
    expect(ensureCurve(doc, undefined, 'pitch')).toBe(doc);
  });

  it('setCurveValue extends the grid for every curve at once', () => {
    let doc = setup();
    doc = ensureCurve(doc, undefined, 'pitch', { length: 4 });
    doc = ensureCurve(doc, undefined, 'breath', { length: 4 });
    doc = setCurveValue(doc, undefined, 'pitch', 6, 1.5);
    const grid = vocalOf(doc).curves;
    expect(curveGridLength(grid)).toBe(7);
    expect(grid.curves.every((curve) => curve.values.length === 7)).toBe(true);
    expect(grid.curves.find((curve) => curve.id === 'pitch')!.values[6]).toBe(1.5);
    // 其他曲线延长沿用末值
    expect(grid.curves.find((curve) => curve.id === 'breath')!.values.slice(4)).toEqual([0, 0, 0]);
  });

  it('paintCurve, setCurveValueAtTick, setCurveValues and removeCurve', () => {
    let doc = ensureCurve(setup(), undefined, 'pitch', { length: 8 });
    doc = paintCurve(doc, undefined, 'pitch', 2, 4, 0.7);
    expect(vocalOf(doc).curves.curves[0].values).toEqual([0, 0, 0.7, 0.7, 0.7, 0, 0, 0]);
    doc = setCurveValueAtTick(doc, undefined, 'pitch', 30 * 9, 0.25);
    expect(curveGridLength(vocalOf(doc).curves)).toBe(10);
    expect(vocalOf(doc).curves.curves[0].values[9]).toBe(0.25);
    doc = setCurveValues(doc, undefined, 'pitch', [1, 2, 3]);
    expect(curveGridLength(vocalOf(doc).curves)).toBe(3);
    expect(vocalOf(doc).curves.curves[0].values).toEqual([1, 2, 3]);
    doc = removeCurve(doc, undefined, 'pitch');
    expect(vocalOf(doc).curves.curves).toEqual([]);
    expect(removeCurve(doc, undefined, 'pitch')).toBe(doc);
  });

  it('rejects non-finite values and empty curve ids', () => {
    const doc = setup();
    expect(() => ensureCurve(doc, undefined, ' ')).toThrow();
    expect(() => setCurveValue(doc, undefined, 'pitch', 0, Number.NaN)).toThrow();
    expect(() => setCurveValues(doc, undefined, 'pitch', [1, Number.POSITIVE_INFINITY])).toThrow();
    expect(() => setCurveValue(doc, undefined, 'pitch', -1, 1)).toThrow();
  });

  it('paintCurveLine interpolates between points and extends the grid', () => {
    let doc = ensureCurve(setup(), undefined, 'pitch', { length: 4 });
    doc = paintCurveLine(doc, undefined, 'pitch', [
      { tick: 0, value: 0 },
      { tick: 120, value: 1 },
      { tick: 240, value: 0 },
    ]);
    const grid = vocalOf(doc).curves;
    // stepTick=30 → 索引 0,1,2,3,4 对应 tick 0,30,60,90,120…；最长点 tick 240 = 索引 8
    expect(curveGridLength(grid)).toBe(9);
    expect(grid.curves[0].values[0]).toBe(0);
    expect(grid.curves[0].values[2]).toBeCloseTo(0.5, 9);
    expect(grid.curves[0].values[4]).toBeCloseTo(1, 9);
    expect(grid.curves[0].values[8]).toBe(0);
    expect(grid.curves[0].values[6]).toBeCloseTo(0.5, 9);
  });

  it('curveValueAt interpolates linearly, clamps edges and returns null when absent', () => {
    const doc = setCurveValues(setup(), undefined, 'tension', [0, 1, 0.5]);
    const grid = vocalOf(doc).curves;
    expect(curveValueAt(grid, 'tension', 0)).toBe(0);
    expect(curveValueAt(grid, 'tension', 15)).toBeCloseTo(0.5, 9);
    expect(curveValueAt(grid, 'tension', 30)).toBe(1);
    expect(curveValueAt(grid, 'tension', 9999)).toBe(0.5);
    expect(curveValueAt(grid, 'missing', 0)).toBeNull();
  });

  it('resizes the grid and resamples when the step changes', () => {
    let doc = setCurveValues(setup(), undefined, 'pitch', [0, 1]);
    doc = setCurveStep(doc, undefined, 15);
    const grid = vocalOf(doc).curves;
    expect(grid.stepTick).toBe(15);
    expect(curveGridLength(grid)).toBe(4);
    expect(grid.curves[0].values).toHaveLength(4);
    expect(grid.curves[0].values[0]).toBe(0);
    expect(grid.curves[0].values[1]).toBeCloseTo(0.5, 9);
    expect(grid.curves[0].values[2]).toBeCloseTo(1, 9);
  });

  it('slices aligned curve windows per segment and carries them into the payload/fingerprint', () => {
    let doc = setup();
    doc = setCurveValues(doc, undefined, 'pitch', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39]);
    doc = setCurveValues(doc, undefined, 'breath', Array<number>(40).fill(0.5));
    const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to), 5);
    // 段覆盖 tick 0..960；step 30 → 索引 0..32（含 ceil(960/30)=32）
    expect(segment.curves).toBeDefined();
    expect(segment.curves!.stepTick).toBe(30);
    expect(segment.curves!.fromTick).toBe(0);
    expect(segment.curves!.curves.map((curve) => curve.id)).toEqual(['pitch', 'breath']);
    expect(segment.curves!.curves.every((curve) => curve.values.length === 33)).toBe(true);
    expect(segment.curves!.curves[0].values[0]).toBe(0);
    expect(segment.curves!.curves[0].values[32]).toBe(32);

    const payload = buildSegmentPayload(segment, resolver, { language: 'zh' });
    expect(payload.curves).toEqual(segment.curves);
    const before = defaultFingerprint(payload, { voice: 'v' });
    const changed = setCurveValue(doc, undefined, 'pitch', 3, 99);
    const [nextSegment] = splitSegments(resolveTimeline(changed, FULL.from, FULL.to), 5);
    const nextPayload = buildSegmentPayload(nextSegment, resolver, { language: 'zh' });
    expect(defaultFingerprint(nextPayload, { voice: 'v' })).not.toBe(before);
  });

  it('sliceCurves returns an aligned window and an empty slice for an empty grid', () => {
    expect(sliceCurves(vocalOf(setup()).curves, 0, 480)).toEqual(emptyCurveSlice(30));
    const doc = setCurveValues(setup(), undefined, 'pitch', Array.from({ length: 20 }, (_, i) => i));
    const slice = sliceCurves(vocalOf(doc).curves, 60, 150);
    // fromIndex=floor(60/30)=2, toIndex=ceil(150/30)=5 → 4 点
    expect(slice).toEqual({
      stepTick: 30,
      fromTick: 60,
      curves: [{ id: 'pitch', values: [2, 3, 4, 5] }],
    });
  });

  it('defaultFingerprint hashes only contract fields, not derived UI views', () => {
    const doc = setCurveValues(setup(), undefined, 'pitch', [0, 1, 2, 3, 4, 5]);
    const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to), 5);
    const payload = buildSegmentPayload(segment, resolver, { language: 'zh' });
    const groups = groupViews(segment, payload.syllables, payload.members);
    const blocks = phonemeBlocks(groups, payload.effective);
    const config = { voice: 'v' };
    const before = defaultFingerprint(payload, config);
    // UI 派生视图与契约载荷独立：改动视图对象不影响默认指纹
    groups[0].lyric = 'mutated';
    blocks[0].token = 'mutated';
    expect(defaultFingerprint(payload, config)).toBe(before);
    // 契约字段（effective / curves）变化则会改变指纹
    const bumped = payload.effective.map((d) => d + 0.01);
    expect(defaultFingerprint({ ...payload, effective: bumped }, config)).not.toBe(before);
    const changedCurve = setCurveValue(doc, undefined, 'pitch', 2, 99);
    const [nextSegment] = splitSegments(resolveTimeline(changedCurve, FULL.from, FULL.to), 5);
    expect(defaultFingerprint(buildSegmentPayload(nextSegment, resolver, { language: 'zh' }), config)).not.toBe(before);
  });
});

describe('audio tracks and clips (host asset references)', () => {
  const setup = () => {
    const doc = addTrack(emptyDoc('audio-test'), emptyAudioTrack('伴奏', { id: 'audio-1' }));
    return { doc, trackId: 'audio-1' };
  };
  // 120 BPM / 480 PPQ: 1 tick = 1/960 s
  const tickOfSec = (sec: number): number => Math.round(sec * 960);

  it('adds clips with defaults and validates input', () => {
    const { doc, trackId } = setup();
    let next = addAudioClip(doc, trackId, { assetId: 'asset-a', name: ' 伴奏.wav ', durationSec: 2 });
    const clip = (next.tracks.find((t) => t.id === trackId) as { clips: { id: string; assetId: string; name?: string; startTick: number; offsetSec: number; durationSec: number }[] }).clips[0];
    expect(clip.id).toMatch(/^ac_/);
    expect(clip).toMatchObject({ assetId: 'asset-a', name: '伴奏.wav', startTick: 0, offsetSec: 0, durationSec: 2 });
    expect(audioClipEndTick(next, clip)).toBe(tickOfSec(2));
    expect(() => addAudioClip(doc, trackId, { assetId: '', durationSec: 1 })).toThrow();
    expect(() => addAudioClip(doc, trackId, { assetId: 'a', durationSec: 0 })).toThrow();
    expect(() => addAudioClip(doc, 'not-audio', { assetId: 'a', durationSec: 1 })).toThrow();
    next = patchAudioClip(next, trackId, clip.id, { gain: 0.5, name: '' });
    const patched = (next.tracks.find((t) => t.id === trackId) as { clips: { gain?: number; name?: string }[] }).clips[0];
    expect(patched.gain).toBe(0.5);
    expect(patched.name).toBeUndefined();
  });

  it('moves, trims and splits a clip along the tick timeline', () => {
    const { doc, trackId } = setup();
    let next = addAudioClip(doc, trackId, { assetId: 'asset-a', durationSec: 1 });
    const clipId = (next.tracks.find((t) => t.id === trackId) as { clips: { id: string }[] }).clips[0].id;

    next = moveAudioClip(next, trackId, clipId, 480);
    let clip = (next.tracks.find((t) => t.id === trackId) as { clips: { id: string; startTick: number; offsetSec: number; durationSec: number }[] }).clips[0];
    expect(clip.startTick).toBe(480);

    // 起点裁到 720（+240 tick = +0.25s）：offset 0.25 / duration 0.75
    next = trimAudioClip(next, trackId, clipId, 'start', 720);
    clip = (next.tracks.find((t) => t.id === trackId) as { clips: { id: string; startTick: number; offsetSec: number; durationSec: number }[] }).clips[0];
    expect(clip.startTick).toBe(720);
    expect(clip.offsetSec).toBeCloseTo(0.25, 9);
    expect(clip.durationSec).toBeCloseTo(0.75, 9);

    // 终点裁到 1200（覆盖 720..1200 = 0.5s）
    next = trimAudioClip(next, trackId, clipId, 'end', 1200);
    clip = (next.tracks.find((t) => t.id === trackId) as { clips: { id: string; startTick: number; offsetSec: number; durationSec: number }[] }).clips[0];
    expect(clip.durationSec).toBeCloseTo(0.5, 9);

    // 在 960 处拆分：左 720..960（0.25s，offset 0.25），右 960..1200（0.25s，offset 0.5）
    next = splitAudioClip(next, trackId, clipId, 960);
    const clips = (next.tracks.find((t) => t.id === trackId) as { clips: { id: string; startTick: number; offsetSec: number; durationSec: number }[] }).clips;
    expect(clips).toHaveLength(2);
    expect(clips[0]).toMatchObject({ id: clipId, startTick: 720 });
    expect(clips[0].durationSec).toBeCloseTo(0.25, 9);
    expect(clips[1].startTick).toBe(960);
    expect(clips[1].offsetSec).toBeCloseTo(0.5, 9);
    expect(clips[1].durationSec).toBeCloseTo(0.25, 9);
    expect(clips[1].id).not.toBe(clipId);

    next = removeAudioClip(next, trackId, clipId);
    const left = (next.tracks.find((t) => t.id === trackId) as { clips: { id: string }[] }).clips;
    expect(left.map((item) => item.id)).toEqual([clips[1].id]);
    expect(removeAudioClip(next, trackId, 'missing')).toBe(next);
  });

  it('rejects trims that would extend before the asset start or empty the clip', () => {
    const { doc, trackId } = setup();
    const withClip = addAudioClip(doc, trackId, { assetId: 'asset-a', startTick: 480, offsetSec: 0, durationSec: 1 });
    const clipId = (withClip.tracks.find((t) => t.id === trackId) as { clips: { id: string }[] }).clips[0].id;
    // 从 480 往左延长（offset 会变负）
    expect(() => trimAudioClip(withClip, trackId, clipId, 'start', 0)).toThrow();
    // 裁没
    expect(() => trimAudioClip(withClip, trackId, clipId, 'start', 2000)).toThrow();
    expect(() => trimAudioClip(withClip, trackId, clipId, 'end', 480)).toThrow();
    expect(() => splitAudioClip(withClip, trackId, clipId, 480)).toThrow();
    expect(() => splitAudioClip(withClip, trackId, clipId, 999999)).toThrow();
  });
});
