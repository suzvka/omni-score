/**
 * 宿主自写的多轨总览/编排组件（不依赖 omni-score 内部 Studio 实例）：
 * - 只吃宿主受控的 doc / activeTrackId / onDocChange，纵向排列人声轨与音频轨泳道；
 * - 人声轨绘制音符块（重叠音符半透明），音频轨绘制片段块并支持横向拖动改 startTick；
 * - 点击泳道/轨道头切换活跃轨，点击「编辑」或双击人声泳道回调宿主切回编辑组件。
 */
import { useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import type { StudioDoc, StudioTrack } from '../src/core/types';
import { secToTick, tickToSec } from '../src/core/timeline';
import { baseColorOf, useEditorTheme } from '../src/react/index';
import { withAlpha } from '../src/react/theme';

interface MultiTrackPanelProps {
  doc: StudioDoc;
  activeTrackId: string;
  onSelectTrack(id: string): void;
  onOpenEditor(trackId: string): void;
  onDocChange(next: StudioDoc): void;
}

const HEADER_W = 190;
const ROW_H = 64;
const RULER_H = 28;

function clipEndTick(clip: { startTick: number; durationSec: number }, doc: StudioDoc): number {
  return clip.startTick + Math.max(1, secToTick(clip.durationSec, doc.tempo, doc.ticksPerBeat));
}

export function MultiTrackPanel({ doc, activeTrackId, onSelectTrack, onOpenEditor, onDocChange }: MultiTrackPanelProps) {
  const theme = useEditorTheme();
  const t = theme.tokens;
  const [pxPerBeat, setPxPerBeat] = useState(56);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const leftColRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ clipId: string; trackId: string; originX: number; startTick: number; currentTick: number; moved: boolean } | null>(null);
  const [dragPreview, setDragPreview] = useState<{ clipId: string; startTick: number } | null>(null);

  const span = useMemo(() => {
    let maxTick = doc.ticksPerBeat * 16;
    for (const track of doc.tracks) {
      if (track.kind === 'vocal') {
        for (const n of track.notes) maxTick = Math.max(maxTick, n.start + n.length);
      } else {
        for (const clip of track.clips) maxTick = Math.max(maxTick, clipEndTick(clip, doc));
      }
    }
    const barTicks = doc.ticksPerBeat * 4;
    return Math.ceil(maxTick / barTicks) * barTicks + barTicks * 2;
  }, [doc]);

  const pxPerTick = pxPerBeat / doc.ticksPerBeat;
  const contentW = Math.ceil((span / doc.ticksPerBeat) * pxPerBeat);
  const barTicks = doc.ticksPerBeat * 4;
  const barCount = Math.ceil(span / barTicks);
  const totalNotes = doc.tracks.reduce((sum, tr) => sum + (tr.kind === 'vocal' ? tr.notes.length : 0), 0);
  const totalClips = doc.tracks.reduce((sum, tr) => sum + (tr.kind === 'audio' ? tr.clips.length : 0), 0);

  const trackColor = (_track: StudioTrack, index: number): string => baseColorOf(theme, index);

  const moveClip = (trackId: string, clipId: string, nextStartTick: number) => {
    const snapped = Math.max(0, Math.round(nextStartTick / (doc.ticksPerBeat / 4)) * (doc.ticksPerBeat / 4));
    onDocChange({
      ...doc,
      tracks: doc.tracks.map((tr) => (tr.id !== trackId || tr.kind !== 'audio'
        ? tr
        : { ...tr, clips: tr.clips.map((c) => (c.id === clipId ? { ...c, startTick: snapped } : c)) })),
    });
  };

  const onClipPointerDown = (e: ReactPointerEvent, trackId: string, clipId: string, startTick: number) => {
    e.stopPropagation();
    onSelectTrack(trackId);
    dragRef.current = { trackId, clipId, originX: e.clientX, startTick, currentTick: startTick, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onClipPointerMove = (e: ReactPointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (!drag.moved && Math.abs(e.clientX - drag.originX) < 3) return;
    drag.moved = true;
    drag.currentTick = Math.max(0, drag.startTick + (e.clientX - drag.originX) / pxPerTick);
    setDragPreview({ clipId: drag.clipId, startTick: drag.currentTick });
  };

  const onClipPointerUp = (_e: ReactPointerEvent, trackId: string, clipId: string) => {
    const drag = dragRef.current;
    if (drag?.moved) moveClip(trackId, clipId, drag.currentTick);
    dragRef.current = null;
    setDragPreview(null);
  };

  const barStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '6px 10px',
    fontSize: 12,
    color: t.textSecondary,
    borderBottom: `1px solid ${t.borderSubtle}`,
    background: t.panel,
  };

  return (
    <div data-multi-track-panel="1" style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', background: t.canvas }}>
      <div style={barStyle}>
        <span data-multi-track-stats="1">
          多轨总览（宿主受控）：{doc.tracks.length} 轨 · {totalNotes} 音符 · {totalClips} 音频片段 · {doc.tempo} BPM
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span>缩放 {pxPerBeat}px/拍</span>
          <button className="os-btn" onClick={() => setPxPerBeat((v) => Math.max(16, v / 2))}>缩小</button>
          <button className="os-btn" onClick={() => setPxPerBeat((v) => Math.min(160, v * 2))}>放大</button>
        </span>
      </div>
      <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
        {/* 左列：固定轨道头，不随横向滚动，纵向滚动与右侧泳道同步 */}
        <div ref={leftColRef} style={{ width: HEADER_W, flexShrink: 0, boxSizing: 'border-box', overflow: 'hidden', display: 'flex', flexDirection: 'column', background: t.panel, borderRight: `1px solid ${t.borderSubtle}`, zIndex: 1 }}>
          <div style={{ height: RULER_H, minHeight: RULER_H, boxSizing: 'border-box', display: 'flex', alignItems: 'center', padding: '0 10px', fontSize: 11, color: t.textSecondary, borderBottom: `1px solid ${t.borderSubtle}` }}>
            轨道 / 小节
          </div>
          {doc.tracks.map((track, index) => {
            const active = track.id === activeTrackId;
            const color = trackColor(track, index);
            return (
              <div
                key={track.id}
                data-track-header={track.id}
                onClick={() => onSelectTrack(track.id)}
                onDoubleClick={() => onOpenEditor(track.id)}
                style={{
                  height: ROW_H,
                  minHeight: ROW_H,
                  boxSizing: 'border-box',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '0 8px',
                  cursor: 'pointer',
                  background: active ? t.raised : t.panel,
                  borderLeft: `3px solid ${active ? color : 'transparent'}`,
                  borderBottom: `1px solid ${t.borderSubtle}`,
                }}
              >
                <span style={{ width: 8, height: 8, borderRadius: 4, background: color, flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12, color: t.textEmphasis, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{track.name}</div>
                  <div style={{ fontSize: 10, color: t.textSecondary }}>{track.kind === 'vocal' ? `人声 · ${track.notes.length} 音` : `音频 · ${track.clips.length} 段`}</div>
                </div>
                <button
                  className="os-btn"
                  data-open-track={track.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenEditor(track.id);
                  }}
                  style={{ height: 22, fontSize: 11, padding: '0 6px' }}
                >
                  编辑
                </button>
              </div>
            );
          })}
        </div>

        {/* 右列：横向/纵向时间轴泳道 */}
        <div
          ref={scrollRef}
          onScroll={(e) => {
            if (leftColRef.current) leftColRef.current.scrollTop = e.currentTarget.scrollTop;
          }}
          style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto' }}
        >
          <div style={{ width: contentW, minWidth: '100%', boxSizing: 'border-box' }}>
            <div style={{ position: 'relative', width: contentW, height: RULER_H, boxSizing: 'border-box', borderBottom: `1px solid ${t.borderSubtle}`, background: t.panel }}>
              {Array.from({ length: barCount }, (_, i) => (
                <div key={i} style={{ position: 'absolute', left: i * barTicks * pxPerTick, top: 0, bottom: 0, borderLeft: `1px solid ${t.borderSubtle}`, paddingLeft: 4, boxSizing: 'border-box', fontSize: 11, lineHeight: `${RULER_H}px`, color: t.textSecondary }}>
                  {i + 1}
                </div>
              ))}
            </div>
            {doc.tracks.map((track, index) => {
              const active = track.id === activeTrackId;
              const color = trackColor(track, index);
              return (
                <div
                  key={track.id}
                  data-track-lane={track.id}
                  data-active={active}
                  onClick={() => onSelectTrack(track.id)}
                  onDoubleClick={() => onOpenEditor(track.id)}
                  style={{
                    position: 'relative',
                    width: contentW,
                    height: ROW_H,
                    boxSizing: 'border-box',
                    borderBottom: `1px solid ${t.borderSubtle}`,
                    background: active ? withAlpha(color, 0.08) : 'transparent',
                    cursor: 'pointer',
                  }}
                >
                  {Array.from({ length: barCount }, (_, i) => (
                    <div key={i} style={{ position: 'absolute', left: i * barTicks * pxPerTick, top: 0, bottom: 0, borderLeft: `1px solid ${withAlpha(color, i % 4 === 0 ? 0.18 : 0.06)}` }} />
                  ))}
                  {track.kind === 'vocal'
                    ? track.notes.map((n) => (
                      <div
                        key={n.id}
                        data-note-chip={n.id}
                        title={`${n.lyric || '休止'} · MIDI ${n.midi}`}
                        style={{
                          position: 'absolute',
                          left: n.start * pxPerTick,
                          width: Math.max(2, n.length * pxPerTick - 1),
                          top: 14 + ((84 - n.midi) % 12) * 2.4,
                          height: 22,
                          boxSizing: 'border-box',
                          borderRadius: 3,
                          background: color,
                          opacity: n.syllable === undefined && !n.lyric.trim() ? 0.25 : 0.82,
                          color: '#111',
                          fontSize: 10,
                          lineHeight: '22px',
                          paddingLeft: 3,
                          overflow: 'hidden',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {n.lyric}
                      </div>
                    ))
                    : track.clips.map((clip) => {
                      const previewStart = dragPreview?.clipId === clip.id ? dragPreview.startTick : clip.startTick;
                      const left = previewStart * pxPerTick;
                      const width = Math.max(8, (clipEndTick(clip, doc) - clip.startTick) * pxPerTick - 2);
                      return (
                        <div
                          key={clip.id}
                          data-clip-chip={clip.id}
                          onPointerDown={(e) => onClipPointerDown(e, track.id, clip.id, clip.startTick)}
                          onPointerMove={onClipPointerMove}
                          onPointerUp={(e) => onClipPointerUp(e, track.id, clip.id)}
                          onPointerCancel={() => { dragRef.current = null; setDragPreview(null); }}
                          style={{
                            position: 'absolute',
                            left,
                            width,
                            top: 10,
                            height: ROW_H - 20,
                            boxSizing: 'border-box',
                            borderRadius: 4,
                            background: withAlpha(color, 0.32),
                            border: `1px solid ${color}`,
                            color: t.textEmphasis,
                            fontSize: 11,
                            padding: '3px 6px',
                            cursor: 'grab',
                            overflow: 'hidden',
                            whiteSpace: 'nowrap',
                            touchAction: 'none',
                          }}
                        >
                          {clip.name}（{tickToSec(clip.startTick, doc.tempo, doc.ticksPerBeat).toFixed(2)}s）
                        </div>
                      );
                    })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
