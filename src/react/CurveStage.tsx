'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { Group, Layer, Line, Rect, Stage, Text } from 'react-konva';
import { secToTick, tickToSec } from '../core/timeline';
import type { CurveValuePoint, CurveWindowContext } from './types';
import type { Studio } from './use-score-editor';
import { commitCurveWindowStroke, resolveCurveVisibleIntervals, valueAxisMapper, windowOpacity, type ResolvedCurveWindow } from './window-layers';
import { CurveStrokePreview, CurveWindowContent } from './curve-window-view';
import { crisp, EDITOR_FONTS, useEditorTheme } from './theme';

const LEFT = 64;
const RULER_H = 32;
const SEG_H = 4;
const GRID_TOP = RULER_H + SEG_H;

export interface CurveStageProps {
  studio: Studio;
  /** 当前前台分组中的全部曲线窗口（对等展示，不区分主/子）。 */
  specs: readonly ResolvedCurveWindow[];
  focusedWindowId: string;
  rollRef?: RefObject<HTMLDivElement | null>;
}

type DragSession =
  | { mode: 'pan'; startClientX: number; baseScrollX: number }
  | { mode: 'scrub' }
  | { mode: 'paint'; spec: ResolvedCurveWindow; points: CurveValuePoint[] };

export default function CurveStage({
  studio,
  specs,
  focusedWindowId,
  rollRef,
}: CurveStageProps) {
  const { tokens: t } = useEditorTheme();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 960, h: 480 });
  const [draft, setDraft] = useState<{ spec: ResolvedCurveWindow; points: CurveValuePoint[] } | null>(null);
  const sessionRef = useRef<DragSession | null>(null);

  const { doc, view } = studio;
  const px = view.pxPerTick;
  const gridW = Math.max(0, size.w - LEFT);
  const gridH = Math.max(40, size.h - GRID_TOP - 4);
  const gridBottom = GRID_TOP + gridH;

  const xOf = (tick: number): number => LEFT + tick * px - view.scrollX;
  const tickAtX = (x: number): number => (x - LEFT + view.scrollX) / px;

  const viewRef = useRef(view);
  viewRef.current = view;
  const docRef = useRef(doc);
  docRef.current = doc;
  const studioRef = useRef(studio);
  studioRef.current = studio;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const sync = (): void => {
      const next = { w: Math.max(320, host.clientWidth), h: Math.max(200, host.clientHeight) };
      setSize(next);
      studioRef.current.setRollViewport({ gridW: next.w - LEFT, gridH: Math.max(40, next.h - GRID_TOP - 4) });
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const focusSpec = specs.find((s) => s.id === focusedWindowId) ?? specs[0];
  const axisMin = focusSpec?.min ?? 0;
  const axisMax = focusSpec?.max ?? 1;
  const axisMapper = useMemo(
    () => valueAxisMapper(axisMin, axisMax, GRID_TOP, gridH),
    [axisMin, axisMax, gridH],
  );

  const makeCtx = (spec: ResolvedCurveWindow, focused: boolean): CurveWindowContext => {
    const mapper = valueAxisMapper(spec.min, spec.max, GRID_TOP, gridH);
    return {
      xOf,
      tickAtX,
      yOf: mapper.yOf,
      valueAtY: mapper.valueAtY,
      grid: { left: LEFT, top: GRID_TOP, width: gridW, height: gridH },
      viewportTicks: {
        from: Math.max(0, view.scrollX / px),
        to: Math.max(0, (view.scrollX + size.w - LEFT) / px),
      },
      focused,
      studio,
      visibleIntervals: resolveCurveVisibleIntervals(spec.visibility, studio),
    };
  };

  const paintTarget = focusSpec ?? ({ id: '', min: 0, max: 1, readonly: true } as unknown as ResolvedCurveWindow);
  const paintTargetRef = useRef(paintTarget);
  paintTargetRef.current = paintTarget;


  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const rect = host.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;
      const v = viewRef.current;
      const s = studioRef.current;
      const anchorTick = (localX - LEFT + v.scrollX) / (v.pxPerTick > 0 ? v.pxPerTick : 1);
      if (e.ctrlKey || e.metaKey || localY <= RULER_H || localX <= LEFT) {
        s.zoomTime(Math.exp(-e.deltaY * 0.0016), anchorTick, localX - LEFT);
        return;
      }
      const dx = e.shiftKey && e.deltaX !== 0 ? e.deltaX : e.deltaY !== 0 ? e.deltaY : e.deltaX;
      s.scrollBy(dx, 0);
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  }, []);

  const beatLines = useMemo(() => {
    const ppq = doc.ticksPerBeat > 0 ? doc.ticksPerBeat : 480;
    const fromTick = view.scrollX / px;
    const toTick = (view.scrollX + size.w - LEFT) / px;
    let stepTicks = ppq;
    while (stepTicks * px < 14) stepTicks *= 2;
    const lines: Array<{ tick: number; bar: boolean }> = [];
    for (let tick = Math.floor(fromTick / stepTicks) * stepTicks; tick <= toTick && lines.length < 600; tick += stepTicks) {
      if (tick < 0) continue;
      lines.push({ tick, bar: stepTicks === ppq && Math.round(tick / ppq) % 4 === 0 });
    }
    return lines;
  }, [doc.ticksPerBeat, px, view.scrollX, size.w]);

  const rulerLabels = useMemo(() => {
    const ppq = doc.ticksPerBeat > 0 ? doc.ticksPerBeat : 480;
    let barTicks = ppq * 4;
    while (barTicks * px < 56) barTicks *= 2;
    const toTick = (view.scrollX + size.w - LEFT) / px;
    const fromTick = view.scrollX / px;
    const labels: Array<{ tick: number; text: string }> = [];
    for (let tick = Math.max(0, Math.floor(fromTick / barTicks) * barTicks); tick <= toTick && labels.length < 200; tick += barTicks) {
      labels.push({ tick, text: String(Math.round(tick / (ppq * 4)) + 1) });
    }
    return labels;
  }, [doc.ticksPerBeat, px, view.scrollX, size.w]);

  const seekLocalX = (localX: number): void => {
    const d = docRef.current;
    const v = viewRef.current;
    const tick = Math.max(0, (localX - LEFT + v.scrollX) / (v.pxPerTick > 0 ? v.pxPerTick : 1));
    studio.seek(tickToSec(tick, d.tempo, d.ticksPerBeat));
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.currentTarget.focus();
    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;

    if (e.button === 1 || e.button === 2) {
      e.preventDefault();
      studio.stopViewAnim();
      sessionRef.current = { mode: 'pan', startClientX: e.clientX, baseScrollX: view.scrollX };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 0) return;

    if (localY < RULER_H) {
      sessionRef.current = { mode: 'scrub' };
      e.currentTarget.setPointerCapture(e.pointerId);
      seekLocalX(localX);
      return;
    }
    const target = paintTargetRef.current;
    if (localX >= LEFT && localY >= GRID_TOP && localY <= size.h && !target.readonly) {
      const mapper = valueAxisMapper(target.min, target.max, GRID_TOP, gridH);
      const point: CurveValuePoint = { tick: Math.max(0, Math.round(tickAtX(localX))), value: mapper.valueAtY(localY) };
      sessionRef.current = { mode: 'paint', spec: target, points: [point] };
      e.currentTarget.setPointerCapture(e.pointerId);
      setDraft({ spec: target, points: [point] });
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const session = sessionRef.current;
    if (!session) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    if (session.mode === 'pan') {
      const scrollX = Math.max(0, session.baseScrollX - (e.clientX - session.startClientX));
      studio.setView((prev) => ({ ...prev, scrollX }));
      return;
    }
    if (session.mode === 'scrub') {
      seekLocalX(localX);
      return;
    }
    const mapper = valueAxisMapper(session.spec.min, session.spec.max, GRID_TOP, gridH);
    const point: CurveValuePoint = { tick: Math.max(0, Math.round(tickAtX(localX))), value: mapper.valueAtY(localY) };
    const last = session.points[session.points.length - 1];
    if (last && last.tick === point.tick && last.value === point.value) return;
    session.points.push(point);
    setDraft({ spec: session.spec, points: [...session.points] });
  };

  const finishPointer = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    const session = sessionRef.current;
    sessionRef.current = null;
    if (!session) return;
    if (session.mode === 'paint') {
      setDraft(null);
      if (!cancelled && session.points.length > 0) commitCurveWindowStroke(session.spec, session.points, studio);
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const key = e.key;
    if (key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      void studio.play();
    } else if ((e.ctrlKey || e.metaKey) && key.toLowerCase() === 'z') {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) studio.redo();
      else studio.undo();
    } else if ((e.ctrlKey || e.metaKey) && key.toLowerCase() === 'y') {
      e.preventDefault();
      e.stopPropagation();
      studio.redo();
    } else if (key === 'Delete' || key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      studio.removeSelection();
    } else if (!e.ctrlKey && !e.metaKey && key.toLowerCase() === 'q') {
      e.preventDefault();
      e.stopPropagation();
      studio.cycleSnap();
    }
  };

  const playheadX = xOf(secToTick(studio.playhead, doc.tempo, doc.ticksPerBeat));
  const midValue = (axisMin + axisMax) / 2;
  const maxLabelY = Math.max(GRID_TOP + 12, axisMapper.yOf(axisMax));
  const minLabelY = Math.min(size.h - 6, axisMapper.yOf(axisMin));
  const midLabelY = axisMapper.yOf(midValue);
  const showMidLabel = midLabelY - maxLabelY >= 14 && minLabelY - midLabelY >= 14;

  return (
    <div
      ref={(el) => {
        hostRef.current = el;
        if (rollRef) rollRef.current = el;
      }}
      tabIndex={0}
      style={{
        position: 'relative',
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        background: t.canvas,
        overflow: 'hidden',
        cursor: paintTarget.readonly ? 'default' : 'crosshair',
        touchAction: 'none',
        outline: 'none',
        userSelect: 'none',
      }}
      onClick={(e) => e.currentTarget.focus()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      <Stage width={size.w} height={size.h} listening={false} onContextMenu={(e) => e.evt.preventDefault()}>
        <Layer listening={false}>
          <Rect x={0} y={0} width={size.w} height={size.h} fill={t.canvas} />
          <Group clipX={LEFT} clipY={GRID_TOP} clipWidth={gridW} clipHeight={gridH}>
            {beatLines.map(({ tick, bar }) => (
              <Line
                key={`beat-${tick}`}
                points={[crisp(xOf(tick)), GRID_TOP, crisp(xOf(tick)), gridBottom]}
                stroke={bar ? t.gridBar : t.gridBeat}
                strokeWidth={1}
              />
            ))}
            {[axisMin, midValue, axisMax].map((v, i) => {
              const y = crisp(axisMapper.yOf(v));
              return (
                <Line
                  key={`guide-${i}`}
                  points={[LEFT, y, size.w, y]}
                  stroke={t.curveGuide}
                  strokeWidth={1}
                  dash={[3, 4]}
                  opacity={0.4}
                />
              );
            })}
          </Group>
          <Rect x={0} y={0} width={LEFT} height={size.h} fill={t.panel} />
          <Line points={[crisp(LEFT), 0, crisp(LEFT), size.h]} stroke={t.borderSubtle} strokeWidth={1} />
        </Layer>

        <Layer listening={false}>
          <Group clipX={LEFT} clipY={GRID_TOP} clipWidth={gridW} clipHeight={gridH}>
            {specs.map((s) => (
              <Group key={s.id} opacity={windowOpacity(s.id, focusedWindowId)}>
                <CurveWindowContent spec={s} ctx={makeCtx(s, s.id === focusedWindowId)} />
              </Group>
            ))}
            {draft ? (
              <CurveStrokePreview
                points={draft.points}
                color={draft.spec.color}
                ctx={makeCtx(draft.spec, focusedWindowId === draft.spec.id)}
              />
            ) : null}
          </Group>
        </Layer>

        <Layer listening={false}>
          <Rect x={0} y={0} width={size.w} height={RULER_H} fill={t.panel} />
          <Rect x={0} y={RULER_H} width={LEFT} height={GRID_TOP - RULER_H} fill={t.panel} />
          <Group clipX={LEFT} clipY={0} clipWidth={gridW} clipHeight={RULER_H}>
            {beatLines.map(({ tick, bar }) => (
              <Line
                key={`rt-${tick}`}
                points={[crisp(xOf(tick)), bar ? RULER_H - 12 : RULER_H - 6, crisp(xOf(tick)), RULER_H]}
                stroke={bar ? t.rulerBarTick : t.rulerBeatTick}
                strokeWidth={1}
              />
            ))}
            {rulerLabels.map(({ tick, text }) => (
              <Text
                key={`rl-${tick}`}
                x={xOf(tick) + 4}
                y={RULER_H - 24}
                text={text}
                fontSize={10}
                fill={t.textSecondary}
                fontFamily={EDITOR_FONTS.mono}
              />
            ))}
          </Group>
          <Line points={[0, crisp(RULER_H), size.w, crisp(RULER_H)]} stroke={t.borderSubtle} strokeWidth={1} />
          <Line points={[0, crisp(GRID_TOP), size.w, crisp(GRID_TOP)]} stroke={t.borderSubtle} strokeWidth={1} />
          <Line points={[crisp(LEFT), 0, crisp(LEFT), size.h]} stroke={t.borderSubtle} strokeWidth={1} />
          <Text text={focusSpec?.label ?? '参数'} x={7} y={11} fontSize={10} fill={t.textSecondary} fontFamily={EDITOR_FONTS.sans} />

          <Group clipX={0} clipY={0} clipWidth={LEFT} clipHeight={size.h}>
            <Text text={String(Number(axisMax.toFixed(2)))} x={7} y={maxLabelY - 4} fontSize={10} fill={t.textSecondary} fontFamily={EDITOR_FONTS.mono} />
            {showMidLabel ? (
              <Text text={String(Number(midValue.toFixed(2)))} x={7} y={midLabelY - 4} fontSize={10} fill={t.textSecondary} fontFamily={EDITOR_FONTS.mono} />
            ) : null}
            <Text text={String(Number(axisMin.toFixed(2)))} x={7} y={minLabelY - 4} fontSize={10} fill={t.textSecondary} fontFamily={EDITOR_FONTS.mono} />
          </Group>

          {playheadX >= LEFT && playheadX <= size.w ? (
            <Line points={[crisp(playheadX, 1.5), 0, crisp(playheadX, 1.5), size.h]} stroke={t.playhead} strokeWidth={1.5} />
          ) : null}
        </Layer>
      </Stage>
    </div>
  );
}
