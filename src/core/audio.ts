/**
 * 音频轨与音频片段的纯函数编辑接口。
 *
 * 音频片段只保存宿主资产引用（assetId）与时间轴上的摆放：
 * - `startTick`：在工程时间轴上的起点（musical time，改 BPM 时随音符一起移动）；
 * - `offsetSec` / `durationSec`：素材内部的裁剪窗口（秒，音频本身是时间量）。
 * 文档不内嵌 PCM，真实波形由宿主按 assetId 提供。
 */
import { secToTick, tickToSec } from './timeline';
import { requireAudioTrack, updateAudioTrack } from './tracks';
import { clipId as newClipId, type AudioClip, type StudioDoc } from './types';

/** 新建片段的输入：id 由库生成。 */
export interface AudioClipInput {
  assetId: string;
  name?: string;
  /** 时间轴起点（tick），缺省 0。 */
  startTick?: number;
  /** 素材内起点偏移（秒），缺省 0。 */
  offsetSec?: number;
  /** 播放时长（秒，> 0）。 */
  durationSec: number;
  /** 线性增益，缺省 1。 */
  gain?: number;
}

/** 可改的片段字段。 */
export type AudioClipPatch = Partial<Pick<AudioClip, 'assetId' | 'name' | 'startTick' | 'offsetSec' | 'durationSec' | 'gain'>>;

function finite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function requireAssetId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('clip assetId must be a non-empty string');
  }
  return value.trim();
}

function nonNegative(value: unknown, label: string): number {
  const number = finite(value, label);
  if (number < 0) throw new Error(`${label} must be >= 0`);
  return number;
}

function positiveDuration(value: unknown): number {
  const number = finite(value, 'clip.durationSec');
  if (number <= 0) throw new Error('clip.durationSec must be > 0');
  return number;
}

/** 片段在工程时间轴上的结束 tick（秒时长按当前 tempo / PPQ 折算）。 */
export function audioClipEndTick(doc: Pick<StudioDoc, 'tempo' | 'ticksPerBeat'>, clip: AudioClip): number {
  return clip.startTick + secToTick(clip.durationSec, doc.tempo, doc.ticksPerBeat);
}

/** 片段在工程时间轴上的起点秒。 */
export function audioClipStartSec(doc: Pick<StudioDoc, 'tempo' | 'ticksPerBeat'>, clip: AudioClip): number {
  return tickToSec(clip.startTick, doc.tempo, doc.ticksPerBeat);
}

function requireClip(doc: StudioDoc, trackId: string, clipId: string): AudioClip {
  const track = requireAudioTrack(doc, trackId);
  const clip = track.clips.find((item) => item.id === clipId);
  if (!clip) throw new Error(`no audio clip ${JSON.stringify(clipId)} on track ${JSON.stringify(trackId)}`);
  return clip;
}

/** 追加一个音频片段；assetId 必须非空、durationSec 必须为正。 */
export function addAudioClip(doc: StudioDoc, trackId: string, input: AudioClipInput): StudioDoc {
  requireAudioTrack(doc, trackId);
  const assetId = requireAssetId(input.assetId);
  const durationSec = positiveDuration(input.durationSec);
  const offsetSec = nonNegative(input.offsetSec ?? 0, 'clip.offsetSec');
  const startTick = Math.max(0, Math.round(nonNegative(input.startTick ?? 0, 'clip.startTick')));
  const gain = input.gain === undefined ? undefined : nonNegative(input.gain, 'clip.gain');
  const name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : undefined;
  const clip: AudioClip = {
    id: newClipId(),
    assetId,
    ...(name === undefined ? {} : { name }),
    startTick,
    offsetSec,
    durationSec,
    ...(gain === undefined ? {} : { gain }),
  };
  return updateAudioTrack(doc, trackId, (track) => ({ ...track, clips: [...track.clips, clip] }));
}

/** 局部修改一个片段（move/trim 都可由它组合；非法值抛错）。 */
export function patchAudioClip(doc: StudioDoc, trackId: string, clipId: string, patch: AudioClipPatch): StudioDoc {
  requireClip(doc, trackId, clipId);
  return updateAudioTrack(doc, trackId, (track) => {
    const index = track.clips.findIndex((item) => item.id === clipId);
    const current = track.clips[index];
    const next: AudioClip = { ...current };
    if (patch.assetId !== undefined) next.assetId = requireAssetId(patch.assetId);
    if ('name' in patch) {
      const name = typeof patch.name === 'string' ? patch.name.trim() : '';
      if (name === '') delete next.name;
      else next.name = name;
    }
    if (patch.startTick !== undefined) next.startTick = Math.max(0, Math.round(nonNegative(patch.startTick, 'clip.startTick')));
    if (patch.offsetSec !== undefined) next.offsetSec = nonNegative(patch.offsetSec, 'clip.offsetSec');
    if (patch.durationSec !== undefined) next.durationSec = positiveDuration(patch.durationSec);
    if (patch.gain !== undefined) next.gain = nonNegative(patch.gain, 'clip.gain');
    const clips = [...track.clips];
    clips[index] = next;
    return { ...track, clips };
  });
}

/** 移动片段到新的起点 tick（>= 0）。 */
export function moveAudioClip(doc: StudioDoc, trackId: string, clipId: string, startTick: number): StudioDoc {
  return patchAudioClip(doc, trackId, clipId, { startTick });
}

/**
 * 裁剪片段的一端：
 * - edge 'start'：改起点 tick；素材偏移同步增减，时长反向变化（不能裁到素材起点之前 / 不能裁没）；
 * - edge 'end'：改终点 tick；起点与素材偏移不变，时长随之变化。
 */
export function trimAudioClip(
  doc: StudioDoc,
  trackId: string,
  clipId: string,
  edge: 'start' | 'end',
  tick: number,
): StudioDoc {
  const clip = requireClip(doc, trackId, clipId);
  const at = Math.max(0, Math.round(finite(tick, 'trim tick')));
  if (edge === 'start') {
    const endTick = audioClipEndTick(doc, clip);
    if (at >= endTick) throw new Error('trimming the start must leave a positive clip duration');
    const deltaSec = tickToSec(at - clip.startTick, doc.tempo, doc.ticksPerBeat);
    const offsetSec = clip.offsetSec + deltaSec;
    const durationSec = clip.durationSec - deltaSec;
    if (offsetSec < -1e-9) throw new Error('the clip cannot extend before the start of its audio asset');
    if (durationSec <= 0) throw new Error('trimming the start must leave a positive clip duration');
    return patchAudioClip(doc, trackId, clipId, {
      startTick: at,
      offsetSec: Math.max(0, offsetSec),
      durationSec,
    });
  }
  if (edge === 'end') {
    if (at <= clip.startTick) throw new Error('trimming the end must leave a positive clip duration');
    const durationSec = tickToSec(at - clip.startTick, doc.tempo, doc.ticksPerBeat);
    if (durationSec <= 0) throw new Error('trimming the end must leave a positive clip duration');
    return patchAudioClip(doc, trackId, clipId, { durationSec });
  }
  throw new Error(`unknown trim edge ${JSON.stringify(edge)}`);
}

/** 在 atTick 处把一个片段拆成左右两段（拆分点必须严格在片段内部）。 */
export function splitAudioClip(doc: StudioDoc, trackId: string, clipId: string, atTick: number): StudioDoc {
  const clip = requireClip(doc, trackId, clipId);
  const at = Math.round(finite(atTick, 'split tick'));
  const endTick = audioClipEndTick(doc, clip);
  if (at <= clip.startTick || at >= endTick) {
    throw new Error('split tick must be strictly inside the clip');
  }
  const leftSec = tickToSec(at - clip.startTick, doc.tempo, doc.ticksPerBeat);
  const left: AudioClip = { ...clip, durationSec: leftSec };
  const right: AudioClip = {
    ...clip,
    id: newClipId(),
    startTick: at,
    offsetSec: clip.offsetSec + leftSec,
    durationSec: clip.durationSec - leftSec,
  };
  return updateAudioTrack(doc, trackId, (track) => ({
    ...track,
    clips: track.clips.flatMap((item) => (item.id === clipId ? [left, right] : [item])),
  }));
}

/** 删除一个片段；片段不存在时返回原文档。 */
export function removeAudioClip(doc: StudioDoc, trackId: string, clipId: string): StudioDoc {
  return updateAudioTrack(doc, trackId, (track) => {
    if (!track.clips.some((item) => item.id === clipId)) return track;
    return { ...track, clips: track.clips.filter((item) => item.id !== clipId) };
  });
}
