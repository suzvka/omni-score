/**
 * 发声位置派生 + 子窗口时间轴显示/隐藏策略（黑箱契约）：
 * - 发声区间只包含非组休止且非 SP/AP（含 lang/ 前缀）的音素块，相邻合并、跨静音分离，与画布 tick 基准一致；
 * - 策略解析：缺省常显（null）、发声策略、固定区间（规范化合并）、自定义函数策略；
 * - 折线裁剪：区间外完全留空、区间边缘精确线性插值收口、空档不连线、null 断点保留。
 */
import { describe, expect, it } from 'vitest';
import { soundingTickIntervalsFromSegments, type TickInterval } from '../src/index';
import {
  clipPointsToTickIntervals,
  isTickInIntervals,
  normalizeTickIntervals,
  resolveCurveVisibleIntervals,
} from '../src/react/window-layers';
import type { CurveGroupScope, CurveValuePoint } from '../src/react/types';

const TEMPO = 120;
const PPQ = 480;
const S2T = (sec: number) => (sec * TEMPO * PPQ) / 60;

describe('发声位置区间派生', () => {
  it('排除组休止、裸 SP/AP 与带语言前缀的 SP/AP；相邻实音合并、休止两侧分离且坐标与画布 tick 公式一致', () => {
    const startTick = 960; // 段起点 tick
    const blocks = [
      { token: 'zh/s', startSec: -0.1, durSec: 0.15, rest: false },       // 0.05s 尾
      { token: 'a', startSec: 0.05, durSec: 0.4, rest: false },            // 与前一声母首尾相接 -> 合并
      { token: 'AP', startSec: 0.45, durSec: 0.2, rest: false },           // 呼吸 -> 排除
      { token: 'en/AP', startSec: 0.65, durSec: 0.15, rest: false },       // 带前缀 AP -> 排除
      { token: 'zh/SP', startSec: 0.8, durSec: 0.25, rest: false },        // 带前缀 SP -> 排除
      { token: 'h', startSec: 1.05, durSec: 0.3, rest: false },            // 下一段发声
      { token: 'SP', startSec: 1.35, durSec: 0.5, rest: true },
    ];
    const intervals = soundingTickIntervalsFromSegments([{ startTick, blocks }], TEMPO, PPQ);
    expect(intervals).toHaveLength(2);
    expect(intervals[0]!.from).toBeCloseTo(startTick + S2T(-0.1), 8);
    expect(intervals[0]!.to).toBeCloseTo(startTick + S2T(0.45), 8);
    expect(intervals[1]!.from).toBeCloseTo(startTick + S2T(1.05), 8);
    expect(intervals[1]!.to).toBeCloseTo(startTick + S2T(1.35), 8);

    // 休止/呼吸区间（0.45s ~ 1.05s）内除端点外均不属于发声位置
    for (const sec of [0.5, 0.72, 0.9, 1.02]) {
      expect(isTickInIntervals(intervals, startTick + S2T(sec))).toBe(false);
    }
    expect(isTickInIntervals(intervals, startTick + S2T(0.2))).toBe(true);
  });

  it('乱序输入排序输出且重叠区间合并；边界位置改变后区间随之改变', () => {
    const mk = (a: number, b: number) => ({ token: 'a', startSec: a, durSec: b - a, rest: false });
    const before = soundingTickIntervalsFromSegments([
      { startTick: 0, blocks: [mk(2.0, 2.5), mk(0.5, 1.0), mk(0.8, 1.4)] },
    ], TEMPO, PPQ);
    expect(before).toHaveLength(2);
    expect(before[0]!.from).toBeCloseTo(S2T(0.5), 8);
    expect(before[0]!.to).toBeCloseTo(S2T(1.4), 8);
    expect(before[1]!.from).toBeCloseTo(S2T(2.0), 8);

    // 模拟把第二段首外缘向左拖到 1.2s（伸入 1.4~2.0 之间的空隙仍未与前段 1.4 相接 -> 各自区间变化）
    const moved = soundingTickIntervalsFromSegments([
      { startTick: 0, blocks: [mk(2.0, 2.5), mk(0.5, 1.0), mk(0.8, 1.4)] },
    ], TEMPO, PPQ);
    expect(moved).toEqual(before);
    const stretched = soundingTickIntervalsFromSegments([
      { startTick: 0, blocks: [mk(1.2, 2.5), mk(0.5, 1.0), mk(0.8, 1.4)] },
    ], TEMPO, PPQ);
    expect(stretched).toHaveLength(1); // 1.2s 新起点伸入前段末端 1.4s 内 -> 两段发声相接合并
    expect(stretched[0]!.from).toBeCloseTo(S2T(0.5), 8);
    expect(stretched[0]!.to).toBeCloseTo(S2T(2.5), 8);
  });
});

describe('子窗口时间轴显隐策略解析与折线裁剪', () => {
  const makeScope = (sounding: TickInterval[]): CurveGroupScope => ({
    stepTick: 30,
    curves: [{ id: 'energy', values: [0.2, 0.4, 0.6] }],
    soundingIntervals: sounding,
    paintCurve: () => undefined,
    setCurveValue: () => undefined,
  });

  it('resolveCurveVisibleIntervals：缺省常显返回 null；sounding/固定区间/自定义函数各自解析正确', () => {
    const sounding = [{ from: 10, to: 50 }, { from: 100, to: 150 }];
    const scope = makeScope(sounding);
    expect(resolveCurveVisibleIntervals(undefined, scope)).toBeNull();

    expect(resolveCurveVisibleIntervals({ type: 'sounding' }, scope)).toEqual(sounding);

    const fixed = resolveCurveVisibleIntervals(
      { type: 'intervals', intervals: [{ from: 200, to: 300 }, { from: 120, to: 210 }, { from: -20, to: -10 }] },
      scope,
    );
    expect(fixed).toEqual([{ from: -20, to: -10 }, { from: 120, to: 300 }]); // 重叠合并，负坐标正长度区间保留
    expect(isTickInIntervals(fixed, -15)).toBe(true);
    expect(isTickInIntervals(fixed, 119)).toBe(false);
    expect(isTickInIntervals(fixed, 120)).toBe(true);
    expect(isTickInIntervals(fixed, 300)).toBe(true);
    expect(isTickInIntervals(fixed, 301)).toBe(false);

    const custom = resolveCurveVisibleIntervals(
      (ctx) => ctx.soundingIntervals.map((it) => ({ from: it.from - 5, to: it.to })),
      scope,
    );
    expect(custom).toEqual([{ from: 5, to: 50 }, { from: 95, to: 150 }]);
  });

  it('函数型 visibility 收到 { scope, soundingIntervals }，scope 数据流入策略且返回值被规范化', () => {
    const sounding: TickInterval[] = [{ from: 10, to: 50 }, { from: 100, to: 150 }];
    const scope = makeScope(sounding);
    const received: Array<{ scope: CurveGroupScope; soundingIntervals: readonly TickInterval[] }> = [];

    const visible = resolveCurveVisibleIntervals((ctx) => {
      received.push(ctx);
      // 消费 scope 的曲线值与 soundingIntervals，产出乱序且重叠的区间
      const shift = scope.curves[0]!.values[0]! * 10;
      return [
        { from: 20 + shift, to: 45 },
        { from: ctx.soundingIntervals[0]!.from, to: 30 + shift },
        { from: 5, to: 5 }, // 零长度应被规范化剔除
      ];
    }, scope);

    expect(received).toHaveLength(1);
    expect(received[0]!.scope).toBe(scope);
    expect(received[0]!.soundingIntervals).toEqual(sounding);
    expect(visible).toEqual([{ from: 10, to: 45 }]);
  });

  it('normalizeTickIntervals 去除零/负长度与非法项并合并相切区间', () => {
    expect(normalizeTickIntervals([
      { from: 50, to: 50 }, { from: 30, to: 10 }, { from: NaN, to: 20 }, { from: 0, to: 10 }, { from: 10, to: 20 },
    ])).toEqual([{ from: 0, to: 20 }]);
  });

  it('折线插值裁齐：跨可见区间交点线性插值精确（落在非采样格点上也精确）、空档断开不连线', () => {
    // 曲线 y = 2t + 3（斜率 2），采样步长 10 tick
    const pts: CurveValuePoint[] = Array.from({ length: 16 }, (_, i) => ({ tick: i * 10, value: 2 * i * 10 + 3 }));
    const intervals = [{ from: 5, to: 47 }, { from: 73, to: 118 }];
    const runs = clipPointsToTickIntervals(pts, intervals);
    expect(runs).toHaveLength(2); // 两段独立折线，不跨 47..73 空档连接

    for (const run of runs) {
      expect(run.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < run.length; i += 1) {
        const p = run[i]!;
        expect(isTickInIntervals(intervals, p.tick)).toBe(true);
        expect(p.value).toBeCloseTo(2 * p.tick + 3, 8); // 曲线上所有插值点都在原曲线直线上
        if (i > 0) {
          // 相邻顶点间不跨越不可见区间
          const mid = (p.tick + run[i - 1]!.tick) / 2;
          expect(isTickInIntervals(intervals, mid)).toBe(true);
        }
      }
    }
    // 精确边界端点：第一段的最后一个点恰在 tick=47，第二段第一个点恰在 tick=73
    expect(runs[0]![runs[0]!.length - 1]!.tick).toBeCloseTo(47, 9);
    expect(runs[0]![runs[0]!.length - 1]!.value).toBeCloseTo(97, 9);
    expect(runs[1]![0]!.tick).toBeCloseTo(73, 9);
    expect(runs[1]![0]!.value).toBeCloseTo(149, 9);
  });

  it('裁剪与原有断点语义兼容：null/NaN 值在可见区间内部断开；intervals 为 null 不裁剪、空数组全隐藏', () => {
    const pts: Array<CurveValuePoint | { tick: number; value: number | null }> = [
      { tick: 0, value: 10 }, { tick: 10, value: 20 }, { tick: 20, value: null }, { tick: 30, value: 30 }, { tick: 40, value: 40 },
    ];
    const cast = pts as CurveValuePoint[];
    const runs = clipPointsToTickIntervals(cast, [{ from: 0, to: 100 }]);
    expect(runs).toHaveLength(2);
    expect(runs[0]!.map((p) => p.tick)).toEqual([0, 10]);
    expect(runs[1]!.map((p) => p.tick)).toEqual([30, 40]);

    expect(clipPointsToTickIntervals(pts as CurveValuePoint[], [])).toHaveLength(0);
    const unclipped = clipPointsToTickIntervals(pts as CurveValuePoint[], null);
    expect(unclipped).toHaveLength(2); // null 值仍断开
  });
});
