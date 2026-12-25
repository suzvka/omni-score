'use client';

/**
 * 全局预览区（钢琴窗 minimap）：内容按固定映射铺满条宽（横向全曲 tick 轴适配，
 * 纵向取音符实际音高范围 ±3 边距适配条高，1 半音 = 1 预览行）——映射比例固定，
 * 不随画布缩放重排；画布缩放只改变视口框：浅色半透明框 = 当前视口，
 * 宽/高 = 可见内容范围（tick/midi）在固定映射下的投影，水平缩小则框扩展、放大则收窄。
 * 交互：点击/拖动 = 视口定位（即时跟手不走动画）；滚轮 = 平移视口（Shift 纵移）；
 * Ctrl/⌘+滚轮 = 时间缩放、Alt+滚轮 = 行高缩放，锚点取指针下内容并 clamp 在画布可视区内。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Studio } from './use-score-editor';

const PAD_X = 8;
const PAD_V = 6;
const HEIGHT = 56;

export default function PianoOverview({ studio }: { studio: Studio }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [width, setWidth] = useState(800);
  const { view, notes } = studio;
  const { gridW, gridH } = studio.rollViewport;
  const px = view.pxPerTick;
  const rowH = view.rowHeight;

  const spanTick = useMemo(
    () => notes.reduce((max, n) => Math.max(max, n.start + n.length), 0),
    [notes],
  );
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

  const contentH = HEIGHT - PAD_V * 2;
  const step = contentH / (range.hi - range.lo + 1);
  const innerW = Math.max(320, width - PAD_X * 2);
  const r = spanTick > 0 ? innerW / spanTick : 1;
  const maxX = Math.max(0, spanTick * px - gridW);
  const maxY = Math.max(0, 128 * rowH - gridH);
  const midiTop = 127 - view.scrollY / rowH;
  const midiBottom = 127 - (view.scrollY + gridH) / rowH;

  const locate = (clientX: number, clientY: number): void => {
    const host = hostRef.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    const tick = (clientX - rect.left - PAD_X) / r;
    const scrollX = Math.min(maxX, Math.max(0, tick * px - gridW / 2));
    const midi = range.hi - (clientY - rect.top - PAD_V) / step;
    const scrollY = Math.min(maxY, Math.max(0, (127 - midi) * rowH - gridH / 2));
    studio.setView((prev) => ({ ...prev, scrollX, scrollY }));
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const sync = (): void => setWidth(Math.max(320, host.clientWidth));
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // React 合成 wheel 是 passive 的，preventDefault 必须走原生非 passive 监听
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const rect = host.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        const tick = (e.clientX - rect.left - PAD_X) / r;
        const offsetLeft = Math.min(gridW, Math.max(0, tick * px - view.scrollX));
        studio.zoomTime(Math.exp(-e.deltaY * 0.0016), Math.max(0, tick), offsetLeft);
        return;
      }
      if (e.altKey) {
        const midiAt = range.hi - (e.clientY - rect.top - PAD_V) / step;
        const offsetTop = Math.min(gridH, Math.max(0, (127 - midiAt) * rowH - view.scrollY));
        studio.zoomRows(Math.exp(-e.deltaY * 0.0016), midiAt, offsetTop);
        return;
      }
      if (e.shiftKey) studio.scrollBy(0, e.deltaY);
      else studio.scrollBy(e.deltaY, 0);
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  });

  return (
    <div
      ref={hostRef}
      data-keep-selection
      title="全局预览区：点击/拖动移动视口，滚轮平移，Ctrl+滚轮缩放时间轴，Alt+滚轮缩放行高"
      style={{
        position: 'relative',
        height: HEIGHT,
        marginTop: 12,
        background: 'var(--os-canvas, #12161c)',
        border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
        borderRadius: 12,
        overflow: 'hidden',
        cursor: 'crosshair',
        touchAction: 'none',
      }}
      onPointerDown={(e) => {
        e.preventDefault();
        studio.stopViewAnim();
        draggingRef.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        locate(e.clientX, e.clientY);
      }}
      onPointerMove={(e) => {
        if (draggingRef.current) locate(e.clientX, e.clientY);
      }}
      onPointerUp={(e) => {
        draggingRef.current = false;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
      onPointerCancel={(e) => {
        draggingRef.current = false;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
    >
      {notes.map((n) => {
        const left = PAD_X + n.start * r;
        const w = Math.max(2, n.length * r);
        if (left + w < PAD_X || left > width) return null;
        const dropped = studio.dropped.has(n.id);
        return (
          <div
            key={n.id}
            style={{
              position: 'absolute',
              left,
              top: PAD_V + (range.hi - n.midi) * step,
              width: w,
              height: Math.max(2, step - 1),
              borderRadius: 1,
              background: dropped ? '#39414c' : studio.selection.has(n.id) ? '#4da3ff' : '#2f7fe0',
              opacity: dropped ? 0.5 : 0.9,
            }}
          />
        );
      })}
      <div
        style={{
          position: 'absolute',
          left: PAD_X + (view.scrollX / px) * r,
          top: PAD_V + (range.hi - midiTop) * step,
          width: (gridW / px) * r,
          height: Math.max(6, (midiTop - midiBottom) * step),
          border: '1px solid rgba(255,255,255,0.45)',
          background: 'rgba(255,255,255,0.12)',
          borderRadius: 3,
          pointerEvents: 'none',
        }}
      />
    </div>
  );
}
