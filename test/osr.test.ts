/**
 * .osr 工程文件序列化 / 反序列化测试。
 */
import { describe, expect, it } from 'vitest';
import {
  OSR_EXTENSION,
  defaultCurveStep,
  deserializeOsr,
  emptyCurves,
  isOsrFileName,
  osrFileName,
  phonemeUnitSignature,
  serializeOsr,
  type StudioDoc,
  type VocalTrack,
} from '../src/index';

function sampleDoc(): StudioDoc {
  const signature = phonemeUnitSignature(['zh/n', 'zh/i'], 'zh');
  return {
    version: 2,
    name: '云上牧歌',
    tempo: 96,
    ticksPerBeat: 480,
    tracks: [
      {
        id: 'vt_1',
        kind: 'vocal',
        name: '主唱',
        language: 'zh',
        notes: [
          {
            id: 'n1',
            start: 0,
            length: 480,
            midi: 60,
            lyric: '你',
            pinyin: 'ni',
            groupId: 'g1',
            syllable: {
              phonemes: ['zh/n', 'zh/i'],
              language: 'zh',
              automation: { durations: [0.2, 0.3], signature },
              user: { offsets: { '0': 0.05, next: -0.02 }, signature },
            },
          },
          { id: 'n2', start: 480, length: 240, midi: 64, lyric: '', pinyin: '', groupId: 'g1' },
        ],
        curves: {
          stepTick: defaultCurveStep(480),
          curves: [
            { id: 'pitch', values: [0, 0.5, 1, 0.25] },
            { id: 'breathiness', values: [0.1, 0.1, 0.2, 0.3] },
          ],
        },
      },
      {
        id: 'at_1',
        kind: 'audio',
        name: '伴奏',
        clips: [
          { id: 'ac_1', assetId: 'asset_bgm', name: 'bgm.wav', startTick: 0, offsetSec: 0.25, durationSec: 12.5, gain: 0.8 },
        ],
      },
    ],
  };
}

function vocalTrackOf(doc: StudioDoc): VocalTrack {
  const track = doc.tracks[0];
  if (!track || track.kind !== 'vocal') throw new Error('expected a vocal track');
  return track;
}

function tamper(mutate: (doc: StudioDoc) => void): string {
  const doc = JSON.parse(JSON.stringify(sampleDoc())) as StudioDoc;
  mutate(doc);
  return JSON.stringify(doc);
}

describe('.osr round-trip', () => {
  it('serializes a full document and restores it losslessly and stably', () => {
    const doc = sampleDoc();
    const text = serializeOsr(doc);
    expect(text.endsWith('\n')).toBe(true);
    expect(JSON.parse(text)).toEqual(doc);
    expect(deserializeOsr(text)).toEqual(doc);
    expect(serializeOsr(deserializeOsr(text))).toBe(text);
  });

  it('lays out scalar arrays inline and supports compact output', () => {
    const doc = sampleDoc();
    const pretty = serializeOsr(doc);
    expect(pretty).toContain('"values": [0, 0.5, 1, 0.25]');
    expect(pretty).toContain('"version": 2');
    const compact = serializeOsr(doc, { pretty: false });
    expect(compact.trimEnd().split('\n')).toHaveLength(1);
    expect(deserializeOsr(compact)).toEqual(doc);
  });

  it('wraps long scalar arrays into short rows without losing values', () => {
    const doc = sampleDoc();
    const values = Array.from({ length: 40 }, (_, index) => index / 10);
    vocalTrackOf(doc).curves.curves = [{ id: 'long', values }];
    const text = serializeOsr(doc);
    expect(text).not.toContain(`[${values.join(', ')}]`);
    expect(deserializeOsr(text)).toEqual(doc);
  });

  it('accepts UTF-8 bytes, ArrayBuffer and BOM-prefixed text', () => {
    const doc = sampleDoc();
    const text = serializeOsr(doc);
    const bytes = new TextEncoder().encode(text);
    expect(deserializeOsr(bytes)).toEqual(doc);
    expect(deserializeOsr(bytes.buffer)).toEqual(doc);
    expect(deserializeOsr(`\uFEFF${text}`)).toEqual(doc);
  });

  it('keeps an empty phoneme syllable as a runtime-legal state', () => {
    const doc = sampleDoc();
    vocalTrackOf(doc).notes[0]!.syllable = { phonemes: [] };
    expect(deserializeOsr(serializeOsr(doc))).toEqual(doc);
  });
});

describe('.osr normalization', () => {
  it('fills a missing curves grid with the default empty grid', () => {
    const doc = sampleDoc();
    const { curves: _curves, ...withoutCurves } = vocalTrackOf(doc);
    const raw = { ...doc, tracks: [withoutCurves] };
    const restored = deserializeOsr(JSON.stringify(raw));
    expect(restored.tracks[0]).toMatchObject({
      id: 'vt_1',
      kind: 'vocal',
      curves: emptyCurves(defaultCurveStep(480)),
    });
    expect(emptyCurves(defaultCurveStep(480))).toEqual({ stepTick: 30, curves: [] });
  });

  it('aligns uneven curve lengths by holding the last value (empty curves fill with 0)', () => {
    const restored = deserializeOsr(tamper((doc) => {
      vocalTrackOf(doc).curves.curves = [
        { id: 'a', values: [1, 2, 3] },
        { id: 'b', values: [4] },
        { id: 'c', values: [] },
      ];
    }));
    expect(vocalTrackOf(restored).curves.curves).toEqual([
      { id: 'a', values: [1, 2, 3] },
      { id: 'b', values: [4, 4, 4] },
      { id: 'c', values: [0, 0, 0] },
    ]);
  });

  it('preserves unknown extension fields and legacy phonemes through both directions', () => {
    const extended = JSON.parse(JSON.stringify(sampleDoc()));
    extended.futureTop = { flag: true };
    extended.tracks[0].futureTrack = 'x';
    extended.tracks[0].notes[0].phonemes = { auto: [0.2, 0.3], edited: [0.25, 0.25] };
    extended.tracks[0].notes[0].futureNote = 1;
    const restored = deserializeOsr(JSON.stringify(extended));
    expect(restored).toEqual(extended);
    expect(deserializeOsr(serializeOsr(restored))).toEqual(extended);
  });
});

describe('.osr validation errors', () => {
  it('rejects malformed JSON and wrong document shapes', () => {
    expect(() => deserializeOsr('{oops')).toThrow(/osr: invalid JSON/);
    expect(() => deserializeOsr('[]')).toThrow(/osr: document: must be an object/);
    expect(() => deserializeOsr(JSON.stringify({ ...sampleDoc(), version: 1 }))).toThrow(/unsupported document version/);
    expect(() => deserializeOsr(tamper((doc) => { doc.tracks = []; }))).toThrow(/at least one track/);
    expect(() => deserializeOsr(tamper((doc) => {
      (doc.tracks[0] as unknown as { kind: string }).kind = 'drums';
    }))).toThrow(/tracks\[0\]\.kind/);
  });

  it('rejects invalid fields with pathful messages', () => {
    expect(() => deserializeOsr(tamper((doc) => { vocalTrackOf(doc).notes[0]!.start = -1; })))
      .toThrow(/tracks\[0\]\.notes\[0\]\.start/);
    expect(() => deserializeOsr(tamper((doc) => { vocalTrackOf(doc).notes[0]!.length = 0; })))
      .toThrow(/tracks\[0\]\.notes\[0\]\.length/);
    expect(() => deserializeOsr(tamper((doc) => { vocalTrackOf(doc).notes[0]!.midi = 128; })))
      .toThrow(/tracks\[0\]\.notes\[0\]\.midi/);
    expect(() => deserializeOsr(tamper((doc) => {
      (vocalTrackOf(doc).notes[0] as unknown as { lyric: unknown }).lyric = 7;
    }))).toThrow(/tracks\[0\]\.notes\[0\]\.lyric/);
    expect(() => deserializeOsr(tamper((doc) => {
      (vocalTrackOf(doc).notes[0]!.syllable as unknown as { phonemes: unknown }).phonemes = 'zh/n';
    }))).toThrow(/syllable\.phonemes/);
    expect(() => deserializeOsr(tamper((doc) => {
      vocalTrackOf(doc).notes[0]!.syllable!.automation!.durations = [0.2, -0.1];
    }))).toThrow(/automation\.durations\[1\]/);
    expect(() => deserializeOsr(tamper((doc) => {
      const audio = doc.tracks[1];
      if (audio.kind === 'audio') audio.clips[0]!.durationSec = 0;
    }))).toThrow(/tracks\[1\]\.clips\[0\]\.durationSec/);
    expect(() => deserializeOsr(tamper((doc) => {
      vocalTrackOf(doc).curves.stepTick = 0;
    }))).toThrow(/curves\.stepTick/);
  });

  it('rejects duplicate ids at every level', () => {
    expect(() => deserializeOsr(tamper((doc) => {
      const audio = doc.tracks[1];
      if (audio.kind === 'audio') audio.id = 'vt_1';
    }))).toThrow(/duplicate id "vt_1"/);
    expect(() => deserializeOsr(tamper((doc) => {
      vocalTrackOf(doc).notes[1]!.id = 'n1';
    }))).toThrow(/duplicate id "n1"/);
    expect(() => deserializeOsr(tamper((doc) => {
      vocalTrackOf(doc).curves.curves[1]!.id = 'pitch';
    }))).toThrow(/duplicate id "pitch"/);
    expect(() => deserializeOsr(tamper((doc) => {
      const audio = doc.tracks[1];
      if (audio.kind === 'audio') audio.clips.push({ ...audio.clips[0]! });
    }))).toThrow(/duplicate id "ac_1"/);
  });

  it('refuses to serialize non-finite numbers so bad data never lands as null', () => {
    const doc = sampleDoc();
    doc.tempo = Number.NaN;
    expect(() => serializeOsr(doc)).toThrow(/osr: tempo: must be a finite number > 0/);
  });
});

describe('.osr file names', () => {
  it('builds sanitized .osr names and detects the extension', () => {
    expect(OSR_EXTENSION).toBe('.osr');
    expect(osrFileName('我的歌')).toBe('我的歌.osr');
    expect(osrFileName('  demo.osr  ')).toBe('demo.osr');
    expect(osrFileName('demo.OSR')).toBe('demo.osr');
    expect(osrFileName('a/b:c*?')).toBe('a_b_c__.osr');
    expect(osrFileName('')).toBe('untitled.osr');
    expect(osrFileName('   .osr')).toBe('untitled.osr');
    expect(osrFileName('x'.repeat(300))).toHaveLength(120 + OSR_EXTENSION.length);
    expect(isOsrFileName('song.osr')).toBe(true);
    expect(isOsrFileName('song.OSR')).toBe(true);
    expect(isOsrFileName(' song.osr ')).toBe(true);
    expect(isOsrFileName('song.mid')).toBe(false);
    expect(isOsrFileName('song.osr.bak')).toBe(false);
  });
});
