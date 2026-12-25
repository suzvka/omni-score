/**
 * 宿主音频资产注册表（`@yungui/omni-score/react`）。
 *
 * 文档里的音频片段只保存 `assetId` 引用，真实 PCM 由宿主登记在这里：
 * - 宿主可以 `registerAudioAsset(createAudioAsset(...))` 直接登记已解码的波形；
 * - 也可以用 `decodeAudioFile(file)` 把用户选择的音频文件解码为单声道资产并登记；
 * - 编辑器按 assetId 取波形用于播放、导出与波形显示，未登记的片段静默跳过。
 *
 * 注册表是模块级内存表，订阅接口供 React 组件（useSyncExternalStore）感知后补登记。
 */
export interface AudioAsset {
  id: string;
  name: string;
  /** 单声道 PCM（-1..1）。 */
  samples: Float32Array;
  sampleRate: number;
  durationSec: number;
  /** 归一化波形峰值（0..1），覆盖整段素材时长，供波形绘制。 */
  peaks: Float32Array;
}

const PEAK_BUCKETS = 512;

let assets = new Map<string, AudioAsset>();
let version = 0;
const listeners = new Set<() => void>();
let seq = 0;

function notify(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

function newAssetId(): string {
  seq += 1;
  return `as_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}${seq.toString(36)}`;
}

/** 计算整段素材的归一化峰值包络（每桶取绝对值最大值）。 */
export function computeAssetPeaks(samples: Float32Array, buckets = PEAK_BUCKETS): Float32Array {
  const count = Math.max(1, Math.floor(buckets));
  const peaks = new Float32Array(count);
  if (samples.length === 0) return peaks;
  for (let bucket = 0; bucket < count; bucket += 1) {
    const from = Math.floor((bucket * samples.length) / count);
    const to = Math.max(from + 1, Math.floor(((bucket + 1) * samples.length) / count));
    let peak = 0;
    for (let i = from; i < to && i < samples.length; i += 1) {
      const value = Math.abs(samples[i]);
      if (value > peak) peak = value;
    }
    peaks[bucket] = peak > 1 ? 1 : peak;
  }
  return peaks;
}

export interface AudioAssetInput {
  id?: string;
  name?: string;
  samples: Float32Array;
  sampleRate: number;
  peaks?: Float32Array;
}

/** 构造一个音频资产（不登记）；id 缺省自动生成。 */
export function createAudioAsset(input: AudioAssetInput): AudioAsset {
  if (!(input.samples instanceof Float32Array)) throw new Error('audio samples must be a Float32Array');
  if (typeof input.sampleRate !== 'number' || !Number.isFinite(input.sampleRate) || input.sampleRate <= 0) {
    throw new Error('audio sampleRate must be a finite number > 0');
  }
  const name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : '音频';
  return {
    id: input.id ?? newAssetId(),
    name,
    samples: input.samples,
    sampleRate: input.sampleRate,
    durationSec: input.samples.length / input.sampleRate,
    peaks: input.peaks ?? computeAssetPeaks(input.samples),
  };
}

/** 登记（或同 id 覆盖）一个音频资产；返回被登记的资产。 */
export function registerAudioAsset(asset: AudioAsset): AudioAsset {
  const next = new Map(assets);
  next.set(asset.id, asset);
  assets = next;
  notify();
  return asset;
}

/** 注销一个音频资产（文档片段会因找不到资产而静默跳过）。 */
export function removeAudioAsset(id: string): void {
  if (!assets.has(id)) return;
  const next = new Map(assets);
  next.delete(id);
  assets = next;
  notify();
}

export function getAudioAsset(id: string): AudioAsset | undefined {
  return assets.get(id);
}

export function listAudioAssets(): AudioAsset[] {
  return [...assets.values()];
}

/** 注册表版本号（useSyncExternalStore 的快照）。 */
export function getAudioAssetsVersion(): number {
  return version;
}

export function subscribeAudioAssets(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 解码音频文件为单声道资产并登记进注册表。
 * 多声道按算术平均混合；解码用的临时 AudioContext 用完即关。
 */
export async function decodeAudioFile(file: Blob, name?: string): Promise<AudioAsset> {
  if (typeof window === 'undefined') throw new Error('decodeAudioFile requires a browser environment');
  const Ctor = (window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) as typeof AudioContext | undefined;
  if (!Ctor) throw new Error('WebAudio is not available');
  const ctx = new Ctor();
  try {
    const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
    const channels = Math.max(1, buffer.numberOfChannels);
    const mono = new Float32Array(buffer.length);
    for (let channel = 0; channel < channels; channel += 1) {
      const data = buffer.getChannelData(channel);
      const gain = 1 / channels;
      const count = Math.min(mono.length, data.length);
      for (let i = 0; i < count; i += 1) mono[i] += data[i] * gain;
    }
    const fallbackName = name ?? (typeof File !== 'undefined' && file instanceof File ? file.name : undefined);
    const asset = createAudioAsset({ name: fallbackName, samples: mono, sampleRate: buffer.sampleRate });
    return registerAudioAsset(asset);
  } finally {
    void ctx.close?.().catch(() => undefined);
  }
}
