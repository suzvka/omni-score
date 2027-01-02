import { describe, expect, it } from 'vitest';
import {
  applyAudioReadyToStore,
  audioReadyPlayable,
  createReadyAudioStore,
  readTrackReadyAudio,
  retainTrackReadyAudio,
  transitionAudioReady,
  type AudioReadyPcm,
  type AudioReadyStateEvent,
  type AudioReadyStatus,
} from '../src/core/audio-ready';

const pcm = (fill: number, fingerprint?: string): AudioReadyPcm => ({
  samples: new Float32Array([fill, fill]),
  sampleRate: 48000,
  ...(fingerprint !== undefined ? { fingerprint } : {}),
});

describe('transitionAudioReady / audioReadyPlayable 状态机', () => {
  it('初始未就绪不可播放，事件驱动后状态与可播放性保持一致', () => {
    const initial: AudioReadyStatus = 'notReady';
    expect(audioReadyPlayable(initial)).toBe(false);

    const ready = transitionAudioReady(initial, { type: 'audio-received' });
    expect(ready).toBe('ready');
    expect(audioReadyPlayable(ready)).toBe(true);

    for (const event of [{ type: 'audio-revoked' }, { type: 'reset' }] as const) {
      const revoked = transitionAudioReady(ready, event);
      expect(audioReadyPlayable(revoked)).toBe(false);
      expect(revoked).toBe('notReady');
    }
  });

  it('连续与重复事件幂等稳定', () => {
    const events: AudioReadyStateEvent[] = [
      { type: 'audio-received' },
      { type: 'audio-received' },
      { type: 'audio-revoked' },
      { type: 'audio-revoked' },
      { type: 'reset' },
      { type: 'audio-received' },
      { type: 'reset' },
      { type: 'reset' },
    ];
    let state: AudioReadyStatus = 'notReady';
    for (const event of events) {
      const next = transitionAudioReady(state, event);
      expect(next).toBe(transitionAudioReady(next, event));
      expect(audioReadyPlayable(next)).toBe(next === 'ready');
      state = next;
    }
  });
});

describe('就绪音频表（按 trackId 隔离）', () => {
  it('同一 segmentIndex 在不同轨道互不覆盖、互不影响', () => {
    let store = createReadyAudioStore();
    const a = pcm(0.1);
    const b = pcm(0.2);

    store = applyAudioReadyToStore(store, { trackId: 'track-a', segmentIndex: 0, audio: a });
    const afterA = store;
    store = applyAudioReadyToStore(store, { trackId: 'track-b', segmentIndex: 0, audio: b });

    expect(readTrackReadyAudio(store, 'track-a', 0)).toBe(a);
    expect(readTrackReadyAudio(store, 'track-b', 0)).toBe(b);
    expect(readTrackReadyAudio(store, 'track-c', 0)).toBeNull();

    // 更新 track-b 后 track-a 的读取结果不变
    const b2 = pcm(0.9);
    store = applyAudioReadyToStore(store, { trackId: 'track-b', segmentIndex: 0, audio: b2 });
    expect(readTrackReadyAudio(store, 'track-a', 0)).toBe(a);
    expect(readTrackReadyAudio(store, 'track-b', 0)).toBe(b2);
    expect(readTrackReadyAudio(afterA, 'track-b', 0)).toBeNull();
  });

  it('audio 为 null 撤销指定段后读取为 null，同轨其他段与其他轨道不受影响', () => {
    let store = createReadyAudioStore();
    store = applyAudioReadyToStore(store, { trackId: 't1', segmentIndex: 0, audio: pcm(0.1) });
    store = applyAudioReadyToStore(store, { trackId: 't1', segmentIndex: 1, audio: pcm(0.2) });
    store = applyAudioReadyToStore(store, { trackId: 't2', segmentIndex: 0, audio: pcm(0.3) });
    const beforeRevoke = store;

    store = applyAudioReadyToStore(store, { trackId: 't1', segmentIndex: 0, audio: null });

    expect(readTrackReadyAudio(store, 't1', 0)).toBeNull();
    expect(readTrackReadyAudio(store, 't1', 1)).not.toBeNull();
    expect(readTrackReadyAudio(store, 't2', 0)).not.toBeNull();

    // 不可变更新：旧快照引用仍保持旧结果
    expect(readTrackReadyAudio(beforeRevoke, 't1', 0)).not.toBeNull();
    // 重复撤销不报错且保持未就绪
    store = applyAudioReadyToStore(store, { trackId: 't1', segmentIndex: 0, audio: null });
    expect(readTrackReadyAudio(store, 't1', 0)).toBeNull();
  });

  it('readTrackReadyAudio 按 fingerprint 判定新鲜度，未携带指纹的条目按下发内容返回', () => {
    let store = createReadyAudioStore();
    const withFp = pcm(0.1, 'fp-1');
    const noFp = pcm(0.2);
    store = applyAudioReadyToStore(store, { trackId: 't', segmentIndex: 0, audio: withFp });
    store = applyAudioReadyToStore(store, { trackId: 't', segmentIndex: 1, audio: noFp });

    expect(readTrackReadyAudio(store, 't', 0, 'fp-1')).toBe(withFp);
    expect(readTrackReadyAudio(store, 't', 0, 'fp-2')).toBeNull();
    expect(readTrackReadyAudio(store, 't', 1)).toBe(noFp);
    expect(readTrackReadyAudio(store, 't', 1, 'fp-any')).toBe(noFp);
  });

  it('applyAudioReadyToStore 与 retainTrackReadyAudio 不修改原 store', () => {
    let store = createReadyAudioStore();
    store = applyAudioReadyToStore(store, { trackId: 't1', segmentIndex: 0, audio: pcm(0.1, 'old') });
    store = applyAudioReadyToStore(store, { trackId: 't1', segmentIndex: 1, audio: pcm(0.2) });
    store = applyAudioReadyToStore(store, { trackId: 't2', segmentIndex: 0, audio: pcm(0.3) });
    const snapshot = store;
    const snapshotEntry = readTrackReadyAudio(snapshot, 't1', 0);

    const replaced = applyAudioReadyToStore(snapshot, { trackId: 't1', segmentIndex: 0, audio: pcm(0.7, 'new') });
    expect(readTrackReadyAudio(replaced, 't1', 0)?.fingerprint).toBe('new');
    expect(readTrackReadyAudio(snapshot, 't1', 0)).toBe(snapshotEntry);

    const retained = retainTrackReadyAudio(snapshot, 't1', (_entry, index) => index === 99);
    expect(readTrackReadyAudio(retained, 't1', 0)).toBeNull();
    expect(readTrackReadyAudio(retained, 't1', 1)).toBeNull();
    expect(readTrackReadyAudio(snapshot, 't1', 0)).toBe(snapshotEntry);
    expect(readTrackReadyAudio(snapshot, 't1', 1)).not.toBeNull();
  });

  it('retainTrackReadyAudio 只清理目标轨道内不符合 keep 的条目，不误删其他轨道', () => {
    let store = createReadyAudioStore();
    for (const trackId of ['t1', 't2']) {
      for (const segmentIndex of [0, 1, 2]) {
        store = applyAudioReadyToStore(store, {
          trackId,
          segmentIndex,
          audio: pcm(segmentIndex / 10, `${trackId}-${segmentIndex}`),
        });
      }
    }

    const next = retainTrackReadyAudio(store, 't1', (_entry, segmentIndex) => segmentIndex === 1);

    expect(readTrackReadyAudio(next, 't1', 0)).toBeNull();
    expect(readTrackReadyAudio(next, 't1', 2)).toBeNull();
    expect(readTrackReadyAudio(next, 't1', 1)?.fingerprint).toBe('t1-1');
    // 其他轨道即使不满足 keep 条件也原样保留
    for (const segmentIndex of [0, 1, 2]) {
      expect(readTrackReadyAudio(next, 't2', segmentIndex)?.fingerprint).toBe(`t2-${segmentIndex}`);
      expect(readTrackReadyAudio(store, 't1', segmentIndex)).not.toBeNull();
    }
  });
});
