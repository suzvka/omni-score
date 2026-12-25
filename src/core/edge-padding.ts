/**
 * 乐句首尾自动 SP 边距（Web 钢琴窗与 DSSP 适配层同口径）。
 *
 * 对齐宿主 PieceDivider：piece 首边界 = 首音符 − λ、尾边界 = 末音符尾 + ρ，
 * λ/ρ 的取值由段切分（timeline.splitSegments）按组算好并挂在 Segment 上；
 * 休止音符侧为 0（studio 无 onset 表，λ 取 paddingBase）。
 *
 * 边距只进契约 state：钢琴窗的音素行/歌词行由未垫的段构建，否则会整体偏移；
 * 波形与逐音素时长必须裁回段长——段按整轴绝对秒排程，超长会与下一段错位。
 */
import type { TimelineNote } from './types';

/**
 * 段首尾各补一个 SP 休止音符（各自独立成组）。
 * 句首用中性 C4（镜像适配层：首位置给常数音高）；句尾沿用末音符高。
 * 段首/段尾本身是休止时不补（对齐 PieceDivider：rest 侧 padding 为 0，空白已由休止音符表达）。
 */
export function padSegmentNotes(notes: TimelineNote[], headSeconds: number, tailSeconds: number): TimelineNote[] {
  if (!notes.length) return notes;
  const head = notes[0].rest ? 0 : Math.max(0, headSeconds);
  const tail = notes[notes.length - 1].rest ? 0 : Math.max(0, tailSeconds);
  if (head <= 0 && tail <= 0) return notes;
  const first = notes[0];
  const last = notes[notes.length - 1];
  return [
    ...(head > 0
      ? [{
          id: 'pad:head',
          synthetic: true,
          rest: true,
          startTick: first.startTick,
          endTick: first.startTick,
          startSec: first.startSec - head,
          durSec: head,
          midi: 60,
          lyric: '',
          pinyin: '',
          groupId: 'pad:head',
        }]
      : []),
    ...notes,
    ...(tail > 0
      ? [{
          id: 'pad:tail',
          synthetic: true,
          rest: true,
          startTick: last.endTick,
          endTick: last.endTick,
          startSec: last.startSec + last.durSec,
          durSec: tail,
          midi: last.midi,
          lyric: '',
          pinyin: '',
          groupId: 'pad:tail',
        }]
      : []),
  ];
}

/** 逐音素时长去掉头/尾的边距音素（每侧至多一个 SP；缺席侧传 0）。 */
export function trimEdgePhonemes(durations: number[] | null, headCount: number, tailCount: number): number[] | null {
  const head = Math.max(0, headCount);
  const tail = Math.max(0, tailCount);
  if (!durations || head + tail <= 0 || durations.length <= head + tail) return durations;
  return durations.slice(head, durations.length - tail);
}

/** 裁掉波形头尾边距，回到段时长；过短波形（异常上游）原样返回。 */
export function cropEdgeSamples(
  samples: Float32Array,
  sampleRate: number,
  headSeconds: number,
  tailSeconds: number,
): Float32Array {
  const head = Math.max(0, Math.round(headSeconds * sampleRate));
  const tail = Math.max(0, Math.round(tailSeconds * sampleRate));
  if (head + tail <= 0) return samples;
  return samples.length > head + tail ? samples.slice(head, samples.length - tail) : samples;
}