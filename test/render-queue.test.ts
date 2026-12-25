/**
 * 推理任务队列测试：顺序（播放优先）、并发自适应、失败不中断、取消隔离。
 *
 * 契约要点：队列不持有结果——「是否已就绪」由外部事实源（isSettled）回答，
 * 所以测试里的 run 完成时必须同步更新事实源，否则队列会按契约重发同一段。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COST_MS,
  MAX_CONCURRENCY,
  PREWARM_CONCURRENCY,
  RenderQueue,
  orderByPlayback,
  planConcurrency,
  type QueueItem,
} from '../src/react/render-queue';

const item = (key: string, atSec: number): QueueItem => ({ key, atSec });

/** 手动闸门：run 挂起，测试决定何时成功/失败。 */
function gate(): { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = () => res();
    reject = (error: unknown) => rej(error);
  });
  return { promise, resolve, reject };
}

/** 让出事件循环，等队列的 async run 回调落地。 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('orderByPlayback', () => {
  it('未播放（预热）时按时间轴升序', () => {
    const ordered = orderByPlayback([item('c', 3), item('a', 1), item('b', 2)], 2, false);
    expect(ordered.map((i) => i.key)).toEqual(['a', 'b', 'c']);
  });

  it('播放中先保播放头之后的段（升序），已播过的垫后（降序）', () => {
    const ordered = orderByPlayback([item('a', 1), item('b', 2), item('c', 3), item('d', 4)], 2.5, true);
    expect(ordered.map((i) => i.key)).toEqual(['c', 'd', 'b', 'a']);
  });

  it('播放头刚过的段仍按未来段处理（容差内不判为已播）', () => {
    const ordered = orderByPlayback([item('a', 2), item('b', 5)], 2.02, true);
    expect(ordered.map((i) => i.key)).toEqual(['a', 'b']);
  });

  it('同起点按 key 稳定排序（顺序不随入参顺序漂移）', () => {
    const ordered = orderByPlayback([item('b', 1), item('a', 1)], 0, false);
    expect(ordered.map((i) => i.key)).toEqual(['a', 'b']);
  });
});

describe('planConcurrency', () => {
  it('未播放固定预热档', () => {
    expect(planConcurrency({ playing: false, playheadSec: 0, pending: [item('a', 0)], costSec: 10, inflight: 0 }))
      .toBe(PREWARM_CONCURRENCY);
  });

  it('串行赶得上播放头时只开 1 路（不白占 GPU）', () => {
    const pending = [item('a', 5), item('b', 10), item('c', 15)];
    expect(planConcurrency({ playing: true, playheadSec: 0, pending, costSec: 1, inflight: 0 })).toBe(1);
  });

  it('单路赶不上的段越多，并发越高，且封顶', () => {
    const pending = [item('a', 2), item('b', 4), item('c', 6), item('d', 8)];
    expect(planConcurrency({ playing: true, playheadSec: 0, pending, costSec: 3, inflight: 0 }))
      .toBe(MAX_CONCURRENCY);
  });

  it('在飞任务占用的时间计入累计（已发出去的不算免费）', () => {
    const pending = [item('a', 2)];
    expect(planConcurrency({ playing: true, playheadSec: 0, pending, costSec: 3, inflight: 0 })).toBe(2);
    expect(planConcurrency({ playing: true, playheadSec: 0, pending, costSec: 1, inflight: 0 })).toBe(1);
    // 已在飞 2 路：两段都赶不上 → 封顶
    expect(planConcurrency({ playing: true, playheadSec: 0, pending: [item('a', 2), item('b', 3)], costSec: 1, inflight: 2 }))
      .toBe(MAX_CONCURRENCY);
  });

  it('已播过的段不参与追赶计算', () => {
    const pending = [item('a', -5), item('b', -1)];
    expect(planConcurrency({ playing: true, playheadSec: 0, pending, costSec: 30, inflight: 0 })).toBe(1);
  });
});

describe('RenderQueue', () => {
  it('预热按时间轴顺序发，失败不中断后续段', async () => {
    const started: string[] = [];
    const settled: Array<[string, boolean]> = [];
    const done = new Set<string>();
    const gates = new Map<string, ReturnType<typeof gate>>();
    const queue = new RenderQueue<QueueItem>({
      run: (task) => {
        started.push(task.key);
        const g = gate();
        gates.set(task.key, g);
        return g.promise;
      },
      isSettled: (key) => done.has(key),
      onSettled: (task, error) => {
        settled.push([task.key, error !== null]);
        done.add(task.key);
      },
    });

    queue.setTasks([item('a', 1), item('b', 2), item('c', 3)]);
    queue.start();
    expect(started).toEqual(['a', 'b']); // 预热档 2 路

    gates.get('a')!.reject(new Error('boom'));
    await flush();
    expect(settled).toEqual([['a', true]]);
    expect(started).toEqual(['a', 'b', 'c']); // 失败段标记后继续发下一段

    gates.get('b')!.resolve();
    gates.get('c')!.resolve();
    await flush();
    expect(settled).toEqual([['a', true], ['b', false], ['c', false]]);
    expect(queue.snapshot.inflight).toEqual([]);
    expect(queue.snapshot.failed).toBe(1);
  });

  it('播放中先发播放头之后的段，已播过的段排最后', () => {
    const started: string[] = [];
    const queue = new RenderQueue<QueueItem>({
      run: (task) => {
        started.push(task.key);
        return gate().promise;
      },
      isSettled: () => false,
    });
    queue.setCursor(2.5, true);
    queue.setTasks([item('a', 1), item('b', 2), item('c', 3), item('d', 4)]);
    queue.start();
    expect(started.slice(0, 2)).toEqual(['c', 'd']);
    expect(started).not.toContain('a'); // 并发封顶，最早的段排最后
  });

  it('已有结论的键不再重发', () => {
    const started: string[] = [];
    const queue = new RenderQueue<QueueItem>({
      run: (task) => {
        started.push(task.key);
        return gate().promise;
      },
      isSettled: (key) => key === 'a',
    });
    queue.setTasks([item('a', 1), item('b', 2)]);
    queue.start();
    expect(started).toEqual(['b']);
  });

  it('在飞任务不因整表替换而重发', () => {
    const started: string[] = [];
    const queue = new RenderQueue<QueueItem>({
      run: (task) => {
        started.push(task.key);
        return gate().promise;
      },
      isSettled: () => false,
    });
    queue.setTasks([item('a', 1)]);
    queue.start();
    queue.setTasks([item('a', 1), item('b', 2)]);
    expect(started).toEqual(['a', 'b']);
    queue.setTasks([item('a', 1), item('b', 2)]);
    expect(started).toEqual(['a', 'b']);
  });

  it('取消中止在飞任务，且之后才回来的结果一律丢弃', async () => {
    const aborted: string[] = [];
    const settled: string[] = [];
    const gates = new Map<string, ReturnType<typeof gate>>();
    const queue = new RenderQueue<QueueItem>({
      run: (task, signal) => {
        signal.addEventListener('abort', () => aborted.push(task.key));
        const g = gate();
        gates.set(task.key, g);
        return g.promise;
      },
      isSettled: () => false,
      onSettled: (task) => settled.push(task.key),
    });
    queue.setTasks([item('a', 1), item('b', 2)]);
    queue.start();
    queue.cancel();
    expect(aborted.sort()).toEqual(['a', 'b']);
    expect(queue.snapshot.inflight).toEqual([]);

    gates.get('a')!.reject(new Error('aborted'));
    gates.get('b')!.resolve();
    await flush();
    expect(settled).toEqual([]); // 取消后不回调：取消不能被记成失败
  });

  it('取消后重新 start 会继续补发待办', () => {
    const started: string[] = [];
    const queue = new RenderQueue<QueueItem>({
      run: (task) => {
        started.push(task.key);
        return gate().promise;
      },
      isSettled: () => false,
    });
    queue.setTasks([item('a', 1), item('b', 2)]);
    queue.start();
    queue.cancel();
    queue.start();
    expect(started).toEqual(['a', 'b', 'a', 'b']);
  });

  it('未 start 时不发任务（预热开关关闭的语义）', () => {
    const started: string[] = [];
    const queue = new RenderQueue<QueueItem>({
      run: (task) => {
        started.push(task.key);
        return gate().promise;
      },
      isSettled: () => false,
    });
    queue.setTasks([item('a', 1)]);
    expect(started).toEqual([]);
    expect(queue.snapshot.pending).toBe(1);
  });

  it('成功任务的实测耗时进入 EMA（并发档位据此自适应）', async () => {
    const gates = new Map<string, ReturnType<typeof gate>>();
    const done = new Set<string>();
    const queue = new RenderQueue<QueueItem>({
      run: (task) => {
        const g = gate();
        gates.set(task.key, g);
        return g.promise;
      },
      isSettled: (key) => done.has(key),
      onSettled: (task) => done.add(task.key),
    });
    expect(queue.snapshot.costMs).toBe(DEFAULT_COST_MS);
    queue.setTasks([item('a', 1)]);
    queue.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    gates.get('a')!.resolve();
    await flush();
    expect(queue.snapshot.costMs).toBeLessThan(DEFAULT_COST_MS);
  });
});
