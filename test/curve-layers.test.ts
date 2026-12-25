import { describe, expect, it } from 'vitest';
import {
  buildSegmentPayload,
  defaultFingerprint,
  deserializeOsr,
  emptyDoc,
  emptySparseCurve,
  makeNote,
  patchCurveLayer,
  resolveTimeline,
  sampleCurveLayer,
  serializeOsr,
  splitSegments,
  strokeCurvePoints,
  type StudioDoc,
  type VocalTrack,
} from '../src/index';

describe('sparse curve layer primitives', () => {
  it('sampleCurveLayer is hole-aware by default and does not bridge null neighbors', () => {
    const curve = { stepTick: 10, values: [60, null, 62, 64, null] };
    expect(sampleCurveLayer(curve, 0)).toBe(60);
    expect(sampleCurveLayer(curve, 5)).toBeNull(); // 60 ↔ null
    expect(sampleCurveLayer(curve, 10)).toBeNull(); // hole
    expect(sampleCurveLayer(curve, 15)).toBeNull(); // null ↔ 62
    expect(sampleCurveLayer(curve, 20)).toBe(62);
    expect(sampleCurveLayer(curve, 25)).toBe(63); // 62 → 64
    expect(sampleCurveLayer(curve, 35)).toBeNull(); // 64 ↔ null
    expect(sampleCurveLayer(curve, 40)).toBeNull();
    expect(sampleCurveLayer(curve, 45)).toBeNull(); // beyond last sample
    expect(sampleCurveLayer(curve, -1)).toBeNull();
    expect(sampleCurveLayer(undefined, 0)).toBeNull();
    expect(sampleCurveLayer({ stepTick: 0, values: [1] }, 0)).toBeNull();
  });

  it('sampleCurveLayer can bridge null holes when requested', () => {
    const curve = { stepTick: 10, values: [60, null, 64] };
    expect(sampleCurveLayer(curve, 10, { bridgeNulls: true })).toBe(62);
    expect(sampleCurveLayer(curve, 5, { bridgeNulls: true })).toBe(61);
    expect(sampleCurveLayer(curve, 35, { bridgeNulls: true })).toBe(64);
    expect(sampleCurveLayer({ stepTick: 10, values: [null, null] }, 5, { bridgeNulls: true })).toBeNull();
    const sparse = { stepTick: 10, values: [null, 50, null, null, 70, null] };
    expect(sampleCurveLayer(sparse, 25, { bridgeNulls: true })).toBe(60);
    expect(sampleCurveLayer(sparse, 0, { bridgeNulls: true })).toBe(50);
  });

  it('patchCurveLayer writes values and null holes without mutating input', () => {
    const base = { stepTick: 5, values: [60, 61, null] };
    const next = patchCurveLayer(base, [[1, 62], [3, 65], [4, null]]);
    expect(next).toEqual({ stepTick: 5, values: [60, 62, null, 65] });
    expect(base.values).toEqual([60, 61, null]);

    const erased = patchCurveLayer(next, [[0, null], [3, null]]);
    expect(erased.values).toEqual([null, 62, null, null]);

    // null beyond the tail does not extend the array; no-op returns the same reference.
    expect(patchCurveLayer(erased, [[4, null], [5, null]])).toBe(erased);
    expect(patchCurveLayer(base, [[1, 61]])).toBe(base);
    expect(patchCurveLayer(emptySparseCurve(10), [[0, 60]]).values).toEqual([60]);
  });

  it('patchCurveLayer rejects invalid indices, values and stepTick', () => {
    const base = emptySparseCurve(5);
    expect(() => patchCurveLayer(base, [[-1, 1]])).toThrow();
    expect(() => patchCurveLayer(base, [[1.5, 1]])).toThrow();
    expect(() => patchCurveLayer(base, [[0, Number.NaN]])).toThrow();
    expect(() => patchCurveLayer({ stepTick: 0, values: [] }, [[0, 1]])).toThrow();
    expect(() => emptySparseCurve(-1)).toThrow();
  });

  it('strokeCurvePoints rasterizes pencil strokes and two-point lines', () => {
    const line = strokeCurvePoints([{ tick: 0, value: 60 }, { tick: 20, value: 64 }], 5);
    expect(line).toEqual([[0, 60], [1, 61], [2, 62], [3, 63], [4, 64]]);

    const single = strokeCurvePoints([{ tick: 12, value: 67 }], 5);
    expect(single).toEqual([[2, 67]]);

    const zigzag = strokeCurvePoints(
      [{ tick: 0, value: 60 }, { tick: 10, value: 62 }, { tick: 5, value: 61 }],
      5,
    );
    // Sorted by tick: (0,60) → (5,61) → (10,62)
    expect(zigzag).toEqual([[0, 60], [1, 61], [2, 62]]);

    const duplicateTick = strokeCurvePoints([{ tick: 10, value: 60 }, { tick: 10, value: 63 }], 10);
    expect(duplicateTick).toEqual([[1, 63]]);

    expect(strokeCurvePoints([], 5)).toEqual([]);
    expect(() => strokeCurvePoints([{ tick: 0, value: 1 }], 0)).toThrow();
    expect(() => strokeCurvePoints([{ tick: Number.NaN, value: 1 }], 5)).toThrow();
  });

  it('passes active track curveLayers through segment payload and default fingerprint', () => {
    const doc = emptyDoc('layers');
    const track = doc.tracks[0] as VocalTrack;
    track.notes = [makeNote(0, 480, 60, 'a')];
    const [segment] = splitSegments(resolveTimeline(doc, 0, 1 << 26, track.id), 0.2);
    expect(segment).toBeTruthy();
    const plain = buildSegmentPayload(segment!, undefined, { language: 'zh' });
    expect(plain.curveLayers).toBeUndefined();
    const layers = { pitch: { stepTick: 5, values: [60, null, 62] } };
    const withLayers = buildSegmentPayload(segment!, undefined, { language: 'zh', curveLayers: layers });
    expect(withLayers.curveLayers).toBe(layers);
    expect(defaultFingerprint(withLayers, {})).not.toBe(defaultFingerprint(plain, {}));
  });

  it('round-trips curveLayers through .osr without extra serialization code', () => {
    const doc: StudioDoc = emptyDoc('pitch test');
    const vocal = doc.tracks[0] as VocalTrack;
    vocal.curveLayers = {
      pitch: { stepTick: 5, values: [null, 60, 60.5, null] },
      custom: { stepTick: 10, values: [0.25] },
    };
    const text = serializeOsr(doc);
    const restored = deserializeOsr(text);
    expect(restored).toEqual(doc);
    expect((restored.tracks[0] as VocalTrack).curveLayers).toEqual(vocal.curveLayers);
  });
});
