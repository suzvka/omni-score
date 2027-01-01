import { describe, expect, it } from 'vitest';
import { autoSnapDivision, autoSnapLabel, AUTO_SNAP_MIN_PX } from '../src/react/snap-grid';
import { snapTick } from '../src/core/timeline';

describe('自动吸附步长（随缩放匹配最小音符时值）', () => {
  it('缩得越小，吸附分母越小（音符时值越大）；放得越大，分母越大（音符时值越小）', () => {
    const far = autoSnapDivision(0.05, 480);
    const mid = autoSnapDivision(0.25, 480);
    const near = autoSnapDivision(1, 480);
    expect(far).toBeLessThan(mid);
    expect(mid).toBeLessThan(near);
  });

  it('选出的音符时值在屏幕上不小于最小网格间距，且下一档更小时值过密', () => {
    for (const px of [0.02, 0.04, 0.08, 0.12, 0.25, 0.4, 0.8, 1.6, 4]) {
      const division = autoSnapDivision(px, 480);
      const stepPx = (480 / division) * px;
      expect(stepPx).toBeGreaterThanOrEqual(AUTO_SNAP_MIN_PX - 1e-6);
      if (division < 64) {
        const finerStepPx = (480 / (division * 2)) * px;
        expect(finerStepPx).toBeLessThan(AUTO_SNAP_MIN_PX);
      }
    }
  });

  it('分母与 snapTick 协同：division 为 0.25/0.5 时对应全音符/二分音符拍数', () => {
    expect(snapTick(600, 480, 0.5)).toBe(960);
    expect(snapTick(400, 480, 0.5)).toBe(0);
    expect(snapTick(1400, 480, 0.25)).toBe(1920);
    expect(snapTick(123, 480, 0)).toBe(123);
  });

  it('提供中文时值名用于提示', () => {
    expect(autoSnapLabel(1)).toBe('四分音符');
    expect(autoSnapLabel(8)).toBe('三十二分音符');
  });
});
