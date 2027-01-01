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
import { secToTick, tickToSec } from '../core/timeline';
import { getAudioAsset, type AudioAsset } from './audio-assets';
import type { Studio } from './use-score-editor';
import { baseColorOf, EDITOR_FONTS, useEditorTheme, withAlpha } from './theme';
import { IconAdd, IconDelete, IconSplit } from './icons';

const ROW_LABEL_W = 64;
const ROW_H = 78;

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

/** 用资产峰值包络按像素密度绘制波形（每 ~3px 一根柱），顶部留白给片段名。 */
function Waveform({ asset, offsetSec, durationSec, color, widthPx }: { asset: AudioAsset; offsetSec: number; durationSec: number; color: string; widthPx: number }) {
  const bars = Math.max(32, Math.min(2400, Math.round(widthPx / 3)));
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
  }, [asset, offsetSec, durationSec, bars]);
  return (
    <svg width="100%" height="100%" viewBox={`0 0 ${bars} 48`} preserveAspectRatio="none" style={{ display: 'block' }}>
      {heights.map((peak, i) => {
        const h = Math.max(0.4, peak * 10.5);
        return <rect key={i} x={i + 0.15} y={25 - h} width={0.7} height={h * 2} fill={color} />;
      })}
    </svg>
  );
}

export default function AudioTrackEditor({ studio }: { studio: Studio }) {
  const theme = useEditorTheme();
  const t = theme.tokens;
  const btn: CSSProperties = {
    height: 24,
    padding: '0 8px',
    fontSize: 11,
    borderRadius: 4,
  };
  const smallInput: CSSProperties = {
    width: 52,
    height: 22,
    minHeight: 22,
    padding: '0 4px',
    fontSize: 11,
    borderRadius: 4,
  };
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
  const barTicks = beatTicks * 4;
  const barPx = barTicks * px;
  const playheadX = secToTick(studio.playhead, doc.tempo, doc.ticksPerBeat) * px - view.scrollX;
  const firstBar = Math.max(0, Math.floor(view.scrollX / barPx));
  const barLabels = Array.from({ length: Math.ceil(2400 / Math.max(barPx, 1)) + 2 }, (_, i) => firstBar + i);

  return (
    <div
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        background: t.canvas,
        color: t.text,
        fontFamily: EDITOR_FONTS.sans,
      }}
    >
      {/* 工具条：导入 / 所选片段操作 / 提示 */}
      <div
        className="os-toolbar"
        data-keep-selection
        style={{
          flexShrink: 0,
          height: 32,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'nowrap',
          overflow: 'hidden',
          padding: '0 8px',
          background: t.panel,
          borderBottom: `1px solid ${t.borderSubtle}`,
        }}
      >
        <button type="button" className="os-btn" style={btn} disabled={busy} onClick={() => fileRef.current?.click()}>
          <IconAdd size={12} />
          {busy ? '解码中…' : '导入音频'}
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
            <span style={{ fontSize: 11, color: t.text, maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 1 }}>
              {selectedClip.name ?? selectedClip.assetId}
            </span>
            <label style={{ fontSize: 11, color: t.textSecondary, display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
              增益
              <input
                key={`${selectedClip.id}:${selectedClip.gain ?? 1}`}
                className="os-input"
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
              className="os-btn"
              style={btn}
              title="在播放头位置拆分所选片段（拆分点须严格在片段内部）"
              onClick={() => {
                const at = Math.max(0, studio.snapFor(Math.round(secToTick(studio.playhead, doc.tempo, doc.ticksPerBeat))));
                studio.splitAudioClip(selectedTrack.id, selectedClip.id, at);
              }}
            >
              <IconSplit size={12} />
              在播放头拆分
            </button>
            <button
              type="button"
              className="os-btn"
              style={btn}
              onClick={() => {
                studio.removeAudioClip(selectedTrack.id, selectedClip.id);
                setSelected(null);
              }}
            >
              <IconDelete size={12} />
              删除片段
            </button>
          </>
        )}
        <span className="os-audio-hint" style={{ marginLeft: 'auto', fontSize: 11, color: t.textSecondary, whiteSpace: 'nowrap', flexShrink: 0 }}>
          拖动片段移动 · 拖左右边缘裁剪 · 双击拆分
        </span>
      </div>

      {/* 时间标尺：与钢琴窗标尺同高风格，点击定位播放头 */}
      <div style={{ display: 'flex', height: 24, flexShrink: 0, background: t.panel, borderBottom: `1px solid ${t.borderSubtle}` }}>
        <div style={{ width: ROW_LABEL_W, flexShrink: 0, borderRight: `1px solid ${t.borderSubtle}`, background: t.panel }} />
        <div
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const tick = Math.max(0, Math.round(((e.clientX - rect.left + view.scrollX) / px) / 10) * 10);
            studio.seek(tickToSec(tick, doc.tempo, doc.ticksPerBeat));
          }}
          style={{
            position: 'relative',
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            cursor: 'text',
            backgroundImage: `linear-gradient(to right, ${t.gridBar} 1px, transparent 1px), linear-gradient(to right, ${t.gridBeat} 1px, transparent 1px)`,
            backgroundSize: `${barPx}px 100%, ${beatPx}px 100%`,
            backgroundPositionX: `${-view.scrollX}px`,
          }}
        >
          {barLabels.map((bar) => {
            const left = bar * barPx - view.scrollX;
            if (left < -40 || left > 6000) return null;
            return (
              <span key={bar} style={{ position: 'absolute', left: left + 5, top: 4, fontSize: 10, fontFamily: EDITOR_FONTS.mono, color: t.rulerBeatScale, pointerEvents: 'none' }}>
                {bar + 1}
              </span>
            );
          })}
          {playheadX >= 0 && (
            <div style={{ position: 'absolute', top: 0, bottom: 0, left: playheadX, width: 1, background: t.playhead, pointerEvents: 'none' }} />
          )}
        </div>
      </div>

      {/* 轨道行：所有音频轨同时显示，活动轨可编辑 */}
      <div ref={scrollRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', position: 'relative' }}>
        {audioTracks.length === 0 && (
          <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: 12, color: t.textSecondary, pointerEvents: 'none', padding: 16, textAlign: 'center' }}>
            还没有音频轨：点击「导入音频」会自动创建一条，或在轨道栏点「＋ 音频」
          </div>
        )}
        {audioTracks.map((track) => {
          const active = track.id === activeTrackId;
          const trackIndex = Math.max(0, doc.tracks.findIndex((item) => item.id === track.id));
          const trackColor = baseColorOf(theme, trackIndex);
          return (
            <div
              key={track.id}
              style={{
                display: 'flex',
                height: ROW_H,
                borderBottom: `1px solid ${t.borderSubtle}`,
                background: active ? withAlpha(trackColor, 0.07) : t.canvas,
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
                  borderRight: `1px solid ${t.borderSubtle}`,
                  boxShadow: active ? `inset 3px 0 0 ${trackColor}` : 'none',
                  background: active ? t.toolButtonChecked : t.panel,
                  color: active ? t.textEmphasis : t.textSecondary,
                  cursor: 'pointer',
                  padding: '6px 6px',
                  textAlign: 'left',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  gap: 3,
                  overflow: 'hidden',
                  fontFamily: EDITOR_FONTS.sans,
                }}
              >
                <span style={{ fontSize: 10, color: t.textSecondary }}>音频</span>
                <span style={{ fontSize: 11, color: active ? t.textEmphasis : t.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{track.name}</span>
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
                    backgroundImage: `linear-gradient(to right, ${t.gridBar} 1px, transparent 1px), linear-gradient(to right, ${t.gridBeat} 1px, transparent 1px)`,
                    backgroundSize: `${barPx}px 100%, ${beatPx}px 100%`,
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
                        borderRadius: 4,
                        overflow: 'hidden',
                        background: withAlpha(trackColor, active ? 0.32 : 0.14),
                        border: `1px solid ${isSelected ? t.accent : active ? withAlpha(trackColor, 0.85) : t.clipMutedLine}`,
                        boxShadow: isSelected ? `0 0 0 1px ${withAlpha(trackColor, 0.5)}` : 'none',
                        cursor: active ? 'grab' : 'default',
                        pointerEvents: active ? 'auto' : 'none',
                        userSelect: 'none',
                        touchAction: 'none',
                      }}
                    >
                      {asset ? <Waveform asset={asset} offsetSec={clip.offsetSec} durationSec={clip.durationSec} color={withAlpha(trackColor, 0.78)} widthPx={w} /> : null}
                      <span
                        style={{
                          position: 'absolute',
                          left: 5,
                          top: 2,
                          right: 5,
                          fontSize: 10,
                          color: asset ? t.textEmphasis : t.noteError,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          pointerEvents: 'none',
                          textShadow: theme.mode === 'dark' ? '0 1px 2px rgba(0, 0, 0, 0.7)' : 'none',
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
                            color: t.textSecondary,
                            fontFamily: EDITOR_FONTS.mono,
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
                              background: `linear-gradient(to right, ${withAlpha(trackColor, 0.7)}, transparent)`,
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
                              background: `linear-gradient(to left, ${withAlpha(trackColor, 0.7)}, transparent)`,
                            }}
                          />
                        </>
                      )}
                    </div>
                  );
                })}
                {playheadX >= 0 && (
                  <div style={{ position: 'absolute', top: 0, bottom: 0, left: playheadX, width: 1, background: t.playhead, pointerEvents: 'none' }} />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
