/**
 * 音频就绪状态机与按轨道隔离的就绪音频表（纯函数、零 React/DOM 依赖）。
 *
 * “音频就绪”指当前活跃轨道中某段已有可播放音频，不在乎来源；宿主事件与内部渲染结果
 * 都通过统一的就绪表入口写入。状态机当前区分 未就绪/就绪，后续可扩展更多状态。
 */
export type AudioReadyStatus = 'notReady' | 'ready';

export type AudioReadyStateEvent =
  | { type: 'audio-received' }
  | { type: 'audio-revoked' }
  | { type: 'reset' };

export function transitionAudioReady(prev: AudioReadyStatus, event: AudioReadyStateEvent): AudioReadyStatus {
  switch (event.type) {
    case 'audio-received':
      return 'ready';
    case 'audio-revoked':
    case 'reset':
      return 'notReady';
    default:
      return prev;
  }
}

export function audioReadyPlayable(status: AudioReadyStatus): boolean {
  return status === 'ready';
}

export interface AudioReadyPcm {
  samples: Float32Array;
  sampleRate: number;
  /** samples[0] 相对段起点的偏移秒（默认 0）。 */
  offsetSec?: number;
  /** 可选内容指纹：提供后与当前段指纹不符视为未就绪；省略时由下发方负责新鲜度。 */
  fingerprint?: string;
}

/** 已解析目标轨道的统一就绪事件（库内写入入口）。 */
export interface TrackAudioReadyEvent {
  trackId: string;
  segmentIndex: number;
  audio: AudioReadyPcm | null;
}

export type ReadyAudioStore = ReadonlyMap<string, ReadonlyMap<number, AudioReadyPcm>>;

/** 是否存在指定指纹的就绪条目（供渲染队列 isSettled 查询内部合成结果是否已就绪）。 */
export function hasReadyFingerprint(store: ReadyAudioStore, fingerprint: string): boolean {
  for (const bucket of store.values()) {
    for (const entry of bucket.values()) {
      if (entry.fingerprint === fingerprint) return true;
    }
  }
  return false;
}

export function createReadyAudioStore(): Map<string, ReadonlyMap<number, AudioReadyPcm>> {
  return new Map();
}

/** 不可变更新某轨某段的就绪音频：audio 为 null 表示撤销该段就绪。 */
export function applyAudioReadyToStore(
  store: ReadyAudioStore,
  event: TrackAudioReadyEvent,
): Map<string, ReadonlyMap<number, AudioReadyPcm>> {
  const next = new Map(store);
  const bucket = new Map(next.get(event.trackId) ?? []);
  if (event.audio) {
    bucket.set(event.segmentIndex, event.audio);
  } else {
    bucket.delete(event.segmentIndex);
  }
  if (bucket.size > 0) next.set(event.trackId, bucket);
  else next.delete(event.trackId);
  return next;
}

/** 读取指定轨道某段的可用就绪音频；条目声明了指纹且与当前段指纹不同则视为未就绪。 */
export function readTrackReadyAudio(
  store: ReadyAudioStore,
  trackId: string,
  segmentIndex: number,
  fingerprint?: string,
): AudioReadyPcm | null {
  const entry = store.get(trackId)?.get(segmentIndex);
  if (!entry) return null;
  if (entry.fingerprint !== undefined && fingerprint !== undefined && entry.fingerprint !== fingerprint) return null;
  return entry;
}

/** 保留指定轨道内满足条件的条目（其余清除）；不满足条件的其他轨道桶原样保留。 */
export function retainTrackReadyAudio(
  store: ReadyAudioStore,
  trackId: string,
  keep: (entry: AudioReadyPcm, segmentIndex: number) => boolean,
): Map<string, ReadonlyMap<number, AudioReadyPcm>> {
  const next = new Map(store);
  const source = next.get(trackId);
  if (!source) return next;
  const bucket = new Map<number, AudioReadyPcm>();
  for (const [index, entry] of source) {
    if (keep(entry, index)) bucket.set(index, entry);
  }
  if (bucket.size > 0) next.set(trackId, bucket);
  else next.delete(trackId);
  return next;
}
