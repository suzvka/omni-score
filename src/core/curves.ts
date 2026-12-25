/**
 * 人声轨参数曲线协议的纯函数层。
 *
 * 协议约定（编辑器不理解曲线含义）：
 * - 每条人声轨有一份共享的 tick 网格 `{ stepTick }`，轨内所有曲线等长，
 *   索引 i 对应时间轴 tick = i × stepTick —— 所有曲线的时间轴天然对齐；
 *   网格点数由各曲线的 values.length 推导（见 curveGridLength），不单独持久化；
 * - 曲线 id 与数值范围由宿主定义，这里只做有限数字校验与网格维护；
 * - 所有写操作返回新文档（快照式撤销友好）；`trackId` 传 undefined 时作用于第一条人声轨。
 */
import {
  defaultCurveStep,
  emptyCurveSlice,
  TICKS_PER_BEAT,
  type CurveSlice,
  type ParamCurve,
  type StudioDoc,
  type VocalCurves,
} from './types';
import { updateVocalTrack } from './tracks';

/** 曲线折线上的一点：tick 位置 + 数值。 */
export interface CurvePoint {
  tick: number;
  value: number;
}

function finite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function cleanCurveId(curveId: string): string {
  const id = typeof curveId === 'string' ? curveId.trim() : '';
  if (id === '') throw new Error('curve id must be a non-empty string');
  return id;
}

function safeStep(stepTick: number): number {
  return Number.isFinite(stepTick) && stepTick > 0 ? stepTick : defaultCurveStep(TICKS_PER_BEAT);
}

/** 共享网格点数：由各曲线 values.length 推导（归一化后全等，空曲线时为 0）。 */
export function curveGridLength(grid: VocalCurves | undefined): number {
  if (!grid || !Array.isArray(grid.curves)) return 0;
  let length = 0;
  for (const curve of grid.curves) {
    if (Array.isArray(curve.values) && curve.values.length > length) length = curve.values.length;
  }
  return length;
}

/** 曲线缺失或网格为空时返回 null；否则按相邻采样点线性插值（两端夹取）。 */
export function curveValueAt(grid: VocalCurves | undefined, curveId: string, tick: number): number | null {
  const curve = grid?.curves.find((item) => item.id === curveId);
  if (!curve || curve.values.length === 0) return null;
  const step = safeStep(grid?.stepTick ?? 0);
  const pos = Math.max(0, tick) / step;
  const i0 = Math.min(curve.values.length - 1, Math.floor(pos));
  const i1 = Math.min(curve.values.length - 1, i0 + 1);
  const frac = i0 === i1 ? 0 : Math.min(1, Math.max(0, pos - i0));
  return curve.values[i0] + (curve.values[i1] - curve.values[i0]) * frac;
}

function alignedSlice(values: readonly number[], from: number, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const value = values[from + i];
    if (typeof value === 'number' && Number.isFinite(value)) out.push(value);
    else out.push(out.length ? out[out.length - 1] : 0);
  }
  return out;
}

/**
 * 取 [fromTick, toTick] 窗口的曲线切片：所有曲线共用同一步长与起点，
 * 窗口覆盖网格索引 floor(from/step) .. ceil(to/step)（夹在网格范围内）。
 */
export function sliceCurves(grid: VocalCurves | undefined, fromTick: number, toTick: number): CurveSlice {
  const step = safeStep(grid?.stepTick ?? 0);
  const length = curveGridLength(grid);
  const curves = grid?.curves ?? [];
  if (length === 0 || curves.length === 0) return emptyCurveSlice(step);
  const fromIndex = Math.min(length - 1, Math.max(0, Math.floor(fromTick / step)));
  const toIndex = Math.min(length - 1, Math.max(fromIndex, Math.ceil(toTick / step)));
  const count = toIndex - fromIndex + 1;
  return {
    stepTick: step,
    fromTick: fromIndex * step,
    curves: curves.map((curve) => ({ id: curve.id, values: alignedSlice(curve.values, fromIndex, count) })),
  };
}

function holdFill(curve: ParamCurve): number {
  return curve.values.length ? curve.values[curve.values.length - 1] : 0;
}

function resizeValues(values: readonly number[], length: number, fill: number): number[] {
  const out = values.slice(0, length);
  while (out.length < length) out.push(fill);
  return out;
}

/** 把网格规整为合法形状：步长 > 0、各曲线补/裁到统一长度（缺省为当前最大 values 长度；延长沿用末值）。 */
function normalizeGrid(grid: VocalCurves, targetLength?: number): VocalCurves {
  const stepTick = safeStep(grid?.stepTick ?? 0);
  const length = Math.max(
    0,
    Math.floor(targetLength !== undefined && Number.isFinite(targetLength) ? targetLength : curveGridLength(grid)),
  );
  const source = Array.isArray(grid?.curves) ? grid.curves : [];
  return {
    stepTick,
    curves: source.map((curve) => ({
      id: curve.id,
      values: resizeValues(Array.isArray(curve.values) ? curve.values : [], length, holdFill(curve)),
    })),
  };
}

/** 把一组索引赋值写回网格：必要时延长网格（其他曲线沿用末值），曲线不存在则创建（默认 0）。 */
function applyAssignments(
  grid: VocalCurves,
  curveId: string,
  entries: readonly { index: number; value: number }[],
): VocalCurves {
  const base = normalizeGrid(grid);
  const baseLength = curveGridLength(base);
  const maxIndex = entries.reduce((max, entry) => Math.max(max, entry.index), -1);
  const length = Math.max(baseLength, maxIndex + 1);
  const curves: ParamCurve[] = base.curves.map((curve) => ({
    id: curve.id,
    values: resizeValues(curve.values, length, holdFill(curve)),
  }));
  let target = curves.find((curve) => curve.id === curveId);
  if (!target) {
    target = { id: curveId, values: Array<number>(length).fill(0) };
    curves.push(target);
  }
  for (const entry of entries) target.values[entry.index] = entry.value;
  return { stepTick: base.stepTick, curves };
}

/** 确保曲线存在（不存在则按默认值创建并补满当前网格长度）。 */
export function ensureCurve(
  doc: StudioDoc,
  trackId: string | undefined,
  curveId: string,
  options: { value?: number; length?: number } = {},
): StudioDoc {
  const id = cleanCurveId(curveId);
  const fill = options.value === undefined ? 0 : finite(options.value, 'curve default value');
  const requested = options.length === undefined
    ? undefined
    : Math.max(0, Math.floor(finite(options.length, 'curve length')));
  return updateVocalTrack(doc, trackId, (track) => {
    if (track.curves.curves.some((curve) => curve.id === id)) return track;
    const base = normalizeGrid(track.curves);
    const length = requested ?? curveGridLength(base);
    const curves = base.curves.map((curve) => ({
      id: curve.id,
      values: resizeValues(curve.values, length, holdFill(curve)),
    }));
    curves.push({ id, values: Array<number>(length).fill(fill) });
    return { ...track, curves: { stepTick: base.stepTick, curves } };
  });
}

/** 删除一条曲线；不存在时返回原文档。 */
export function removeCurve(doc: StudioDoc, trackId: string | undefined, curveId: string): StudioDoc {
  const id = cleanCurveId(curveId);
  return updateVocalTrack(doc, trackId, (track) => {
    const base = normalizeGrid(track.curves);
    if (!base.curves.some((curve) => curve.id === id)) return track;
    return { ...track, curves: { ...base, curves: base.curves.filter((curve) => curve.id !== id) } };
  });
}

/**
 * 替换整条曲线的采样值：网格长度随之变为 values.length
 * （其他曲线延长沿用末值 / 截断，保持所有曲线等长对齐）。
 */
export function setCurveValues(
  doc: StudioDoc,
  trackId: string | undefined,
  curveId: string,
  values: readonly number[],
): StudioDoc {
  const id = cleanCurveId(curveId);
  if (!Array.isArray(values)) throw new Error('curve values must be an array');
  const clean = values.map((value, index) => finite(value, `curve value at ${index}`));
  return updateVocalTrack(doc, trackId, (track) => {
    const base = normalizeGrid(track.curves);
    const length = clean.length;
    const curves = base.curves.map((curve) => ({
      id: curve.id,
      values: curve.id === id ? [...clean] : resizeValues(curve.values, length, holdFill(curve)),
    }));
    if (!curves.some((curve) => curve.id === id)) curves.push({ id, values: [...clean] });
    return { ...track, curves: { stepTick: base.stepTick, curves } };
  });
}

/** 设置单个网格索引的值；索引超出当前长度时自动延长网格。 */
export function setCurveValue(
  doc: StudioDoc,
  trackId: string | undefined,
  curveId: string,
  index: number,
  value: number,
): StudioDoc {
  const id = cleanCurveId(curveId);
  if (!Number.isInteger(index) || index < 0) throw new Error('curve index must be a whole number >= 0');
  const next = finite(value, 'curve value');
  return updateVocalTrack(doc, trackId, (track) => ({
    ...track,
    curves: applyAssignments(track.curves, id, [{ index, value: next }]),
  }));
}

/** 按 tick 设置最近的网格采样点（自动延长网格）。 */
export function setCurveValueAtTick(
  doc: StudioDoc,
  trackId: string | undefined,
  curveId: string,
  tick: number,
  value: number,
): StudioDoc {
  const id = cleanCurveId(curveId);
  const at = Math.max(0, finite(tick, 'curve tick'));
  let step = defaultCurveStep(TICKS_PER_BEAT);
  const track = trackId === undefined
    ? doc.tracks.find((item) => item.kind === 'vocal')
    : doc.tracks.find((item) => item.id === trackId && item.kind === 'vocal');
  if (track?.kind === 'vocal') step = safeStep(track.curves.stepTick);
  return setCurveValue(doc, trackId, id, Math.round(at / step), value);
}

/** 用同一个值涂满 [fromIndex, toIndex] 闭区间（必要时延长网格）。 */
export function paintCurve(
  doc: StudioDoc,
  trackId: string | undefined,
  curveId: string,
  fromIndex: number,
  toIndex: number,
  value: number,
): StudioDoc {
  const id = cleanCurveId(curveId);
  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex) || fromIndex < 0 || toIndex < 0) {
    throw new Error('curve range indices must be whole numbers >= 0');
  }
  const next = finite(value, 'curve value');
  const lo = Math.min(fromIndex, toIndex);
  const hi = Math.max(fromIndex, toIndex);
  const entries: { index: number; value: number }[] = [];
  for (let index = lo; index <= hi; index += 1) entries.push({ index, value: next });
  return updateVocalTrack(doc, trackId, (track) => ({
    ...track,
    curves: applyAssignments(track.curves, id, entries),
  }));
}

/**
 * 按折线路径绘制曲线：相邻点之间在网格索引上线性插值写入；
 * 单点 = 设置该 tick 最近的采样点。路径之外的点不动，网格自动延长到最远点。
 */
export function paintCurveLine(
  doc: StudioDoc,
  trackId: string | undefined,
  curveId: string,
  points: readonly CurvePoint[],
): StudioDoc {
  const id = cleanCurveId(curveId);
  if (!Array.isArray(points) || points.length === 0) return doc;
  const cleaned = points
    .map((point, index) => ({
      tick: Math.max(0, finite(point.tick, `curve point ${index} tick`)),
      value: finite(point.value, `curve point ${index} value`),
    }))
    .sort((a, b) => a.tick - b.tick);
  const path: CurvePoint[] = [];
  for (const point of cleaned) {
    const last = path[path.length - 1];
    if (last && last.tick === point.tick) path[path.length - 1] = point;
    else path.push(point);
  }
  return updateVocalTrack(doc, trackId, (track) => {
    const grid = normalizeGrid(track.curves);
    const step = grid.stepTick;
    const assignments = new Map<number, number>();
    const put = (index: number, value: number): void => {
      assignments.set(Math.max(0, index), value);
    };
    if (path.length === 1) {
      put(Math.round(path[0].tick / step), path[0].value);
    } else {
      for (let k = 0; k < path.length - 1; k += 1) {
        const a = path[k];
        const b = path[k + 1];
        const ia = Math.round(a.tick / step);
        const ib = Math.round(b.tick / step);
        if (ia === ib) {
          put(ia, b.value);
          continue;
        }
        const from = Math.min(ia, ib);
        const to = Math.max(ia, ib);
        for (let index = from; index <= to; index += 1) {
          const t = (index - ia) / (ib - ia);
          put(index, a.value + (b.value - a.value) * t);
        }
      }
    }
    const entries = [...assignments.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, value]) => ({ index, value }));
    return { ...track, curves: applyAssignments(grid, id, entries) };
  });
}

/**
 * 调整网格长度：延长时其他曲线默认沿用末值（或按 fill 指定的数值/函数填充），
 * 截断时各曲线同步裁到新长度。传 undefined 的 fill 表示沿用各曲线末值。
 */
export function resizeCurveGrid(
  doc: StudioDoc,
  trackId: string | undefined,
  length: number,
  fill?: number | ((curveId: string) => number),
): StudioDoc {
  const nextLength = Math.max(0, Math.floor(finite(length, 'curve grid length')));
  return updateVocalTrack(doc, trackId, (track) => {
    const base = normalizeGrid(track.curves);
    const fillFor = (curve: ParamCurve): number => {
      if (typeof fill === 'number') return finite(fill, 'curve fill');
      if (typeof fill === 'function') return finite(fill(curve.id), 'curve fill');
      return holdFill(curve);
    };
    const curves = base.curves.map((curve) => ({
      id: curve.id,
      values: resizeValues(curve.values, nextLength, fillFor(curve)),
    }));
    return {
      ...track,
      curves: { stepTick: base.stepTick, curves },
    };
  });
}

/**
 * 修改网格步长：按时间比例线性重采样所有曲线（保持覆盖的 tick 范围不变）。
 * 无曲线时只改步长。
 */
export function setCurveStep(doc: StudioDoc, trackId: string | undefined, stepTick: number): StudioDoc {
  const step = finite(stepTick, 'curve stepTick');
  if (step <= 0) throw new Error('curve stepTick must be > 0');
  return updateVocalTrack(doc, trackId, (track) => {
    const grid = normalizeGrid(track.curves);
    if (grid.stepTick === step) return track;
    const currentLength = curveGridLength(grid);
    const nextLength = currentLength === 0 ? 0 : Math.max(1, Math.ceil((currentLength * grid.stepTick) / step));
    const curves = grid.curves.map((curve) => {
      if (nextLength === 0) return { id: curve.id, values: [] };
      const values: number[] = [];
      for (let index = 0; index < nextLength; index += 1) {
        const value = curveValueAt(grid, curve.id, index * step);
        values.push(value ?? 0);
      }
      return { id: curve.id, values };
    });
    return { ...track, curves: { stepTick: step, curves } };
  });
}
