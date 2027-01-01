'use client';

/** 全局预览区：全曲固定缩略映射；AU 式横向视口框支持框内平移、左右边缘缩放和框外定位。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Studio } from './use-score-editor';
import { secToTick } from '../core/timeline';
import { useEditorTheme, baseColorOf, notePaletteOf, activeTrackColorIndex } from './theme';
import {
  centerOverviewScrollX,
  overviewSpanTick,
  panOverviewScrollX,
  projectOverviewFrame,
  resizeOverviewEdge,
} from './overview-math';

const HEIGHT = 48;
const PAD_V = 5;
const EDGE_HIT_PX = 7;

export interface PianoOverviewProps {
  studio: Studio;
  gutterWidth?: number;
}

type DragState =
  | { kind: 'pan'; startClientX: number; startScrollX: number; pxPerTick: number }
  | { kind: 'left' | 'right'; anchorTick: number };

type HitMode = 'pan' | 'left' | 'right' | 'outside';

export default function PianoOverview({ studio, gutterWidth = 0 }: PianoOverviewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [width, setWidth] = useState(800);
  const theme = useEditorTheme();
  const tokens = theme.tokens;
  const trackIdx = activeTrackColorIndex(theme, studio.activeTrackId, studio.doc.tracks);
  const baseColor = baseColorOf(theme, trackIdx);
  const notePalette = useMemo(() => notePaletteOf(theme, trackIdx), [theme, trackIdx]);
  const { view, notes } = studio;
  const { gridW } = studio.rollViewport;
  const px = view.pxPerTick;
  const spanTick = useMemo(() => overviewSpanTick(notes), [notes]);
  const range = useMemo(() => {
    if (notes.length === 0) return { lo: 60, hi: 76 };
    let lo = 127;
    let hi = 0;
    for (const n of notes) {
      if (n.midi < lo) lo = n.midi;
      if (n.midi > hi) hi = n.midi;
    }
    return { lo: Math.max(0, lo - 3), hi: Math.min(127, hi + 3) };
  }, [notes]);

  const innerW = Math.max(1, width);
  const ratio = innerW / spanTick;
  const contentH = HEIGHT - PAD_V * 2;
  const step = contentH / (range.hi - range.lo + 1);
  const frame = projectOverviewFrame(view.scrollX, px, gridW, spanTick, innerW);
  const playheadTick = secToTick(studio.playhead, studio.doc.tempo, studio.doc.ticksPerBeat);
  const playheadX = playheadTick * ratio;

  const hitMode = (localX: number): HitMode => {
    if (Math.abs(localX - frame.left) <= EDGE_HIT_PX) return 'left';
    if (Math.abs(localX - (frame.left + frame.width)) <= EDGE_HIT_PX) return 'right';
    if (localX > frame.left && localX < frame.left + frame.width) return 'pan';
    return 'outside';
  };

  const cursorFor = (mode: HitMode): string => {
    if (mode === 'left' || mode === 'right') return 'ew-resize';
    if (mode === 'pan') return 'grab';
    return 'default';
  };

  const applyPan = (drag: Extract<DragState, { kind: 'pan' }>, clientX: number): void => {
    const scrollX = panOverviewScrollX(drag.startScrollX, clientX - drag.startClientX, ratio, drag.pxPerTick, gridW, spanTick);
    studio.setView((prev) => ({ ...prev, scrollX }));
  };

  const applyResize = (kind: 'left' | 'right', anchorTick: number, localX: number): void => {
    const patch = resizeOverviewEdge(kind, localX / ratio, anchorTick, gridW, spanTick);
    studio.setView((prev) => ({ ...prev, ...patch }));
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const sync = (): void => setWidth(Math.max(1, host.clientWidth));
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = host.getBoundingClientRect();
        const tick = (e.clientX - rect.left) / ratio;
        const offsetLeft = Math.min(gridW, Math.max(0, tick * px - view.scrollX));
        studio.zoomTime(Math.exp(-e.deltaY * 0.0016), Math.max(0, tick), offsetLeft);
        return;
      }
      studio.scrollBy(e.deltaX !== 0 ? e.deltaX : e.deltaY, 0);
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  });

  const finishDrag = (target: HTMLDivElement, pointerId: number): void => {
    dragRef.current = null;
    if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
  };

  return (
    <div
      data-keep-selection
      data-overview-root
      data-scroll-x={view.scrollX}
      data-scroll-y={view.scrollY}
      data-px-per-tick={px}
      data-grid-w={gridW}
      style={{
        height: HEIGHT,
        display: 'flex',
        flex: '0 0 auto',
        background: tokens.sunken,
        borderTop: `1px solid ${tokens.borderSubtle}`,
        borderBottom: `1px solid ${tokens.borderSubtle}`,
        boxSizing: 'border-box',
        overflow: 'hidden',
        userSelect: 'none',
      }}
    >
      {gutterWidth > 0 && (
        <div
          aria-hidden="true"
          style={{
            width: gutterWidth,
            flex: `0 0 ${gutterWidth}px`,
            background: tokens.panel,
            borderRight: `1px solid ${tokens.borderSubtle}`,
            boxSizing: 'border-box',
          }}
        />
      )}
      <div
        ref={hostRef}
        title="全局预览：框内拖动平移，拖动左右边缘缩放，点击框外定位；Ctrl/⌘+滚轮缩放"
        style={{
          position: 'relative',
          flex: 1,
          minWidth: 0,
          height: '100%',
          overflow: 'hidden',
          touchAction: 'none',
          cursor: dragRef.current?.kind === 'pan' ? 'grabbing' : undefined,
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          const host = e.currentTarget;
          const localX = e.clientX - host.getBoundingClientRect().left;
          const mode = hitMode(localX);
          e.preventDefault();
          studio.stopViewAnim();
          host.setPointerCapture(e.pointerId);

          if (mode === 'left' || mode === 'right') {
            dragRef.current = {
              kind: mode,
              anchorTick: mode === 'left' ? (view.scrollX + gridW) / px : view.scrollX / px,
            };
            host.style.cursor = 'ew-resize';
            return;
          }

          if (mode === 'outside') {
            const scrollX = centerOverviewScrollX(localX / ratio, px, gridW, spanTick);
            studio.setView((prev) => ({ ...prev, scrollX }));
            dragRef.current = { kind: 'pan', startClientX: e.clientX, startScrollX: scrollX, pxPerTick: px };
          } else {
            dragRef.current = { kind: 'pan', startClientX: e.clientX, startScrollX: view.scrollX, pxPerTick: px };
          }
          host.style.cursor = 'grabbing';
        }}
        onPointerMove={(e) => {
          const localX = e.clientX - e.currentTarget.getBoundingClientRect().left;
          const drag = dragRef.current;
          if (!drag) {
            e.currentTarget.style.cursor = cursorFor(hitMode(localX));
            return;
          }
          if (drag.kind === 'pan') applyPan(drag, e.clientX);
          else applyResize(drag.kind, drag.anchorTick, localX);
        }}
        onPointerUp={(e) => {
          const localX = e.clientX - e.currentTarget.getBoundingClientRect().left;
          finishDrag(e.currentTarget, e.pointerId);
          e.currentTarget.style.cursor = cursorFor(hitMode(localX));
        }}
        onPointerCancel={(e) => {
          finishDrag(e.currentTarget, e.pointerId);
          e.currentTarget.style.cursor = 'default';
        }}
      >
        {notes.map((n) => {
          const left = n.start * ratio;
          const w = Math.max(1, n.length * ratio);
          if (left + w < 0 || left > innerW) return null;
          const dropped = studio.dropped.has(n.id);
          return (
            <div
              key={n.id}
              style={{
                position: 'absolute',
                left,
                top: PAD_V + (range.hi - n.midi) * step,
                width: w,
                height: Math.max(1.5, step - 0.5),
                borderRadius: 1,
                background: dropped ? tokens.clipMutedFill : studio.selection.has(n.id) ? (notePalette.selectedFill || tokens.accent) : baseColor,
                opacity: dropped ? 0.5 : 0.9,
              }}
            />
          );
        })}

        <div
          data-overview-frame
          style={{
            position: 'absolute',
            left: frame.left,
            top: PAD_V - 2,
            width: frame.width,
            height: contentH + 4,
            boxSizing: 'border-box',
            border: `1px solid ${tokens.selectionBorder}`,
            background: tokens.selectionFill,
            borderRadius: 2,
            pointerEvents: 'none',
            zIndex: 2,
          }}
        >
          <div style={{ position: 'absolute', left: 3, top: '28%', bottom: '28%', width: 2, background: tokens.accentMuted }} />
          <div style={{ position: 'absolute', right: 3, top: '28%', bottom: '28%', width: 2, background: tokens.accentMuted }} />
        </div>

        <div
          data-overview-playhead
          style={{
            position: 'absolute',
            left: playheadX - 0.5,
            top: 0,
            bottom: 0,
            width: 1,
            background: tokens.playhead,
            pointerEvents: 'none',
            zIndex: 3,
          }}
        >
          <div
            style={{
              position: 'absolute',
              left: -3.5,
              top: 0,
              width: 0,
              height: 0,
              borderLeft: '4px solid transparent',
              borderRight: '4px solid transparent',
              borderTop: `6px solid ${tokens.playhead}`,
            }}
          />
        </div>
      </div>
    </div>
  );
}
