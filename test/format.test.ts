import { describe, expect, it } from 'vitest';
import {
  assertImportableDoc,
  buildSegmentPayload,
  defineScoreAdapter,
  deserializeOsr,
  emptyDoc,
  emptyVocalTrack,
  makeNote,
  resolveTimeline,
  serializeOsr,
  splitSegments,
  type ScoreImportPreview,
  type StudioDoc,
} from '../src/index';

describe('format adapter contract', () => {
  const minimal: ScoreImportPreview = { name: 'x', candidates: [], warnings: [] };

  it('accepts import-only, export-only and full adapters without global state', () => {
    const importOnly = defineScoreAdapter({
      id: 'demo-in',
      label: 'Demo In',
      extensions: ['.demo'],
      parse: () => minimal,
      toDoc: () => emptyDoc(),
    });
    expect(importOnly.id).toBe('demo-in');

    const exportOnly = defineScoreAdapter({
      id: 'demo-out',
      label: 'Demo Out',
      extensions: ['.dout'],
      fromDoc: () => new Uint8Array([1]),
    });
    expect(exportOnly.fromDoc).toBeTypeOf('function');
  });

  it('rejects invalid extensions, unpaired import methods and missing capabilities', () => {
    expect(() => defineScoreAdapter({ id: 'a', label: 'A', extensions: ['.DSPX'], fromDoc: () => new Uint8Array() })).toThrow(/小写带点/);
    expect(() => defineScoreAdapter({ id: 'a', label: 'A', extensions: ['dspx'], fromDoc: () => new Uint8Array() })).toThrow(/扩展名/);
    expect(() => defineScoreAdapter({ id: 'a', label: 'A', extensions: [], fromDoc: () => new Uint8Array() })).toThrow(/extensions/);
    expect(() => defineScoreAdapter({ id: 'a', label: 'A', extensions: ['.a'], parse: () => minimal })).toThrow(/成对提供/);
    expect(() => defineScoreAdapter({ id: 'a', label: 'A', extensions: ['.a'], toDoc: () => emptyDoc() })).toThrow(/成对提供/);
    expect(() => defineScoreAdapter({ id: 'a', label: 'A', extensions: ['.a'] })).toThrow(/至少需要/);
    expect(() => defineScoreAdapter({ id: '  ', label: 'A', extensions: ['.a'], fromDoc: () => new Uint8Array() })).toThrow(/id/);
  });

  it('assertImportableDoc accepts vocal notes and rejects invalid docs with Chinese messages', () => {
    expect(() => assertImportableDoc(emptyDoc())).toThrow(/没有音符/);
    const doc = emptyDoc('t');
    doc.tracks = [emptyVocalTrack('主唱', { notes: [makeNote(0, 480, 60, '啦')] })];
    expect(() => assertImportableDoc(doc)).not.toThrow();
    expect(() => assertImportableDoc({ ...doc, version: 1 } as unknown as StudioDoc)).toThrow(/version/);
    expect(() => assertImportableDoc({ ...doc, tracks: [] })).toThrow(/没有任何轨道/);
    expect(() => assertImportableDoc({ ...doc, tracks: [{ id: 'a', kind: 'audio', name: 'a', clips: [] }] })).toThrow(/人声轨/);
  });
});

describe('StudioNote.language priority chain', () => {
  const resolver = () => ({ pinyin: 'x', tokens: ['zh/x'], unknown: false });

  function languagesOf(trackLanguage?: string, optionLanguage = 'fr'): (string | undefined)[] {
    const track = emptyVocalTrack('主唱', { language: trackLanguage });
    const n1 = { ...makeNote(0, 480, 60, 'a'), language: 'ja', syllable: { phonemes: ['zh/a'], language: 'ko' } };
    const n2 = { ...makeNote(480, 480, 62, 'b'), language: ' Ja ' };
    const n3 = { ...makeNote(960, 480, 64, 'c'), language: undefined };
    track.notes = [n1, n2, n3];
    const doc: StudioDoc = { version: 2, name: 't', tempo: 120, ticksPerBeat: 480, tracks: [track] };
    const segments = splitSegments(resolveTimeline(doc, 0, 1440), 1);
    expect(segments).toHaveLength(1);
    const payload = buildSegmentPayload(segments[0], resolver, { language: optionLanguage, trackLanguage });
    return payload.syllables.map((s) => s.language);
  }

  it('resolves syllable.language > note.language > track.language > options.language > default', () => {
    expect(languagesOf('en')).toEqual(['ko', 'ja', 'en']);
    expect(languagesOf(undefined, 'fr')).toEqual(['ko', 'ja', 'fr']);
    expect(languagesOf(undefined, '')).toEqual(['ko', 'ja', 'zh']);
  });

  it('round-trips note.language through .osr and validates its type', () => {
    const doc = emptyDoc('t');
    const note = makeNote(0, 480, 60, 'hello');
    doc.tracks = [emptyVocalTrack('主唱', { notes: [{ ...note, language: 'en' }] })];
    const restored = deserializeOsr(serializeOsr(doc));
    expect(restored.tracks[0]).toMatchObject({ notes: [{ language: 'en' }] });

    const bad = JSON.parse(serializeOsr(doc));
    bad.tracks[0].notes[0].language = 123;
    expect(() => deserializeOsr(JSON.stringify(bad))).toThrow(/language/);
  });
});
