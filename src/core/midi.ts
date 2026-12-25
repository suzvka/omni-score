/**
 * MIDI 导入导出。
 *
 * 导入用 midi-file 的 parseMidi（running status / VLQ 都替我们处理）；
 * **导出自写 SMF 编码器**——midi-file 的 writeMidi 有两处致命不适配：
 * ① 它读的是 `data.header.ticksPerBeat`，而自带 index.d.ts 声明的是顶层
 *    `headerFormat` / `ticksPerBeat`（按类型写会静默退回 128 PPQ）；
 * ② writeString 把 `codePointAt` 直接当字节推入数组，非 ASCII 文本被截成
 *    单字节垃圾（`长` U+957F → 0x7F），中文歌词根本写不出去。
 * 解析侧同样是按字节 String.fromCharCode，故这里统一做一次 UTF-8 / GBK 解码。
 *
 * 工程只持单一 tempo（见 timeline.ts 注释）：导入时先用源 tempo map 把事件换算成秒，
 * 再按主 tempo 折算回 tick 网格。固定拍号文件无损对齐；tempo 渐变的文件保留真实时值
 * 但网格不再等于小节——测试台接受这个取舍，并在导入告警里如实说明。
 */
import { parseMidi, type MidiEvent, type MidiNoteOnEvent, type MidiNoteOffEvent } from 'midi-file';
import { DEFAULT_NOTE_LYRIC, makeNote, secToTick, sortNotes } from './timeline';
import {
  defaultCurveStep,
  emptyVocalTrack,
  noteId,
  TICKS_PER_BEAT,
  type StudioDoc,
  type StudioNote,
  type VocalTrack,
} from './types';
import { findVocalTrack } from './tracks';

export interface MidiTrackSummary {
  index: number;
  name: string;
  noteCount: number;
  lyricCount: number;
}

export interface MidiImport {
  /** 源工程名（Type-1 习惯写在轨 0 的 trackName）；无名字时为空串。 */
  name: string;
  tracks: MidiTrackSummary[];
  /** 与 tracks 同序的候选音符（已折算到主 tempo 的 tick 网格）。 */
  perTrack: StudioNote[][];
  tempo: number;
  ticksPerBeat: number;
  warnings: string[];
}

interface TempoMark {
  tick: number;
  usPerBeat: number;
}

interface RawNote {
  startSec: number;
  endSec: number;
  midi: number;
}

const FALLBACK_US_PER_BEAT = 500_000; // 120 BPM
const TEXT_META = new Set(['text', 'copyrightNotice', 'trackName', 'instrumentName', 'lyrics', 'marker', 'cuePoint']);

/** midi-file 按字节还原字符串，这里把非 ASCII 段按 UTF-8→GBK 依次试解。 */
function decodeMetaText(raw: string): string {
  if (![...raw].some((c) => c.codePointAt(0) as number > 0x7f)) return raw;
  const bytes = Uint8Array.from(raw, (c) => c.codePointAt(0) as number);
  for (const label of ['utf-8', 'gbk']) {
    try {
      const text = new TextDecoder(label, { fatal: true }).decode(bytes);
      if (text) return text;
    } catch {
      // 该编码不适用，试下一种
    }
  }
  return raw;
}

/** 单遍事件流收集 setTempo。 */
function collectTempos(events: MidiEvent[]): TempoMark[] {
  const marks: TempoMark[] = [];
  let tick = 0;
  for (const event of events) {
    tick += event.deltaTime ?? 0;
    if (event.type === 'setTempo') marks.push({ tick, usPerBeat: event.microsecondsPerBeat });
  }
  return marks;
}

/**
 * 全局 tempo map：SMF 语义中 setTempo 是全局事件（常写在 conductor 轨），
 * 故须跨全部轨道收集后排序去重，不能逐轨独立取。缺省 500000µs/beat = 120BPM。
 */
function globalTempoMap(tracks: MidiEvent[][]): TempoMark[] {
  const marks = tracks.flatMap(collectTempos).sort((a, b) => a.tick - b.tick);
  const dedup: TempoMark[] = [];
  for (const mark of marks) {
    if (dedup.length && dedup[dedup.length - 1].tick === mark.tick) dedup[dedup.length - 1] = mark;
    else dedup.push(mark);
  }
  if (!dedup.length || dedup[0].tick > 0) dedup.unshift({ tick: 0, usPerBeat: dedup[0]?.usPerBeat ?? FALLBACK_US_PER_BEAT });
  return dedup;
}

/**
 * 绝对 tick → 秒（按 tempo map 分段积分）。
 * 每段沿用「该段起点已生效」的 tempo：写在 tick T 的事件作用于 T 之后，不是之前。 */
function secondsAt(marks: TempoMark[], ticksPerBeat: number): (tick: number) => number {
  return (target: number): number => {
    let seconds = 0;
    let cursor = 0;
    let usPerBeat = marks[0]?.usPerBeat ?? FALLBACK_US_PER_BEAT;
    for (const mark of marks) {
      if (mark.tick >= target) break;
      seconds += ((mark.tick - cursor) * usPerBeat) / 1_000_000 / ticksPerBeat;
      cursor = mark.tick;
      usPerBeat = mark.usPerBeat;
    }
    return seconds + ((target - cursor) * usPerBeat) / 1_000_000 / ticksPerBeat;
  };
}

/** 抽取单轨的音符与歌词（时值一律走全局 tempo map；未闭合音符丢弃）。 */
function readTrack(events: MidiEvent[], toSec: (tick: number) => number) {
  const open = new Map<string, { tick: number; midi: number }>();
  const raw: RawNote[] = [];
  const lyrics: Array<{ sec: number; text: string }> = [];
  let tick = 0;
  let name = '';
  const close = (event: MidiNoteOnEvent | MidiNoteOffEvent): void => {
    const key = `${event.channel}:${event.noteNumber}`;
    const started = open.get(key);
    if (!started) return;
    raw.push({ startSec: toSec(started.tick), endSec: toSec(tick), midi: started.midi });
    open.delete(key);
  };
  for (const event of events) {
    tick += event.deltaTime ?? 0;
    if (TEXT_META.has(event.type)) {
      const text = 'text' in event ? decodeMetaText(event.text as string).trim() : '';
      if (!text) continue;
      if (event.type === 'trackName') {
        if (!name) name = text;
      } else if (event.type === 'lyrics' || event.type === 'text' || event.type === 'cuePoint') {
        lyrics.push({ sec: toSec(tick), text });
      }
    } else if (event.type === 'noteOn') {
      const note = event as MidiNoteOnEvent;
      const key = `${note.channel}:${note.noteNumber}`;
      if (note.velocity > 0) open.set(key, { tick, midi: note.noteNumber });
      else if (open.has(key)) close(note);
    } else if (event.type === 'noteOff') {
      close(event as MidiNoteOffEvent);
    }
  }
  return { name, raw, lyrics };
}

/** 秒制音符 → 主 tempo 的 tick 网格 + 歌词落位。缺歌词的音符落默认歌词（空歌词会被解析层当休止，导入整轨将不发音）。 */
function toDocNotes(raw: RawNote[], lyrics: Array<{ sec: number; text: string }>, tempo: number, ppq: number): StudioNote[] {
  const ordered = [...raw].sort((a, b) => a.startSec - b.startSec || a.midi - b.midi);
  const split = (text: string): string[] => text.split(/[\s\-_/\\|,.;、，。；：！？]+/).filter(Boolean);
  const pending: string[] = [];
  let cursor = 0;
  return ordered.map((note) => {
    const start = Math.max(0, Math.round(secToTick(note.startSec, tempo, ppq)));
    const end = Math.max(start + 1, Math.round(secToTick(note.endSec, tempo, ppq)));
    while (cursor < lyrics.length && lyrics[cursor].sec <= note.startSec + 0.02) {
      pending.push(...split(lyrics[cursor].text));
      cursor += 1;
    }
    const lyric = pending.shift() ?? DEFAULT_NOTE_LYRIC;
    return { ...makeNote(start, end - start, Math.min(127, Math.max(0, note.midi)), lyric), id: noteId() };
  });
}

/**
 * 解析 .mid 字节，产出轨道清单与各自的候选音符。
 * 歌词可能写在独立轨（导出即如此），故取全局歌词喂给候选轨；
 * 纯歌词轨（无音符）不成为候选。
 */
export function readMidi(bytes: Uint8Array): MidiImport {
  const data = parseMidi(bytes);
  const ppq = data.header.ticksPerBeat && data.header.ticksPerBeat > 0 ? data.header.ticksPerBeat : TICKS_PER_BEAT;
  const warnings: string[] = [];
  if (!data.header.ticksPerBeat) warnings.push('源文件为 SMPTE 时划分，已按 480 PPQ 近似折算');

  const marks = globalTempoMap(data.tracks);
  const toSec = secondsAt(marks, ppq);
  const primaryUsPerBeat = marks[0]?.usPerBeat ?? FALLBACK_US_PER_BEAT;
  const tempo = Math.round((60_000_000 / primaryUsPerBeat) * 100) / 100;
  const trackData = data.tracks.map((track) => readTrack(track, toSec));
  const globalLyrics = trackData
    .flatMap((track) => track.lyrics)
    .sort((a, b) => a.sec - b.sec);

  const tracks: MidiTrackSummary[] = [];
  const perTrack: StudioNote[][] = [];
  const sourceName = trackData.find((track) => track.name)?.name ?? '';
  for (let i = 0; i < trackData.length; i += 1) {
    const { name, raw } = trackData[i];
    if (!raw.length) continue;
    tracks.push({ index: i, name: name || `Track ${i + 1}`, noteCount: raw.length, lyricCount: globalLyrics.length });
    perTrack.push(toDocNotes(raw, globalLyrics, tempo, ppq));
  }
  if (!tracks.length) warnings.push('源文件没有可导入的音符轨道');
  if (new Set(marks.map((m) => m.usPerBeat)).size > 1) {
    warnings.push(`源文件存在 tempo 变化，已统一按 ${tempo} BPM 重算网格（时值保真、小节不再对齐）`);
  }
  return { name: sourceName, tracks, perTrack, tempo, ticksPerBeat: ppq, warnings };
}

/** 歌词按单字裁切（已敲定：本测试台一词一格）。 */
function docNotes(notes: readonly StudioNote[]): StudioNote[] {
  return notes.map((note) => ({ ...note, lyric: note.lyric.slice(0, 1) }));
}

/**
 * 导入结果落成可编辑工程（v2 多轨文档，只带选中轨的人声轨）。
 * trackIndex 取 MidiTrackSummary.index（源文件里的轨号，不是候选列表下标——纯歌词轨会被剔除，两者并不对齐）；
 * 缺省或找不到时取音符最多的轨。
 */
export function importToDoc(input: MidiImport, name: string, trackIndex?: number): StudioDoc {
  const best = input.perTrack.reduce((top, notes, i) => (notes.length > (input.perTrack[top]?.length ?? 0) ? i : top), 0);
  const requested = trackIndex === undefined ? -1 : input.tracks.findIndex((track) => track.index === trackIndex);
  const chosen = requested >= 0 ? requested : best;
  const source = input.tracks[chosen];
  const track = emptyVocalTrack(source?.name || '人声轨', {
    stepTick: defaultCurveStep(input.ticksPerBeat),
    notes: docNotes(input.perTrack[chosen] ?? []),
  });
  return {
    version: 2,
    name,
    tempo: input.tempo,
    ticksPerBeat: input.ticksPerBeat,
    tracks: [track],
  };
}

/**
 * 把多条 MIDI 轨各落成一条人声轨（多轨工程）。
 * trackIndexes 为源文件轨号列表；缺省 = 所有带音符的轨；都匹配不上时回退为一条空人声轨。
 */
export function importTracksToDoc(input: MidiImport, name: string, trackIndexes?: readonly number[]): StudioDoc {
  const wanted = trackIndexes === undefined ? input.tracks.map((track) => track.index) : [...trackIndexes];
  const tracks: VocalTrack[] = [];
  const stepTick = defaultCurveStep(input.ticksPerBeat);
  for (const sourceIndex of wanted) {
    const position = input.tracks.findIndex((track) => track.index === sourceIndex);
    if (position < 0) continue;
    const source = input.tracks[position];
    tracks.push(emptyVocalTrack(source.name || `Track ${source.index + 1}`, {
      stepTick,
      notes: docNotes(input.perTrack[position] ?? []),
    }));
  }
  return {
    version: 2,
    name,
    tempo: input.tempo,
    ticksPerBeat: input.ticksPerBeat,
    tracks: tracks.length ? tracks : [emptyVocalTrack('人声轨', { stepTick })],
  };
}

// ── 导出：自写 Type-1 SMF 编码器 ──────────────────────────────────────────

interface TimedBytes {
  tick: number;
  bytes: number[];
}

/** VLQ（delta time 与 meta 长度都用它）。用除法取位，避免 32 位移位截断。 */
function vlq(value: number): number[] {
  let rest = Math.max(0, Math.trunc(value));
  const out = [rest % 128];
  rest = Math.floor(rest / 128);
  while (rest > 0) {
    out.unshift((rest % 128) | 0x80);
    rest = Math.floor(rest / 128);
  }
  return out;
}

function metaEvent(type: number, payload: Uint8Array | number[]): number[] {
  const bytes = Array.from(payload);
  return [0xff, type, ...vlq(bytes.length), ...bytes];
}

function textMeta(type: number, text: string): number[] {
  return metaEvent(type, new TextEncoder().encode(text));
}

function channelEvent(status: number, data1: number, data2: number): number[] {
  return [status, data1, data2];
}

function renderTrack(items: TimedBytes[]): number[] {
  const ordered = [...items].sort((a, b) => a.tick - b.tick);
  const body: number[] = [];
  let at = 0;
  for (const item of ordered) {
    body.push(...vlq(Math.max(0, item.tick - at)), ...item.bytes);
    at = item.tick;
  }
  body.push(...vlq(0), ...metaEvent(0x2f, []));
  const chunk = new Uint8Array(body);
  return [...ascii('MTrk'), (chunk.length >>> 24) & 0xff, (chunk.length >>> 16) & 0xff, (chunk.length >>> 8) & 0xff, chunk.length & 0xff, ...chunk];
}

function ascii(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

/** 工程 → Type-1 .mid（轨 0 tempo/拍号，轨 1 音符，轨 2 歌词）。导出指定人声轨（缺省第一条）。 */
export function writeDocMidi(doc: StudioDoc, trackId?: string): Uint8Array {
  const ppq = doc.ticksPerBeat > 0 ? doc.ticksPerBeat : TICKS_PER_BEAT;
  const usPerBeat = Math.max(1, Math.round(60_000_000 / (doc.tempo || 120)));
  const track = findVocalTrack(doc, trackId);
  const notes = sortNotes(track?.notes ?? []);

  const conductor: TimedBytes[] = [
    { tick: 0, bytes: textMeta(0x03, doc.name || 'studio') },
    { tick: 0, bytes: metaEvent(0x51, [(usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff]) },
    { tick: 0, bytes: metaEvent(0x58, [4, 2, 24, 8]) },
  ];

  const noteItems: TimedBytes[] = [];
  for (const note of notes) {
    const midi = Math.min(127, Math.max(0, Math.round(note.midi)));
    const start = Math.max(0, Math.round(note.start));
    const end = Math.max(start + 1, Math.round(note.start + note.length));
    noteItems.push({ tick: start, bytes: channelEvent(0x90, midi, 100) });
    noteItems.push({ tick: end, bytes: channelEvent(0x80, midi, 0) });
  }

  const lyricItems: TimedBytes[] = [];
  for (const note of notes) {
    if (!note.lyric.trim()) continue;
    lyricItems.push({ tick: Math.max(0, Math.round(note.start)), bytes: textMeta(0x05, note.lyric.trim()) });
  }

  const tracks = [conductor, noteItems, lyricItems].map(renderTrack);
  const header = [...ascii('MThd'), 0, 0, 0, 6, 0, 1, (tracks.length >> 8) & 0xff, tracks.length & 0xff, (ppq >> 8) & 0xff, ppq & 0xff];
  const bytes = [...header, ...tracks.flat()];
  if (bytes.length > 0xffffff) throw new Error('工程过大，导出的 .mid 超过 16MB，请分段导出');
  return Uint8Array.from(bytes);
}
