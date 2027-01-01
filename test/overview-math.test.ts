import { describe, expect, it } from 'vitest';
import {
  OVERVIEW_MAX_PX_PER_TICK,
  OVERVIEW_MIN_PX_PER_TICK,
  centerOverviewScrollX,
  clampOverviewScrollX,
  overviewSpanTick,
  panOverviewScrollX,
  projectOverviewFrame,
  resizeOverviewEdge,
} from '../src/react/overview-math';

describe('overviewSpanTick', () => {
  it('returns 1 for empty notes or notes ending before tick 1', () => {
    expect(overviewSpanTick([])).toBe(1);
    expect(overviewSpanTick([{ start: 0, length: 0.5 }, { start: -10, length: 2 }])).toBe(1);
  });

  it('returns max start + length and skips non-finite entries', () => {
    expect(
      overviewSpanTick([
        { start: 0, length: 480 },
        { start: 960, length: 720 },
        { start: 4800, length: 240 },
      ]),
    ).toBe(5040);
    expect(
      overviewSpanTick([
        { start: Number.NaN, length: 99999 },
        { start: 10, length: Number.POSITIVE_INFINITY },
        { start: 200, length: 300 },
      ]),
    ).toBe(500);
  });
});

describe('clampOverviewScrollX', () => {
  it('clamps into [0, max(0, spanTick*pxPerTick-gridW)] and handles NaN', () => {
    // max = 1000 * 2 - 400 = 1600
    expect(clampOverviewScrollX(-50, 2, 400, 1000)).toBe(0);
    expect(clampOverviewScrollX(300, 2, 400, 1000)).toBe(300);
    expect(clampOverviewScrollX(9999, 2, 400, 1000)).toBe(1600);
    // content narrower than gridW -> max(0, ...) = 0
    expect(clampOverviewScrollX(500, 0.1, 400, 1000)).toBe(0);
    expect(clampOverviewScrollX(Number.NaN, 2, 400, 1000)).toBe(0);
  });
});

describe('projectOverviewFrame', () => {
  it('maps unclamped viewport to overview frame', () => {
    const frame = projectOverviewFrame(200, 0.5, 800, 4800, 600);
    expect(frame.left).toBeCloseTo((200 / 0.5) * (600 / 4800), 12);
    expect(frame.width).toBeCloseTo((800 / 0.5) * (600 / 4800), 12);
    // unclamped: negative scrollX / beyond span stays raw
    expect(projectOverviewFrame(-100, 1, 800, 1000, 500).left).toBe(-50);
    expect(projectOverviewFrame(2000, 1, 800, 1000, 500).left).toBe(1000);
  });

  it('guards against non-positive pxPerTick or innerW', () => {
    for (const frame of [
      projectOverviewFrame(100, 0, 800, 4800, 600),
      projectOverviewFrame(100, -1, 800, 4800, 600),
      projectOverviewFrame(100, 1, 800, 4800, 0),
      projectOverviewFrame(100, 1, 800, 4800, -50),
    ]) {
      expect(Number.isFinite(frame.left)).toBe(true);
      expect(Number.isFinite(frame.width)).toBe(true);
      expect(frame).toEqual({ left: 0, width: 0 });
    }
  });
});

describe('panOverviewScrollX', () => {
  const gridW = 800;
  const spanTick = 2000;
  const pxPerTick = 2; // max scroll = 2000*2 - 800 = 3200

  it('converts preview-pixel delta to scrollX and clamps ends', () => {
    expect(panOverviewScrollX(100, 60, 2, pxPerTick, gridW, spanTick)).toBe(160);
    expect(panOverviewScrollX(100, -150, 0.5, pxPerTick, gridW, spanTick)).toBe(0);
    expect(panOverviewScrollX(3000, 1000, 1, pxPerTick, gridW, spanTick)).toBe(3200);
  });

  it('moves the projected viewport frame by exactly 1x client delta across zoom levels', () => {
    for (const nextPx of [0.02, 0.25, 0.5, 1, 4]) {
      const innerW = 1000;
      const startScrollX = 2000;
      const testSpan = 400000;
      const ratio = innerW / testSpan;
      const before = projectOverviewFrame(startScrollX, nextPx, gridW, testSpan, innerW).left;
      const nextScrollX = panOverviewScrollX(startScrollX, 80, ratio, nextPx, gridW, testSpan);
      const after = projectOverviewFrame(nextScrollX, nextPx, gridW, testSpan, innerW).left;
      expect(after - before).toBeCloseTo(80, 10);
    }
  });

  it('falls back to clamp(startScrollX) when ratioPxPerTick <= 0', () => {
    expect(panOverviewScrollX(500, 100, 0, pxPerTick, gridW, spanTick)).toBe(500);
    expect(panOverviewScrollX(-20, 100, -1, pxPerTick, gridW, spanTick)).toBe(0);
    expect(panOverviewScrollX(9000, 100, 0, pxPerTick, gridW, spanTick)).toBe(3200);
  });
});

describe('centerOverviewScrollX', () => {
  const gridW = 1000;
  const pxPerTick = 2;
  const spanTick = 2000; // max scroll = 3000

  it('centers interior tick and clamps boundary ticks', () => {
    // tick 750 -> 1500 - 500 = 1000
    expect(centerOverviewScrollX(750, pxPerTick, gridW, spanTick)).toBe(1000);
    // tick 0 -> clamped to 0
    expect(centerOverviewScrollX(0, pxPerTick, gridW, spanTick)).toBe(0);
    // tick 50 -> 100 - 500 < 0 -> 0
    expect(centerOverviewScrollX(50, pxPerTick, gridW, spanTick)).toBe(0);
    // tick 2000 (end) -> 4000 - 500 = 3500 -> clamped to max 3000
    expect(centerOverviewScrollX(2000, pxPerTick, gridW, spanTick)).toBe(3000);
  });
});

describe('resizeOverviewEdge', () => {
  const gridW = 800;
  const spanTick = 40000;

  it('left edge keeps opposite right visible tick fixed away from boundaries', () => {
    const oppositeTick = 10000; // current left visible ~ 6000, current px = 0.2
    const patch = resizeOverviewEdge('left', 8000, oppositeTick, gridW, spanTick);
    const leftVisibleTick = patch.scrollX / patch.pxPerTick;
    const rightVisibleTick = (patch.scrollX + gridW) / patch.pxPerTick;
    expect(rightVisibleTick).toBeCloseTo(oppositeTick, 6);
    expect(leftVisibleTick).toBeCloseTo(8000, 6);
    expect(Math.abs(rightVisibleTick - oppositeTick)).toBeLessThan(1e-6);
    expect(patch.scrollX).toBeGreaterThanOrEqual(0);
  });

  it('right edge keeps opposite left visible tick fixed away from boundaries', () => {
    const oppositeTick = 5000; // current right visible ~ 9000
    const patch = resizeOverviewEdge('right', 9000, oppositeTick, gridW, spanTick);
    const leftVisibleTick = patch.scrollX / patch.pxPerTick;
    const rightVisibleTick = (patch.scrollX + gridW) / patch.pxPerTick;
    expect(leftVisibleTick).toBeCloseTo(oppositeTick, 6);
    expect(rightVisibleTick).toBeCloseTo(9000, 6);
    expect(Math.abs(leftVisibleTick - oppositeTick)).toBeLessThan(1e-6);
    expect(patch.scrollX).toBeGreaterThanOrEqual(0);
  });

  it('enforces pxPerTick extremes [MIN, MAX]', () => {
    // Left edge dragged very close to rightTick -> min span -> MAX px
    const nearLeft = resizeOverviewEdge('left', 9999.9, 10000, gridW, spanTick);
    expect(nearLeft.pxPerTick).toBe(OVERVIEW_MAX_PX_PER_TICK);

    // Left edge dragged to 0 with far rightTick -> max span -> MIN px
    const farLeft = resizeOverviewEdge('left', 0, 100000, gridW, spanTick);
    expect(farLeft.pxPerTick).toBe(OVERVIEW_MIN_PX_PER_TICK);

    // Right edge dragged near leftTick -> MAX px
    const nearRight = resizeOverviewEdge('right', 5000.01, 5000, gridW, spanTick);
    expect(nearRight.pxPerTick).toBe(OVERVIEW_MAX_PX_PER_TICK);

    // Right edge dragged far away -> MIN px
    const farRight = resizeOverviewEdge('right', 100000, 5000, gridW, spanTick);
    expect(farRight.pxPerTick).toBe(OVERVIEW_MIN_PX_PER_TICK);
  });

  it('does not invert when pointer crosses opposite tick and keeps scrollX >= 0', () => {
    // Left pointer crosses beyond rightTick (and rightTick small enough for extreme span case)
    for (const rightTick of [10000, 10, 0]) {
      const patch = resizeOverviewEdge('left', 20000, rightTick, gridW, spanTick);
      expect(patch.scrollX).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(patch.scrollX)).toBe(true);
      expect(patch.pxPerTick).toBeGreaterThanOrEqual(OVERVIEW_MIN_PX_PER_TICK);
      expect(patch.pxPerTick).toBeLessThanOrEqual(OVERVIEW_MAX_PX_PER_TICK);
      const visibleSpan = gridW / patch.pxPerTick;
      expect(visibleSpan).toBeGreaterThan(0);
    }

    // Right pointer crosses below leftTick
    for (const leftTick of [5000, 10000]) {
      const patch = resizeOverviewEdge('right', 1000, leftTick, gridW, spanTick);
      expect(patch.scrollX).toBeGreaterThanOrEqual(0);
      const leftVisible = patch.scrollX / patch.pxPerTick;
      expect(leftVisible).toBeCloseTo(leftTick, 6);
      expect(gridW / patch.pxPerTick).toBeGreaterThanOrEqual(
        gridW / OVERVIEW_MAX_PX_PER_TICK - 1e-6,
      );
    }
  });

  it('handles invalid gridW safely', () => {
    for (const grid of [0, -100, Number.NaN]) {
      for (const edge of ['left', 'right'] as const) {
        const patch = resizeOverviewEdge(edge, 500, 1000, grid, spanTick);
        expect(Number.isFinite(patch.scrollX)).toBe(true);
        expect(Number.isFinite(patch.pxPerTick)).toBe(true);
        expect(patch.scrollX).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
