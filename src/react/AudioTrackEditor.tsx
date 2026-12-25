'use client';

/**
 * 音频轨编辑视图（最小 UI）：按轨分行显示波形片段。
 *
 * - 所有音频轨同时可见；点击行/标签切换活动轨，只有活动轨上的片段可编辑；
 * - 操作：导入音频、拖动片段移动、拖左右边缘裁剪、双击拆分（片段内部），
 *   工具栏提供所选片段的增益、在播放头拆分、删除；
 * - 横向时间轴与 PianoRoll 共用 view.pxPerTick / view.scrollX；
 *   波形来自宿主资产注册表（assetId → 峰值包络）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import type { AudioClip, AudioTrack } from '../core/types';
import { secToTick } from '../core/timeline';
import { getAudioAsset, type AudioAsset } from './audio-assets';
import type { Studio } from './use-score-editor';

const ROW_LABEL_W = 70;
const ROW_H = 78;

const btn: CSSProperties = {
  padding: '4px 9px',
  fontSize: 12,
  cursor: 'pointer',
  borderRadius: 8,
  border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
  background: 'var(--os-bg-chip, rgba(21, 28, 41, 0.9))',
  color: 'var(--os-text-primary, #f1f5f9)',
};

const smallInput: CSSProperties = {
  width: 56,
  padding: '2px 5px',
  fontSize: 11,
  background: 'var(--os-bg-input, #0a0e17)',
  color: 'var(--os-text-primary, #f1f5f9)',
  border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
  borderRadius: 5,
  outline: 'none',
};

interface ClipDrag {
  kind: 'move' | 'start' | 'end';
  trackId: string;
  clipId: string;
  originX: number;
  startTick: number;
  endTick: number;
  previewStart: number;
  previewEnd: number;
  moved: boolean;
  px: number;
  snap: (tick: number) => number;
}

/** 用资产峰值包络绘制片段的裁剪窗口波形（96 根对称柱，随片段宽度拉伸）。 */
function Waveform({ asset, offsetSec, durationSec }: { asset: AudioAsset; offsetSec: number; durationSec: number }) {
  const bars = 96;
  const heights = useMemo(() => {
    const out: number[] = [];
    const peaks = asset.peaks;
    const assetDur = asset.durationSec;
    if (!peaks.length || assetDur <= 0 || durationSec <= 0) return out;
    for (let i = 0; i < bars; i += 1) {
      const t0 = offsetSec + (i / bars) * durationSec;
      const t1 = offsetSec + ((i + 1) / bars) * durationSec;
      const i0 = Math.max(0, Math.min(peaks.length - 1, Math.floor((t0 / assetDur) * peaks.length)));
      const i1 = Math.max(i0, Math.min(peaks.length - 1, Math.floor((t1 / assetDur) * peaks.length) - 1));
      let peak = 0;
      for (let k = i0; k <= i1; k += 1) {
        if (peaks[k] > peak) peak = peaks[k];
      }
      out.push(peak);
    }
    return out;
  }, [asset, offsetSec, durationSec]);
  return (
    <svg width="100%" height="100%" viewBox={`0 0 ${bars} 40`} preserveAspectRatio="none" style={{ display: 'block' }}>
      {heights.map((peak, i) => {
        const h = Math.max(0.6, peak * 17);
        return <rect key={i} x={i + 0.15} y={20 - h} width={0.7} height={h * 2} fill="rgba(186, 230, 253, 0.72)" />;
      })}
    </svg>
  );
}

export default function AudioTrackEditor({ studio }: { studio: Studio }) {
  const { doc, view, activeTrackId } = studio;
  const px = view.pxPerTick;
  const ppq = doc.ticksPerBeat > 0 ? doc.ticksPerBeat : 480;
  const audioTracks = useMemo(
    () => doc.tracks.filter((track): track is AudioTrack => track.kind === 'audio'),
    [doc.tracks],
  );
  const [selected, setSelected] = useState<{ trackId: string; clipId: string } | null>(null);
  const [drag, setDrag] = useState<ClipDrag | null>(null);
  const [busy, setBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const dragRef = useRef<ClipDrag | null>(null);
  dragRef.current = drag;

  const selectedTrack = selected ? audioTracks.find((track) => track.id === selected.trackId) : undefined;
  const selectedClip = selected && selectedTrack?.id === activeTrackId
    ? selectedTrack.clips.find((clip) => clip.id === selected.clipId)
    : undefined;

  // 切换活动轨或片段被删后清掉本地选择
  useEffect(() => {
    setSelected(null);
  }, [activeTrackId]);
  useEffect(() => {
    if (!selected) return;
    const track = audioTracks.find((item) => item.id === selected.trackId);
    if (!track || !track.clips.some((clip) => clip.id === selected.clipId)) setSelected(null);
  }, [audioTracks, selected]);

  // 滚轮横向滚动 / Ctrl+滚轮时间缩放（与钢琴窗共用 view 动画）
  useEffect(() => {
    const host = scrollRef.current;
    if (!host) return undefined;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = host.getBoundingClientRect();
        const x = e.clientX - rect.left - ROW_LABEL_W;
        const tick = Math.max(0, (x + view.scrollX) / px);
        studio.zoomTime(Math.exp(-e.deltaY * 0.0016), tick, Math.min(900, Math.max(0, x)));
        return;
      }
      studio.scrollBy(e.deltaX || e.deltaY, 0);
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  });

  const beginDrag = (e: ReactPointerEvent<HTMLDivElement>, track: AudioTrack, clip: AudioClip, kind: ClipDrag['kind']): void => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setSelected({ trackId: track.id, clipId: clip.id });
    const startTick = clip.startTick;
    const endTick = clip.startTick + secToTick(clip.durationSec, doc.tempo, doc.ticksPerBeat);
    const live: ClipDrag = {
      kind,
      trackId: track.id,
      clipId: clip.id,
      originX: e.clientX,
      startTick,
      endTick,
      previewStart: startTick,
      previewEnd: endTick,
      moved: false,
      px,
      snap: studio.snapFor,
    };
    dragRef.current = live;
    setDrag(live);
  };

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return undefined;
    const onMove = (e: PointerEvent): void => {
      const live = dragRef.current;
      if (!live) return;
      const deltaPx = e.clientX - live.originX;
      if (!live.moved && Math.abs(deltaPx) < 2) return;
      const deltaTick = deltaPx / live.px;
      let previewStart = live.previewStart;
      let previewEnd = live.previewEnd;
      if (live.kind === 'move') {
        const length = live.endTick - live.startTick;
        previewStart = Math.max(0, live.snap(Math.round(live.startTick + deltaTick)));
        previewEnd = previewStart + length;
      } else if (live.kind === 'start') {
        const candidate = live.snap(Math.round(live.startTick + deltaTick));
        previewStart = Math.max(0, Math.min(live.endTick - 1, candidate));
        previewEnd = live.endTick;
      } else {
        const candidate = live.snap(Math.round(live.endTick + deltaTick));
        previewEnd = Math.max(live.startTick + 1, candidate);
        previewStart = live.startTick;
      }
      const next: ClipDrag = { ...live, moved: true, previewStart, previewEnd };
      dragRef.current = next;
      setDrag(next);
    };
    const onUp = (): void => {
      const live = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!live || !live.moved) return;
      if (live.kind === 'move') {
        if (live.previewStart !== live.startTick) studio.moveAudioClip(live.trackId, live.clipId, live.previewStart);
      } else if (live.kind === 'start') {
        if (live.previewStart !== live.startTick) studio.trimAudioClip(live.trackId, live.clipId, 'start', live.previewStart);
      } else if (live.previewEnd !== live.endTick) {
        studio.trimAudioClip(live.trackId, live.clipId, 'end', live.previewEnd);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging]);

  const clipGeom = (clip: AudioClip): { startTick: number; endTick: number } => {
    if (drag && drag.clipId === clip.id) return { startTick: drag.previewStart, endTick: drag.previewEnd };
    return {
      startTick: clip.startTick,
      endTick: clip.startTick + secToTick(clip.durationSec, doc.tempo, doc.ticksPerBeat),
    };
  };

  const onPickFile = async (file: File | undefined | null): Promise<void> => {
    if (!file) return;
    setBusy(true);
    try {
      await studio.importAudioFile(file);
    } finally {
      setBusy(false);
    }
  };

  let beatTicks = ppq;
  while (beatTicks * px < 12) beatTicks *= 2;
  const beatPx = beatTicks * px;
  const playheadX = secToTick(studio.playhead, doc.tempo, doc.ticksPerBeat) * px - view.scrollX;

  return (
    <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--os-canvas, #12161c)' }}>
      {/* 工具条：导入 / 所选片段操作 / 提示 */}
      <div
        data-keep-selection
        style={{
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          padding: '7px 10px',
          borderBottom: '1px solid var(--os-border-subtle, rgba(148, 163, 184, 0.16))',
        }}
      >
        <button type="button" style={btn} disabled={busy} onClick={() => fileRef.current?.click()}>
          {busy ? '解码中…' : '＋ 导入音频'}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="audio/*"
          style={{ display: 'none' }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            void onPickFile(file);
          }}
        />
        {selectedClip && selectedTrack && (
          <>
            <span style={{ fontSize: 11, color: 'var(--os-text-secondary, #94a3b8)', maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {selectedClip.name ?? selectedClip.assetId}
            </span>
            <label style={{ fontSize: 11, color: 'var(--os-text-secondary, #94a3b8)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              增益
              <input
                key={`${selectedClip.id}:${selectedClip.gain ?? 1}`}
                type="number"
                min={0}
                max={4}
                step={0.05}
                defaultValue={selectedClip.gain ?? 1}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                }}
                onBlur={(e) => {
                  const value = Number(e.target.value);
                  if (Number.isFinite(value) && value >= 0) studio.patchAudioClip(selectedTrack.id, selectedClip.id, { gain: value });
                  else e.target.value = String(selectedClip.gain ?? 1);
                }}
                style={smallInput}
              />
            </label>
            <button
              type="button"
              style={btn}
              title="在播放头位置拆分所选片段（拆分点须严格在片段内部）"
              onClick={() => {
                const at = Math.max(0, studio.snapFor(Math.round(secToTick(studio.playhead, doc.tempo, doc.ticksPerBeat))));
                studio.splitAudioClip(selectedTrack.id, selectedClip.id, at);
              }}
            >
              在播放头拆分
            </button>
            <button
              type="button"
              style={btn}
              onClick={() => {
                studio.removeAudioClip(selectedTrack.id, selectedClip.id);
                setSelected(null);
              }}
            >
              删除片段
            </button>
          </>
        )}
        <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--os-text-muted, #64748b)' }}>
          拖动片段移动 · 拖左右边缘裁剪 · 双击拆分
        </span>
      </div>

      {/* 轨道行：所有音频轨同时显示，活动轨可编辑 */}
      <div ref={scrollRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', position: 'relative' }}>
        {audioTracks.length === 0 && (
          <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: 12, color: 'var(--os-text-muted, #64748b)', pointerEvents: 'none', padding: 16, textAlign: 'center' }}>
            还没有音频轨：点击「＋ 导入音频」会自动创建一条，或在轨道栏点「＋ 音频轨」
          </div>
        )}
        {audioTracks.map((track) => {
          const active = track.id === activeTrackId;
          return (
            <div
              key={track.id}
              style={{
                display: 'flex',
                height: ROW_H,
                borderBottom: '1px solid var(--os-border-subtle, rgba(148, 163, 184, 0.12))',
                background: active ? 'rgba(34, 211, 238, 0.04)' : 'transparent',
              }}
            >
              <button
                type="button"
                onClick={() => studio.setActiveTrack(track.id)}
                title="设为活动轨道"
                style={{
                  width: ROW_LABEL_W,
                  flexShrink: 0,
                  border: 'none',
                  borderRight: '1px solid var(--os-border-subtle, rgba(148, 163, 184, 0.16))',
                  background: active ? 'rgba(34, 211, 238, 0.1)' : 'rgba(148, 163, 184, 0.05)',
                  color: active ? 'var(--os-tone-cyan-soft, #a5f3fc)' : 'var(--os-text-secondary, #94a3b8)',
                  cursor: 'pointer',
                  padding: '6px 6px',
                  textAlign: 'left',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  gap: 2,
                  overflow: 'hidden',
                }}
              >
                <span style={{ fontSize: 10, opacity: 0.65, letterSpacing: 1 }}>音频</span>
                <span style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{track.name}</span>
              </button>
              <div
                onClick={() => {
                  if (!active) studio.setActiveTrack(track.id);
                }}
                style={{ position: 'relative', flex: 1, minWidth: 0, overflow: 'hidden', cursor: active ? 'default' : 'pointer' }}
              >
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    pointerEvents: 'none',
                    backgroundImage: 'linear-gradient(to right, rgba(148, 163, 184, 0.10) 1px, transparent 1px)',
                    backgroundSize: `${beatPx}px 100%`,
                    backgroundPositionX: `${-view.scrollX}px`,
                  }}
                />
                {track.clips.map((clip) => {
                  const geom = clipGeom(clip);
                  const x = geom.startTick * px - view.scrollX;
                  const w = Math.max(4, (geom.endTick - geom.startTick) * px);
                  const isSelected = selected?.trackId === track.id && selected?.clipId === clip.id;
                  const asset = getAudioAsset(clip.assetId);
                  return (
                    <div
                      key={clip.id}
                      onPointerDown={active ? (e) => beginDrag(e, track, clip, 'move') : undefined}
                      onDoubleClick={active
                        ? (e) => {
                          const region = e.currentTarget.parentElement;
                          if (!region) return;
                          const rect = region.getBoundingClientRect();
                          const tick = Math.max(0, studio.snapFor(Math.round((e.clientX - rect.left + view.scrollX) / px)));
                          studio.splitAudioClip(track.id, clip.id, tick);
                        }
                        : undefined}
                      style={{
                        position: 'absolute',
                        top: 8,
                        bottom: 8,
                        left: x,
                        width: w,
                        borderRadius: 6,
                        overflow: 'hidden',
                        background: active ? 'rgba(14, 116, 144, 0.28)' : 'rgba(71, 85, 105, 0.22)',
                        border: `1px solid ${isSelected ? 'var(--os-tone-cyan, #67e8f9)' : active ? 'rgba(34, 211, 238, 0.55)' : 'rgba(148, 163, 184, 0.32)'}`,
                        boxShadow: isSelected ? '0 0 0 1px rgba(34, 211, 238, 0.45)' : 'none',
                        cursor: active ? 'grab' : 'default',
                        pointerEvents: active ? 'auto' : 'none',
                        userSelect: 'none',
                        touchAction: 'none',
                      }}
                    >
                      {asset ? <Waveform asset={asset} offsetSec={clip.offsetSec} durationSec={clip.durationSec} /> : null}
                      <span
                        style={{
                          position: 'absolute',
                          left: 5,
                          top: 2,
                          right: 5,
                          fontSize: 10,
                          color: asset ? '#e0f2fe' : '#fca5a5',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          pointerEvents: 'none',
                          textShadow: '0 1px 2px rgba(0, 0, 0, 0.7)',
                        }}
                      >
                        {clip.name ?? asset?.name ?? `缺少素材 ${clip.assetId}`}
                      </span>
                      {asset ? (
                        <span
                          style={{
                            position: 'absolute',
                            left: 5,
                            bottom: 2,
                            fontSize: 9,
                            color: 'rgba(186, 230, 253, 0.8)',
                            fontFamily: 'ui-monospace, monospace',
                            pointerEvents: 'none',
                          }}
                        >
                          {clip.durationSec.toFixed(2)}s{clip.gain !== undefined && clip.gain !== 1 ? ` · ×${clip.gain.toFixed(2)}` : ''}
                        </span>
                      ) : null}
                      {active && (
                        <>
                          <div
                            title="裁剪起点"
                            onPointerDown={(e) => beginDrag(e, track, clip, 'start')}
                            style={{
                              position: 'absolute',
                              left: 0,
                              top: 0,
                              bottom: 0,
                              width: 6,
                              cursor: 'ew-resize',
                              background: 'linear-gradient(to right, rgba(103, 232, 249, 0.55), transparent)',
                            }}
                          />
                          <div
                            title="裁剪终点"
                            onPointerDown={(e) => beginDrag(e, track, clip, 'end')}
                            style={{
                              position: 'absolute',
                              right: 0,
                              top: 0,
                              bottom: 0,
                              width: 6,
                              cursor: 'ew-resize',
                              background: 'linear-gradient(to left, rgba(103, 232, 249, 0.55), transparent)',
                            }}
                          />
                        </>
                      )}
                    </div>
                  );
                })}
                {playheadX >= 0 && (
                  <div style={{ position: 'absolute', top: 0, bottom: 0, left: playheadX, width: 1.5, background: '#22d3ee', opacity: 0.85, pointerEvents: 'none' }} />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
