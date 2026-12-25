'use client';

/**
 * 中立乐谱编辑器组件（`@yungui/omni-score/react`）。
 *
 * 只负责 UI 骨架：transport、全局预览区、钢琴窗画布、工具栏抽屉、状态浮层、
 * MIDI 选轨浮层。认证、目录、词典、合成等宿主能力一律通过 `backend` 注入；
 * 抽屉“渲染”分组里的宿主设置由 `renderSettingsSlot` 传入。
 *
 * 宿主负责页面级装配（应用外框、最大宽度、内边距）与 SSR 规避
 * （Next 侧用 dynamic(..., { ssr: false }) 挂载）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ChangeEvent as ReactChangeEvent, MouseEvent as ReactMouseEvent } from 'react';
import { useFormatForDisplay } from '@tanstack/react-hotkeys';
import { readMidi, type MidiImport } from '../core/midi';
import AudioTrackEditor from './AudioTrackEditor';
import CurveLane from './CurveLane';
import PianoOverview from './PianoOverview';
import PianoRoll from './PianoRoll';
import TrackBar from './TrackBar';
import { useScoreEditor } from './use-score-editor';
import { SHORTCUT_GROUPS, SHORTCUT_NOTE_GROUPS } from './shortcuts';
import type { ScoreEditorProps } from './types';

const SNAP_OPTIONS = [0, 1, 2, 4, 8, 16, 32];

const card: CSSProperties = {
  background: 'var(--os-bg-surface, #0f141e)',
  border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
  borderRadius: 12,
  padding: 14,
};
const btn: CSSProperties = {
  padding: '5px 10px',
  fontSize: 12,
  cursor: 'pointer',
  borderRadius: 8,
  border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
  background: 'var(--os-bg-chip, rgba(21, 28, 41, 0.9))',
  color: 'var(--os-text-primary, #f1f5f9)',
};
const railGroupTitle: CSSProperties = {
  fontSize: 11,
  color: 'var(--os-text-muted, #64748b)',
  marginBottom: 5,
  letterSpacing: 1,
};
const railBtn: CSSProperties = {
  ...btn,
  width: '100%',
  textAlign: 'left',
};
const mono: CSSProperties = {
  fontFamily: "'JetBrains Mono', ui-monospace, monospace",
  fontSize: 11,
  color: 'var(--os-text-secondary, #94a3b8)',
};
const fmtTime = (sec: number): string => {
  const s = Math.max(0, sec);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${Math.floor((s % 1) * 10)}`;
};

export default function ScoreEditor(props: ScoreEditorProps) {
  const {
    backend,
    initialDoc,
    doc: controlledDoc,
    onDocChange,
    voiceId,
    language,
    renderConfig,
    renderSettingsSlot,
    curvePresets,
    pianoOverlays,
    showCurveLane = true,
    noteOpacity,
    canvasGesture,
    hostError,
    restSplitSeconds,
    storagePrefix,
    className,
    style,
  } = props;
  const studio = useScoreEditor({
    backend,
    initialDoc,
    doc: controlledDoc,
    onDocChange,
    voiceId,
    language,
    renderConfig,
    restSplitSeconds,
    storagePrefix,
    transformCommit: props.transformCommit,
    suspendAutoPrewarm: canvasGesture?.active === true,
  });
  const [pending, setPending] = useState<{ input: MidiImport; name: string } | null>(null);
  const [railOpen, setRailOpen] = useState(false);
  const formatKey = useFormatForDisplay();
  const midiInput = useRef<HTMLInputElement | null>(null);
  const rollRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const railHandleRef = useRef<HTMLButtonElement | null>(null);

  // 工具栏点外自动收回：监听 document 捕获阶段的 pointerdown——触屏在画布上的
  // pointerdown 会 preventDefault 阻断兼容鼠标事件，mousedown 收不到。把手必须
  // 排除：它的 onClick 是 toggle，pointerdown 先收起、click 再 toggle 会把面板弹回。
  useEffect(() => {
    if (!railOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (!(e.target instanceof HTMLElement)) return;
      if (railRef.current?.contains(e.target) || railHandleRef.current?.contains(e.target)) return;
      setRailOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [railOpen]);
  const { view, lexicon } = studio;

  const pickMidi = useCallback(async (file: File): Promise<void> => {
    try {
      const input = readMidi(new Uint8Array(await file.arrayBuffer()));
      if (!input.tracks.length) {
        studio.setError(input.warnings.join('；') || '文件里没有音符轨道');
        return;
      }
      setPending({ input, name: file.name });
    } catch (e) {
      studio.setError(`MIDI 解析失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [studio]);

  // 键盘会话属于画布（keydown 挂在 PianoRoll 内）。页面只负责把焦点还回去——
  // 点过按钮/选完下拉后焦点立即回钢琴窗，否则 Space 会误触发按钮、快捷键全体失灵。
  // select 的 click 只是打开下拉（不是选完）：此刻抢焦点会让 select 因失焦收起。
  const reclaimFocus = (e: ReactMouseEvent | ReactChangeEvent<HTMLElement>): void => {
    const target = e.target as HTMLElement;
    if (rollRef.current?.contains(target)) return;
    if (e.type === 'click' && target.closest('select')) return;
    if (target.tagName === 'SELECT' || target.closest('button')) rollRef.current?.focus();
  };

  // 画布外点击 = 音符失焦（选中清空 + 关闭歌词面板）。豁免两类：
  // transport（播放范围与进度依赖选区）和编辑组按钮（操作对象就是选中音符）。
  const releaseSelection = (e: ReactMouseEvent): void => {
    if (!studio.selection.size && !studio.editing) return;
    const target = e.target as HTMLElement;
    if (rollRef.current?.contains(target)) return;
    if (target.closest('[data-keep-selection]')) return;
    studio.setSelection(new Set());
    studio.setEditing(null);
  };

  const errors = [
    studio.error,
    studio.configError ?? '',
    hostError ?? '',
    lexicon.error ? `词典：${lexicon.error}` : '',
  ].filter(Boolean);

  return (
    <div
      className={`os-editor${className ? ` ${className}` : ''}`}
      onClick={reclaimFocus}
      onChange={reclaimFocus}
      onMouseDown={releaseSelection}
      style={{ flex: 1, height: '100%', width: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', ...style }}
    >
      {/* transport：标准交互控件块，常驻画布上方（空格 播放/暂停 · Shift+空格 停止） */}
      <div className="os-panel" data-keep-selection style={{ flexShrink: 0, padding: '8px 12px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <button
          className="os-btn-primary"
          style={{ padding: '5px 14px', fontSize: 12, minWidth: 76 }}
          onClick={() => void studio.play()}
          disabled={!studio.totalSeconds}
          title={studio.playing ? '暂停：停在当前位置（空格）' : studio.paused ? '继续播放（空格）' : '播放；缺失音频边播边生成，未就绪段自动等待（空格）'}
        >
          {studio.playing ? '⏸ 暂停' : '▶ 播放'}
        </button>
        <button
          style={{ ...btn, padding: '5px 12px' }}
          onClick={studio.stop}
          disabled={!studio.playing && !studio.paused && !studio.rendering}
          title="停止：回到本次播放起点并取消后台生成（Shift+空格）"
        >
          ■ 停止
        </button>
        <span style={{ ...mono, fontVariantNumeric: 'tabular-nums' }} title="播放头 / 总时长">
          {fmtTime(studio.playhead)} / {fmtTime(studio.totalSeconds)}
        </span>
        <input
          type="range"
          min={0}
          max={Math.max(0.1, studio.totalSeconds)}
          step={0.01}
          value={Math.min(studio.playhead, studio.totalSeconds)}
          onChange={(e) => studio.seek(Number(e.target.value))}
          style={{ flex: 1, minWidth: 180, accentColor: '#22d3ee' }}
          aria-label="播放进度"
        />
        {studio.paused && !studio.rendering && <span style={{ ...mono, color: 'var(--os-text-muted, #64748b)' }}>已暂停</span>}
        {studio.awaitingSegment != null && (
          <span style={{ ...mono, color: 'var(--os-tone-cyan, #67e8f9)', fontWeight: 600 }}>⏸ 等待声源渲染 · 段 {studio.awaitingSegment + 1}</span>
        )}
        {studio.rendering && studio.progress && (
          <span style={{ ...mono, color: 'var(--os-tone-cyan, #67e8f9)', fontWeight: 600 }}>{studio.progress}</span>
        )}
        {!studio.rendering && !studio.playing && !studio.paused && studio.playbackMissingCount > 0 && (
          <span style={{ ...mono, color: 'var(--os-text-muted, #64748b)' }}>补齐 {studio.playbackMissingCount} 段</span>
        )}
      </div>

      {/* 轨道栏：多轨切换 / 新增 / 重命名 / 删除 */}
      <TrackBar studio={studio} />

      {/* 全局预览区：仅人声轨（钢琴窗 minimap） */}
      {studio.activeVocal && <PianoOverview studio={studio} />}

      {/* 画布区：占满剩余高度；工具栏抽屉 / 状态浮层 / 选轨浮层都悬浮其上，不占布局 */}
      <section
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          marginTop: 12,
          display: 'flex',
          border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
          borderRadius: 12,
          overflow: 'hidden',
        }}
      >
        {studio.activeVocal ? (
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <PianoRoll
              studio={studio}
              rollRef={rollRef}
              overlays={pianoOverlays}
              gesture={canvasGesture}
              noteOpacity={noteOpacity}
            />
            {showCurveLane && <CurveLane studio={studio} presets={curvePresets} />}
          </div>
        ) : (
          <AudioTrackEditor studio={studio} />
        )}

        {/* 工具栏抽屉：悬浮画布之上、不占布局列，默认折叠，点面板外自动收回；把手见下方 */}
        <div
          ref={railRef}
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: 241,
            zIndex: 6,
            transform: railOpen ? 'translateX(0)' : 'translateX(-100%)',
            transition: 'transform 0.2s ease',
            pointerEvents: railOpen ? 'auto' : 'none',
          }}
        >
          <div
            style={{
              width: 233,
              height: 'calc(100% - 16px)',
              margin: 8,
              padding: 10,
              borderRadius: 12,
              overflowY: 'auto',
              background: 'var(--os-bg-glass, rgba(15, 20, 30, 0.78))',
              backdropFilter: 'blur(16px) saturate(1.15)',
              WebkitBackdropFilter: 'blur(16px) saturate(1.15)',
              border: '1px solid var(--os-border-subtle, rgba(148, 163, 184, 0.16))',
              boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <strong style={{ fontSize: 13, flexShrink: 0 }}>工具栏</strong>

            <div style={{ flexShrink: 0 }}>
              <div style={railGroupTitle}>编辑</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} data-keep-selection>
                <button style={{ ...btn, padding: '5px 9px' }} onClick={studio.undo} disabled={!studio.canUndo} aria-label="撤销" title="撤销 Ctrl+Z">↶</button>
                <button style={{ ...btn, padding: '5px 9px' }} onClick={studio.redo} disabled={!studio.canRedo} aria-label="重做" title="重做 Ctrl+Y">↷</button>
                {studio.selection.size > 0 && (
                  <>
                    <button style={{ ...btn, flex: 1 }} onClick={studio.removeSelection}>删除</button>
                    <button style={{ ...btn, flex: 1 }} onClick={studio.splitGroups}>拆分</button>
                  </>
                )}
                {studio.selection.size > 1 && <button style={{ ...btn, width: '100%' }} onClick={studio.mergeGroups}>合并拖音</button>}
              </div>
            </div>

            <div style={{ flexShrink: 0 }}>
              <div style={railGroupTitle}>工具</div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  style={{
                    ...btn,
                    flex: 1,
                    background: view.tool === 'tap' ? 'rgba(34, 211, 238, 0.2)' : btn.background,
                    borderColor: view.tool === 'tap' ? 'rgba(34, 211, 238, 0.55)' : 'var(--os-border-strong, rgba(148, 163, 184, 0.28))',
                    color: view.tool === 'tap' ? 'var(--os-tone-cyan-soft, #a5f3fc)' : 'var(--os-text-primary, #f1f5f9)',
                  }}
                  onClick={() => studio.setView((prev) => ({ ...prev, tool: 'tap' }))}
                  title="点击工具 T"
                >
                  ☝ 点击
                </button>
                <button
                  style={{
                    ...btn,
                    flex: 1,
                    background: view.tool === 'draw' ? 'rgba(34, 211, 238, 0.2)' : btn.background,
                    borderColor: view.tool === 'draw' ? 'rgba(34, 211, 238, 0.55)' : 'var(--os-border-strong, rgba(148, 163, 184, 0.28))',
                    color: view.tool === 'draw' ? 'var(--os-tone-cyan-soft, #a5f3fc)' : 'var(--os-text-primary, #f1f5f9)',
                  }}
                  onClick={() => studio.setView((prev) => ({ ...prev, tool: 'draw' }))}
                  title="音符工具 T"
                >
                  ✎ 音符
                </button>
                <button
                  style={{
                    ...btn,
                    flex: 1,
                    background: view.tool === 'select' ? 'rgba(34, 211, 238, 0.2)' : btn.background,
                    borderColor: view.tool === 'select' ? 'rgba(34, 211, 238, 0.55)' : 'var(--os-border-strong, rgba(148, 163, 184, 0.28))',
                    color: view.tool === 'select' ? 'var(--os-tone-cyan-soft, #a5f3fc)' : 'var(--os-text-primary, #f1f5f9)',
                  }}
                  onClick={() => studio.setView((prev) => ({ ...prev, tool: 'select' }))}
                  title="选择工具 T"
                >
                  ↖ 选择
                </button>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--os-text-secondary, #94a3b8)', marginTop: 8 }}>
                吸附
                <select
                  className="os-select"
                  style={{ flex: 1, padding: '4px 6px', fontSize: 12, minWidth: 0 }}
                  value={view.snap}
                  onChange={(e) => studio.setView((prev) => ({ ...prev, snap: Number(e.target.value) }))}
                  aria-label="吸附精度"
                >
                  {SNAP_OPTIONS.map((snap) => (
                    <option key={snap} value={snap}>{snap ? `1/${snap}` : '关闭'}</option>
                  ))}
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--os-text-secondary, #94a3b8)', marginTop: 8 }}>
                BPM
                <input
                  className="os-input"
                  type="number"
                  min={20}
                  max={300}
                  step={1}
                  value={studio.doc.tempo}
                  onChange={(e) => studio.setTempo(Number(e.target.value))}
                  aria-label="歌曲速度（BPM）"
                  style={{ flex: 1, padding: '4px 6px', fontSize: 12, minWidth: 0 }}
                />
              </label>
            </div>

            <div style={{ flexShrink: 0 }}>
              <div style={railGroupTitle}>文件</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <button style={railBtn} onClick={() => midiInput.current?.click()}>导入 .mid</button>
                <button style={railBtn} onClick={studio.exportMidi}>导出 .mid</button>
                <button style={railBtn} onClick={studio.exportWav}>导出 .wav</button>
              </div>
              <input
                ref={midiInput}
                type="file"
                accept=".mid,.midi"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void pickMidi(file);
                }}
              />
            </div>

            <div style={{ flexShrink: 0 }}>
              <div style={railGroupTitle}>渲染</div>
              {renderSettingsSlot}
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--os-text-secondary, #94a3b8)', marginTop: 10 }}>
                <input
                  type="checkbox"
                  checked={studio.autoPrewarm}
                  onChange={(e) => studio.setAutoPrewarm(e.target.checked)}
                />
                编辑后自动预渲染
              </label>
              <p style={{ fontSize: 11, color: 'var(--os-text-muted, #64748b)', lineHeight: 1.5, margin: '4px 0 0' }}>
                空闲约 1 秒后按播放顺序在后台补齐缺失段（最多 3 路并发）；关掉后只在按播放时生成。
              </p>
            </div>

            <details style={{ borderTop: '1px solid var(--os-border-subtle, rgba(148, 163, 184, 0.16))', paddingTop: 8 }}>
              <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600, userSelect: 'none' }}>调试信息</summary>
              <div style={{ ...mono, marginTop: 8 }}>{studio.summary}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6, maxHeight: 120, overflowY: 'auto' }}>
                {studio.views.length === 0 && (
                  <span style={{ fontSize: 12, color: 'var(--os-text-muted, #64748b)' }}>
                    没有可渲染的段（选区里需要带歌词或显式音素的音符）
                  </span>
                )}
                {studio.views.map((item) => (
                  <div key={item.segment.index} style={{ fontSize: 11, ...mono, display: 'flex', justifyContent: 'space-between', gap: 6, opacity: studio.targetKeys.has(item.segment.index) ? 1 : 0.45 }}>
                    <span>
                      段{item.segment.index + 1} {item.segment.startSec.toFixed(2)}–{item.segment.endSec.toFixed(2)}s
                    </span>
                    <span style={{ color: item.status === 'ready' ? 'var(--os-accent-emerald, #34d399)' : item.status === 'failed' ? 'var(--os-accent-rose, #f87171)' : item.status === 'rendering' ? 'var(--os-accent-amber, #fbbf24)' : 'var(--os-text-muted, #64748b)' }}>
                      {item.status === 'ready' ? '有声' : item.status === 'failed' ? '失败' : item.status === 'rendering' ? '渲染中' : item.status === 'queued' ? '待渲' : '未选'}
                    </span>
                  </div>
                ))}
              </div>
              <button style={{ ...btn, marginTop: 8 }} onClick={studio.clearStaleAudio}>清出过期缓存</button>
              <div style={{ ...mono, marginTop: 10, maxHeight: 110, overflowY: 'auto', lineHeight: 1.6 }}>
                {studio.log.length === 0 && <span style={{ color: 'var(--os-text-muted, #64748b)' }}>日志为空</span>}
                {studio.log.map((line, i) => (
                  <div key={`${i}-${line.slice(0, 12)}`}>{line}</div>
                ))}
              </div>
            </details>

            <details style={{ borderTop: '1px solid var(--os-border-subtle, rgba(148, 163, 184, 0.16))', paddingTop: 8 }}>
              <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600, userSelect: 'none' }}>快捷键</summary>
              <div style={{ fontSize: 11, color: 'var(--os-text-muted, #64748b)', marginTop: 6, lineHeight: 1.6 }}>
                点击钢琴窗获得键盘焦点（快捷键仅在画布内生效）
                {SHORTCUT_GROUPS.map((group) => (
                  <div key={group.title} style={{ marginTop: 8 }}>
                    <div style={{ color: 'var(--os-text-secondary, #94a3b8)', fontWeight: 600, marginBottom: 2 }}>{group.title}</div>
                    {group.entries.map((entry) => (
                      <div key={entry.id} style={{ display: 'flex', flexWrap: 'wrap', columnGap: 6, justifyContent: 'space-between' }}>
                        <span>{entry.description}</span>
                        <span style={{ ...mono, fontSize: 10, color: 'var(--os-text-secondary, #94a3b8)', whiteSpace: 'nowrap' }}>
                          {formatKey(entry.hotkey, { alternatesSeparator: ' / ' })}
                        </span>
                      </div>
                    ))}
                  </div>
                ))}
                {SHORTCUT_NOTE_GROUPS.map((group) => (
                  <div key={group.title} style={{ marginTop: 8 }}>
                    <div style={{ color: 'var(--os-text-secondary, #94a3b8)', fontWeight: 600, marginBottom: 2 }}>{group.title}</div>
                    {group.lines.map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                  </div>
                ))}
              </div>
            </details>
          </div>
        </div>

        {/* 把手：白色方向键 = 按下后工具栏的动作方向（> 向右展开 / < 向左收起），磨砂玻璃 */}
        <button
          ref={railHandleRef}
          onClick={() => setRailOpen((v) => !v)}
          aria-label={railOpen ? '折叠工具栏' : '展开工具栏'}
          title={railOpen ? '折叠工具栏' : '展开工具栏'}
          style={{
            position: 'absolute',
            left: 0,
            top: '50%',
            transform: `translateY(-50%) translateX(${railOpen ? 241 : 0}px)`,
            transition: 'transform 0.2s ease',
            zIndex: 7,
            width: 22,
            height: 56,
            padding: 0,
            borderRadius: 10,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(16, 22, 30, 0.55)',
            backdropFilter: 'blur(10px)',
            WebkitBackdropFilter: 'blur(10px)',
            border: '1px solid rgba(255, 255, 255, 0.14)',
            boxShadow: '0 2px 12px rgba(0, 0, 0, 0.35)',
          }}
        >
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <polyline
              points={railOpen ? '7,1 3,5 7,9' : '3,1 7,5 3,9'}
              fill="none"
              stroke="#ffffff"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        {/* 状态浮层：词典加载进度 + 错误提示，悬浮画布顶部，不拦截画布交互 */}
        {(lexicon.busy || errors.length > 0) && (
          <div style={{ position: 'absolute', top: 10, left: '50%', transform: 'translateX(-50%)', zIndex: 9, width: 'min(92%, 620px)', display: 'flex', flexDirection: 'column', gap: 6, pointerEvents: 'none' }}>
            {lexicon.busy && (
              <div className="os-panel-elevated" style={{ padding: '8px 12px', fontSize: 12 }}>
                <div>{lexicon.text || '声库加载中…'}</div>
                <div style={{ height: 4, background: 'var(--os-bg-chip, rgba(21, 28, 41, 0.9))', borderRadius: 2, marginTop: 6, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: '38%', background: '#22d3ee', animation: 'os-sweep 1.1s linear infinite' }} />
                </div>
              </div>
            )}
            {errors.map((line) => (
              <div key={line} className="os-panel-elevated" style={{ padding: '8px 12px', fontSize: 12, color: 'var(--os-accent-rose, #f87171)', lineHeight: 1.5 }}>
                {line}
              </div>
            ))}
          </div>
        )}

        {/* MIDI 选轨浮层：模态覆盖画布，选中轨后落库 */}
        {pending && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 8, display: 'grid', placeItems: 'center', padding: 16, background: 'rgba(5, 8, 14, 0.55)', backdropFilter: 'blur(4px)', WebkitBackdropFilter: 'blur(4px)' }}>
            <div style={{ ...card, maxWidth: 560, boxShadow: '0 12px 40px rgba(0, 0, 0, 0.45)' }}>
              <strong style={{ fontSize: 13 }}>选择导入的音符轨（{pending.name} · {pending.input.tempo} BPM · {pending.input.ticksPerBeat} PPQ）</strong>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                {pending.input.tracks.map((track) => (
                  <button
                    key={track.index}
                    style={btn}
                    onClick={() => {
                      studio.applyMidi(pending.input, track.index);
                      setPending(null);
                    }}
                  >
                    {track.name}（{track.noteCount} 音符{track.lyricCount ? ` / ${track.lyricCount} 歌词` : ''}）
                  </button>
                ))}
                {pending.input.tracks.length > 1 && (
                  <button
                    style={{ ...btn, borderColor: 'rgba(34, 211, 238, 0.55)' }}
                    title="把文件里所有音符轨落成多条人声轨"
                    onClick={() => {
                      studio.applyMidiTracks(pending.input);
                      setPending(null);
                    }}
                  >
                    导入全部音符轨（{pending.input.tracks.length} 轨）
                  </button>
                )}
                <button style={{ ...btn, color: 'var(--os-text-muted, #64748b)' }} onClick={() => setPending(null)}>取消</button>
              </div>
              {pending.input.warnings.length > 0 && <p style={{ ...mono, marginTop: 6 }}>{pending.input.warnings.join('；')}</p>}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
