/**
 * 播放层（StudioPlayer）调度回归：用假 AudioContext 验证运输不变量——
 * 暂停/恢复/seek/结束、重渲替换旧声源、段边界漂移重排、单例。
 */
import { describe, expect, it, vi } from 'vitest';
import { StudioPlayer, getStudioPlayer } from '../src/react/audio-engine';

class FakeSource {
  static created: FakeSource[] = [];

  buffer: unknown = null;
  frequency = { value: 0 };
  onended: (() => void) | null = null;
  stopped = false;

  constructor() {
    FakeSource.created.push(this);
  }

  connect(target: unknown): unknown {
    return target;
  }

  start(): void {}

  stop(): void {
    this.stopped = true;
    this.onended?.();
  }

  disconnect(): void {}
}

class FakeGain {
  gain = {
    setValueAtTime: (): void => {},
    linearRampToValueAtTime: (): void => {},
    exponentialRampToValueAtTime: (): void => {},
  };

  connect(target: unknown): unknown {
    return target;
  }

  disconnect(): void {}
}

class FakeAudioContext {
  static now = 0;
  state = 'running';
  destination = {};

  get currentTime(): number {
    return FakeAudioContext.now;
  }

  set currentTime(value: number) {
    FakeAudioContext.now = value;
  }

  resume(): Promise<void> {
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  createBuffer(_channels: number, length: number, sampleRate: number): { duration: number; getChannelData: () => Float32Array } {
    return { duration: length / sampleRate, getChannelData: () => new Float32Array(length) };
  }

  createBufferSource(): FakeSource {
    return new FakeSource();
  }

  createOscillator(): FakeSource {
    return new FakeSource();
  }

  createGain(): FakeGain {
    return new FakeGain();
  }
}

describe('transport and note feedback', () => {
  it('stops at the selection end and keeps playing through auditions', () => {
    FakeAudioContext.now = 0;
    FakeSource.created = [];
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    try {
      const player = new StudioPlayer();
      player.setDuration(3);
      player.upsertSegment({ index: 0, atSec: 0, samples: new Float32Array([0.1, 0.2]), sampleRate: 2 });
      player.playCloud(0.5, 1);
      expect(player.isPlaying).toBe(true);
      player.audition(60);
      expect(player.isPlaying).toBe(true);
      expect(player.position).toBe(0.5);
      expect(player.seek(0)).toBe(0.5);
      expect(player.position).toBe(0.5);
      FakeAudioContext.now = 2;
      expect(player.position).toBe(1);
      expect(player.tick()).toBe('ended');
      expect(player.isPlaying).toBe(false);
      player.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exposes one singleton across the app', () => {
    expect(getStudioPlayer()).toBe(getStudioPlayer());
  });

  it('pauses in place, resumes from there and still stops at the playback origin', () => {
    FakeAudioContext.now = 0;
    FakeSource.created = [];
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    try {
      const player = new StudioPlayer();
      player.setDuration(3);
      player.upsertSegment({ index: 0, atSec: 0, samples: new Float32Array(4), sampleRate: 2 });
      player.playCloud(0.5, 2);
      FakeAudioContext.now = 0.8;
      expect(player.position).toBeCloseTo(1.3, 9);
      player.pause();
      expect(player.isPlaying).toBe(false);
      expect(player.isPaused).toBe(true);
      expect(player.position).toBeCloseTo(1.3, 9);
      expect(player.tick()).toBe('ended');
      FakeAudioContext.now = 2.5;
      expect(player.position).toBeCloseTo(1.3, 9);
      player.resume();
      expect(player.isPlaying).toBe(true);
      expect(player.isPaused).toBe(false);
      expect(player.position).toBeCloseTo(1.3, 9);
      player.stop();
      expect(player.isPaused).toBe(false);
      expect(player.position).toBeCloseTo(0.5, 9);
      player.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('seeks while paused and resumes the original window from the new spot', () => {
    FakeAudioContext.now = 0;
    FakeSource.created = [];
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    try {
      const player = new StudioPlayer();
      player.setDuration(3);
      player.upsertSegment({ index: 0, atSec: 0, samples: new Float32Array(8), sampleRate: 2 });
      player.playCloud(0.5, 2);
      player.pause();
      expect(player.seek(1.25)).toBe(1.25);
      player.resume();
      expect(player.position).toBeCloseTo(1.25, 9);
      FakeAudioContext.now = 2.5;
      expect(player.position).toBe(2);
      player.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('invalidates an already-scheduled segment when re-render replaces its audio', () => {
    FakeAudioContext.now = 0;
    FakeSource.created = [];
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    try {
      const player = new StudioPlayer();
      player.setDuration(3);
      const first = new Float32Array(2);
      const second = new Float32Array(4);
      player.upsertSegment({ index: 0, atSec: 0.5, samples: first, sampleRate: 2 });
      player.expect([{ index: 0, atSec: 0.5 }]);
      player.playCloud(0.5, 2);
      player.tick();
      expect(FakeSource.created.length).toBe(1);
      player.upsertSegment({ index: 0, atSec: 0.5, samples: second, sampleRate: 2 });
      expect(FakeSource.created[0].stopped).toBe(true);
      player.tick();
      expect(FakeSource.created.length).toBe(2);
      expect(FakeSource.created[1].stopped).toBe(false);
      player.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reschedules a scheduled segment whose bounds shifted mid-playback', () => {
    FakeAudioContext.now = 0;
    FakeSource.created = [];
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    try {
      const player = new StudioPlayer();
      player.setDuration(3);
      const audio = new Float32Array(2);
      player.upsertSegment({ index: 0, atSec: 0.5, samples: audio, sampleRate: 2 });
      player.expect([{ index: 0, atSec: 0.5 }]);
      player.playCloud(0.5, 2);
      player.tick();
      expect(FakeSource.created.length).toBe(1);
      player.updateExpect([{ index: 0, atSec: 1 }]);
      player.upsertSegment({ index: 0, atSec: 1, samples: audio, sampleRate: 2 });
      expect(FakeSource.created[0].stopped).toBe(true);
      player.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('halts every scheduled source on pause', () => {
    FakeAudioContext.now = 0;
    FakeSource.created = [];
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    try {
      const player = new StudioPlayer();
      player.setDuration(3);
      player.upsertSegment({ index: 0, atSec: 0.5, samples: new Float32Array(2), sampleRate: 2 });
      player.expect([{ index: 0, atSec: 0.5 }]);
      player.playCloud(0.5, 2);
      player.tick();
      player.pause();
      expect(FakeSource.created[0].stopped).toBe(true);
      player.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('mixes audio clips into the transport, ignores unchanged updates and halts them on pause', () => {
    FakeAudioContext.now = 0;
    FakeSource.created = [];
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    try {
      const player = new StudioPlayer();
      player.setDuration(3);
      const samples = new Float32Array(4);
      player.setAudioClips([{
        key: 't1:c1',
        atSec: 0.5,
        offsetSec: 0,
        durationSec: 1,
        gain: 0.5,
        samples,
        sampleRate: 4,
      }]);
      player.expect([]);
      player.playCloud(0.5, 2);
      expect(player.tick()).toBe('playing');
      expect(FakeSource.created.length).toBe(1);
      // 内容未变时重复 set 不会重启片段
      player.setAudioClips([{
        key: 't1:c1',
        atSec: 0.5,
        offsetSec: 0,
        durationSec: 1,
        gain: 0.5,
        samples,
        sampleRate: 4,
      }]);
      expect(FakeSource.created[0].stopped).toBe(false);
      player.pause();
      expect(FakeSource.created[0].stopped).toBe(true);
      player.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
