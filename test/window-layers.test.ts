import { describe, expect, it, vi } from 'vitest';
import {
  PIANO_ROLL_WINDOW_ID,
  type CurveGroupScope,
  type CurveValuePoint,
  type CurveWindowSpec,
  type TickInterval,
} from '../src/react/types';
import {
  commitCurveWindowStroke,
  createWindowGroupState,
  effectiveFocusWindowId,
  focusWindow,
  readCurveWindowSamples,
  resolveCurveWindows,
  resolveRange,
  resolveWindowGroups,
  selectWindowGroup,
  valueAxisMapper,
  windowOpacity,
  type ResolvedCurveWindow,
} from '../src/react/window-layers';

function makeWindow(id: string, extra: Partial<ResolvedCurveWindow> = {}): ResolvedCurveWindow {
  return {
    id,
    label: id,
    color: '#9bbaff',
    min: 0,
    max: 1,
    yAxis: 'value',
    curveId: id,
    slot: 'over-notes',
    ...extra,
  };
}

/**
 * 轻量 CurveGroupScope 假对象：paintCurve 与 setCurveValue 写回同一个 backing 数组存储，
 * 测试只断言最终 tick/values 数据结果，不断言内部走哪个写入方法。
 */
function makeScope(
  backing: Map<string, number[]>,
  sounding: TickInterval[] = [],
  stepTick = 30,
): CurveGroupScope {
  const writeAt = (curveId: string, tick: number, value: number): void => {
    let values = backing.get(curveId);
    if (!values) {
      values = [];
      backing.set(curveId, values);
    }
    const index = Math.round(tick / stepTick);
    while (values.length <= index) values.push(null as unknown as number);
    values[index] = value;
  };

  return {
    stepTick,
    get curves() {
      return Array.from(backing.entries()).map(([id, values]) => ({ id, values }));
    },
    soundingIntervals: sounding,
    paintCurve(curveId, points) {
      for (const p of points) writeAt(curveId, p.tick, p.value);
    },
    setCurveValue(curveId, tick, value) {
      writeAt(curveId, tick, value);
    },
  };
}

const snapshotBacking = (backing: Map<string, number[]>): Record<string, number[]> =>
  Object.fromEntries(Array.from(backing.entries()).map(([id, values]) => [id, [...values]]));

const valueAtTick = (backing: Map<string, number[]>, curveId: string, tick: number, stepTick: number) =>
  backing.get(curveId)?.[Math.round(tick / stepTick)];

describe('resolveCurveWindows / resolveRange', () => {
  it('所有来源的曲线都可用且不重复出现，每项都有可展示的标签与非退化值域', () => {
    const list = resolveCurveWindows({
      trackCurves: [{ id: 'energy', values: [0.5] }],
      presets: [
        { id: 'energy', label: '能量', min: 0, max: 1 },
        { id: 'breathiness', label: '气声', min: 0, max: 1 },
      ],
      curveWindows: [{ id: 'pitch', label: '音高', min: 48, max: 84 }],
    });

    const ids = list.map((w) => w.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ['energy', 'breathiness', 'pitch']) {
      expect(ids).toContain(id);
    }
    for (const w of list) {
      expect(Number.isFinite(w.min) && Number.isFinite(w.max)).toBe(true);
      expect(w.max).toBeGreaterThan(w.min);
      expect(w.label.length).toBeGreaterThan(0);
      expect(w.color.length).toBeGreaterThan(0);
    }
  });

  it('显式 curveWindows 传入的配置按原样作用于对应窗口，不波及其他窗口', () => {
    const list = resolveCurveWindows({
      trackCurves: [
        { id: 'energy', values: [0.5] },
        { id: 'breathiness', values: [0.2] },
      ],
      curveWindows: [
        {
          id: 'energy',
          label: '能量',
          color: '#e3b96b',
          min: 0,
          max: 2,
          yAxis: 'midi',
          curveId: 'energyData',
          slot: 'under-notes',
          readonly: true,
        },
      ],
    });

    const overridden = list.find((w) => w.id === 'energy')!;
    expect(overridden).toMatchObject({
      id: 'energy',
      label: '能量',
      color: '#e3b96b',
      min: 0,
      max: 2,
      yAxis: 'midi',
      curveId: 'energyData',
      slot: 'under-notes',
      readonly: true,
    });
    expect(list.map((w) => w.id)).toContain('breathiness');
  });

  it('resolveRange 对任意输入都给出 max > min 的有效区间，合法区间不被改动', () => {
    for (const [min, max] of [
      [5, 5],
      [10, 2],
      [NaN, undefined],
      [undefined, undefined],
      [3, NaN],
      [0, -1],
    ]) {
      const r = resolveRange(min, max);
      expect(Number.isFinite(r.min) && Number.isFinite(r.max)).toBe(true);
      expect(r.max).toBeGreaterThan(r.min);
    }

    const valid = resolveRange(48, 84);
    expect(valid.min).toBe(48);
    expect(valid.max).toBe(84);
  });
});

describe('窗口分组状态（组内对等，只有焦点/非焦点）', () => {
  const windows = [
    makeWindow('energy', { label: '能量' }),
    makeWindow('breathiness', { label: '气声' }),
    makeWindow('pitch', { label: '音高', defaultOverlayOn: [PIANO_ROLL_WINDOW_ID] }),
  ];

  const groups = resolveWindowGroups(
    [
      { id: 'melody', label: '旋律', windowIds: [PIANO_ROLL_WINDOW_ID, 'pitch'], mainWindowId: PIANO_ROLL_WINDOW_ID },
      { id: 'singing', label: '唱法', windowIds: ['energy', 'breathiness'], mainWindowId: 'breathiness' },
    ],
    windows,
  );

  it('显式分组只保留已知窗口且不重复，mainWindowId 必为组内成员', () => {
    const resolved = resolveWindowGroups(
      [
        { id: 'melody', label: '旋律', windowIds: ['pitch', 'pitch', 'ghost'], mainWindowId: PIANO_ROLL_WINDOW_ID },
        { id: 'singing', label: '唱法', windowIds: ['energy'], mainWindowId: 'breathiness' },
        { id: 'empty', label: '空组', windowIds: ['ghost'], mainWindowId: 'ghost' },
        { id: 'melody', label: '重复 id', windowIds: ['energy'], mainWindowId: 'energy' },
      ],
      windows,
    );

    const groupIds = resolved.map((g) => g.id);
    expect(new Set(groupIds).size).toBe(groupIds.length);
    expect(groupIds).toContain('melody');
    expect(groupIds).toContain('singing');
    expect(groupIds).not.toContain('empty');

    for (const g of resolved) {
      expect(g.windowIds.length).toBeGreaterThan(0);
      expect(new Set(g.windowIds).size).toBe(g.windowIds.length);
      expect(g.windowIds).not.toContain('ghost');
      expect(g.windowIds).toContain(g.mainWindowId);
    }
  });

  it('未传 windowGroups 时派生的分组覆盖所有窗口，并保留 defaultOverlayOn 的默认搭配', () => {
    const derived = resolveWindowGroups(undefined, windows);
    expect(derived.length).toBeGreaterThan(0);

    for (const w of windows) {
      expect(derived.some((g) => g.windowIds.includes(w.id))).toBe(true);
    }

    const pianoGroup = derived.find((g) => g.windowIds.includes(PIANO_ROLL_WINDOW_ID))!;
    expect(pianoGroup.windowIds).toContain('pitch');
  });

  it('进入分组时默认焦点为该组 mainWindowId，切分组后焦点仍落在组内', () => {
    const initial = createWindowGroupState(groups);
    expect(initial.groupId).toBe(groups[0]!.id);
    expect(initial.focusedWindowId).toBe(groups[0]!.mainWindowId);

    const singing = selectWindowGroup(initial, groups[1]!);
    expect(singing.groupId).toBe('singing');
    expect(singing.focusedWindowId).toBe(groups[1]!.mainWindowId);
  });

  it('组内任意成员都能平等获得焦点且不改变组成员，非成员不能获得焦点', () => {
    const melody = groups[0]!;
    let state = createWindowGroupState([melody]);

    for (const id of melody.windowIds) {
      state = focusWindow(state, id, melody);
      expect(state.focusedWindowId).toBe(id);
      expect(state.groupId).toBe(melody.id);
      expect(melody.windowIds).toContain(state.focusedWindowId);
    }

    const before = state;
    expect(focusWindow(state, 'energy', melody)).toBe(before);
  });

  it('无论内部状态如何，effectiveFocusWindowId 给出的都是当前组内成员', () => {
    const group = groups[0]!;
    for (const id of ['not-in-group', ...group.windowIds]) {
      const focused = effectiveFocusWindowId({ groupId: group.id, focusedWindowId: id }, group);
      expect(group.windowIds).toContain(focused);
    }
  });

  it('焦点窗口始终比非焦点窗口更清晰且不透明度在可见区间，同一状态的所有非焦点一致', () => {
    const focusA = windowOpacity('a', 'a');
    const blurB = windowOpacity('b', 'a');
    const blurC = windowOpacity('c', 'a');
    const focusB = windowOpacity('b', 'b');

    expect(focusA).toBeGreaterThan(0);
    expect(focusA).toBeLessThanOrEqual(1);
    expect(blurB).toBeGreaterThan(0);
    expect(focusA).toBeGreaterThan(blurB);
    expect(blurB).toBe(blurC);
    expect(focusB).toBe(focusA);
  });
});

describe('valueAxisMapper', () => {
  it('值越大 y 越小（屏幕上方），且全部落在网格范围内，越界值夹在端点', () => {
    const top = 50;
    const height = 200;
    const { yOf } = valueAxisMapper(48, 84, top, height);

    expect(yOf(48)).toBeGreaterThan(yOf(84));
    expect(yOf(60)).toBeGreaterThan(yOf(61));
    for (const v of [20, 48, 64, 84, 100]) {
      expect(yOf(v)).toBeGreaterThanOrEqual(top);
      expect(yOf(v)).toBeLessThanOrEqual(top + height);
    }
    expect(yOf(100)).toBe(yOf(84));
    expect(yOf(20)).toBe(yOf(48));
  });

  it('值域内 valueAtY 与 yOf 往返一致', () => {
    const { yOf, valueAtY } = valueAxisMapper(48, 84, 0, 160);
    for (const v of [48, 55.5, 64, 72.345, 84]) {
      expect(Math.abs(valueAtY(yOf(v)) - v)).toBeLessThan(0.01);
    }
  });
});

describe('readCurveWindowSamples / commitCurveWindowStroke', () => {
  it('返回绑定曲线的采样，自定义 readValues 优先；无对应数据时返回空采样与有效步长', () => {
    const backing = new Map<string, number[]>([
      ['energy', [0.1, 0.2, 0.3]],
      ['pitchCurve', [60, 61, 62]],
    ]);
    const scope = makeScope(backing, [], 30);

    expect(readCurveWindowSamples({ id: 'energy' }, scope).values).toEqual([0.1, 0.2, 0.3]);
    expect(readCurveWindowSamples({ id: 'custom', curveId: 'pitchCurve' }, scope).values).toEqual([60, 61, 62]);

    // readValues 消费传入的 scope：用 scope 的曲线数据与步长派生自定义采样
    const seenScopes: CurveGroupScope[] = [];
    const customSpec: Pick<CurveWindowSpec, 'id' | 'curveId' | 'readValues'> = {
      id: 'energy',
      readValues: (s) => {
        seenScopes.push(s);
        return { stepTick: s.stepTick / 2, values: [...(s.curves.find((c) => c.id === 'pitchCurve')?.values ?? [])] };
      },
    };
    const customResult = readCurveWindowSamples(customSpec, scope);
    expect(seenScopes).toEqual([scope]);
    expect(customResult.stepTick).toBe(15);
    expect(customResult.values).toEqual([60, 61, 62]);

    const missing = readCurveWindowSamples({ id: 'missing' }, scope);
    expect(missing.values).toHaveLength(0);
    expect(missing.stepTick).toBeGreaterThan(0);
  });

  it('非空笔画写入目标曲线对应 tick 的数据，且不改动其他曲线（只关心最终数据）', () => {
    const backing = new Map<string, number[]>([
      ['energy', [0, 0, 0, 0]],
      ['other', [0.3, 0.3, 0.3, 0.3]],
    ]);
    const scope = makeScope(backing, [], 30);
    const stepTick = scope.stepTick;
    const spec = makeWindow('energy');
    const otherBefore = [...backing.get('other')!];

    const strokes: CurveValuePoint[][] = [
      [{ tick: 30, value: 0.7 }],
      [
        { tick: 0, value: 0.2 },
        { tick: 60, value: 0.9 },
        { tick: 90, value: 0.4 },
      ],
    ];
    for (const points of strokes) {
      commitCurveWindowStroke(spec, points, scope);
      for (const p of points) {
        expect(valueAtTick(backing, 'energy', p.tick, stepTick)).toBeCloseTo(p.value, 6);
      }
    }

    expect(backing.get('other')).toEqual(otherBefore);
  });

  it('readonly 或空笔画不改变曲线数据，也不触发写入', () => {
    const backing = new Map<string, number[]>([['energy', [0.1, 0.2]]]);
    const base = makeScope(backing, [], 30);
    const scope: CurveGroupScope = {
      ...base,
      paintCurve: vi.fn(base.paintCurve),
      setCurveValue: vi.fn(base.setCurveValue),
    };
    const writeSpies = [scope.paintCurve, scope.setCurveValue];
    const onPaintLine = vi.fn();
    const before = snapshotBacking(backing);
    const spec = makeWindow('energy');

    commitCurveWindowStroke(spec, [], scope);
    commitCurveWindowStroke({ ...spec, readonly: true, onPaintLine }, [{ tick: 0, value: 0.8 }], scope);

    expect(snapshotBacking(backing)).toEqual(before);
    expect(onPaintLine).not.toHaveBeenCalled();
    for (const spy of writeSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('提供 onPaintLine 时优先交给自定义回调（携带 points 与 scope），不落入默认曲线写入', () => {
    const backing = new Map<string, number[]>([['energy', [0.1, 0.2]]]);
    const sounding: TickInterval[] = [{ from: 0, to: 60 }];
    const scope = makeScope(backing, sounding, 30);
    const seen: Array<{ points: readonly CurveValuePoint[]; scope: CurveGroupScope }> = [];
    const onPaintLine: CurveWindowSpec['onPaintLine'] = (points, s) => {
      seen.push({ points, scope: s });
      s.setCurveValue('energy', points[0]!.tick + s.stepTick, points[0]!.value + 0.1);
    };
    const points: CurveValuePoint[] = [{ tick: 0, value: 0.8 }];

    commitCurveWindowStroke(makeWindow('energy', { onPaintLine }), points, scope);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.points).toEqual(points);
    expect(seen[0]!.scope).toBe(scope);
    expect(seen[0]!.scope.soundingIntervals).toEqual(sounding);
    // 回调内部通过 scope 写入的数据落在 backing 上；未按默认笔画在 tick 0 再写一次 0.8
    expect(valueAtTick(backing, 'energy', 30, 30)).toBeCloseTo(0.9, 6);
    expect(backing.get('energy')![0]).toBeCloseTo(0.1, 6);
  });
});
