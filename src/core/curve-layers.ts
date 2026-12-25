/**
 * 宿主自定义稀疏曲线（`VocalTrack.curveLayers`）的纯函数原语。
 *
 * 编辑器不理解曲线含义：id、值域、空洞回退策略全部由宿主决定。这里只保证：
 * - 每条曲线拥有独立 `stepTick` 网格，索引 i 对应 tick = i × stepTick；
 * - `values[i]` 为有限数或 `null`（空洞）；
 * - 所有写操作返回新对象，不修改入参，便于接入快照式撤销栈。
 */
import type { CurvePoint } from './curves';
import type { SparseCurve } from './types';

/** 网格索引上限：防止越界指针坐标触发超大数组分配。 */
const MAX_INDEX = 2_000_000;

function requireStep(stepTick: number): number {
  if (typeof stepTick !== 'number' || !Number.isFinite(stepTick) || stepTick <= 0) {
    throw new Error('Sparse curve stepTick must be a positive finite number');
  }
  return stepTick;
}

function requireValue(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number or null`);
  }
  return value;
}

/** 空稀疏曲线（无采样点）。 */
export function emptySparseCurve(stepTick: number): SparseCurve {
  return { stepTick: requireStep(stepTick), values: [] };
}

/**
 * 按 tick 采样稀疏曲线。
 *
 * 默认（空洞感知）：相邻两个采样点任一为 null 则返回 null，不跨空洞插值；tick 超出网格右端返回 null。
 * `bridgeNulls: true`：忽略空洞，取左右最近非空点线性插值，两端夹取（适合把稀疏点当连续曲线读）。
 * 曲线缺失、数据非法或 tick 为负/非有限时返回 null。
 */
export function sampleCurveLayer(
  curve: SparseCurve | undefined,
  tick: number,
  options?: { bridgeNulls?: boolean },
): number | null {
  if (!curve || !Array.isArray(curve.values) || !curve.values.length) return null;
  if (!Number.isFinite(curve.stepTick) || curve.stepTick <= 0) return null;
  if (!Number.isFinite(tick) || tick < 0) return null;
  const values = curve.values;
  const length = values.length;
  const read = (index: number): number | null => {
    const value = values[index];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  const position = tick / curve.stepTick;

  if (!options?.bridgeNulls) {
    const leftIndex = Math.floor(position);
    if (leftIndex >= length) return null;
    const left = read(leftIndex);
    if (left === null) return null;
    const fraction = position - leftIndex;
    if (fraction === 0) return left;
    const rightIndex = leftIndex + 1;
    if (rightIndex >= length) return null;
    const right = read(rightIndex);
    if (right === null) return null;
    return left + (right - left) * fraction;
  }

  const floorIndex = Math.floor(position);
  let leftIndex = Math.min(floorIndex, length - 1);
  let leftValue: number | null = null;
  for (; leftIndex >= 0; leftIndex -= 1) {
    leftValue = read(leftIndex);
    if (leftValue !== null) break;
  }
  let rightIndex = Math.min(floorIndex + 1, length - 1);
  let rightValue: number | null = null;
  for (; rightIndex < length; rightIndex += 1) {
    rightValue = read(rightIndex);
    if (rightValue !== null) break;
  }
  if (leftValue === null && rightValue === null) return null;
  if (leftValue === null) return rightValue;
  if (rightValue === null) return leftValue;
  // 精确命中非空采样点时不插值，直接返回该点。
  const exact = read(floorIndex);
  if (exact !== null && position === floorIndex) return exact;
  const span = rightIndex - leftIndex;
  if (span <= 0) return leftValue;
  const ratio = Math.min(1, Math.max(0, (position - leftIndex) / span));
  return leftValue + (rightValue - leftValue) * ratio;
}

/**
 * 批量写入网格索引值（`null` = 写入/擦除为空洞），返回新曲线；无实际变化时返回原对象。
 * 索引越界时自动延长，新补位置为 `null`。
 */
export function patchCurveLayer(
  curve: SparseCurve,
  entries: Iterable<readonly [index: number, value: number | null]>,
): SparseCurve {
  const stepTick = requireStep(curve.stepTick);
  if (!Array.isArray(curve.values)) throw new Error('Sparse curve values must be an array');
  let changed = false;
  let nextValues: (number | null)[] | null = null;
  let maxIndex = curve.values.length - 1;

  const ensureMutable = (): (number | null)[] => {
    if (!nextValues) nextValues = curve.values.slice();
    return nextValues;
  };

  for (const entry of entries) {
    const [index, rawValue] = entry;
    if (!Number.isSafeInteger(index) || index < 0 || index > MAX_INDEX) {
      throw new Error(`Sparse curve index must be an integer in [0, ${MAX_INDEX}]`);
    }
    const value = requireValue(rawValue, `Sparse curve value at ${index}`);
    const current = index < curve.values.length ? curve.values[index] : null;
    const normalized = typeof current === 'number' && Number.isFinite(current) ? current : null;
    if (normalized === value) continue;
    changed = true;
    if (index > maxIndex) maxIndex = index;
    const values = ensureMutable();
    while (values.length <= index) values.push(null);
    values[index] = value;
  }

  if (!changed) return curve;
  const values = ensureMutable();
  // entries 可能乱序：长度按本批与旧长度的最大值补齐到 maxIndex+1。
  while (values.length <= maxIndex) values.push(null);
  return { stepTick, values };
}

/**
 * 把折线笔画光栅化到网格索引（线性插值）。
 *
 * 单点 = 写该 tick 最近网格点；多点 = 相邻点间按索引线性插值；相同 tick 后者覆盖前者。
 * 铅笔（多点）与直线（两点）共用此函数；宿主擦除时把返回值映射为 `null` 再交给 `patchCurveLayer`。
 * 入参非法（非有限 tick/value、stepTick <= 0）时抛错。
 */
export function strokeCurvePoints(
  points: readonly CurvePoint[],
  stepTick: number,
): Array<[number, number]> {
  const step = requireStep(stepTick);
  if (!Array.isArray(points) || !points.length) return [];
  const cleaned = points.map((point, index) => {
    if (!point || typeof point.tick !== 'number' || !Number.isFinite(point.tick)) {
      throw new Error(`Curve point ${index} tick must be a finite number`);
    }
    if (typeof point.value !== 'number' || !Number.isFinite(point.value)) {
      throw new Error(`Curve point ${index} value must be a finite number`);
    }
    return { tick: Math.max(0, point.tick), value: point.value };
  }).sort((a, b) => a.tick - b.tick);

  const path: CurvePoint[] = [];
  for (const point of cleaned) {
    const last = path[path.length - 1];
    if (last && last.tick === point.tick) path[path.length - 1] = point;
    else path.push(point);
  }

  const assignments = new Map<number, number>();
  const put = (index: number, value: number): void => {
    if (!Number.isSafeInteger(index) || index < 0 || index > MAX_INDEX) {
      throw new Error(`Sparse curve index must be an integer in [0, ${MAX_INDEX}]`);
    }
    assignments.set(index, value);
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
      if (to - from > MAX_INDEX) throw new Error('Sparse curve stroke spans too many samples');
      for (let index = from; index <= to; index += 1) {
        const t = (index - ia) / (ib - ia);
        put(index, a.value + (b.value - a.value) * t);
      }
    }
  }

  return [...assignments.entries()].sort((a, b) => a[0] - b[0]);
}
