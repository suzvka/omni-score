/**
 * MIDI 导入导出测试（omni-score core/midi）。
 *
 * 重点是中文字符的存活与 tick 网格保真：midi-file 的 writer 把 codePointAt 当字节用，
 * 所以导出走自写 SMF 编码器，导入侧也要显式把按字节还原的字符串解回 UTF-8 / GBK。
 * 畸形输入（未闭合音符、SMPTE 时划分、tempo 变化）用手写 SMF 骨架覆盖。
 */
import { describe, expect, it } from 'vitest';
import { emptyDoc, emptyVocalTrack, importToDoc, importTracksToDoc, readMidi, tickToSec, writeDocMidi, type StudioDoc, type StudioNote } from '../src/index';

let seq = 0;
function mk(start: number, length: number, midi: number, lyric = ''): StudioNote {
  seq += 1;
  return { id: `m${seq}`, start, length, midi, lyric, pinyin: '', groupId: `mg${seq}` };
}

function doc(notes: StudioNote[], tempo = 120): StudioDoc {
  return {
    ...emptyDoc('round-trip'),
    tempo,
    tracks: [emptyVocalTrack('vocal', { id: 'v1', notes })],
  };
}

function notesOf(imported: StudioDoc): StudioNote[] {
  const track = imported.tracks[0];
  return track?.kind === 'vocal' ? track.notes : [];
}

/** delta time 是 VLQ，480 这样的值必须是两字节，不能直写。 */
function v(value: number): number[] {
  let rest = Math.max(0, Math.trunc(value));
  const out = [rest & 0x7f];
  rest = Math.floor(rest / 128);
  while (rest > 0) {
    out.unshift(((rest & 0x7f) | 0x80));
    rest = Math.floor(rest / 128);
  }
  return out;
}

function chunk(id: string, body: number[]): number[] {
  const bytes = Uint8Array.from(body);
  return [...new TextEncoder().encode(id), (bytes.length >>> 24) & 0xff, (bytes.length >>> 16) & 0xff, (bytes.length >>> 8) & 0xff, bytes.length & 0xff, ...bytes];
}

function smf(division: number[], tracks: number[][]): Uint8Array {
  return Uint8Array.from([
    ...chunk('MThd', [0, 1, (tracks.length >> 8) & 0xff, tracks.length & 0xff, division[0], division[1]]),
    ...tracks.map((track) => chunk('MTrk', track)).flat(),
  ]);
}

const PPQ480 = [0x01, 0xe0];
const noteOn = (midi: number): number[] => [0x90, midi, 100];
const noteOff = (midi: number): number[] => [0x80, midi, 0];
const tempoEvent = (us: number): number[] => [0xff, 0x51, 0x03, (us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff];
const lyricEvent = (text: string): number[] => {
  const bytes = Array.from(new TextEncoder().encode(text));
  return [0xff, 0x05, bytes.length, ...bytes];
};

/** 绝对 tick 事件表 → 轨道字节（含 endOfTrack）。 */
function track(events: Array<{ tick: number; bytes: number[] }>): number[] {
  const ordered = [...events].sort((a, b) => a.tick - b.tick);
  const out: number[] = [];
  let at = 0;
  for (const event of ordered) {
    out.push(...v(event.tick - at), ...event.bytes);
    at = event.tick;
  }
  out.push(...v(0), 0xff, 0x2f, 0x00);
  return out;
}

/** 单轨音符（同轨歌词也用这个形状表达）。 */
function noteTrack(notes: Array<{ start: number; dur: number; midi: number }>): number[] {
  return track(notes.flatMap((note) => [
    { tick: note.start, bytes: noteOn(note.midi) },
    { tick: note.start + note.dur, bytes: noteOff(note.midi) },
  ]));
}

describe('midi export → import round-trip', () => {
  it('preserves pitch, grid position and length', () => {
    const source = doc([mk(0, 480, 60), mk(480, 960, 67), mk(1920, 240, 72)]);
    const imported = importToDoc(readMidi(writeDocMidi(source)), 'again');
    expect(notesOf(imported).map((n) => [n.start, n.length, n.midi])).toEqual([
      [0, 480, 60],
      [480, 960, 67],
      [1920, 240, 72],
    ]);
    expect(imported.ticksPerBeat).toBe(480);
  });

  it('keeps Chinese lyrics through the byte-level encoding', () => {
    const source = doc([mk(0, 480, 60, '长'), mk(480, 480, 62, '空'), mk(960, 480, 64, '绿')]);
    const imported = importToDoc(readMidi(writeDocMidi(source)), 'again');
    expect(notesOf(imported).map((n) => n.lyric)).toEqual(['长', '空', '绿']);
  });

  it('carries the project tempo and defaults to 120 BPM', () => {
    expect(readMidi(writeDocMidi(doc([mk(0, 480, 60)], 60))).tempo).toBe(60);
    expect(readMidi(writeDocMidi(doc([mk(0, 480, 60)], 95.5))).tempo).toBe(95.5);
    expect(readMidi(smf(PPQ480, [track([])])).tempo).toBe(120);
  });

  it('restores the project name from the conductor track', () => {
    const input = readMidi(writeDocMidi({ ...doc([mk(0, 480, 60)]), name: '测试曲' }));
    expect(input.name).toBe('测试曲');
    expect(input.tracks[0].name).toBe('Track 2');
  });

  it('keeps the seconds mapping consistent at other tempi', () => {
    const source = doc([mk(0, 480, 60, '你'), mk(960, 480, 62, '好')], 60);
    const imported = importToDoc(readMidi(writeDocMidi(source)), 'again');
    expect(notesOf(imported).map((n) => [n.start, n.length])).toEqual([[0, 480], [960, 480]]);
    expect(tickToSec(960, 60, 480)).toBeCloseTo(2, 9);
  });

  it('exports an empty project as a playable file', () => {
    const input = readMidi(writeDocMidi(doc([])));
    expect(input.tracks).toEqual([]);
    expect(input.warnings).toContain('源文件没有可导入的音符轨道');
    expect(importToDoc(input, 'blank').tracks[0].kind).toBe('vocal');
    expect(notesOf(importToDoc(input, 'blank'))).toEqual([]);
  });
});

describe('midi import details', () => {
  it('feeds one multi-syllable lyric event to consecutive notes', () => {
    const input = readMidi(
      smf(PPQ480, [
        track([{ tick: 0, bytes: tempoEvent(500_000) }]),
        track([
          { tick: 0, bytes: lyricEvent('ni hao') },
          { tick: 0, bytes: noteOn(60) },
          { tick: 480, bytes: noteOff(60) },
          { tick: 480, bytes: noteOn(62) },
          { tick: 960, bytes: noteOff(62) },
        ]),
      ]),
    );
    expect(input.warnings).toEqual([]);
    expect(input.name).toBe('');
    expect(notesOf(importToDoc(input, 'grid')).map((n) => n.lyric)).toEqual(['n', 'h']);
  });

  it('falls back to the default lyric when the track has none', () => {
    const input = readMidi(
      smf(PPQ480, [
        track([{ tick: 0, bytes: tempoEvent(500_000) }]),
        noteTrack([
          { start: 0, dur: 480, midi: 60 },
          { start: 480, dur: 480, midi: 62 },
        ]),
      ]),
    );
    const notes = notesOf(importToDoc(input, 'plain'));
    expect(notes.map((n) => n.lyric)).toEqual(['a', 'a']);
  });

  it('keeps supplied lyrics and defaults the notes beyond them', () => {
    const input = readMidi(
      smf(PPQ480, [
        track([{ tick: 0, bytes: tempoEvent(500_000) }]),
        track([
          { tick: 0, bytes: lyricEvent('词') },
          { tick: 0, bytes: noteOn(60) },
          { tick: 480, bytes: noteOff(60) },
          { tick: 480, bytes: noteOn(62) },
          { tick: 960, bytes: noteOff(62) },
        ]),
      ]),
    );
    expect(notesOf(importToDoc(input, 'partial')).map((n) => n.lyric)).toEqual(['词', 'a']);
  });

  it('skips tracks without notes but still applies their lyrics', () => {
    const input = readMidi(
      smf(PPQ480, [
        track([{ tick: 0, bytes: tempoEvent(500_000) }]),
        track([{ tick: 0, bytes: lyricEvent('词') }]),
        noteTrack([{ start: 0, dur: 480, midi: 64 }]),
      ]),
    );
    expect(input.tracks.map((t) => t.index)).toEqual([2]);
    expect(input.tracks[0].lyricCount).toBe(1);
    expect(notesOf(importToDoc(input, 'pick', 2)).map((n) => n.lyric)).toEqual(['词']);
    expect(notesOf(importToDoc(input, 'pick', 99))).toHaveLength(1);
  });

  it('discards an unclosed note instead of inventing a length', () => {
    const input = readMidi(
      smf(PPQ480, [
        track([{ tick: 0, bytes: tempoEvent(500_000) }]),
        track([{ tick: 0, bytes: noteOn(60) }]),
      ]),
    );
    expect(input.tracks).toEqual([]);
    expect(input.warnings).toContain('源文件没有可导入的音符轨道');
  });

  it('warns about SMPTE divisions', () => {
    const input = readMidi(
      smf([0xff, 0x7f], [
        track([{ tick: 0, bytes: tempoEvent(500_000) }]),
        noteTrack([{ start: 0, dur: 240, midi: 60 }]),
      ]),
    );
    expect(input.ticksPerBeat).toBe(480);
    expect(input.warnings).toContain('源文件为 SMPTE 时划分，已按 480 PPQ 近似折算');
  });

  it('keeps real durations across a tempo change', () => {
    const input = readMidi(
      smf(PPQ480, [
        track([
          { tick: 0, bytes: tempoEvent(500_000) },
          { tick: 480, bytes: tempoEvent(1_000_000) },
        ]),
        noteTrack([{ start: 0, dur: 960, midi: 60 }]),
      ]),
    );
    expect(input.tempo).toBe(120);
    expect(input.warnings.some((w) => w.includes('tempo 变化'))).toBe(true);
    expect(input.perTrack[0][0]).toMatchObject({ start: 0, length: 1440 });
  });

  it('reads the source PPQ instead of assuming 480', () => {
    const input = readMidi(
      smf([0x00, 0x60], [
        track([{ tick: 0, bytes: tempoEvent(500_000) }]),
        noteTrack([{ start: 0, dur: 48, midi: 60 }]),
      ]),
    );
    expect(input.ticksPerBeat).toBe(96);
    expect(notesOf(importToDoc(input, 'ppq', 1))[0]).toMatchObject({ start: 0, length: 48, midi: 60 });
  });
});

describe('multi-track midi import/export', () => {
  const twoTracks = () => readMidi(smf(PPQ480, [
    track([{ tick: 0, bytes: tempoEvent(500_000) }]),
    noteTrack([{ start: 0, dur: 480, midi: 60 }]),
    noteTrack([{ start: 480, dur: 480, midi: 67 }]),
  ]));

  it('imports every note track into separate vocal tracks', () => {
    const input = twoTracks();
    const multi = importTracksToDoc(input, 'duet');
    expect(multi.version).toBe(2);
    expect(multi.tracks).toHaveLength(2);
    expect(multi.tracks.map((item) => (item.kind === 'vocal' ? item.notes.map((note) => note.midi) : []))).toEqual([[60], [67]]);
    expect(multi.tracks.every((item) => item.kind === 'vocal' && item.curves.curves.length === 0)).toBe(true);
  });

  it('can pick a subset of tracks and falls back to one empty vocal track', () => {
    const input = twoTracks();
    const picked = importTracksToDoc(input, 'duet', [input.tracks[1].index]);
    expect(picked.tracks).toHaveLength(1);
    expect(notesOf(picked).map((note) => note.midi)).toEqual([67]);
    const blank = importTracksToDoc(readMidi(smf(PPQ480, [track([])])), 'blank');
    expect(blank.tracks).toHaveLength(1);
    expect(notesOf(blank)).toEqual([]);
  });

  it('exports the selected vocal track only', () => {
    const multi = importTracksToDoc(twoTracks(), 'duet');
    const second = multi.tracks[1];
    const exported = readMidi(writeDocMidi(multi, second.id));
    expect(exported.tracks).toHaveLength(1);
    expect(notesOf(importToDoc(exported, 'again')).map((note) => note.midi)).toEqual([67]);
  });
});
