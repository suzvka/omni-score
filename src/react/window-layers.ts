/**
 * 窗口分组 / 曲线窗口的纯函数状态机与映射工具（无 React、无 DOM，便于单测）。
 */
import { PIANO_ROLL_WINDOW_ID, type CurvePreset, type CurveValuePoint, type CurveVisibilityPolicy, type CurveWindowSpec, type TickInterval, type WindowGroup } from './types';
import type { Studio } from './use-score-editor';

export const FOCUS_OPACITY = 0.95;
export const BLUR_OPACITY = 0.4;
export const CURVE_PAD_Y = 10;

export interface ResolvedCurveWindow {
  id: string;
  label: string;
  color: string;
  min: number;
  max: number;
  yAxis: 'value' | 'midi';
  curveId: string;
  slot: 'under-notes' | 'over-notes';
  defaultOverlayOn?: readonly string[];
  readonly?: boolean;
  visibility?: CurveVisibilityPolicy;
  readValues?: CurveWindowSpec['readValues'];
  onPaintLine?: CurveWindowSpec['onPaintLine'];
  render?: CurveWindowSpec['render'];
}

export interface WindowGroupState {
  /** 当前前台窗口分组 id。 */
  groupId: string;
  /** 当前焦点窗口 id（属于当前分组 windowIds）。 */
  focusedWindowId: string;
}

const finiteOr = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

export function resolveRange(minRaw?: number, maxRaw?: number): { min: number; max: number } {
  const min = finiteOr(minRaw, 0);
  const maxCandidate = finiteOr(maxRaw, min + 1);
  return { min, max: maxCandidate > min ? maxCandidate : min + 1 };
}

export interface ResolvedWindowGroup {
  id: string;
  label: string;
  /** 分组内全部窗口 id（已去重并过滤无效项，必含 mainWindowId）。 */
  windowIds: string[];
  /** 主窗口：分组被展示时默认提供信息（默认焦点）的窗口 id。 */
  mainWindowId: string;
}

/** 合并 track.curves 曲线、curvePresets 预设（含尚未建数据的预设）与外部 curveWindows（同 id 覆盖扩展）。 */
export function resolveCurveWindows(args: {
  trackCurves: ReadonlyArray<{ id: string; values: readonly number[] }>;
  presets?: readonly CurvePreset[];
  curveWindows?: readonly CurveWindowSpec[];
  themeColors?: readonly string[];
}): ResolvedCurveWindow[] {
  const { trackCurves, presets, curveWindows, themeColors } = args;
  const palette = themeColors && themeColors.length > 0 ? themeColors : ['#9bbaff'];
  const colorAt = (index: number): string => palette[((index % palette.length) + palette.length) % palette.length]!;
  const list: ResolvedCurveWindow[] = [];

  trackCurves.forEach((curve, index) => {
    const preset = presets?.find((item) => item.id === curve.id);
    const { min, max } = resolveRange(preset?.min, preset?.max);
    list.push({
      id: curve.id,
      label: preset?.label ?? curve.id,
      color: preset?.color ?? colorAt(index),
      min,
      max,
      yAxis: 'value',
      curveId: curve.id,
      slot: 'over-notes',
    });
  });

  for (const preset of presets ?? []) {
    if (!preset || !preset.id || list.some((item) => item.id === preset.id)) continue;
    const { min, max } = resolveRange(preset.min, preset.max);
    list.push({
      id: preset.id,
      label: preset.label ?? preset.id,
      color: preset.color ?? colorAt(list.length),
      min,
      max,
      yAxis: 'value',
      curveId: preset.id,
      slot: 'over-notes',
    });
  }

  for (const spec of curveWindows ?? []) {
    if (!spec || !spec.id) continue;
    const index = list.findIndex((item) => item.id === spec.id);
    const preset = presets?.find((item) => item.id === spec.id);
    if (index >= 0) {
      const prev = list[index]!;
      const { min, max } = resolveRange(spec.min ?? prev.min, spec.max ?? prev.max);
      list[index] = {
        ...prev,
        label: spec.label ?? prev.label,
        color: spec.color ?? prev.color,
        min,
        max,
        yAxis: spec.yAxis ?? prev.yAxis,
        curveId: spec.curveId ?? prev.curveId,
        slot: spec.slot ?? prev.slot,
        defaultOverlayOn: spec.defaultOverlayOn ?? prev.defaultOverlayOn,
        readonly: spec.readonly ?? prev.readonly,
        visibility: spec.visibility ?? prev.visibility,
        readValues: spec.readValues ?? prev.readValues,
        onPaintLine: spec.onPaintLine ?? prev.onPaintLine,
        render: spec.render ?? prev.render,
      };
    } else {
      const { min, max } = resolveRange(spec.min ?? preset?.min, spec.max ?? preset?.max);
      list.push({
        id: spec.id,
        label: spec.label ?? preset?.label ?? spec.id,
        color: spec.color ?? preset?.color ?? colorAt(list.length),
        min,
        max,
        yAxis: spec.yAxis ?? 'value',
        curveId: spec.curveId ?? spec.id,
        slot: spec.slot ?? 'over-notes',
        defaultOverlayOn: spec.defaultOverlayOn,
        readonly: spec.readonly,
        visibility: spec.visibility,
        readValues: spec.readValues,
        onPaintLine: spec.onPaintLine,
        render: spec.render,
      });
    }
  }
  return list;
}

function defaultOverlayIds(windowId: string, windows: readonly ResolvedCurveWindow[]): string[] {
  return windows
    .filter((w) => w.id !== windowId && w.defaultOverlayOn?.includes(windowId))
    .map((w) => w.id);
}

/** 解析窗口分组：mainWindowId 保证落在 windowIds 内，windowIds 去重且只含已接入窗口。 */
export function resolveWindowGroups(
  groups: readonly WindowGroup[] | undefined,
  windows: readonly ResolvedCurveWindow[],
): ResolvedWindowGroup[] {
  const curveIds = new Set(windows.map((w) => w.id));
  const isKnown = (id: string): boolean => id === PIANO_ROLL_WINDOW_ID || curveIds.has(id);

  if (groups && groups.length > 0) {
    const out: ResolvedWindowGroup[] = [];
    const seenIds = new Set<string>();
    for (const g of groups) {
      if (!g || !g.id || seenIds.has(g.id)) continue;
      const raw = [...(g.windowIds ?? []), ...(g.mainWindowId ? [g.mainWindowId] : [])];
      const windowIds = raw.filter((id, index) => isKnown(id) && raw.indexOf(id) === index);
      if (windowIds.length === 0) continue;
      const mainWindowId = windowIds.includes(g.mainWindowId) ? g.mainWindowId : windowIds[0]!;
      seenIds.add(g.id);
      out.push({ id: g.id, label: g.label || g.id, windowIds, mainWindowId });
    }
    if (out.length > 0) return out;
  }

  const pianoSubs = defaultOverlayIds(PIANO_ROLL_WINDOW_ID, windows);
  return [
    {
      id: PIANO_ROLL_WINDOW_ID,
      label: '音符',
      windowIds: [PIANO_ROLL_WINDOW_ID, ...pianoSubs],
      mainWindowId: PIANO_ROLL_WINDOW_ID,
    },
    ...windows.map((w) => {
      const extras = w.id === PIANO_ROLL_WINDOW_ID ? [] : defaultOverlayIds(w.id, windows).filter((id) => id !== w.id);
      return { id: w.id, label: w.label, windowIds: [w.id, ...extras], mainWindowId: w.id };
    }),
  ];
}

export function createWindowGroupState(groups: readonly ResolvedWindowGroup[]): WindowGroupState {
  const first = groups[0];
  const mainId = first?.mainWindowId ?? PIANO_ROLL_WINDOW_ID;
  return { groupId: first?.id ?? PIANO_ROLL_WINDOW_ID, focusedWindowId: mainId };
}

/** 切到某分组前台：组内全部展示，焦点落到该分组的默认主窗口（mainWindowId）。 */
export function selectWindowGroup(state: WindowGroupState, group: ResolvedWindowGroup): WindowGroupState {
  return { groupId: group.id, focusedWindowId: group.mainWindowId };
}

/** 组内切焦点：目标必须属于当前前台分组；不区分主/子窗口。 */
export function focusWindow(state: WindowGroupState, targetId: string, group: ResolvedWindowGroup): WindowGroupState {
  if (!group.windowIds.includes(targetId) || state.focusedWindowId === targetId) return state;
  return { ...state, focusedWindowId: targetId };
}

export function effectiveFocusWindowId(state: WindowGroupState, group: ResolvedWindowGroup): string {
  return group.windowIds.includes(state.focusedWindowId) ? state.focusedWindowId : group.mainWindowId;
}

/** 统一不透明度：焦点取 FOCUS_OPACITY、非焦点取 BLUR_OPACITY（焦点高于非焦点）。 */
export function windowOpacity(windowId: string, focusedWindowId: string): number {
  return windowId === focusedWindowId ? FOCUS_OPACITY : BLUR_OPACITY;
}

/** 规范化 tick 区间：去非法/非正长度、排序、合并重叠与相切项。 */
export function normalizeTickIntervals(intervals: readonly TickInterval[]): TickInterval[] {
  const valid = intervals
    .filter((it) => it && Number.isFinite(it.from) && Number.isFinite(it.to) && it.to - it.from > 1e-6)
    .map((it) => ({ from: it.from, to: it.to }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const out: TickInterval[] = [];
  for (const item of valid) {
    const last = out[out.length - 1];
    if (last && item.from <= last.to + 1e-6) {
      if (item.to > last.to) last.to = item.to;
    } else {
      out.push(item);
    }
  }
  return out;
}

/** 解析子窗口时间轴显示策略为可见区间：null = 常显；数组 = 仅在这些区间显示。 */
export function resolveCurveVisibleIntervals(
  visibility: CurveVisibilityPolicy | undefined,
  studio: Pick<Studio, 'soundingIntervals'>,
): readonly TickInterval[] | null {
  if (!visibility) return null;
  if (typeof visibility === 'function') {
    return normalizeTickIntervals(visibility({ studio: studio as Studio, soundingIntervals: studio.soundingIntervals }) ?? []);
  }
  if (visibility.type === 'sounding') return studio.soundingIntervals;
  if (visibility.type === 'intervals') return normalizeTickIntervals(visibility.intervals ?? []);
  return null;
}

export function isTickInIntervals(intervals: readonly TickInterval[] | null, tick: number): boolean {
  if (!intervals) return true;
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const it = intervals[mid]!;
    if (tick < it.from) hi = mid - 1;
    else if (tick > it.to) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * 把折线顶点序列精确裁剪到可见 tick 区间：端点按相邻顶点线性插值收口，空档处断开为多条折线。
 * 非有限值（null/NaN）处断开；intervals 为 null 时不按区间裁剪。返回的每条折线至少含 2 个点。
 */
export function clipPointsToTickIntervals(
  points: readonly CurveValuePoint[],
  intervals: readonly TickInterval[] | null,
): CurveValuePoint[][] {
  const out: CurveValuePoint[][] = [];
  let current: CurveValuePoint[] = [];
  const flush = (): void => {
    if (current.length >= 2) out.push(current);
    current = [];
  };
  const pushVertex = (tick: number, value: number): void => {
    const last = current[current.length - 1];
    if (last && Math.abs(last.tick - tick) <= 1e-7 && Math.abs(last.value - value) <= 1e-9) return;
    current.push({ tick, value });
  };

  const emitPiece = (p0: CurveValuePoint, p1: CurveValuePoint): void => {
    if (p1.tick - p0.tick <= 1e-7) return;
    const last = current[current.length - 1];
    if (!last || Math.abs(last.tick - p0.tick) > 1e-6) {
      flush();
      current.push({ tick: p0.tick, value: p0.value });
    }
    pushVertex(p1.tick, p1.value);
  };

  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (!Number.isFinite(a.value) || !Number.isFinite(b.value) || b.tick <= a.tick) {
      flush();
      continue;
    }
    const span = b.tick - a.tick;
    const at = (t: number): number => a.value + ((t - a.tick) / span) * (b.value - a.value);
    if (!intervals) {
      emitPiece(a, b);
      continue;
    }
    for (const it of intervals) {
      if (it.to < a.tick || it.from > b.tick) continue;
      const s0 = Math.max(a.tick, it.from);
      const s1 = Math.min(b.tick, it.to);
      if (s1 - s0 > 1e-7) emitPiece({ tick: s0, value: at(s0) }, { tick: s1, value: at(s1) });
    }
  }
  flush();
  return out;
}

/** 值域 y 映射（带上下留白 PAD），top/height 为未留白网格矩形。 */
export function valueAxisMapper(minRaw: number, maxRaw: number, top: number, height: number): { yOf: (value: number) => number; valueAtY: (y: number) => number } {
  const { min, max } = resolveRange(minRaw, maxRaw);
  const innerTop = top + CURVE_PAD_Y;
  const innerH = Math.max(1, height - CURVE_PAD_Y * 2);
  return {
    yOf: (value) => {
      const norm = Math.min(1, Math.max(0, (value - min) / (max - min)));
      return innerTop + (1 - norm) * innerH;
    },
    valueAtY: (y) => {
      const norm = Math.min(1, Math.max(0, 1 - (y - innerTop) / innerH));
      return Math.round((min + norm * (max - min)) * 10000) / 10000;
    },
  };
}

export function readCurveWindowSamples(
  spec: Pick<CurveWindowSpec, 'id' | 'curveId' | 'readValues'>,
  studio: Studio,
): { stepTick: number; values: ReadonlyArray<number | null> } {
  const grid = studio.curves;
  if (spec.readValues) {
    const custom = spec.readValues(studio);
    if (custom && Number.isFinite(custom.stepTick) && custom.stepTick > 0) {
      return { stepTick: custom.stepTick, values: custom.values };
    }
    return { stepTick: grid.stepTick > 0 ? grid.stepTick : 30, values: [] };
  }
  const curveId = spec.curveId ?? spec.id;
  const found = grid.curves.find((c) => c.id === curveId);
  return { stepTick: grid.stepTick > 0 ? grid.stepTick : 30, values: found ? found.values : [] };
}

export function commitCurveWindowStroke(spec: ResolvedCurveWindow, points: readonly CurveValuePoint[], studio: Studio): void {
  if (spec.readonly || points.length === 0) return;
  if (spec.onPaintLine) {
    spec.onPaintLine(points, studio);
    return;
  }
  if (points.length === 1) {
    studio.setCurveValueAtTick(spec.curveId, points[0]!.tick, points[0]!.value);
  } else {
    studio.paintCurveLine(spec.curveId, points);
  }
}
