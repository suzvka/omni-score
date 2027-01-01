/**
 * 自动吸附步长：随时间轴缩放匹配当前网格可辨识的最小音符时值。
 * 返回值沿用 view.snap 语义（每拍的分母 division，unit = ticksPerBeat / division；0 = 关闭）。
 */

/** 最小网格间距（px）：小于此间距的音符时值不再作为吸附步长，也不绘制细分网格线。 */
export const AUTO_SNAP_MIN_PX = 12;

/** 候选分母（每拍）：0.25 = 全音符（4 拍），0.5 = 二分，1 = 四分，2 = 八分 … 64 = 二百五十六分。 */
const AUTO_SNAP_DIVISIONS: readonly number[] = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];

const NOTE_LABELS: Record<string, string> = {
  '0.25': '全音符',
  '0.5': '二分音符',
  '1': '四分音符',
  '2': '八分音符',
  '4': '十六分音符',
  '8': '三十二分音符',
  '16': '六十四分音符',
  '32': '一百二十八分音符',
  '64': '二百五十六分音符',
};

/** 当前缩放（pxPerTick）下可辨识的最小音符对应的分母；极端缩放下兜底全音符。 */
export function autoSnapDivision(pxPerTick: number, ticksPerBeat: number): number {
  const px = Number.isFinite(pxPerTick) && pxPerTick > 0 ? pxPerTick : 0.25;
  const ppq = Number.isFinite(ticksPerBeat) && ticksPerBeat > 0 ? ticksPerBeat : 480;
  let chosen = AUTO_SNAP_DIVISIONS[0]!;
  for (const division of AUTO_SNAP_DIVISIONS) {
    if ((ppq / division) * px >= AUTO_SNAP_MIN_PX) chosen = division;
  }
  return chosen;
}

/** 分母对应的中文音符时值名（工具提示用）。 */
export function autoSnapLabel(division: number): string {
  return NOTE_LABELS[String(division)] ?? `1/${division} 拍`;
}
