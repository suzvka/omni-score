/**
 * 推理任务队列：按播放顺序发起段渲染，自适应 1~3 路并发，单段失败不中断整队。
 *
 * 三条口径（与 use-studio 的播放模型配套）：
 * ① **优先级 = 播放顺序**——播放中先保播放头之后的段（按起点升序），已播过的段排最后
 *    （按起点降序，回放时最近的最先补）；未播放（预热）时纯按时间轴升序。
 * ② **并发自适应**——播放中只在「单路串行赶不上播放头」时才加路（1→3）；预热固定 2 路。
 *    依据是实测单段耗时的指数滑动均值，不是拍脑袋的常数。
 * ③ **失败不中断**——单段失败只标记该段（播放器跳过），队列继续发后面的段；
 *    取消（■ 停止）才整体中止，且被取消的在飞任务不再回调（避免把取消记成失败）。
 *
 * 队列不持有渲染结果：是否已就绪/已失败由外部事实源（results / failed）经 isSettled 回答，
 * 队列只负责「什么时候发哪一段」。这样 React 状态始终是唯一事实源，队列不与其漂移。
 */

/** 参与排序与调度的最小任务形状。 */
export interface QueueItem {
  /** 任务唯一键（段指纹）：同一键在一次会话内只发一次。 */
  key: string;
  /** 段起点（绝对秒，时间轴 tick 0 基准）：优先级排序依据。 */
  atSec: number;
}

/** 并发上限：再多只是把排队从浏览器搬到 GPU（客户端队列深度有上限，见 CouplingRecord）。 */
export const MAX_CONCURRENCY = 3;
/** 未播放（编辑后预热）时的并发：没有播放头要赶，2 路够快又不压满执行面。 */
export const PREWARM_CONCURRENCY = 2;
/** 单段耗时初值（ms）：首个任务完成前的估计，实测后由 EMA 接管。 */
export const DEFAULT_COST_MS = 3000;
/** 判定「已播过」的容差（秒）：播放头刚过的段仍按未来段处理。 */
const PAST_EPS_SEC = 0.05;
/** 时间比较容差（秒）。 */
const EPS_SEC = 1e-6;

/** 按播放顺序排队：播放中未来段优先（升序），过去段垫后（降序）；未播放纯升序。 */
export function orderByPlayback<T extends QueueItem>(
  items: readonly T[],
  playheadSec: number,
  playing: boolean,
): T[] {
  const asc = (a: T, b: T): number => a.atSec - b.atSec || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  if (!playing) return [...items].sort(asc);
  const ahead: T[] = [];
  const past: T[] = [];
  for (const item of items) {
    if (item.atSec >= playheadSec - PAST_EPS_SEC) ahead.push(item);
    else past.push(item);
  }
  ahead.sort(asc);
  past.sort((a, b) => asc(b, a));
  return [...ahead, ...past];
}

export interface ConcurrencyInput {
  /** 是否正在播放（播放中才需要为播放头抢时间）。 */
  playing: boolean;
  /** 播放头（绝对秒）。 */
  playheadSec: number;
  /** 待办段（未就绪、未在飞），调用方保证按 atSec 升序。 */
  pending: ReadonlyArray<{ atSec: number }>;
  /** 单段耗时估计（秒）。 */
  costSec: number;
  /** 在飞任务数。 */
  inflight: number;
}

/**
 * 该开几路：把在飞与待办按串行累计耗时，逐段对比它离播放的剩余时间——
 * 累计耗时超过剩余时间的段即「单路赶不上」，每有一段赶不上就加一路，封顶 3。
 * 全部赶得上就是 1 路（不白占 GPU）。已播过的段不参与（它们不影响连续播放）。
 */
export function planConcurrency(input: ConcurrencyInput): number {
  if (!input.playing) return PREWARM_CONCURRENCY;
  const cost = Math.max(0, input.costSec);
  let elapsed = Math.max(0, input.inflight) * cost;
  let late = 0;
  for (const item of input.pending) {
    const lead = item.atSec - input.playheadSec;
    if (lead < -PAST_EPS_SEC) continue;
    elapsed += cost;
    if (elapsed > lead + EPS_SEC) late += 1;
  }
  return Math.min(MAX_CONCURRENCY, 1 + late);
}

export interface QueueSnapshot {
  /** 在飞任务的键。 */
  inflight: readonly string[];
  /** 待发任务数（未就绪、未在飞）。 */
  pending: number;
  /** 本轮已发起的任务数。 */
  started: number;
  /** 本轮已结束（成功 + 失败）的任务数。 */
  settled: number;
  /** 本轮失败数。 */
  failed: number;
  /** 单段耗时估计（ms，EMA）。 */
  costMs: number;
}

export interface RenderQueueOptions<T extends QueueItem> {
  /** 执行一个任务；signal 来自队列，取消时 abort。 */
  run: (task: T, signal: AbortSignal) => Promise<void>;
  /** 该键是否已有结论（已渲染成功 / 已判失败）：外部事实源，队列据此不重复发。 */
  isSettled: (key: string) => boolean;
  /** 任务结束回调：error 为 null = 成功；被取消的任务不回调。 */
  onSettled?: (task: T, error: unknown) => void;
  /** 队列状态变化（发新任务 / 任务结束 / 取消）。 */
  onChange?: (snapshot: QueueSnapshot) => void;
}

/**
 * 调度器：待办集由外部整表替换（React 每次渲染后同步），队列只挑「未就绪且未在飞」的发。
 * 取消以 epoch 隔离：cancel 之后才回来的在飞 promise 一律静默丢弃。
 */
export class RenderQueue<T extends QueueItem> {
  private tasks: readonly T[] = [];
  private readonly inflight = new Map<string, { task: T; controller: AbortController; startedAt: number }>();
  private playheadSec = 0;
  private playing = false;
  private running = false;
  private costMs = DEFAULT_COST_MS;
  private epoch = 0;
  private started = 0;
  private settled = 0;
  private failed = 0;
  private readonly options: RenderQueueOptions<T>;

  constructor(options: RenderQueueOptions<T>) {
    this.options = options;
  }

  get snapshot(): QueueSnapshot {
    return {
      inflight: [...this.inflight.keys()],
      pending: this.candidates().length,
      started: this.started,
      settled: this.settled,
      failed: this.failed,
      costMs: this.costMs,
    };
  }

  /** 整表替换待办集（外部事实源已剔除就绪/失败项）；随后立即按当前并发补位。 */
  setTasks(tasks: readonly T[]): void {
    this.tasks = [...tasks];
    this.pump();
    this.emit();
  }

  /** 播放头推进：播放中追赶压力变化时重算并发（调用方节流调用即可，pump 幂等）。 */
  setCursor(playheadSec: number, playing: boolean): void {
    this.playheadSec = playheadSec;
    this.playing = playing;
    this.pump();
    this.emit();
  }

  /** 允许发新任务（预热 / 播放补漏的入口）。 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.pump();
    this.emit();
  }

  /** 取消：中止全部在飞任务并停止发新任务；待办集保留，下次 start 时可继续。 */
  cancel(): void {
    this.epoch += 1;
    this.running = false;
    for (const entry of this.inflight.values()) entry.controller.abort();
    this.inflight.clear();
    this.emit();
  }

  /** 当前待发候选（按播放顺序，已剔除在飞与已有结论的）。 */
  private candidates(): T[] {
    return orderByPlayback(
      this.tasks.filter((task) => !this.inflight.has(task.key) && !this.options.isSettled(task.key)),
      this.playheadSec,
      this.playing,
    );
  }

  private pump(): void {
    if (!this.running) return;
    const candidates = this.candidates();
    if (!candidates.length) return;
    const limit = planConcurrency({
      playing: this.playing,
      playheadSec: this.playheadSec,
      pending: candidates,
      costSec: this.costMs / 1000,
      inflight: this.inflight.size,
    });
    for (const task of candidates) {
      if (this.inflight.size >= limit) break;
      this.launch(task);
    }
  }

  private launch(task: T): void {
    const controller = new AbortController();
    const epoch = this.epoch;
    this.inflight.set(task.key, { task, controller, startedAt: Date.now() });
    this.started += 1;
    void (async () => {
      try {
        await this.options.run(task, controller.signal);
        this.settle(task, null, epoch, Date.now());
      } catch (error) {
        this.settle(task, error ?? new Error('渲染失败'), epoch, Date.now());
      }
    })();
  }

  private settle(task: T, error: unknown, epoch: number, at: number): void {
    if (epoch !== this.epoch) return; // 已取消：静默丢弃，不记失败
    const entry = this.inflight.get(task.key);
    this.inflight.delete(task.key);
    this.settled += 1;
    if (error) {
      this.failed += 1;
    } else if (entry) {
      // EMA：实测耗时既反映模型速度也反映当前排队压力（并发越高单段越慢）
      this.costMs = Math.round(this.costMs * 0.7 + Math.max(0, at - entry.startedAt) * 0.3);
    }
    this.options.onSettled?.(task, error);
    this.pump();
    this.emit();
  }

  private emit(): void {
    this.options.onChange?.(this.snapshot);
  }
}
