/**
 * 播放层：云端成品段波形按绝对秒流式调度进 AudioContext，播放头由 ctx.currentTime 推导。
 *
 * transport 不变量（结构性消灭「重渲后两个音频叠加」）：
 * ① 播放器全 app 单例（挂在 globalThis，React 重挂 / HMR 都不会产生第二个实例）；
 * ② 同一时刻至多一个运输会话（TransportSession）：playCloud / stop / pause 都先终结旧会话的全部声源；
 * ③ 会话内同一时刻只会有一个声源发声：已排入段被 upsert 重定义（重渲 / 段边界变化）时，
 *    旧声源立即作废并移出调度表，下一个 tick 按新内容重排。
 *
 * FL 心智：按下播放播放头立即走；段未就绪 ctx.suspend() 冻结播放头（自动暂停），
 * 就绪自动续播，失败段跳过；停止回本次播放起点。暂停是标准补齐：停在当前位置，
 * 恢复从当前位置继续，且不取消后台渲染。振荡器仅用于 100–200ms 的单音反馈，不参与运输控制。
 */
import { noteId } from '../core/types';

export interface PlayableSegment {
  index: number;
  atSec: number;
  samples: Float32Array;
  sampleRate: number;
}

/** 可混入运输的音频片段：`samples` 是整段素材 PCM，offsetSec/durationSec 是素材内裁剪窗口。 */
export interface PlayableClip {
  /** 片段唯一键（宿主按 trackId + clipId 组合）。 */
  key: string;
  /** 时间轴绝对起点（秒）。 */
  atSec: number;
  /** 素材内起点偏移（秒）。 */
  offsetSec: number;
  /** 播放时长（秒）。 */
  durationSec: number;
  /** 线性增益（缺省 1）。 */
  gain?: number;
  samples: Float32Array;
  sampleRate: number;
}

type AudioCtor = typeof AudioContext;

/** 段起点到达前的预调度窗口（s）：窗口内已就绪即排入 AudioContext。 */
const LOOKAHEAD_SEC = 0.4;

/** 琴键松开后的延音淡出时长（s）：指数衰减到静音再停声源。 */
const KEY_RELEASE_SEC = 0.5;

/** 一次按住的琴键：noteOn 建立到 noteOff 淡出为止的持续音。 */
interface HeldKey {
  source: OscillatorNode;
  envelope: GainNode;
}

/** 一次播放窗口内的段调度状态。同一时刻至多一个会话存在（不变量②）。 */
interface TransportSession {
  /** 本次播放起点：停止回到这里，暂停恢复不改变它。 */
  fromSec: number;
  /** 播放中 seek 的下限。 */
  startAt: number;
  /** 播放窗口终点。 */
  stopAt: number;
  /** 期望段集（含渲染中的）：index → 段起点（绝对秒）。 */
  expected: Map<number, number>;
  /** 已处理段：index → 排入时的位置与声源（source 为 null = 判定不发声，仅防重排）。 */
  scheduled: Map<number, ScheduledSlot>;
  /** 已处理音频片段：key → 排入时的位置与声源。 */
  clipScheduled: Map<string, ScheduledClip>;
  /** 等待声源渲染（自动暂停）的段 index；null = 未在等待。 */
  awaitingIndex: number | null;
}

interface ScheduledSlot {
  atSec: number;
  endSec: number;
  source: AudioScheduledSourceNode | null;
}

interface ScheduledClip {
  source: AudioScheduledSourceNode;
  gain: GainNode | null;
}

interface BufferEntry {
  buffer: AudioBuffer;
  atSec: number;
  endSec: number;
  samples: Float32Array;
}

interface ClipBufferEntry {
  buffer: AudioBuffer;
  samples: Float32Array;
  sampleRate: number;
  durationSec: number;
}

export class StudioPlayer {
  private ctx: AudioContext | null = null;
  private session: TransportSession | null = null;
  private feedbackNodes = new Set<OscillatorNode>();
  private heldKeys = new Map<number, HeldKey>();
  private startCtxTime = 0;
  private startOffset = 0;
  private playing = false;
  private paused = false;
  private duration = 0;
  private buffers = new Map<number, BufferEntry>();
  private clips = new Map<string, PlayableClip>();
  private clipBuffers = new Map<string, ClipBufferEntry>();
  private failed = new Set<number>();
  /** 等待声源渲染（自动暂停）状态回调：index 为正在等待的段，null 表示恢复。 */
  onAwait: ((index: number | null) => void) | null = null;

  private context(): AudioContext {
    if (!this.ctx) {
      const Ctor = (window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext) as AudioCtor;
      this.ctx = new Ctor();
    }
    return this.ctx;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** 播放头（秒）。播放中由 ctx 时钟推导；暂停/空闲停在 startOffset。 */
  get position(): number {
    if (!this.ctx || !this.playing) return this.startOffset;
    const elapsed = this.ctx.currentTime - this.startCtxTime;
    const stopAt = this.session ? this.session.stopAt : this.duration;
    return Math.min(stopAt, this.startOffset + Math.max(0, elapsed));
  }

  setDuration(totalSeconds: number): void {
    this.duration = totalSeconds;
    if (this.playing && this.session) this.session.stopAt = Math.min(this.session.stopAt, this.duration);
  }

  /** 新会话的期望段集（含尚未渲染的）；整表替换，失败标记清零。 */
  expect(items: ReadonlyArray<{ index: number; atSec: number }>): void {
    const session = this.session ?? this.createSession();
    this.session = session;
    session.expected = new Map(items.map((item) => [item.index, item.atSec]));
    this.failed.clear();
  }

  /** 播放中段边界变化（编辑/重切段）同步期望表：只换表，不清失败标记。 */
  updateExpect(items: ReadonlyArray<{ index: number; atSec: number }>): void {
    if (!this.session) return;
    this.session.expected = new Map(items.map((item) => [item.index, item.atSec]));
  }

  /**
   * 设置要混入运输的音频片段表（整表替换）。内容未变时是无操作，
   * 避免段渲染状态刷新把正在播放的片段反复重启；播放中内容变化则停掉旧片段声源，下个 tick 重排。
   */
  setAudioClips(clips: readonly PlayableClip[]): void {
    const next = new Map<string, PlayableClip>();
    for (const clip of clips) next.set(clip.key, clip);
    if (this.sameClips(next)) return;
    this.clips = next;
    for (const key of [...this.clipBuffers.keys()]) {
      if (!next.has(key)) this.clipBuffers.delete(key);
    }
    const session = this.session;
    if (session) this.haltClips(session);
  }

  /** 渲染完成注册一段；同引用同位置跳过。已排入段被重定义时旧声源立即作废（不变量③）。 */
  upsertSegment(item: PlayableSegment): void {
    const known = this.buffers.get(item.index);
    if (known && known.samples === item.samples && known.atSec === item.atSec) {
      if (this.session?.awaitingIndex === item.index) this.endAwait();
      return;
    }
    const ctx = this.context();
    const buffer = ctx.createBuffer(1, Math.max(1, item.samples.length), item.sampleRate);
    // 不用 copyToChannel：它的入参签名锁死 Float32Array<ArrayBuffer>，缓存回读的宽类型会被拒
    buffer.getChannelData(0).set(item.samples);
    const endSec = item.atSec + buffer.duration;
    const session = this.session;
    if (session) {
      const slot = session.scheduled.get(item.index);
      if (slot && (known?.samples !== item.samples || slot.atSec !== item.atSec || slot.endSec !== endSec)) {
        if (slot.source) {
          try {
            slot.source.stop();
          } catch {
            /* 已结束的节点无需处理 */
          }
          slot.source.disconnect();
        }
        session.scheduled.delete(item.index);
      }
      if (session.awaitingIndex === item.index) this.endAwait();
    }
    this.buffers.set(item.index, { buffer, atSec: item.atSec, endSec, samples: item.samples });
  }

  /** 段渲染失败：标记跳过；若正在等待该段，恢复播放继续走后面的段。 */
  failSegment(index: number): void {
    this.failed.add(index);
    if (this.session?.awaitingIndex === index) this.endAwait();
  }

  /** 失败段重试（再次要求播放时）：清失败标记并摘掉已排的空占位槽，
   *  下个 tick 重新调度——重试成功即发声，仍在渲染则冻结等待。 */
  clearFailed(): void {
    if (!this.failed.size) return;
    for (const index of this.failed) {
      const slot = this.session?.scheduled.get(index);
      if (slot && !slot.source) this.session?.scheduled.delete(index);
    }
    this.failed.clear();
  }

  /**
   * 段失效（编辑/重切后内容变了）：立即停掉已排声源、丢弃缓存波形并清失败标记，等重渲后再 upsert。
   * 不解冻 awaitingIndex——内容变了仍要等新音频，误恢复只会播出过期内容。
   */
  invalidateSegment(index: number): void {
    const session = this.session;
    const slot = session?.scheduled.get(index);
    if (slot?.source) {
      try {
        slot.source.stop();
      } catch {
        /* 已结束的节点无需处理 */
      }
      slot.source.disconnect();
    }
    session?.scheduled.delete(index);
    this.buffers.delete(index);
    this.failed.delete(index);
  }

  /** 用户手势内预热音频上下文（自动播放策略）：播放/渲染按钮点击那一刻必须 resume。 */
  prime(): void {
    const ctx = this.context();
    if (ctx.state === 'suspended' && this.session?.awaitingIndex == null) void ctx.resume();
  }

  /** 全新播放：终结上一会话，从 fromSec 开一个新窗口（成为新的「本次播放起点」）。 */
  playCloud(fromSec: number, untilSec = this.duration): void {
    this.startPlayback(fromSec, untilSec, true);
  }

  /** 暂停：声源全部停掉，播放头冻结在当前位置；会话与后台渲染保留。 */
  pause(): void {
    if (!this.playing) return;
    this.startOffset = this.position;
    this.playing = false;
    this.paused = true;
    this.haltSources();
  }

  /** 恢复：从暂停点继续原窗口；本次播放起点不变（停止仍回原起点）。 */
  resume(): void {
    if (!this.paused || !this.session) return;
    this.startPlayback(this.startOffset, this.session.stopAt, false);
  }

  stop(): void {
    const origin = this.session && (this.playing || this.paused) ? this.session.fromSec : this.startOffset;
    this.haltSources();
    for (const node of this.feedbackNodes) {
      try {
        node.stop();
      } catch {
        /* 已结束的节点无需处理 */
      }
      node.disconnect();
    }
    this.feedbackNodes.clear();
    this.heldKeys.clear();
    this.session = null;
    this.playing = false;
    this.paused = false;
    // FL 心智：停止后播放头回到本次播放起点，再按播放即重播同一段
    this.startOffset = origin;
  }

  seek(toSec: number): number {
    const session = this.session;
    if (this.playing && session) {
      const target = Math.max(session.startAt, Math.min(session.stopAt, toSec));
      this.startPlayback(target, session.stopAt, true);
      return this.position;
    }
    // 暂停/空闲中 seek 只移动播放头：恢复时从新位置继续原窗口
    this.startOffset = Math.max(0, Math.min(this.duration, toSec));
    return this.startOffset;
  }

  /** 流式调度推进：lookahead 内就绪的段排入 AudioContext；撞上未就绪段则自动暂停等待。
   * 返回运输状态供 UI 同步；awaiting 时 ctx 冻结、播放头停住。 */
  tick(): 'playing' | 'awaiting' | 'ended' {
    const session = this.session;
    if (!this.playing || !session) return 'ended';
    if (session.awaitingIndex !== null) return 'awaiting';
    if (this.position >= session.stopAt - 0.01) {
      this.stop();
      return 'ended';
    }
    this.scheduleDueClips(session);
    const pending = [...session.expected.entries()]
      .filter(([index, atSec]) => !session.scheduled.has(index) && atSec < this.position + LOOKAHEAD_SEC && atSec < session.stopAt)
      .sort((a, b) => a[1] - b[1]);
    for (const [index, atSec] of pending) {
      if (this.failed.has(index)) {
        session.scheduled.set(index, { atSec, endSec: atSec, source: null });
        continue;
      }
      const item = this.buffers.get(index);
      if (!item) {
        session.awaitingIndex = index;
        this.onAwait?.(index);
        void this.ctx?.suspend().catch(() => undefined);
        return 'awaiting';
      }
      this.scheduleSource(index, item);
    }
    return 'playing';
  }

  /** 单音反馈：短正弦音，与连续播放的运输控制完全分离；等待渲染期间静默。 */
  audition(midi: number, seconds = 0.18): void {
    if (this.session?.awaitingIndex != null) return;
    const ctx = this.context();
    const source = ctx.createOscillator();
    const envelope = ctx.createGain();
    const length = Math.min(0.3, Math.max(0.08, seconds));
    source.type = 'sine';
    source.frequency.value = 440 * 2 ** ((midi - 69) / 12);
    envelope.gain.setValueAtTime(0.0001, ctx.currentTime);
    envelope.gain.linearRampToValueAtTime(0.16, ctx.currentTime + 0.01);
    envelope.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + length);
    source.connect(envelope).connect(ctx.destination);
    source.onended = () => {
      source.disconnect();
      envelope.disconnect();
      this.feedbackNodes.delete(source);
    };
    this.feedbackNodes.add(source);
    source.start();
    source.stop(ctx.currentTime + length + 0.01);
  }

  /**
   * 琴键按下：持续发声直到 noteOff。同键重复按下先释放旧声；等待渲染期间静默
   * （suspend 纪律）；ctx 处于自动播放策略挂起时在本次手势内解锁。
   */
  noteOn(midi: number): void {
    if (this.session?.awaitingIndex != null) return;
    this.noteOff(midi);
    const ctx = this.context();
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    const source = ctx.createOscillator();
    const envelope = ctx.createGain();
    source.type = 'sine';
    source.frequency.value = 440 * 2 ** ((midi - 69) / 12);
    envelope.gain.setValueAtTime(0.0001, ctx.currentTime);
    envelope.gain.linearRampToValueAtTime(0.16, ctx.currentTime + 0.01);
    source.connect(envelope).connect(ctx.destination);
    source.onended = () => {
      source.disconnect();
      envelope.disconnect();
      this.feedbackNodes.delete(source);
      if (this.heldKeys.get(midi)?.source === source) this.heldKeys.delete(midi);
    };
    this.feedbackNodes.add(source);
    this.heldKeys.set(midi, { source, envelope });
    source.start();
  }

  /** 琴键松开：500ms 指数淡出延音后停声源；省略 midi 时释放全部按住键。 */
  noteOff(midi?: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    for (const key of midi === undefined ? [...this.heldKeys.keys()] : [midi]) {
      const held = this.heldKeys.get(key);
      if (!held) continue;
      this.heldKeys.delete(key);
      const now = ctx.currentTime;
      // 读值必须在 cancel 前：cancel 会把在途 ramp 的插值清回上一事件值
      const from = Math.max(0.0001, held.envelope.gain.value);
      held.envelope.gain.cancelScheduledValues(now);
      held.envelope.gain.setValueAtTime(from, now);
      held.envelope.gain.exponentialRampToValueAtTime(0.0001, now + KEY_RELEASE_SEC);
      try {
        held.source.stop(now + KEY_RELEASE_SEC + 0.01);
      } catch {
        /* 已结束的节点无需处理 */
      }
    }
  }

  /** 显式销毁（测试用）：单例的正常生命周期用 stop 即可，AudioContext 跨页面复用。 */
  dispose(): void {
    this.stop();
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.buffers.clear();
    this.clipBuffers.clear();
    this.session = null;
  }

  private createSession(): TransportSession {
    return { fromSec: 0, startAt: 0, stopAt: 0, expected: new Map(), scheduled: new Map(), clipScheduled: new Map(), awaitingIndex: null };
  }

  private sameClips(next: Map<string, PlayableClip>): boolean {
    if (next.size !== this.clips.size) return false;
    for (const [key, clip] of next) {
      const prev = this.clips.get(key);
      if (!prev) return false;
      if (prev.atSec !== clip.atSec
        || prev.offsetSec !== clip.offsetSec
        || prev.durationSec !== clip.durationSec
        || (prev.gain ?? 1) !== (clip.gain ?? 1)
        || prev.sampleRate !== clip.sampleRate
        || prev.samples !== clip.samples) return false;
    }
    return true;
  }

  /** 停掉并清空会话内已排入的音频片段声源（段声源不受影响）。 */
  private haltClips(session: TransportSession): void {
    for (const slot of session.clipScheduled.values()) {
      try {
        slot.source.stop();
      } catch {
        /* 已结束的节点无需处理 */
      }
      slot.source.disconnect();
      slot.gain?.disconnect();
    }
    session.clipScheduled.clear();
  }

  private scheduleDueClips(session: TransportSession): void {
    const position = this.position;
    const due = [...this.clips.entries()]
      .filter(([key, clip]) => !session.clipScheduled.has(key)
        && clip.atSec < position + LOOKAHEAD_SEC
        && clip.atSec + clip.durationSec > position + 0.001
        && clip.atSec < session.stopAt)
      .sort((a, b) => a[1].atSec - b[1].atSec);
    for (const [key, clip] of due) this.scheduleClip(session, key, clip, position);
  }

  private clipBufferFor(key: string, clip: PlayableClip): ClipBufferEntry {
    const cached = this.clipBuffers.get(key);
    if (cached && cached.samples === clip.samples && cached.sampleRate === clip.sampleRate) return cached;
    const ctx = this.context();
    const buffer = ctx.createBuffer(1, Math.max(1, clip.samples.length), clip.sampleRate);
    buffer.getChannelData(0).set(clip.samples);
    const entry: ClipBufferEntry = {
      buffer,
      samples: clip.samples,
      sampleRate: clip.sampleRate,
      durationSec: clip.samples.length / clip.sampleRate,
    };
    this.clipBuffers.set(key, entry);
    return entry;
  }

  private scheduleClip(session: TransportSession, key: string, clip: PlayableClip, position: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const entry = this.clipBufferFor(key, clip);
    const inClip = Math.max(0, position - clip.atSec);
    const when = Math.max(0, clip.atSec - position);
    const length = Math.min(
      clip.durationSec - inClip,
      entry.durationSec - clip.offsetSec - inClip,
      session.stopAt - Math.max(position, clip.atSec),
    );
    if (length <= 0) return;
    const source = ctx.createBufferSource();
    source.buffer = entry.buffer;
    const gainValue = clip.gain ?? 1;
    let gain: GainNode | null = null;
    if (gainValue === 1) {
      source.connect(ctx.destination);
    } else {
      gain = ctx.createGain();
      gain.gain.value = gainValue;
      source.connect(gain);
      gain.connect(ctx.destination);
    }
    source.start(ctx.currentTime + when, clip.offsetSec + inClip, length);
    session.clipScheduled.set(key, { source, gain });
  }

  /** 终结当前会话的全部段声源与等待态；ctx 若被 suspend 冻结则解冻，否则后续运输无声。 */
  private haltSources(): void {
    const session = this.session;
    if (session) {
      if (session.awaitingIndex !== null) {
        session.awaitingIndex = null;
        this.onAwait?.(null);
      }
      for (const slot of session.scheduled.values()) {
        if (!slot.source) continue;
        try {
          slot.source.stop();
        } catch {
          /* 已结束的节点无需处理 */
        }
        slot.source.disconnect();
      }
      session.scheduled.clear();
      this.haltClips(session);
    }
    void this.ctx?.resume().catch(() => undefined);
  }

  private startPlayback(fromSec: number, untilSec: number, resetOrigin: boolean): void {
    const ctx = this.context();
    this.haltSources();
    const session = this.session ?? this.createSession();
    const from = Math.max(0, fromSec);
    const stopAt = Math.min(this.duration, Math.max(from, untilSec));
    if (resetOrigin) {
      session.fromSec = from;
      session.startAt = from;
    }
    session.stopAt = stopAt;
    session.awaitingIndex = null;
    this.session = session;
    this.startOffset = from;
    this.startCtxTime = ctx.currentTime;
    this.playing = true;
    this.paused = false;
    if (stopAt <= from + 0.001) {
      this.playing = false;
      this.paused = false;
    }
  }

  private endAwait(): void {
    if (this.session) this.session.awaitingIndex = null;
    this.onAwait?.(null);
    void this.ctx?.resume().catch(() => undefined);
  }

  private scheduleSource(index: number, item: BufferEntry): void {
    const ctx = this.ctx;
    const session = this.session;
    if (!ctx || !session) return;
    const slot: ScheduledSlot = { atSec: item.atSec, endSec: item.endSec, source: null };
    session.scheduled.set(index, slot);
    if (item.endSec <= this.position + 0.001 || item.atSec >= session.stopAt) return;
    const source = ctx.createBufferSource();
    source.buffer = item.buffer;
    source.connect(ctx.destination);
    const inSegment = Math.max(0, this.position - item.atSec);
    const when = Math.max(0, item.atSec - this.position);
    const length = Math.min(item.buffer.duration - inSegment, session.stopAt - Math.max(this.position, item.atSec));
    if (length <= 0) return;
    source.start(ctx.currentTime + when, inSegment, length);
    slot.source = source;
  }
}

/** 全 app 单例（不变量①）：挂在 globalThis，React 重挂 / HMR 模块替换都不会产生第二个实例。 */
export function getStudioPlayer(): StudioPlayer {
  const host = globalThis as unknown as { __omniScorePlayer?: StudioPlayer };
  if (!host.__omniScorePlayer) host.__omniScorePlayer = new StudioPlayer();
  return host.__omniScorePlayer;
}

/** Float32 → 16bit PCM 单声道 WAV（P1 的拼接导出与当前的「存下这一段」共用）。 */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const bytes = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) bytes.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  bytes.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  bytes.setUint32(16, 16, true);
  bytes.setUint16(20, 1, true);
  bytes.setUint16(22, 1, true);
  bytes.setUint32(24, sampleRate, true);
  bytes.setUint32(28, sampleRate * 2, true);
  bytes.setUint16(32, 1, true);
  bytes.setUint16(34, 16, true);
  text(36, 'data');
  bytes.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    bytes.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return new Blob([bytes.buffer], { type: 'audio/wav' });
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

/** 工程 JSON 落盘名（避免同名覆盖）。 */
export function stamp(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${noteId().slice(1, 5)}`;
}
