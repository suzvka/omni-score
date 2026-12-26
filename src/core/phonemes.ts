/**
 * 三层音素时长模型（原始层 / 编辑层 / 用户层）的纯函数。
 *
 * 原始层（不落盘）：按 unitSeconds（音节成员音符秒和）用 20% 保底规则生成初始时长。
 * 编辑层（automation）：宿主/自动化写入的绝对秒 + token/显式语言签名；签名不符即失效。
 * 用户层（user）：稀疏边界位移比例表（偏移秒 / 所属左侧单元当前 unitSeconds）。
 * 每单元下层基准先归一到当前 unitSeconds，再把用户边界位移叠加到绝对位置上，
 * 按最小音素时长做左到右单调投影：段内时延严格守恒、非负、与 tempo 缩放兼容。
 *
 * 段级守恒是服务端契约（render/state.ts 的 1e-6 秒校验）：任何入口都经这里统一
 * 规范化，不再依赖宿主把差额塞给最后一个音素。
 */
import type {
  LegacyNotePhonemePlan,
  PhonemeAutomationLayer,
  PhonemeUserLayer,
  SyllableSpec,
} from './types';

/** 单音素最短时长（秒）；极小段落时按 T/N 自适应下调。 */
export const MIN_PHONEME_SEC = 0.01;
/** 跨音节共享边界（左侧单元末尾音素 / 下一相邻非休止单元首音素）的用户层键。 */
export const NEXT_BOUNDARY_KEY = 'next';
/** 单元首音素之前的入口边界键（供 DS 扁平时间线承接休止后的边界）。 */
export const HEAD_BOUNDARY_KEY = 'head';

/** 音节内部边界键：左侧音素下标（0..n-2）。 */
export function boundaryKey(index: number): string {
  return String(index);
}

/** token + 显式语言签名（显式语言才参与，避免宿主缺省语言切换误伤时长计划）。 */
export function phonemeUnitSignature(phonemes: readonly string[], language?: string): string {
  return JSON.stringify([language ?? '', ...phonemes]);
}

const SHARE = 0.2;

/** 原始层：20% 规则；末项吸收浮点残差，保证 Σ = unitSeconds。 */
export function defaultUnitDurations(unitSeconds: number, count: number): number[] {
  if (count <= 0) return [];
  const total = Number.isFinite(unitSeconds) ? Math.max(0, unitSeconds) : 0;
  if (count === 1) return [total];
  const head = count > 5 ? total / count : total * SHARE;
  const values = Array<number>(count).fill(head);
  values[count - 1] = total - head * (count - 1);
  return values;
}

function isDurationArray(value: unknown, count: number): value is number[] {
  return Array.isArray(value)
    && value.length === count
    && value.every((item) => typeof item === 'number' && Number.isFinite(item) && item >= 0);
}

/** 编辑层是否对当前 token 序列与签名有效（非负、有限、长度一致、总和 > 0）。 */
export function validAutomationLayer(
  layer: PhonemeAutomationLayer | null | undefined,
  count: number,
  signature: string,
): layer is PhonemeAutomationLayer {
  return Boolean(
    layer
    && layer.signature === signature
    && isDurationArray(layer.durations, count)
    && layer.durations.reduce((sum, value) => sum + value, 0) > 0,
  );
}

/** 用户边界键是否为当前音素数下的合法键。 */
export function isValidBoundaryKey(key: string, phonemeCount: number): boolean {
  if (key === NEXT_BOUNDARY_KEY || key === HEAD_BOUNDARY_KEY) return phonemeCount >= 1;
  if (!/^(0|[1-9]\d*)$/.test(key)) return false;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < phonemeCount - 1;
}

/** 过滤出当前签名/长度下合法的稀疏用户偏移。 */
export function validUserOffsets(
  layer: PhonemeUserLayer | null | undefined,
  count: number,
  signature: string,
): Record<string, number> {
  if (!layer || layer.signature !== signature || !layer.offsets || typeof layer.offsets !== 'object') return {};
  const clean: Record<string, number> = {};
  for (const [key, value] of Object.entries(layer.offsets)) {
    if (!isValidBoundaryKey(key, count)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) < 1e-12) continue;
    clean[key] = value;
  }
  return clean;
}

/** 编辑器/宿主规划输入：每个发音单元（含休止单元）一项。 */
export interface PhonemePlanInputUnit {
  /** 组首载体音符 id；无载体（如合成休止）为 null，相邻边界锁死。 */
  carrierId: string | null;
  phonemes: readonly string[];
  unitSeconds: number;
  rest?: boolean;
  /** 显式音节（含 automation/user 层与显式语言）；无显式音节时为 null/undefined。 */
  plan?: SyllableSpec | null;
  /** 旧版 JSON 的 note.phonemes 计划（仅兼容读取）。 */
  legacyPlan?: LegacyNotePhonemePlan | null;
}

/** 边界元数据（段内相对秒；UI 拖拽预览与提交共用）。 */
export interface PhonemeBoundaryView {
  ownerCarrierId: string | null;
  /** NEXT_BOUNDARY_KEY 或内部音素下标字符串。 */
  key: string;
  /** 段内扁平音素序列中的边界下标（左侧音素全局索引）。 */
  phonemeIndex: number;
  /** 无用户位移时下层基准的边界绝对位置（段内相对秒）。 */
  basePositionSec: number;
  /** 叠加用户层并投影后的当前边界位置（段内相对秒）。 */
  positionSec: number;
  /** 比例参考时长（所属左侧单元当前 unitSeconds）。 */
  refSeconds: number;
  /** 当前应用的用户偏移比例（缺省 0）。 */
  offsetRatio: number;
  /** 当前连通发音块的最小音素时长。 */
  minDurationSec: number;
  /** 单边界拖动时的合法位置范围（含端点）。 */
  minPositionSec: number;
  maxPositionSec: number;
  locked: boolean;
}

export interface SegmentPhonemePlanResult {
  /** 每个输入单元的有效音素时长（与输入同序）。 */
  units: number[][];
  /** 段内扁平有效音素时长（Σ = 段内单元秒和）。 */
  effective: number[];
  /** 不含用户层偏移的下层扁平基准时长（供 DS 词布局先铺基线再叠加用户层）。 */
  baseEffective: number[];
  /** 扁平音素间全部边界（长度 max(0, totalPhonemes - 1)）；休止/无载体相邻边界 locked。 */
  boundaries: PhonemeBoundaryView[];
}

interface PreparedUnit {
  input: PhonemePlanInputUnit;
  carrierId: string | null;
  n: number;
  unitSeconds: number;
  rest: boolean;
  signature: string;
  lower: number[];
  offsets: Record<string, number>;
}

function prepareUnit(input: PhonemePlanInputUnit): PreparedUnit {
  const n = input.phonemes.length;
  const unitSeconds = Number.isFinite(input.unitSeconds) ? Math.max(0, input.unitSeconds) : 0;
  const rest = Boolean(input.rest);
  const signature = phonemeUnitSignature(input.phonemes, input.plan?.language);
  if (rest) {
    return {
      input,
      carrierId: input.carrierId,
      n,
      unitSeconds,
      rest,
      signature,
      lower: defaultUnitDurations(unitSeconds, n),
      offsets: {},
    };
  }
  let lower = defaultUnitDurations(unitSeconds, n);
  if (input.plan) {
    if (validAutomationLayer(input.plan.automation, n, signature)) {
      const raw = input.plan.automation.durations;
      const sum = raw.reduce((total, value) => total + value, 0);
      lower = raw.map((value) => (value / sum) * unitSeconds);
    }
  } else if (input.legacyPlan && isDurationArray(input.legacyPlan.auto, n)) {
    const raw = input.legacyPlan.auto;
    const sum = raw.reduce((total, value) => total + value, 0);
    if (sum > 0) lower = raw.map((value) => (value / sum) * unitSeconds);
  }

  let offsets: Record<string, number> = {};
  if (input.plan) {
    offsets = validUserOffsets(input.plan.user, n, signature);
  } else if (input.legacyPlan && isDurationArray(input.legacyPlan.edited, n) && unitSeconds > 0) {
    // 旧 edited（绝对秒）→ 本地边界位移比例：保持旧边界相对下层基准的位置。
    const edited = input.legacyPlan.edited;
    let cumLower = 0;
    let cumEdited = 0;
    for (let i = 0; i < n - 1; i += 1) {
      cumLower += lower[i];
      cumEdited += edited[i];
      const ratio = (cumEdited - cumLower) / unitSeconds;
      if (Math.abs(ratio) >= 1e-12) offsets[boundaryKey(i)] = ratio;
    }
    const sumLower = lower.reduce((total, value) => total + value, 0);
    const sumEdited = edited.reduce((total, value) => total + value, 0);
    const trailing = (sumEdited - sumLower) / unitSeconds;
    if (n >= 1 && Math.abs(trailing) >= 1e-12) offsets[NEXT_BOUNDARY_KEY] = trailing;
  }

  return { input, carrierId: input.carrierId, n, unitSeconds, rest, signature, lower, offsets };
}

interface BoundarySeed {
  globalIndex: number;
  ownerCarrierId: string | null;
  key: string;
  baseLocalSec: number;
  refSeconds: number;
  ratio: number;
  locked: boolean;
}

/**
 * 段级三层时长求解：归一化各单元下层基准 → 构建连通发音块 → 叠加边界比例 →
 * 单调投影到最小音素时长走廊 → 返回单元时长、扁平 effective 与边界元数据。
 */
export function planPhonemeDurations(units: readonly PhonemePlanInputUnit[]): SegmentPhonemePlanResult {
  const prepared = units.map(prepareUnit);
  const unitDurations: number[][] = prepared.map(() => []);
  const flat: number[] = [];
  const editable = new Map<number, PhonemeBoundaryView>();
  let cursor = 0;
  let flatBase = 0;
  let index = 0;

  while (index < prepared.length) {
    const first = prepared[index]!;
    if (first.rest) {
      const dur = first.lower;
      unitDurations[index] = dur;
      flat.push(...dur);
      flatBase += first.n;
      cursor += dur.reduce((sum, value) => sum + value, 0);
      index += 1;
      continue;
    }

    let end = index;
    while (end < prepared.length && !prepared[end]!.rest) end += 1;
    const run = prepared.slice(index, end);
    const runStart = cursor;
    const runSeconds = run.reduce((sum, unit) => sum + unit.unitSeconds, 0);
    const phonemeCount = run.reduce((sum, unit) => sum + unit.n, 0);
    const boundaryCount = Math.max(0, phonemeCount - 1);
    const minDur = phonemeCount > 0 ? Math.min(MIN_PHONEME_SEC, runSeconds / phonemeCount) : 0;

    const seeds: BoundarySeed[] = [];
    let localBaseline = 0;
    let runPhonemeIndex = 0;
    for (let unitPos = 0; unitPos < run.length; unitPos += 1) {
      const unit = run[unitPos]!;
      const hasNextUnit = unitPos + 1 < run.length;
      for (let k = 0; k < unit.n; k += 1) {
        localBaseline += unit.lower[k]!;
        if (runPhonemeIndex < phonemeCount - 1) {
          const internal = k < unit.n - 1;
          const key = internal ? boundaryKey(k) : NEXT_BOUNDARY_KEY;
          const locked = !internal && !hasNextUnit ? true : !unit.carrierId;
          const ratio = !locked && unit.unitSeconds > 0 ? unit.offsets[key] ?? 0 : 0;
          seeds.push({
            globalIndex: flatBase + runPhonemeIndex,
            ownerCarrierId: locked ? null : unit.carrierId,
            key: internal || hasNextUnit ? key : '',
            baseLocalSec: localBaseline,
            refSeconds: unit.unitSeconds,
            ratio,
            locked,
          });
        }
        runPhonemeIndex += 1;
      }
    }

    const projected: number[] = [];
    let prev = runStart;
    for (let b = 0; b < boundaryCount; b += 1) {
      const seed = seeds[b]!;
      const desired = runStart + seed.baseLocalSec + seed.ratio * seed.refSeconds;
      const lowerBound = prev + minDur;
      const upperBound = runStart + runSeconds - (phonemeCount - 1 - b) * minDur;
      const safeUpper = Math.max(lowerBound, upperBound);
      const pos = Math.min(Math.max(desired, lowerBound), safeUpper);
      projected.push(pos);
      prev = pos;
    }

    let startPos = runStart;
    let seedCursor = 0;
    let phIndex = 0;
    for (let unitPos = 0; unitPos < run.length; unitPos += 1) {
      const unit = run[unitPos]!;
      const durations: number[] = [];
      for (let k = 0; k < unit.n; k += 1) {
        let endPos: number;
        if (phIndex < phonemeCount - 1) {
          endPos = projected[seedCursor]!;
          seedCursor += 1;
        } else {
          endPos = runStart + runSeconds;
        }
        durations.push(endPos - startPos);
        startPos = endPos;
        phIndex += 1;
      }
      unitDurations[index + unitPos] = durations;
      flat.push(...durations);
    }

    for (let b = 0; b < boundaryCount; b += 1) {
      const seed = seeds[b]!;
      const pos = projected[b]!;
      const prevPos = b > 0 ? projected[b - 1]! : runStart;
      const nextPos = b + 1 < boundaryCount ? projected[b + 1]! : runStart + runSeconds;
      const rawMin = prevPos + minDur;
      const rawMax = Math.max(rawMin, nextPos - minDur);
      // 下一边界若正被左邻顶起（desired < projected），拖动当前边界会连带释放它；
      // 为保证范围内任意位置只转移相邻两音素时长、其余边界纹丝不动，钉在当前点。
      const nextSeed = b + 1 < boundaryCount ? seeds[b + 1]! : undefined;
      const nextDesired = nextSeed ? runStart + nextSeed.baseLocalSec + nextSeed.ratio * nextSeed.refSeconds : nextPos;
      const minPositionSec = nextDesired < nextPos - 1e-9 ? pos : rawMin;
      const maxPositionSec = nextDesired < nextPos - 1e-9 ? pos : Math.max(minPositionSec, rawMax);
      editable.set(seed.globalIndex, {
        ownerCarrierId: seed.ownerCarrierId,
        key: seed.key,
        phonemeIndex: seed.globalIndex,
        basePositionSec: runStart + seed.baseLocalSec,
        positionSec: projected[b]!,
        refSeconds: seed.refSeconds,
        offsetRatio: seed.ratio,
        minDurationSec: minDur,
        minPositionSec,
        maxPositionSec,
        locked: seed.locked,
      });
    }

    flatBase += phonemeCount;
    cursor = runStart + runSeconds;
    index = end;
  }

  /** 缺失的边界（休止相邻、无载体等）锁死在当前有效边界位置。 */
  const boundaries: PhonemeBoundaryView[] = [];
  let acc = 0;
  for (let b = 0; b < Math.max(0, flat.length - 1); b += 1) {
    acc += flat[b]!;
    const known = editable.get(b);
    if (known) {
      boundaries.push(known);
      continue;
    }
    boundaries.push({
      ownerCarrierId: null,
      key: '',
      phonemeIndex: b,
      basePositionSec: acc,
      positionSec: acc,
      refSeconds: 0,
      offsetRatio: 0,
      minDurationSec: 0,
      minPositionSec: acc,
      maxPositionSec: acc,
      locked: true,
    });
  }

  return { units: unitDurations, effective: flat, baseEffective: prepared.flatMap((unit) => unit.lower), boundaries };
}
