export const OVERVIEW_MIN_PX_PER_TICK = 0.02;
export const OVERVIEW_MAX_PX_PER_TICK = 4;

export interface OverviewViewPatch {
  scrollX: number;
  pxPerTick: number;
}

export interface OverviewFrame {
  left: number;
  width: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

const finiteOr = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback;

export function overviewSpanTick(
  notes: readonly { start: number; length: number }[],
): number {
  let end = 1;
  for (const note of notes) {
    if (!Number.isFinite(note.start) || !Number.isFinite(note.length)) continue;
    const noteEnd = note.start + note.length;
    if (Number.isFinite(noteEnd) && noteEnd > end) end = noteEnd;
  }
  return end;
}

export function clampOverviewScrollX(
  scrollX: number,
  pxPerTick: number,
  gridW: number,
  spanTick: number,
): number {
  const rawMax = spanTick * pxPerTick - gridW;
  const maxScroll = Number.isFinite(rawMax) ? Math.max(0, rawMax) : 0;
  return clamp(finiteOr(scrollX, 0), 0, maxScroll);
}

export function projectOverviewFrame(
  scrollX: number,
  pxPerTick: number,
  gridW: number,
  spanTick: number,
  innerW: number,
): OverviewFrame {
  if (
    !Number.isFinite(pxPerTick) ||
    pxPerTick <= 0 ||
    !Number.isFinite(innerW) ||
    innerW <= 0 ||
    !Number.isFinite(spanTick) ||
    spanTick <= 0
  ) {
    return { left: 0, width: 0 };
  }
  const scale = innerW / spanTick;
  return {
    left: (finiteOr(scrollX, 0) / pxPerTick) * scale,
    width: (gridW / pxPerTick) * scale,
  };
}

export function panOverviewScrollX(
  startScrollX: number,
  deltaClientX: number,
  ratioPxPerTick: number,
  pxPerTick: number,
  gridW: number,
  spanTick: number,
): number {
  if (!Number.isFinite(ratioPxPerTick) || ratioPxPerTick <= 0) {
    return clampOverviewScrollX(startScrollX, pxPerTick, gridW, spanTick);
  }
  const next = finiteOr(startScrollX, 0) + (finiteOr(deltaClientX, 0) * pxPerTick) / ratioPxPerTick;
  return clampOverviewScrollX(next, pxPerTick, gridW, spanTick);
}

export function centerOverviewScrollX(
  tick: number,
  pxPerTick: number,
  gridW: number,
  spanTick: number,
): number {
  return clampOverviewScrollX(
    finiteOr(tick, 0) * pxPerTick - gridW / 2,
    pxPerTick,
    gridW,
    spanTick,
  );
}

export function resizeOverviewEdge(
  edge: 'left' | 'right',
  pointerTick: number,
  oppositeTick: number,
  gridW: number,
  spanTick: number,
): OverviewViewPatch {
  if (!Number.isFinite(gridW) || gridW <= 0) {
    return { scrollX: 0, pxPerTick: OVERVIEW_MIN_PX_PER_TICK };
  }

  const minSpan = gridW / OVERVIEW_MAX_PX_PER_TICK;
  const maxSpan = gridW / OVERVIEW_MIN_PX_PER_TICK;
  const safePointer = finiteOr(pointerTick, 0);
  const safeOpposite = Math.max(0, finiteOr(oppositeTick, 0));
  const safeSpanTick = Math.max(0, finiteOr(spanTick, 0));

  let span: number;
  let rawScrollX: number;

  if (edge === 'left') {
    const rightTick = safeOpposite;
    const desiredStart = Math.max(0, safePointer);
    const maxAllowedSpan = Math.min(maxSpan, rightTick);
    span =
      maxAllowedSpan < minSpan
        ? rightTick
        : clamp(rightTick - desiredStart, minSpan, maxAllowedSpan);
    const nextPx =
      span > 0 && Number.isFinite(span)
        ? clamp(gridW / span, OVERVIEW_MIN_PX_PER_TICK, OVERVIEW_MAX_PX_PER_TICK)
        : OVERVIEW_MAX_PX_PER_TICK;
    rawScrollX = (rightTick - span) * nextPx;
    return {
      scrollX: clampOverviewScrollX(rawScrollX, nextPx, gridW, safeSpanTick),
      pxPerTick: nextPx,
    };
  }

  const leftTick = safeOpposite;
  const desiredEnd = Math.max(safePointer, leftTick);
  span = clamp(desiredEnd - leftTick, minSpan, maxSpan);
  const nextPx = clamp(
    gridW / span,
    OVERVIEW_MIN_PX_PER_TICK,
    OVERVIEW_MAX_PX_PER_TICK,
  );
  rawScrollX = leftTick * nextPx;
  return {
    scrollX: clampOverviewScrollX(rawScrollX, nextPx, gridW, safeSpanTick),
    pxPerTick: nextPx,
  };
}
