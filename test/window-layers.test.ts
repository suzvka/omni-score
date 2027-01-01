import { describe, expect, it, vi } from 'vitest';
import { PIANO_ROLL_WINDOW_ID, type CurveValuePoint, type CurveWindowSpec } from '../src/react/types';
import {
  BLUR_OPACITY,
  CURVE_PAD_Y,
  FOCUS_OPACITY,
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
import type { Studio } from '../src/react/use-score-editor';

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

function makeStudio() {
  return {
    curves: {
      stepTick: 30,
      curves: [
        { id: 'energy', values: [0.1, 0.2, 0.3] },
        { id: 'pitchCurve', values: [60, 61, 62] },
      ],
    },
    setCurveValueAtTick: vi.fn(),
    paintCurveLine: vi.fn(),
  };
}

describe('resolveCurveWindows / resolveRange', () => {
  it('builds defaults from trackCurves + presets and falls back to themeColors', () => {
    const list = resolveCurveWindows({
      trackCurves: [
        { id: 'energy', values: [0.5] },
        { id: 'breathiness', values: [0.2] },
        { id: 'tension', values: [0.3] },
      ],
      presets: [{ id: 'energy', label: '能量', min: 0, max: 1, color: '#90cd92' }],
      themeColors: ['#111111', '#222222'],
    });

    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({
      id: 'energy',
      label: '能量',
      min: 0,
      max: 1,
      color: '#90cd92',
      curveId: 'energy',
      yAxis: 'value',
      slot: 'over-notes',
    });
    // 无 preset：label 回退 id、min 0 max 1、color 按索引取 themeColors
    expect(list[1]).toMatchObject({
      id: 'breathiness',
      label: 'breathiness',
      min: 0,
      max: 1,
      color: '#222222',
      curveId: 'breathiness',
    });
    // themeColors 循环取色；themeColors 缺省时回退内置默认色
    expect(list[2]!.color).toBe('#111111');
    expect(resolveCurveWindows({ trackCurves: [{ id: 'x', values: [] }] })[0]!.color).toBe('#9bbaff');
  });

  it('overrides fields of existing windows by id while keeping other prev fields', () => {
    const list = resolveCurveWindows({
      trackCurves: [{ id: 'energy', values: [0.5] }],
      presets: [{ id: 'energy', label: '能量', min: 0, max: 1, color: '#90cd92' }],
      curveWindows: [{ id: 'energy', yAxis: 'midi', color: '#e3b96b', min: 48, max: 84 }],
    });

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'energy',
      label: '能量',
      curveId: 'energy',
      slot: 'over-notes',
      yAxis: 'midi',
      color: '#e3b96b',
      min: 48,
      max: 84,
    });
  });

  it('appends new curveWindows ids and preserves defaultOverlayOn / curveId', () => {
    const list = resolveCurveWindows({
      trackCurves: [{ id: 'energy', values: [0.5] }],
      curveWindows: [
        {
          id: 'pitch',
          label: '音高',
          min: 48,
          max: 84,
          yAxis: 'midi',
          curveId: 'pitchData',
          slot: 'under-notes',
          defaultOverlayOn: [PIANO_ROLL_WINDOW_ID],
        },
      ],
    });

    expect(list.map((w) => w.id)).toEqual(['energy', 'pitch']);
    expect(list[1]).toMatchObject({
      id: 'pitch',
      label: '音高',
      min: 48,
      max: 84,
      yAxis: 'midi',
      curveId: 'pitchData',
      slot: 'under-notes',
      defaultOverlayOn: [PIANO_ROLL_WINDOW_ID],
    });
  });

  it('resolveRange collapses max <= min to min + 1 and falls back on NaN/undefined', () => {
    expect(resolveRange(5, 5)).toEqual({ min: 5, max: 6 });
    expect(resolveRange(10, 2)).toEqual({ min: 10, max: 11 });
    expect(resolveRange(NaN, undefined)).toEqual({ min: 0, max: 1 });
    expect(resolveRange(undefined, undefined)).toEqual({ min: 0, max: 1 });
    expect(resolveRange(3, NaN)).toEqual({ min: 3, max: 4 });
  });
});

describe('window group state machine（组内只有焦点/非焦点）', () => {
  const windows = [
    makeWindow('energy'),
    makeWindow('pitch', { defaultOverlayOn: [PIANO_ROLL_WINDOW_ID] }),
    makeWindow('breathiness'),
  ];

  it('createWindowGroupState 以首个分组的 mainWindowId 作为初始焦点', () => {
    const groups = resolveWindowGroups(undefined, windows);
    expect(createWindowGroupState(groups)).toEqual({
      groupId: PIANO_ROLL_WINDOW_ID,
      focusedWindowId: PIANO_ROLL_WINDOW_ID,
    });
  });

  it('selectWindowGroup 切分组时焦点落到该分组配置的 mainWindowId（默认提供信息的窗口）', () => {
    const groups = resolveWindowGroups(
      [
        { id: 'melody', label: '旋律', windowIds: [PIANO_ROLL_WINDOW_ID, 'pitch'], mainWindowId: PIANO_ROLL_WINDOW_ID },
        { id: 'singing', label: '唱法', windowIds: ['energy', 'breathiness'], mainWindowId: 'breathiness' },
      ],
      windows,
    );
    const init = createWindowGroupState(groups);
    const singing = selectWindowGroup(init, groups[1]!);
    expect(singing).toEqual({ groupId: 'singing', focusedWindowId: 'breathiness' });
  });

  it('focusWindow 在组内任意窗口间平等切换焦点（含原 mainWindowId），不修改组成员', () => {
    const group = resolveWindowGroups(
      [{ id: 'melody', label: '旋律', windowIds: [PIANO_ROLL_WINDOW_ID, 'pitch'], mainWindowId: PIANO_ROLL_WINDOW_ID }],
      windows,
    )[0]!;
    const init = createWindowGroupState([group]);
    const toSub = focusWindow(init, 'pitch', group);
    expect(toSub.focusedWindowId).toBe('pitch');
    const backToMain = focusWindow(toSub, PIANO_ROLL_WINDOW_ID, group);
    expect(backToMain.focusedWindowId).toBe(PIANO_ROLL_WINDOW_ID);
    expect(focusWindow(backToMain, 'energy', group)).toBe(backToMain); // 非本组成员不能聚焦
    expect(backToMain).not.toHaveProperty('overlayIdsByMain');
  });

  it('effectiveFocusWindowId 在当前分组不含 focusedWindowId 时回落到分组 mainWindowId', () => {
    const groups = resolveWindowGroups(undefined, windows);
    const s = { groupId: groups[0]!.id, focusedWindowId: 'not-in-group' };
    expect(effectiveFocusWindowId(s, groups[0]!)).toBe(PIANO_ROLL_WINDOW_ID);
  });

  it('windowOpacity 统一为焦点 0.95 / 非焦点 0.4', () => {
    expect(windowOpacity('a', 'a')).toBe(0.95);
    expect(windowOpacity('a', 'a')).toBe(FOCUS_OPACITY);
    expect(windowOpacity('b', 'a')).toBe(0.4);
    expect(windowOpacity('b', 'a')).toBe(BLUR_OPACITY);
  });
});

describe('valueAxisMapper', () => {
  it('maps max/min to padded top/bottom and clamps out-of-range values', () => {
    const { yOf } = valueAxisMapper(48, 84, 50, 200);
    expect(yOf(84)).toBeCloseTo(50 + CURVE_PAD_Y, 6);
    expect(yOf(48)).toBeCloseTo(50 + 200 - CURVE_PAD_Y, 6);
    expect(yOf(100)).toBe(yOf(84));
    expect(yOf(20)).toBe(yOf(48));
  });

  it('round-trips values within precision', () => {
    const { yOf, valueAtY } = valueAxisMapper(48, 84, 0, 160);
    expect(Math.abs(valueAtY(yOf(64)) - 64)).toBeLessThan(1e-3);
    expect(Math.abs(valueAtY(yOf(72.345)) - 72.345)).toBeLessThan(1e-3);
  });
});

describe('readCurveWindowSamples / commitCurveWindowStroke', () => {
  it('readCurveWindowSamples prefers readValues, then curveId ?? id, then empty values', () => {
    const raw = makeStudio();
    const studio = raw as unknown as Studio;

    const fromTrack = readCurveWindowSamples({ id: 'energy' }, studio);
    expect(fromTrack).toEqual({ stepTick: 30, values: [0.1, 0.2, 0.3] });

    const fromCurveId = readCurveWindowSamples({ id: 'custom', curveId: 'pitchCurve' }, studio);
    expect(fromCurveId).toEqual({ stepTick: 30, values: [60, 61, 62] });

    const customValues = { stepTick: 15, values: [1, null, 2] };
    const readValues = vi.fn(() => customValues);
    const fromCustom = readCurveWindowSamples({ id: 'energy', readValues }, studio);
    expect(readValues).toHaveBeenCalledWith(studio);
    expect(fromCustom).toEqual(customValues);

    expect(readCurveWindowSamples({ id: 'missing' }, studio).values).toEqual([]);
    expect(readCurveWindowSamples({ id: 'energy', readValues: () => null }, studio).values).toEqual([]);
  });

  it('commitCurveWindowStroke respects readonly, onPaintLine, single vs multi point and empty points', () => {
    const raw = makeStudio();
    const studio = raw as unknown as Studio;
    const spec = makeWindow('energy');

    commitCurveWindowStroke({ ...spec, readonly: true }, [{ tick: 0, value: 0.5 }], studio);
    commitCurveWindowStroke(spec, [], studio);
    expect(raw.setCurveValueAtTick).not.toHaveBeenCalled();
    expect(raw.paintCurveLine).not.toHaveBeenCalled();

    commitCurveWindowStroke(spec, [{ tick: 30, value: 0.7 }], studio);
    expect(raw.setCurveValueAtTick).toHaveBeenCalledWith('energy', 30, 0.7);
    expect(raw.paintCurveLine).not.toHaveBeenCalled();

    const points: CurveValuePoint[] = [
      { tick: 0, value: 0.2 },
      { tick: 30, value: 0.6 },
    ];
    commitCurveWindowStroke(spec, points, studio);
    expect(raw.paintCurveLine).toHaveBeenCalledWith('energy', points);

    const onPaintLine = vi.fn();
    commitCurveWindowStroke({ ...spec, curveId: 'energy', onPaintLine }, [{ tick: 60, value: 0.9 }], studio);
    expect(onPaintLine).toHaveBeenCalledWith([{ tick: 60, value: 0.9 }], studio);
    expect(raw.setCurveValueAtTick).toHaveBeenCalledTimes(1);
  });
});

describe('windowGroups 解析与 curvePresets 派生', () => {
  const windows = [
    makeWindow('energy', { label: '能量' }),
    makeWindow('breathiness', { label: '气声' }),
    makeWindow('pitch', { label: '音高', defaultOverlayOn: [PIANO_ROLL_WINDOW_ID] }),
  ];

  it('resolveCurveWindows 纳入尚未写入 track.curves 的 curvePresets，保持无重复', () => {
    const list = resolveCurveWindows({
      trackCurves: [{ id: 'energy', values: [0.5] }],
      presets: [
        { id: 'energy', label: '能量', min: 0, max: 1 },
        { id: 'breathiness', label: '气声', min: 0, max: 1, color: '#dea4e0' },
      ],
    });
    expect(list.map((w) => w.id)).toEqual(['energy', 'breathiness']);
    expect(list[1]).toMatchObject({ id: 'breathiness', label: '气声', color: '#dea4e0', curveId: 'breathiness' });
  });

  it('resolveWindowGroups 过滤未知成员/重复 id，自动把 mainWindowId 并入 windowIds', () => {
    const groups = resolveWindowGroups(
      [
        { id: 'melody', label: '旋律', windowIds: ['pitch', 'pitch', 'ghost'], mainWindowId: PIANO_ROLL_WINDOW_ID },
        { id: 'singing', label: '唱法', windowIds: ['energy'], mainWindowId: 'breathiness' },
        { id: 'empty', label: '空组', windowIds: ['ghost'], mainWindowId: 'ghost' },
        { id: 'melody', label: '重复 id', windowIds: ['energy'], mainWindowId: 'energy' },
      ],
      windows,
    );
    expect(groups).toEqual([
      { id: 'melody', label: '旋律', windowIds: ['pitch', PIANO_ROLL_WINDOW_ID], mainWindowId: PIANO_ROLL_WINDOW_ID },
      { id: 'singing', label: '唱法', windowIds: ['energy', 'breathiness'], mainWindowId: 'breathiness' },
    ]);
  });

  it('未传 windowGroups 时回退为音符分组（含 defaultOverlayOn）+ 各曲线窗口分组', () => {
    const groups = resolveWindowGroups(undefined, windows);
    expect(groups[0]).toEqual({ id: PIANO_ROLL_WINDOW_ID, label: '音符', windowIds: [PIANO_ROLL_WINDOW_ID, 'pitch'], mainWindowId: PIANO_ROLL_WINDOW_ID });
    expect(groups.map((g) => g.mainWindowId)).toEqual([PIANO_ROLL_WINDOW_ID, 'energy', 'breathiness', 'pitch']);
  });
});
