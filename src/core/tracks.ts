/**
 * 多轨文档的轨道管理纯函数。
 *
 * 轨道分为人声轨（音符 + 歌词 + 参数曲线）与音频轨（波形片段，引用宿主资产）。
 * 所有写操作都返回新文档；目标轨道不存在或类型不符时抛出可读错误。
 */
import type { AudioTrack, StudioDoc, StudioTrack, VocalTrack } from './types';

/** 按 id 找轨道（任意类型）。 */
export function findTrack(doc: StudioDoc, trackId: string): StudioTrack | undefined {
  return doc.tracks.find((track) => track.id === trackId);
}

/**
 * 找一条人声轨：给了 trackId 就精确查（类型不符返回 undefined），
 * 没给就取第一条人声轨。
 */
export function findVocalTrack(doc: StudioDoc, trackId?: string): VocalTrack | undefined {
  if (trackId !== undefined) {
    const track = doc.tracks.find((item) => item.id === trackId);
    return track?.kind === 'vocal' ? track : undefined;
  }
  return doc.tracks.find((track): track is VocalTrack => track.kind === 'vocal');
}

/** 找一条音频轨。 */
export function findAudioTrack(doc: StudioDoc, trackId: string): AudioTrack | undefined {
  const track = doc.tracks.find((item) => item.id === trackId);
  return track?.kind === 'audio' ? track : undefined;
}

export function requireTrack(doc: StudioDoc, trackId: string): StudioTrack {
  const track = findTrack(doc, trackId);
  if (!track) throw new Error(`no track ${JSON.stringify(trackId)}`);
  return track;
}

export function requireVocalTrack(doc: StudioDoc, trackId?: string): VocalTrack {
  const track = findVocalTrack(doc, trackId);
  if (!track) {
    throw new Error(trackId === undefined
      ? 'the document has no vocal track'
      : `track ${JSON.stringify(trackId)} is not a vocal track`);
  }
  return track;
}

export function requireAudioTrack(doc: StudioDoc, trackId: string): AudioTrack {
  const track = findAudioTrack(doc, trackId);
  if (!track) throw new Error(`track ${JSON.stringify(trackId)} is not an audio track`);
  return track;
}

function replaceTrack(doc: StudioDoc, trackId: string, next: StudioTrack): StudioDoc {
  return { ...doc, tracks: doc.tracks.map((track) => (track.id === trackId ? next : track)) };
}

/** 对一条轨道应用更新；update 返回原对象时视为无变化，返回原文档。 */
export function updateTrack<T extends StudioTrack>(
  doc: StudioDoc,
  trackId: string,
  update: (track: T) => T,
): StudioDoc {
  const target = requireTrack(doc, trackId) as T;
  const next = update(target);
  if (next === target) return doc;
  return replaceTrack(doc, trackId, next);
}

export function updateVocalTrack(
  doc: StudioDoc,
  trackId: string | undefined,
  update: (track: VocalTrack) => VocalTrack,
): StudioDoc {
  const target = requireVocalTrack(doc, trackId);
  const next = update(target);
  if (next === target) return doc;
  return replaceTrack(doc, target.id, next);
}

export function updateAudioTrack(
  doc: StudioDoc,
  trackId: string,
  update: (track: AudioTrack) => AudioTrack,
): StudioDoc {
  const target = requireAudioTrack(doc, trackId);
  const next = update(target);
  if (next === target) return doc;
  return replaceTrack(doc, target.id, next);
}

/** 追加一条轨道；id 重复时拒绝。 */
export function addTrack(doc: StudioDoc, track: StudioTrack): StudioDoc {
  if (doc.tracks.some((item) => item.id === track.id)) {
    throw new Error(`track id ${JSON.stringify(track.id)} already exists`);
  }
  return { ...doc, tracks: [...doc.tracks, track] };
}

/** 删除一条轨道；至少要保留一条轨道。 */
export function removeTrack(doc: StudioDoc, trackId: string): StudioDoc {
  if (!doc.tracks.some((track) => track.id === trackId)) return doc;
  if (doc.tracks.length <= 1) throw new Error('a document must keep at least one track');
  return { ...doc, tracks: doc.tracks.filter((track) => track.id !== trackId) };
}

/** 改轨道名（空名拒绝）。 */
export function renameTrack(doc: StudioDoc, trackId: string, name: string): StudioDoc {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (clean === '') throw new Error('track name must not be empty');
  return updateTrack(doc, trackId, (track) => (track.name === clean ? track : { ...track, name: clean }));
}

/** 调整轨道顺序（toIndex 越界时夹到两端）。 */
export function moveTrack(doc: StudioDoc, trackId: string, toIndex: number): StudioDoc {
  const from = doc.tracks.findIndex((track) => track.id === trackId);
  if (from < 0) throw new Error(`no track ${JSON.stringify(trackId)}`);
  const target = Math.max(0, Math.min(doc.tracks.length - 1, Math.round(toIndex)));
  if (target === from) return doc;
  const tracks = [...doc.tracks];
  const [moved] = tracks.splice(from, 1);
  tracks.splice(target, 0, moved);
  return { ...doc, tracks };
}

/** 新轨道的默认名字（「人声轨」「人声轨 2」…，避开已有重名）。 */
export function suggestTrackName(doc: StudioDoc, kind: StudioTrack['kind']): string {
  const base = kind === 'vocal' ? '人声轨' : '音频轨';
  const used = new Set(doc.tracks.map((track) => track.name));
  if (!used.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const name = `${base} ${index}`;
    if (!used.has(name)) return name;
  }
}
