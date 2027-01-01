/**
 * phoneme-token 黑箱契约测试：token 前缀解析、显示标签与单 token 重写。
 */
import { describe, expect, it } from 'vitest';
import {
  phonemeDisplayLabel,
  rewriteGroupPhonemeToken,
  splitPhonemeTokenPrefix,
  type RewriteGroupPhonemeTokenInput,
} from '../src/core/phoneme-token';
import { phonemeUnitSignature } from '../src/core/phonemes';
import type { StudioDoc, StudioNote, SyllableSpec } from '../src/core/types';

function mkNote(id: string, lyric: string, extra: Partial<StudioNote> = {}): StudioNote {
  return {
    id,
    start: 0,
    length: 480,
    midi: 60,
    lyric,
    pinyin: '',
    groupId: id,
    ...extra,
  };
}

function makeSyllable(): SyllableSpec {
  const signature = phonemeUnitSignature(['en/h', 'a'], 'zh');
  return {
    phonemes: ['en/h', 'a'],
    language: 'zh',
    automation: { durations: [0.2, 0.3], signature },
    user: { offsets: { '0': 0.1, next: -0.05 }, signature },
  };
}

function makeDoc(): StudioDoc {
  return {
    version: 2,
    name: 'phoneme-token',
    tempo: 120,
    ticksPerBeat: 480,
    tracks: [
      {
        id: 'v1',
        kind: 'vocal',
        name: 'V1',
        curves: { stepTick: 120, curves: [] },
        notes: [
          mkNote('n1', '你', { groupId: 'g1', syllable: makeSyllable(), pinyin: 'ni' }),
          mkNote('n2', '你', { groupId: 'g1', start: 480, length: 240 }),
          mkNote('n3', '好', { groupId: 'g3', start: 960, pinyin: 'hao' }),
          mkNote('r1', ' ', { start: 1440 }),
        ],
      },
      {
        id: 'v2',
        kind: 'vocal',
        name: 'V2',
        curves: { stepTick: 120, curves: [] },
        notes: [
          mkNote('other', '他', { syllable: { phonemes: ['t', 'a'], language: 'en' } }),
        ],
      },
    ],
  };
}

function getNote(doc: StudioDoc, trackId: string, noteId: string): StudioNote {
  const track = doc.tracks.find((item) => item.id === trackId);
  const note = track && track.kind === 'vocal' ? track.notes.find((item) => item.id === noteId) : undefined;
  if (!note) throw new Error(`missing ${trackId}/${noteId} in test doc`);
  return note;
}

function expectUnchangedOnThrow(doc: StudioDoc, input: RewriteGroupPhonemeTokenInput, trackId?: string): void {
  const snapshot = structuredClone(doc);
  const track = doc.tracks.find((item) => item.id === (trackId ?? 'v1'));
  const beforeCarrier = track?.kind === 'vocal'
    ? track.notes.find((item) => item.id === input.carrierId)
    : undefined;
  expect(() => rewriteGroupPhonemeToken(doc, input, trackId)).toThrow(Error);
  expect(doc).toEqual(snapshot);
  expect(beforeCarrier?.syllable).toBe(track?.kind === 'vocal'
    ? track.notes.find((item) => item.id === input.carrierId)?.syllable
    : undefined);
}

describe('splitPhonemeTokenPrefix & phonemeDisplayLabel', () => {
  it('splits prefix on first slash, lowercases and trims prefix', () => {
    expect(splitPhonemeTokenPrefix('en/h')).toEqual({ prefix: 'en', name: 'h' });
    expect(splitPhonemeTokenPrefix('h')).toEqual({ name: 'h' });
    expect(splitPhonemeTokenPrefix(' zh/a ')).toEqual({ prefix: 'zh', name: 'a' });
    expect(splitPhonemeTokenPrefix('EN/s/t')).toEqual({ prefix: 'en', name: 's/t' });
    expect(splitPhonemeTokenPrefix('en/')).toEqual({ prefix: 'en', name: '' });
  });

  it('hides prefix equal to unit language (case-insensitive) and shows differing prefix', () => {
    expect(phonemeDisplayLabel('ZH/a', 'zh')).toBe('a');
    expect(phonemeDisplayLabel('zh/a', ' ZH ')).toBe('a');
    expect(phonemeDisplayLabel('en/h', 'zh')).toBe('en/h');
    expect(phonemeDisplayLabel('en/h', undefined)).toBe('en/h');
    expect(phonemeDisplayLabel('h', 'zh')).toBe('h');
    expect(phonemeDisplayLabel('en/')).toBe('en/');
    expect(phonemeDisplayLabel('en/en', 'en')).toBe('en');
  });
});

describe('rewriteGroupPhonemeToken', () => {
  it('rewrites prefixed token, keeps syllable.language and other group members untouched', () => {
    const doc = makeDoc();
    const memberBefore = getNote(doc, 'v1', 'n2');
    const track2Before = doc.tracks[1];
    const next = rewriteGroupPhonemeToken(doc, { carrierId: 'n1', tokenIndex: 0, token: '  zh/s  ' });
    expect(next).not.toBe(doc);

    const syllable = getNote(next, 'v1', 'n1').syllable!;
    expect(syllable.phonemes).toEqual(['zh/s', 'a']);
    expect(syllable.language).toBe('zh');
    expect(phonemeDisplayLabel(syllable.phonemes[0]!, syllable.language)).toBe('s');

    // 不动 lyric / pinyin / groupId / 其他成员 / 其他轨道
    const carrierAfter = getNote(next, 'v1', 'n1');
    expect(carrierAfter.lyric).toBe('你');
    expect(carrierAfter.pinyin).toBe('ni');
    expect(carrierAfter.groupId).toBe('g1');
    expect(getNote(next, 'v1', 'n2')).toBe(memberBefore);
    expect(next.tracks[1]).toBe(track2Before);
  });

  it('removes prefix when new token has no prefix', () => {
    const doc = makeDoc();
    const next = rewriteGroupPhonemeToken(doc, { carrierId: 'n1', tokenIndex: 0, token: 'k' });
    const syllable = getNote(next, 'v1', 'n1').syllable!;
    expect(syllable.phonemes[0]).toBe('k');
    expect(phonemeDisplayLabel(syllable.phonemes[0]!, syllable.language)).toBe('k');
  });

  it('uses explicit trackId when given', () => {
    const doc = makeDoc();
    const next = rewriteGroupPhonemeToken(doc, { carrierId: 'other', tokenIndex: 0, token: 'd' }, 'v2');
    expect(getNote(next, 'v2', 'other').syllable?.phonemes).toEqual(['d', 'a']);
    expect(getNote(next, 'v1', 'n1')).toBe(getNote(doc, 'v1', 'n1'));
  });

  it('preserves/re-signs valid automation and user offsets, or writes explicit automationDurations', () => {
    const doc = makeDoc();
    const v1 = doc.tracks[0];
    if (v1?.kind !== 'vocal') throw new Error('expected vocal track');
    // 注入越界键与零值偏移，验证 validUserOffsets 过滤
    v1.notes[0]!.syllable!.user!.offsets = { '0': 0.1, next: -0.05, '9': 0.2, head: 0 };
    const next = rewriteGroupPhonemeToken(doc, { carrierId: 'n1', tokenIndex: 0, token: 'e' });
    const syllable = next.tracks[0]!.kind === 'vocal'
      ? next.tracks[0]!.notes[0]!.syllable!
      : (() => { throw new Error('expected vocal'); })();
    const expectedSig = phonemeUnitSignature(['e', 'a'], 'zh');
    expect(syllable.automation).toEqual({ durations: [0.2, 0.3], signature: expectedSig });
    expect(syllable.user?.signature).toBe(expectedSig);
    // 合法边界键保留；越界键 '9' 被过滤；0 值被过滤
    expect(syllable.user?.offsets).toEqual({ '0': 0.1, next: -0.05 });

    const custom = rewriteGroupPhonemeToken(doc, {
      carrierId: 'n1',
      tokenIndex: 1,
      token: 'i',
      automationDurations: [0.5, 0.25],
    });
    const customSyllable = getNote(custom, 'v1', 'n1').syllable!;
    expect(customSyllable.automation).toEqual({
      durations: [0.5, 0.25],
      signature: phonemeUnitSignature(['en/h', 'i'], 'zh'),
    });
    expect(customSyllable.automation?.signature).toBe(phonemeUnitSignature(customSyllable.phonemes, customSyllable.language));
  });

  it('drops automation when original durations are invalid or zero-sum', () => {
    const doc = makeDoc();
    const track = doc.tracks[0];
    if (track?.kind !== 'vocal') throw new Error('expected vocal track');
    track.notes[0]!.syllable!.automation = { durations: [0, 0], signature: 'stale' };
    const next = rewriteGroupPhonemeToken(doc, { carrierId: 'n1', tokenIndex: 0, token: 'x' });
    expect(getNote(next, 'v1', 'n1').syllable?.automation).toBeUndefined();
  });

  it('throws on invalid inputs without mutating original doc', () => {
    const doc = makeDoc();
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: '' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: '   ' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: 'en/' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: '/' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: 'a b' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: 'en/ h' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 2, token: 'a' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: -1, token: 'a' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0.5, token: 'a' });
    expectUnchangedOnThrow(doc, { carrierId: 'r1', tokenIndex: 0, token: 'a' });
    expectUnchangedOnThrow(doc, { carrierId: 'missing', tokenIndex: 0, token: 'a' });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: 'a', basePhonemes: ['a'] });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: 'a', automationDurations: [0.1] });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: 'a', automationDurations: [0.1, -0.2] });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: 'a', automationDurations: [0, 0] });
    expectUnchangedOnThrow(doc, { carrierId: 'n1', tokenIndex: 0, token: 'a', automationDurations: [0.1, Number.NaN] });
  });

  it('materializes syllable on unmaterialized vocal group with basePhonemes and language', () => {
    const doc = makeDoc();
    const restBefore = getNote(doc, 'v1', 'r1');
    const next = rewriteGroupPhonemeToken(doc, {
      carrierId: 'n3',
      tokenIndex: 1,
      token: 'en/ao',
      basePhonemes: ['x', 'a'],
      language: ' EN ',
    });
    const carrier = getNote(next, 'v1', 'n3');
    expect(carrier.syllable).toEqual({
      phonemes: ['x', 'en/ao'],
      language: 'en',
    });
    expect(carrier.lyric).toBe('好');
    expect(carrier.pinyin).toBe('hao');
    expect(carrier.groupId).toBe('g3');
    expect(phonemeDisplayLabel(carrier.syllable!.phonemes[1]!, carrier.syllable!.language)).toBe('ao');
    expect(phonemeDisplayLabel(carrier.syllable!.phonemes[1]!, 'zh')).toBe('en/ao');
    expect(getNote(next, 'v1', 'r1')).toBe(restBefore);
  });

  it('returns original doc reference when rewriting same token without automationDurations', () => {
    const doc = makeDoc();
    expect(rewriteGroupPhonemeToken(doc, { carrierId: 'n1', tokenIndex: 0, token: 'en/h' })).toBe(doc);
    expect(rewriteGroupPhonemeToken(doc, { carrierId: 'n1', tokenIndex: 1, token: ' a ' })).toBe(doc);
  });
});
