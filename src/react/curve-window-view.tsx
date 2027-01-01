'use client';

/** 曲线窗口的默认 Konva 折线渲染与画笔草稿预览（供 CurveStage 与钢琴窗子窗口叠加共用）。 */
import type { ReactNode } from 'react';
import { Circle, Group, Line } from 'react-konva';
import type { CurveValuePoint, CurveWindowContext } from './types';
import type { ResolvedCurveWindow } from './window-layers';
import { clipPointsToTickIntervals, isTickInIntervals, readCurveWindowSamples } from './window-layers';
import { useEditorTheme } from './theme';

const MAX_LINE_POINTS = 1600;

export function CurveWindowContent({ spec, ctx }: { spec: ResolvedCurveWindow; ctx: CurveWindowContext }): ReactNode {
  const { tokens } = useEditorTheme();
  if (spec.render) return <Group listening={false}>{spec.render(ctx)}</Group>;
  const samples = readCurveWindowSamples(spec, ctx.studio);
  const values = samples.values;
  const step = samples.stepTick > 0 ? samples.stepTick : 1;
  if (!values.length) return null;

  const intervals = ctx.visibleIntervals ?? null;
  if (intervals !== null) {
    if (!intervals.length) return null;
    let rangeFrom = intervals[0]!.from;
    let rangeTo = intervals[intervals.length - 1]!.to;
    rangeFrom = Math.max(rangeFrom, ctx.viewportTicks.from);
    rangeTo = Math.min(rangeTo, ctx.viewportTicks.to);
    if (rangeTo < rangeFrom) return null;
    const fromIdx = Math.max(0, Math.floor(rangeFrom / step) - 1);
    const toIdx = Math.min(values.length - 1, Math.ceil(rangeTo / step) + 1);
    if (toIdx < fromIdx) return null;
    const stride = Math.max(1, Math.ceil((toIdx - fromIdx + 1) / MAX_LINE_POINTS));
    const indices: number[] = [];
    for (let i = fromIdx; i <= toIdx; i += stride) indices.push(i);
    if (indices[indices.length - 1] !== toIdx) indices.push(toIdx);

    const sourceRuns: CurveValuePoint[][] = [];
    let pointsRun: CurveValuePoint[] = [];
    const pushSource = (pts: CurveValuePoint[]): void => {
      if (pts.length) sourceRuns.push(pts);
    };
    for (let pos = 0; pos < indices.length; pos += 1) {
      const idx = indices[pos]!;
      const v = values[idx];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        pushSource(pointsRun);
        pointsRun = [];
        continue;
      }
      const prevIdx = pos > 0 ? indices[pos - 1]! : null;
      if (prevIdx !== null && idx - prevIdx !== stride && pointsRun.length) {
        pushSource(pointsRun);
        pointsRun = [];
      }
      pointsRun.push({ tick: idx * step, value: v });
    }
    pushSource(pointsRun);

    const clipped = sourceRuns.flatMap((pts) => clipPointsToTickIntervals(pts, intervals));
    const showDots = ctx.focused && step * (ctx.xOf(1) - ctx.xOf(0)) >= 14;
    const color = spec.color || tokens.curveEdited;
    return (
      <Group listening={false}>
        {clipped.map((pts, i) => (
          <Line
            key={`c${i}`}
            points={pts.flatMap((p) => [ctx.xOf(p.tick), ctx.yOf(p.value)])}
            stroke={color}
            strokeWidth={ctx.focused ? 1.8 : 1.4}
            lineCap="round"
            lineJoin="round"
            listening={false}
          />
        ))}
        {showDots
          ? indices.filter((idx) => {
              const v = values[idx];
              return typeof v === 'number' && Number.isFinite(v) && isTickInIntervals(intervals, idx * step);
            }).map((idx) => (
              <Circle
                key={idx}
                x={ctx.xOf(idx * step)}
                y={ctx.yOf(values[idx]!)}
                radius={2.3}
                fill={tokens.curveAnchor}
                stroke={color}
                strokeWidth={1}
                listening={false}
              />
            ))
          : null}
      </Group>
    );
  }

  const fromIdx = Math.max(0, Math.floor(ctx.viewportTicks.from / step) - 1);
  const toIdx = Math.min(values.length - 1, Math.ceil(ctx.viewportTicks.to / step) + 1);
  if (toIdx < fromIdx) return null;
  const stride = Math.max(1, Math.ceil((toIdx - fromIdx + 1) / MAX_LINE_POINTS));
  const indices: number[] = [];
  for (let i = fromIdx; i <= toIdx; i += stride) indices.push(i);
  if (indices[indices.length - 1] !== toIdx) indices.push(toIdx);

  const color = spec.color || tokens.curveEdited;
  const px = ctx.xOf(1) - ctx.xOf(0);
  const showDots = ctx.focused && step * px >= 14 && indices.length <= 300;
  const runs: number[][] = [];
  const dots: Array<{ x: number; y: number; key: number }> = [];
  let run: number[] = [];
  const flush = (): void => {
    if (run.length) runs.push(run);
    run = [];
  };
  for (let pos = 0; pos < indices.length; pos += 1) {
    const idx = indices[pos]!;
    const v = values[idx];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      flush();
      continue;
    }
    const prevIdx = pos > 0 ? indices[pos - 1]! : null;
    if (prevIdx !== null && idx - prevIdx !== stride && run.length) flush();
    const x = ctx.xOf(idx * step);
    const y = ctx.yOf(v);
    run.push(x, y);
    if (showDots) dots.push({ x, y, key: idx });
  }
  flush();

  return (
    <Group listening={false}>
      {runs.map((pts, i) =>
        pts.length === 2 ? (
          <Circle key={`r${i}`} x={pts[0]} y={pts[1]} radius={2.2} fill={color} listening={false} />
        ) : (
          <Line
            key={`r${i}`}
            points={pts}
            stroke={color}
            strokeWidth={ctx.focused ? 1.8 : 1.4}
            lineCap="round"
            lineJoin="round"
            listening={false}
          />
        ),
      )}
      {dots.map((d) => (
        <Circle key={d.key} x={d.x} y={d.y} radius={2.3} fill={tokens.curveAnchor} stroke={color} strokeWidth={1} listening={false} />
      ))}
    </Group>
  );
}

export function CurveStrokePreview({
  points,
  color,
  ctx,
}: {
  points: readonly CurveValuePoint[];
  color: string;
  ctx: CurveWindowContext;
}): ReactNode {
  const flat: number[] = [];
  for (const p of points) flat.push(ctx.xOf(p.tick), ctx.yOf(p.value));
  return (
    <Group listening={false}>
      {flat.length === 2 ? (
        <Circle x={flat[0]} y={flat[1]} radius={3} fill={color} listening={false} />
      ) : flat.length >= 4 ? (
        <Line points={flat} stroke={color} strokeWidth={2.2} opacity={0.95} lineCap="round" lineJoin="round" listening={false} />
      ) : null}
    </Group>
  );
}
