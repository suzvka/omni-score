/**
 * tick ↔ 秒 换算、时间轴解析与选区切段（纯函数，可在 node 侧测试）。
 *
 * 解析规则（已敲定）：按 (start, id) 排序后线性扫描——
 * 起始早于前一个音符终点的音符**整体丢弃**（连带歌词，前一个音符自然演奏到结尾）；
 * 空隙补 rest:true 的实体休止（契约 notes 无 position，序列不能有空洞）。
 * 工程只持单一 tempo：导入 tempo 变化的 MIDI 时按秒折算到该 tempo 的 tick 网格。
 */
import {
  defaultCurveStep,
  emptyCurves,
  noteId,
  PADDING_BASE,
  type LegacyNotePhonemePlan,
  type ResolvedTimeline,
  type Segment,
  type StudioDoc,
  type StudioNote,
  type SyllableSpec,
  type TimelineNote,
} from './types';
import { findVocalTrack } from './tracks';
import { sliceCurves } from './curves';

export function tickToSec(tick: number, tempo: number, ticksPerBeat: number): number {
  return (tick * 60) / (ticksPerBeat * tempo);
}

export function secToTick(sec: number, tempo: number, ticksPerBeat: number): number {
  return (sec * ticksPerBeat * tempo) / 60;
}

export interface PlaybackWindow {
  fromSec: number;
  toSec: number;
}

/** 播放范围：有选区时播放选区，否则从当前播放头播到曲尾；已在曲尾则从头开始。
 * 秒一律为时间轴绝对秒（tick 0 起点），与播放头/段的排程基准一致。 */
export function playbackWindow(input: {
  totalSeconds: number;
  tempo: number;
  ticksPerBeat: number;
  selection: { from: number; to: number } | null;
  currentSec: number;
}): PlaybackWindow {
  const { totalSeconds, tempo, ticksPerBeat, selection, currentSec } = input;
  const duration = Math.max(0, totalSeconds);
  if (selection) {
    const fromSec = Math.min(duration, Math.max(0, tickToSec(selection.from, tempo, ticksPerBeat)));
    const toSec = Math.min(duration, Math.max(fromSec, tickToSec(selection.to, tempo, ticksPerBeat)));
    return { fromSec, toSec };
  }
  const fromSec = currentSec >= duration - 0.01 || currentSec < 0 ? 0 : Math.min(duration, currentSec);
  return { fromSec, toSec: duration };
}

/** 吸附到网格（division = 每拍几分之一个单位，如 4=四分、16=十六分；off 关闭则 1）。 */
export function snapTick(tick: number, ticksPerBeat: number, division: number): number {
  if (division <= 0) return tick;
  const unit = ticksPerBeat / division;
  return Math.round(tick / unit) * unit;
}

export function sortNotes(notes: StudioNote[]): StudioNote[] {
  return [...notes].sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 兼容读取旧版 JSON 的 note.phonemes（auto/edited 秒数组），新文档只写 syllable。 */
function readLegacyPlan(note: StudioNote): LegacyNotePhonemePlan | undefined {
  const raw = (note as StudioNote & { phonemes?: unknown }).phonemes;
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw as { auto?: unknown; edited?: unknown };
  const auto = Array.isArray(source.auto) && source.auto.every((value) => typeof value === 'number')
    ? source.auto as number[]
    : undefined;
  const edited = Array.isArray(source.edited) && source.edited.every((value) => typeof value === 'number')
    ? source.edited as number[]
    : undefined;
  if (!auto && !edited) return undefined;
  return { ...(auto ? { auto } : {}), ...(edited ? { edited } : {}) };
}

/**
 * 把 [from, to) 选区内的音符解析成无空洞、无重叠的发音序列。
 * 跨越选区边界的音符按完整长度取（不切断音节）；首音符起点即序列原点。
 * 拖音组：发音信息挂在 group 上（显示 lyric/pinyin 或显式 syllable.phonemes），
 * 组内后续音符不是休止；音节只落在组内第一个发音音符（载体）上。
 *
 * 多轨文档里只解析指定的人声轨（trackId 缺省 = 第一条人声轨）；
 * 该轨的参数曲线网格随解析结果一并带出（供后续切段切片）。
 */
export function resolveTimeline(doc: StudioDoc, from: number, to: number, trackId?: string): ResolvedTimeline {
  const { tempo, ticksPerBeat } = doc;
  const track = findVocalTrack(doc, trackId);
  const trackNotes = track?.notes ?? [];
  const curves = track?.curves ?? emptyCurves(defaultCurveStep(ticksPerBeat));
  const picked = sortNotes(trackNotes).filter((n) => n.start < to && n.start + n.length > from && n.length > 0);
  const groupVoice = new Map<string, { lyric: string; pinyin: string; language?: string; syllable?: SyllableSpec; legacyPlan?: LegacyNotePhonemePlan }>();
  for (const note of picked) {
    const explicit = note.syllable !== undefined;
    if ((note.lyric.trim() === '' && !explicit) || groupVoice.has(note.groupId)) continue;
    const legacyPlan = readLegacyPlan(note);
    groupVoice.set(note.groupId, {
      lyric: note.lyric.trim(),
      pinyin: note.pinyin.trim(),
      ...(note.language !== undefined ? { language: note.language } : {}),
      ...(explicit ? { syllable: note.syllable } : {}),
      ...(legacyPlan ? { legacyPlan } : {}),
    });
  }
  const notes: TimelineNote[] = [];
  const dropped: string[] = [];
  const voiced = new Set<string>();
  // 序列原点 = 解析窗口起点（studio 全局恒 0）：时间基准必须与首音符解耦，
  // 否则删除首个音符会让播放头/段起点整体平移（播放头视觉右跳、段排程错位）。
  const origin = from;
  let cursor = origin;
  for (const note of picked) {
    if (note.start < cursor) {
      dropped.push(note.id);
      continue;
    }
    if (note.start > cursor) {
      // 空隙休止的音高没有语义，取前一个音的音高（镜像 DSSP 适配层 lastMidi）：
      // ph_midi=0 是 8Hz 的极端离群值，会让 duration 预测器整组输出 0，
      // 服务端 applyDuration 随即拒单（“cannot fill the alignment group”）。
      notes.push(gapRest(cursor, note.start, tempo, ticksPerBeat, origin, notes[notes.length - 1]?.midi ?? note.midi));
    }
    const voice = groupVoice.get(note.groupId);
    const rest = voice === undefined;
    const carrier = !rest && !voiced.has(note.groupId);
    if (!rest) voiced.add(note.groupId);
    notes.push({
      id: note.id,
      synthetic: false,
      rest,
      startTick: note.start,
      endTick: note.start + note.length,
      startSec: tickToSec(note.start - origin, tempo, ticksPerBeat),
      durSec: tickToSec(note.length, tempo, ticksPerBeat),
      midi: note.midi,
      lyric: carrier ? voice.lyric : '',
      pinyin: carrier ? voice.pinyin : '',
      groupId: rest ? `gap:${note.start}` : note.groupId,
      ...(carrier && voice.language !== undefined ? { language: voice.language } : {}),
      ...(carrier && voice.syllable ? { syllable: voice.syllable } : {}),
      ...(carrier && voice.legacyPlan ? { legacyPlan: voice.legacyPlan } : {}),
    });
    cursor = note.start + note.length;
  }
  return { notes, dropped, curves };
}

function gapRest(
  fromTick: number,
  toTick: number,
  tempo: number,
  ticksPerBeat: number,
  origin: number,
  midi: number,
): TimelineNote {
  return {
    id: `gap:${fromTick}`,
    synthetic: true,
    rest: true,
    startTick: fromTick,
    endTick: toTick,
    startSec: tickToSec(fromTick - origin, tempo, ticksPerBeat),
    durSec: tickToSec(toTick - fromTick, tempo, ticksPerBeat),
    midi,
    lyric: '',
    pinyin: '',
    groupId: `gap:${fromTick}`,
  };
}

/**
 * 段切分：复刻宿主 PieceDivider（dspxmodel/src/piece/PieceDivider.cpp）——
 * 以「同起点音符」为组，组首 padding λ=paddingBase（studio 无 onset 表，前导非 onset
 * 音素恒为 0）、组尾 padding ρ=paddingBase；休止音符 λ=ρ=0。相邻组 gap ≥ max(gap阈值, ρ+λ)
 * 才断段。段的可听范围 = [组首音符起点, 组内最大结束]，λ/ρ 只作为 headPad/tailPad 进
 * state 的 SP 上下文（渲染后裁掉）；断段处的整段休止不进任何一段（官方同样只截 ρ/λ 两侧）。
 *
 * synthetic 的空隙休止不是音符：不参与分组与断段判定，只随段切片保留（段内空白）。
 */
export interface SegmentLayout {
  /** 组首 padding λ（秒）；缺省 PADDING_BASE。 */
  lambdaOf?: (note: TimelineNote) => number;
  /** 组尾 padding ρ（秒）；缺省 PADDING_BASE（休止 0）。 */
  rhoOf?: (note: TimelineNote) => number;
}

export function splitSegments(
  timeline: ResolvedTimeline,
  restSplitSeconds: number,
  layout: SegmentLayout = {},
): Segment[] {
  const items = timeline.notes;
  const lambdaOf = layout.lambdaOf ?? (() => PADDING_BASE);
  const rhoOf = layout.rhoOf ?? ((note: TimelineNote) => (note.rest ? 0 : PADDING_BASE));
  interface StartGroup {
    start: number;
    end: number;
    lambda: number;
    rho: number;
    first: number;
    last: number;
  }
  const groups: StartGroup[] = [];
  items.forEach((note, index) => {
    if (note.synthetic) return;
    const start = note.startSec;
    const end = note.startSec + note.durSec;
    const lambda = note.rest ? 0 : Math.max(0, lambdaOf(note));
    const rho = note.rest ? 0 : Math.max(0, rhoOf(note));
    const current = groups[groups.length - 1];
    if (current && Math.abs(current.start - start) < 1e-9) {
      if (end >= current.end) {
        current.end = end;
        current.rho = rho;
      }
      current.lambda = Math.min(current.lambda, lambda);
      current.last = index;
      return;
    }
    groups.push({ start, end, lambda, rho, first: index, last: index });
  });
  if (!groups.length) return [];
  const segments: Segment[] = [];
  let first = 0;
  let bodyEnd = groups[0].end;
  let rho = groups[0].rho;
  const flush = (last: number): void => {
    const slice = items.slice(groups[first].first, groups[last].last + 1);
    // 纯休止段无需送 GPU
    if (!slice.some((n) => !n.rest)) return;
    const startSec = groups[first].start;
    const startTick = slice[0].startTick;
    const endTick = slice[slice.length - 1].endTick;
    segments.push({
      index: segments.length,
      startTick,
      endTick,
      startSec,
      endSec: bodyEnd,
      notes: slice.map((n) => ({ ...n, startSec: n.startSec - startSec })),
      headPadSeconds: groups[first].lambda,
      tailPadSeconds: rho,
      curves: sliceCurves(timeline.curves, startTick, endTick),
    });
  };
  for (let i = 1; i < groups.length; i += 1) {
    const gap = groups[i].start - bodyEnd;
    if (gap >= Math.max(restSplitSeconds, rho + groups[i].lambda)) {
      flush(i - 1);
      first = i;
      bodyEnd = groups[i].end;
      rho = groups[i].rho;
      continue;
    }
    if (groups[i].end >= bodyEnd) {
      bodyEnd = groups[i].end;
      rho = groups[i].rho;
    }
  }
  flush(groups.length - 1);
  return segments;
}

/** 新音符的默认歌词：zh 词典按拼音直查必命中（不红标）；空歌词 = 休止，音符必须发声。 */
export const DEFAULT_NOTE_LYRIC = 'a';

/** 便于测试与 UI 复用的新音符构造。 */
export function makeNote(start: number, length: number, midi: number, lyric = ''): StudioNote {
  return { id: noteId(), start, length, midi, lyric, pinyin: '', groupId: noteId() };
}
