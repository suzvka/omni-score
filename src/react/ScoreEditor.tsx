'use client';

/**
 * 中立乐谱编辑器组件（`@yungui/omni-score/react`）。
 *
 * 紧凑 DAW 外壳：常驻 transport / 编辑工具条、窗口栏与全局预览、全高画布（轨道栏由宿主在外部排版），
 * 设置与状态收纳进浮层。宿主能力通过 `backend` / `renderSettingsSlot` 注入。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ChangeEvent as ReactChangeEvent, MouseEvent as ReactMouseEvent } from 'react';
import { useFormatForDisplay } from '@tanstack/react-hotkeys';
import { readMidi, type MidiImport } from '../core/midi';
import CurveStage, { type CurveStageItem } from './CurveStage';
import PianoOverview from './PianoOverview';
import PianoRoll from './PianoRoll';
import WindowBar from './WindowBar';
import { CurveStrokePreview, CurveWindowContent } from './curve-window-view';
import { useScoreEditor } from './use-score-editor';
import { SHORTCUT_GROUPS, SHORTCUT_NOTE_GROUPS } from './shortcuts';
import { PIANO_ROLL_WINDOW_ID, type CanvasGestureHandler, type CurveGroupScope, type CurveValuePoint, type CurveWindowContext, type GesturePoint, type PianoOverlayContext, type PianoOverlaySpec, type ScoreEditorProps } from './types';
import {
  commitCurveWindowStroke,
  createWindowGroupState,
  effectiveFocusWindowId,
  focusWindow,
  readCurveWindowSamples,
  resolveCurveVisibleIntervals,
  resolveCurveWindows,
  resolveWindowGroups,
  selectWindowGroup,
  valueAxisMapper,
  windowOpacity,
  type ResolvedCurveWindow,
  type WindowGroupState,
} from './window-layers';
import { EditorThemeProvider, EDITOR_FONTS, themeCssVars, useEditorTheme, withAlpha } from './theme';
import { autoSnapLabel } from './snap-grid';
import {
  IconAdd,
  IconCursor,
  IconDelete,
  IconDraw,
  IconImport,
  IconJoin,
  IconNote,
  IconPause,
  IconPlay,
  IconRedo,
  IconSettings,
  IconSplit,
  IconStop,
  IconSubtract,
  IconUndo,
} from './icons';

const fmtTime = (sec: number): string => {
  const s = Math.max(0, sec);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${Math.floor((s % 1) * 10)}`;
};

/** 与 PianoRoll 的 GRID_TOP（RULER_H 32 + SEG_H 4）一致，用于叠加曲线手势的纵向值换算。 */
const PIANO_GRID_TOP = 36;

function overlayYMapper(spec: ResolvedCurveWindow, gridTop: number, gridHeight: number, rowHeight: number, scrollY: number) {
  if (spec.yAxis === 'midi') {
    return {
      yOf: (v: number): number => gridTop + (127 - v) * rowHeight - scrollY + rowHeight / 2,
      valueAtY: (y: number): number => 127 - (y - rowHeight / 2 - gridTop + scrollY) / rowHeight,
    };
  }
  return valueAxisMapper(spec.min, spec.max, gridTop, gridHeight);
}

function makeOverlayCurveContext(spec: ResolvedCurveWindow, scope: CurveGroupScope, pctx: PianoOverlayContext, focused: boolean): CurveWindowContext {
  const mapper = overlayYMapper(spec, pctx.grid.top, pctx.grid.height, pctx.rowHeight, pctx.studio.view.scrollY);
  const originX = pctx.xOf(0);
  const px = pctx.xOf(1) - originX;
  return {
    xOf: pctx.xOf,
    tickAtX: (x: number) => (x - originX) / px,
    yOf: mapper.yOf,
    valueAtY: mapper.valueAtY,
    grid: pctx.grid,
    viewportTicks: pctx.viewportTicks,
    focused,
    samples: readCurveWindowSamples(spec, scope),
    visibleIntervals: resolveCurveVisibleIntervals(spec.visibility, scope),
  };
}

export default function ScoreEditor(props: ScoreEditorProps) {
  return (
    <EditorThemeProvider mode={props.theme ?? 'dark'}>
      <ScoreEditorView {...props} />
    </EditorThemeProvider>
  );
}

function ScoreEditorView(props: ScoreEditorProps) {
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
    curveWindows,
    windowGroups,
    pianoOverlays,
    noteOpacity,
    canvasGesture,
    hostError,
    restSplitSeconds,
    storagePrefix,
    activeTrackId: activeTrackIdProp,
    defaultActiveTrackId,
    onActiveTrackChange,
    className,
    style,
  } = props;
  const theme = useEditorTheme();
  const t = theme.tokens;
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
    activeTrackId: activeTrackIdProp,
    defaultActiveTrackId,
    onActiveTrackChange,
    transformCommit: props.transformCommit,
    suspendAutoPrewarm: Boolean(props.suspendAutoPrewarm) || canvasGesture?.active === true,
  });
  const availableCurveWindows = useMemo(
    () =>
      resolveCurveWindows({
        trackCurves: studio.curves.curves,
        presets: curvePresets,
        curveWindows,
        themeColors: theme.baseColors,
      }),
    [studio.curves.curves, curvePresets, curveWindows, theme.baseColors],
  );
  const resolvedGroups = useMemo(
    () => resolveWindowGroups(windowGroups, availableCurveWindows),
    [windowGroups, availableCurveWindows],
  );

  const [pending, setPending] = useState<{ input: MidiImport; name: string } | null>(null);
  const [railOpen, setRailOpen] = useState(false);
  const [groupState, setGroupState] = useState<WindowGroupState>(() => createWindowGroupState(resolvedGroups));
  const [pianoDraft, setPianoDraft] = useState<{ color: string; points: CurveValuePoint[] } | null>(null);
  const pianoStrokeRef = useRef<CurveValuePoint[] | null>(null);
  const formatKey = useFormatForDisplay();
  const midiInput = useRef<HTMLInputElement | null>(null);
  const rollRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const railHandleRef = useRef<HTMLButtonElement | null>(null);

  // 设置浮层点外自动收回；右上角设置按钮本身排除，避免 pointerdown 收起后 click 又 toggle 回来。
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
    studio.resetFocus();
  };

  const errors = [
    studio.error,
    studio.configError ?? '',
    hostError ?? '',
    lexicon.error ? `词典：${lexicon.error}` : '',
  ].filter(Boolean);

  // ── 窗口分组与组内对等焦点 ──
  const currentGroup = resolvedGroups.find((g) => g.id === groupState.groupId) ?? resolvedGroups[0]!;
  const focusedWindowId = effectiveFocusWindowId(groupState, currentGroup);
  const hasPianoInGroup = currentGroup.windowIds.includes(PIANO_ROLL_WINDOW_ID);
  const curveSpecs: ResolvedCurveWindow[] = currentGroup.windowIds
    .filter((id) => id !== PIANO_ROLL_WINDOW_ID)
    .map((id) => availableCurveWindows.find((w) => w.id === id))
    .filter((w): w is ResolvedCurveWindow => Boolean(w));
  const curveGroupScope: CurveGroupScope = {
    stepTick: studio.curves.stepTick,
    curves: studio.curves.curves,
    soundingIntervals: studio.soundingIntervals,
    paintCurve: (curveId, points) => {
      studio.paintCurveLine(curveId, points);
    },
    setCurveValue: (curveId, tick, value) => {
      studio.setCurveValueAtTick(curveId, tick, value);
    },
  };
  const curveStageItems: CurveStageItem[] = curveSpecs.map((spec) => ({
    spec,
    samples: readCurveWindowSamples(spec, curveGroupScope),
    visibleIntervals: resolveCurveVisibleIntervals(spec.visibility, curveGroupScope),
    onPaint: (points) => commitCurveWindowStroke(spec, points, curveGroupScope),
  }));
  const handleCurveGridViewport = useCallback((grid: { gridW: number; gridH: number }) => {
    studio.setRollViewport(grid);
  }, [studio]);
  const barItems = currentGroup.windowIds.map((id) => {
    if (id === PIANO_ROLL_WINDOW_ID) return { id, label: '音符', color: t.accent };
    const spec = curveSpecs.find((s) => s.id === id);
    return { id, label: spec?.label ?? id, color: spec?.color };
  });

  const handleSelectGroup = useCallback(
    (groupId: string) => {
      const group = resolvedGroups.find((g) => g.id === groupId);
      if (!group) return;
      setGroupState((prev) => selectWindowGroup(prev, group));
    },
    [resolvedGroups],
  );
  const handleFocusWindow = useCallback(
    (id: string) => {
      setGroupState((prev) => {
        const group = resolvedGroups.find((g) => g.id === prev.groupId) ?? resolvedGroups[0]!;
        return focusWindow(prev, id, group);
      });
    },
    [resolvedGroups],
  );

  // 焦点在曲线成员上时接管画布画笔（组内音符窗口与曲线窗口同画布共存，仅透明度/焦点态不同）。
  const focusedCurveSpec = hasPianoInGroup
    ? curveSpecs.find((w) => w.id === focusedWindowId) ?? null
    : null;
  const curveCanvasGesture = useMemo<CanvasGestureHandler | undefined>(() => {
    if (!focusedCurveSpec) return undefined;
    const spec = focusedCurveSpec;
    const pointOfGesture = (gp: GesturePoint): CurveValuePoint => {
      const mapper = overlayYMapper(
        spec,
        PIANO_GRID_TOP,
        studio.rollViewport.gridH,
        studio.view.rowHeight,
        studio.view.scrollY,
      );
      const rawValue = mapper.valueAtY(gp.y);
      const value = spec.yAxis === 'midi'
        ? Math.round(rawValue * 100) / 100
        : rawValue;
      return { tick: Math.max(0, Math.round(gp.tick)), value };
    };
    return {
      active: true,
      cursor: spec.readonly ? 'default' : 'crosshair',
      onDown: (gp) => {
        if (gp.button !== 0 || !gp.inGrid) return false;
        if (spec.readonly) return true;
        const point = pointOfGesture(gp);
        pianoStrokeRef.current = [point];
        setPianoDraft({ color: spec.color, points: [point] });
        return true;
      },
      onMove: (gp) => {
        const points = pianoStrokeRef.current;
        if (!points) return;
        const next = pointOfGesture(gp);
        const last = points[points.length - 1];
        if (last && last.tick === next.tick && last.value === next.value) return;
        points.push(next);
        setPianoDraft({ color: spec.color, points: [...points] });
      },
      onUp: () => {
        const points = pianoStrokeRef.current;
        pianoStrokeRef.current = null;
        setPianoDraft(null);
        if (points && points.length) commitCurveWindowStroke(spec, points, curveGroupScope);
      },
      onCancel: () => {
        pianoStrokeRef.current = null;
        setPianoDraft(null);
      },
    };
  }, [focusedCurveSpec, curveGroupScope, studio, studio.rollViewport.gridH, studio.view.rowHeight, studio.view.scrollY]);

  const pianoOverlaysMerged = useMemo<PianoOverlaySpec[]>(() => {
    const list: PianoOverlaySpec[] = [...(pianoOverlays ?? [])];
    for (const spec of curveSpecs) {
      const isFocused = focusedWindowId === spec.id;
      list.push({
        id: `curve-window:${spec.id}`,
        slot: spec.slot,
        opacity: windowOpacity(spec.id, focusedWindowId),
        render: (pctx) => <CurveWindowContent spec={spec} ctx={makeOverlayCurveContext(spec, curveGroupScope, pctx, isFocused)} />,
      });
    }
    if (pianoDraft && focusedCurveSpec) {
      const draftSpec = focusedCurveSpec;
      list.push({
        id: 'curve-window-draft',
        slot: 'over-notes',
        opacity: 1,
        render: (pctx) => (
          <CurveStrokePreview
            points={pianoDraft.points}
            color={pianoDraft.color}
            ctx={makeOverlayCurveContext(draftSpec, curveGroupScope, pctx, true)}
          />
        ),
      });
    }
    return list;
  }, [pianoOverlays, curveGroupScope, curveSpecs, focusedWindowId, pianoDraft, focusedCurveSpec]);

  const iconBtnStyle: CSSProperties = {
    width: 26,
    height: 26,
    flexShrink: 0,
    color: t.icon,
  };
  const segDivider: CSSProperties = {
    width: 1,
    height: 18,
    flexShrink: 0,
    margin: '0 2px',
    background: t.borderSubtle,
  };
  const sectionTitle: CSSProperties = {
    fontSize: 12,
    fontWeight: 600,
    color: t.textSecondary,
    marginBottom: 6,
  };
  const popSection: CSSProperties = {
    paddingTop: 10,
    marginTop: 10,
    borderTop: `1px solid ${t.borderSubtle}`,
  };

  return (
    <div
      className={`os-editor${className ? ` ${className}` : ''}`}
      data-os-theme={theme.mode}
      data-theme={theme.mode}
      onClick={reclaimFocus}
      onChange={reclaimFocus}
      onMouseDown={releaseSelection}
      style={{
        ...themeCssVars(theme),
        background: t.window,
        color: t.text,
        fontFamily: EDITOR_FONTS.sans,
        flex: 1,
        height: '100%',
        width: '100%',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        ...style,
      }}
    >
      {/* 常驻紧凑 transport + 编辑工具条（空格 播放/暂停 · Shift+空格 停止） */}
      <div
        className="os-toolbar"
        style={{
          height: 36,
          minHeight: 36,
          flexShrink: 0,
          padding: '0 8px',
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'nowrap',
          gap: 6,
          overflow: 'hidden',
          background: t.panel,
          borderBottom: `1px solid ${t.borderSubtle}`,
          fontSize: 12,
        }}
      >
        <div className="os-toolbar-group" data-keep-selection style={{ gap: 4, minWidth: 0, flex: '0 1 auto' }}>
          <button
            type="button"
            style={{
              height: 26,
              minWidth: 62,
              flexShrink: 0,
              padding: '0 9px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 4,
              borderRadius: 4,
              border: `1px solid ${studio.playing ? t.accentMuted : t.controlBorderChecked}`,
              background: studio.playing ? t.playbackPlaying : t.controlFillChecked,
              color: studio.playing ? t.textAccent : t.textOnAccent,
              fontSize: 11,
              fontWeight: 600,
              cursor: studio.totalSeconds ? 'pointer' : 'default',
              opacity: studio.totalSeconds ? 1 : 0.45,
              whiteSpace: 'nowrap',
            }}
            onClick={() => void studio.play()}
            disabled={!studio.totalSeconds}
            title={studio.playing ? '暂停：停在当前位置（空格）' : studio.paused ? '继续播放（空格）' : '播放；缺失音频边播边生成，未就绪段自动等待（空格）'}
          >
            {studio.playing ? <IconPause size={12} /> : <IconPlay size={12} />}
            {studio.playing ? '暂停' : '播放'}
          </button>
          <button
            type="button"
            className="os-icon-btn"
            style={iconBtnStyle}
            onClick={studio.stop}
            disabled={!studio.playing && !studio.paused && !studio.rendering}
            aria-label="停止"
            title="停止：回到本次播放起点并取消后台生成（Shift+空格）"
          >
            <IconStop size={13} />
          </button>
          <span
            style={{
              fontFamily: EDITOR_FONTS.mono,
              fontSize: 11,
              color: t.text,
              fontVariantNumeric: 'tabular-nums',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
            title="播放头 / 总时长"
          >
            {fmtTime(studio.playhead)} / {fmtTime(studio.totalSeconds)}
          </span>
          <input
            type="range"
            className="os-range"
            min={0}
            max={Math.max(0.1, studio.totalSeconds)}
            step={0.01}
            value={Math.min(studio.playhead, studio.totalSeconds)}
            onChange={(e) => studio.seek(Number(e.target.value))}
            style={{ flex: '1 1 80px', minWidth: 60, maxWidth: 240, accentColor: t.accent }}
            aria-label="播放进度"
          />
          {studio.paused && !studio.rendering && (
            <span className="os-transport-status" style={{ fontSize: 11, color: t.textSecondary, whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 5, height: 5, borderRadius: '50%', background: t.textSecondary }} />
              已暂停
            </span>
          )}
          {studio.awaitingSegment != null && (
            <span className="os-transport-status" style={{ fontSize: 11, color: t.textAccent, fontWeight: 600, whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 5, height: 5, borderRadius: '50%', background: t.accent }} />
              等待声源渲染 · 段 {studio.awaitingSegment + 1}
            </span>
          )}
          {studio.rendering && studio.progress && (
            <span className="os-transport-status" style={{ fontSize: 11, color: t.textAccent, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 140 }}>
              {studio.progress}
            </span>
          )}
          {!studio.rendering && !studio.playing && !studio.paused && studio.playbackMissingCount > 0 && (
            <span className="os-transport-status" style={{ fontSize: 11, color: t.textSecondary, whiteSpace: 'nowrap' }}>
              补齐 {studio.playbackMissingCount} 段
            </span>
          )}
        </div>

        <span style={segDivider} />

        <div className="os-toolbar-group" data-keep-selection style={{ gap: 4 }}>
          <button type="button" className="os-icon-btn" style={iconBtnStyle} onClick={studio.undo} disabled={!studio.canUndo} aria-label="撤销" title="撤销 Ctrl+Z">
            <IconUndo size={14} />
          </button>
          <button type="button" className="os-icon-btn" style={iconBtnStyle} onClick={studio.redo} disabled={!studio.canRedo} aria-label="重做" title="重做 Ctrl+Y">
            <IconRedo size={14} />
          </button>
          {studio.selection.size > 0 && (
            <>
              <button
                type="button"
                className="os-icon-btn"
                style={iconBtnStyle}
                onClick={studio.removeSelection}
                aria-label="删除"
                title="删除所选音符"
              >
                <IconDelete size={13} />
              </button>
              <button
                type="button"
                className="os-icon-btn"
                style={iconBtnStyle}
                onClick={studio.splitGroups}
                aria-label="拆分"
                title="拆分所选音符"
              >
                <IconSplit size={13} />
              </button>
            </>
          )}
          {studio.selection.size > 1 && (
            <button
              type="button"
              className="os-icon-btn"
              style={iconBtnStyle}
              onClick={studio.mergeGroups}
              aria-label="合并拖音"
              title="合并拖音"
            >
              <IconJoin size={13} />
            </button>
          )}
        </div>

        <div className="os-seg" data-keep-selection role="group" aria-label="编辑工具">
          <button
            type="button"
            className="os-btn"
            data-active={view.tool === 'tap'}
            onClick={() => studio.setView((prev) => ({ ...prev, tool: 'tap' }))}
            title="点击工具 T"
            aria-label="点击工具"
          >
            <IconNote size={13} />
          </button>
          <button
            type="button"
            className="os-btn"
            data-active={view.tool === 'draw'}
            onClick={() => studio.setView((prev) => ({ ...prev, tool: 'draw' }))}
            title="音符工具 T"
            aria-label="音符工具"
          >
            <IconDraw size={13} />
          </button>
          <button
            type="button"
            className="os-btn"
            data-active={view.tool === 'select'}
            onClick={() => studio.setView((prev) => ({ ...prev, tool: 'select' }))}
            title="选择工具 T"
            aria-label="选择工具"
          >
            <IconCursor size={13} />
          </button>
        </div>

        <div className="os-toolbar-group" data-keep-selection style={{ gap: 5 }}>
          <button
            type="button"
            className="os-btn"
            data-active={view.snapEnabled !== false}
            aria-pressed={view.snapEnabled !== false}
            aria-label="自动吸附"
            onClick={studio.cycleSnap}
            title={`自动吸附：${view.snapEnabled !== false ? '开' : '关'}（随缩放自动匹配最小音符时值，当前${
              view.snap > 0 ? ` ${autoSnapLabel(view.snap)}` : '自由移动'
            }；快捷键 Q）`}
            style={{ height: 24, padding: '0 8px', fontSize: 11, whiteSpace: 'nowrap' }}
          >
            吸附
          </button>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10, color: t.textSecondary, whiteSpace: 'nowrap' }}>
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
              style={{ width: 52, height: 24, minHeight: 24, padding: '0 4px', fontSize: 11 }}
            />
          </label>
          <button type="button" className="os-icon-btn" style={{ ...iconBtnStyle, width: 24, height: 24 }} onClick={() => studio.zoom(-1)} title="缩小时间轴" aria-label="缩小时间轴">
            <IconSubtract size={12} />
          </button>
          <button type="button" className="os-icon-btn" style={{ ...iconBtnStyle, width: 24, height: 24 }} onClick={() => studio.zoom(1)} title="放大时间轴" aria-label="放大时间轴">
            <IconAdd size={12} />
          </button>
        </div>

        <div className="os-toolbar-group" data-keep-selection style={{ marginLeft: 'auto', gap: 4, flexShrink: 0 }}>
          <button
            ref={railHandleRef}
            type="button"
            className="os-btn"
            data-active={railOpen}
            onClick={() => setRailOpen((v) => !v)}
            aria-label={railOpen ? '收起设置' : '打开设置'}
            title={railOpen ? '收起设置' : '设置'}
            style={{ height: 26, padding: '0 8px', fontSize: 11, gap: 4 }}
          >
            <IconSettings size={13} />
            设置
          </button>
        </div>
      </div>

      {/* 窗口工具栏：位于全局预览上方，左侧窗口分组菜单，右侧紧邻组内对等窗口 chip */}
      {studio.activeVocal && (
        <div data-keep-selection style={{ flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
          <WindowBar
            groupLabel={currentGroup.label}
            groups={resolvedGroups}
            activeGroupId={currentGroup.id}
            items={barItems}
            focusedWindowId={focusedWindowId}
            onSelectGroup={handleSelectGroup}
            onFocusWindow={handleFocusWindow}
          />
        </div>
      )}

      {/* 全局预览：人声轨常驻，左缘与主画布网格对齐 */}
      {studio.activeVocal && <PianoOverview studio={studio} gutterWidth={64} />}

      {/* 主画布区：无卡片边框与外边距，直接占满剩余高度 */}
      <section
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          background: t.canvas,
        }}
      >
        {studio.activeVocal ? (
          hasPianoInGroup ? (
            <PianoRoll
              studio={studio}
              rollRef={rollRef}
              overlays={pianoOverlaysMerged}
              gesture={focusedCurveSpec ? curveCanvasGesture : canvasGesture}
              noteOpacity={Math.min(1, Math.max(0, windowOpacity(PIANO_ROLL_WINDOW_ID, focusedWindowId) * (noteOpacity ?? 1)))}
            />
          ) : (
            <CurveStage
              items={curveStageItems}
              focusedWindowId={focusedWindowId}
              tempo={studio.doc.tempo}
              ticksPerBeat={studio.doc.ticksPerBeat}
              scrollX={view.scrollX}
              pxPerTick={view.pxPerTick}
              playheadSec={studio.playhead}
              onScrollX={(scrollX) => studio.setView((prev) => ({ ...prev, scrollX: Math.max(0, scrollX) }))}
              onZoomTime={(factor, anchorTick, offsetLeft) => studio.zoomTime(factor, anchorTick, offsetLeft)}
              onSeekSec={(sec) => studio.seek(sec)}
              onPlayToggle={() => { void studio.play(); }}
              onUndo={studio.undo}
              onRedo={studio.redo}
              onGridViewportChange={handleCurveGridViewport}
              rollRef={rollRef}
            />
          )
        ) : (
          <div style={{ flex: 1, display: 'grid', placeItems: 'center', color: t.textSecondary, fontSize: 12 }}>
            当前为音频轨：音频编辑区与轨道栏由宿主轨道模块统一排版
          </div>
        )}

        {/* 设置浮层：右上角干净卡片，无毛玻璃与侧边抽屉 */}
        {railOpen && (
          <div
            ref={railRef}
            className="os-popover"
            data-keep-selection
            style={{
              position: 'absolute',
              top: 8,
              right: 8,
              width: 288,
              maxHeight: 'calc(100% - 16px)',
              overflowY: 'auto',
              zIndex: 20,
              padding: 12,
              background: t.popup,
              border: `1px solid ${t.border}`,
              borderRadius: 6,
              boxShadow: `0 10px 28px ${t.shadowPopup}, 0 2px 8px ${t.shadowPopup}`,
              color: t.text,
            }}
          >
            <div>
              <div style={sectionTitle}>渲染</div>
              <div>{renderSettingsSlot}</div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: t.text, marginTop: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={studio.autoPrewarm}
                  onChange={(e) => studio.setAutoPrewarm(e.target.checked)}
                  style={{ accentColor: t.accent, margin: 0 }}
                />
                编辑后自动预渲染
              </label>
              <p style={{ fontSize: 11, color: t.textSecondary, lineHeight: 1.5, margin: '4px 0 0' }}>
                空闲时后台补齐缺失段；关闭后仅播放时生成。
              </p>
            </div>

            <div style={popSection}>
              <div style={sectionTitle}>文件</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 }}>
                <button type="button" className="os-btn" style={{ height: 24, padding: '0 6px', fontSize: 11 }} onClick={() => midiInput.current?.click()}>
                  <IconImport size={12} />
                  导入 .mid
                </button>
                <button type="button" className="os-btn" style={{ height: 24, padding: '0 6px', fontSize: 11 }} onClick={studio.exportMidi}>导出 .mid</button>
                <button type="button" className="os-btn" style={{ height: 24, padding: '0 6px', fontSize: 11 }} onClick={studio.exportWav}>导出 .wav</button>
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

            <details style={{ ...popSection, paddingBottom: 2 }}>
              <summary style={{ cursor: 'pointer', fontSize: 12, color: t.textSecondary, fontWeight: 600, userSelect: 'none', outline: 'none' }}>状态 / 调试</summary>
              <div style={{ fontFamily: EDITOR_FONTS.mono, fontSize: 11, color: t.textSecondary, marginTop: 8, wordBreak: 'break-all' }}>{studio.summary}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6, maxHeight: 120, overflowY: 'auto' }}>
                {studio.views.length === 0 && (
                  <span style={{ fontSize: 11, color: t.textSecondary }}>
                    没有可渲染的段（选区里需要带歌词或显式音素的音符）
                  </span>
                )}
                {studio.views.map((item) => (
                  <div key={item.segment.index} style={{ fontSize: 11, fontFamily: EDITOR_FONTS.mono, color: t.text, display: 'flex', justifyContent: 'space-between', gap: 6, opacity: studio.targetKeys.has(item.segment.index) ? 1 : 0.45 }}>
                    <span>
                      段{item.segment.index + 1} {item.segment.startSec.toFixed(2)}–{item.segment.endSec.toFixed(2)}s
                    </span>
                    <span style={{ color: item.audioReady === 'ready' ? t.statusSuccess : t.statusWarning }}>
                      {item.audioReady === 'ready' ? '有声' : '未就绪'}
                    </span>
                  </div>
                ))}
              </div>
              <button type="button" className="os-btn" style={{ height: 24, marginTop: 8, fontSize: 11 }} onClick={studio.clearStaleAudio}>清出过期缓存</button>
              <div style={{ fontFamily: EDITOR_FONTS.mono, fontSize: 10, color: t.textSecondary, marginTop: 8, maxHeight: 110, overflowY: 'auto', lineHeight: 1.55, wordBreak: 'break-all' }}>
                {studio.log.length === 0 && <span style={{ color: t.textSecondary }}>日志为空</span>}
                {studio.log.map((line, i) => (
                  <div key={`${i}-${line.slice(0, 12)}`}>{line}</div>
                ))}
              </div>
            </details>

            <details style={{ ...popSection, marginBottom: 0 }}>
              <summary style={{ cursor: 'pointer', fontSize: 12, color: t.textSecondary, fontWeight: 600, userSelect: 'none', outline: 'none' }}>快捷键</summary>
              <div style={{ fontSize: 11, color: t.textSecondary, marginTop: 6, lineHeight: 1.6 }}>
                点击主画布获得键盘焦点（快捷键仅在画布内生效）
                {SHORTCUT_GROUPS.map((group) => (
                  <div key={group.title} style={{ marginTop: 8 }}>
                    <div style={{ color: t.text, fontWeight: 600, marginBottom: 3 }}>{group.title}</div>
                    {group.entries.map((entry) => (
                      <div key={entry.id} style={{ display: 'flex', flexWrap: 'wrap', columnGap: 8, rowGap: 2, justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ color: t.text }}>{entry.description}</span>
                        <kbd
                          style={{
                            fontFamily: EDITOR_FONTS.mono,
                            fontSize: 10,
                            color: t.text,
                            background: t.raised,
                            border: `1px solid ${t.controlBorder}`,
                            borderRadius: 3,
                            padding: '1px 4px',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {formatKey(entry.hotkey, { alternatesSeparator: ' / ' })}
                        </kbd>
                      </div>
                    ))}
                  </div>
                ))}
                {SHORTCUT_NOTE_GROUPS.map((group) => (
                  <div key={group.title} style={{ marginTop: 8 }}>
                    <div style={{ color: t.text, fontWeight: 600, marginBottom: 2 }}>{group.title}</div>
                    {group.lines.map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                  </div>
                ))}
              </div>
            </details>
          </div>
        )}

        {/* 状态浮层：词典加载进度 + 错误提示，不拦截画布交互 */}
        {(lexicon.busy || errors.length > 0) && (
          <div style={{ position: 'absolute', top: 10, left: '50%', transform: 'translateX(-50%)', zIndex: 9, width: 'min(92%, 560px)', display: 'flex', flexDirection: 'column', gap: 4, pointerEvents: 'none' }}>
            {lexicon.busy && (
              <div
                style={{
                  padding: '6px 10px',
                  fontSize: 11,
                  color: t.text,
                  background: t.popup,
                  border: `1px solid ${t.borderSubtle}`,
                  borderRadius: 6,
                  boxShadow: `0 4px 16px ${t.shadowPopup}`,
                }}
              >
                <div>{lexicon.text || '声库加载中…'}</div>
                <div style={{ height: 3, background: t.controlFill, borderRadius: 2, marginTop: 5, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: '38%', background: t.accent, animation: 'os-sweep 1.1s linear infinite' }} />
                </div>
              </div>
            )}
            {errors.map((line) => (
              <div
                key={line}
                style={{
                  padding: '6px 10px',
                  fontSize: 11,
                  color: t.statusError,
                  lineHeight: 1.45,
                  background: t.popup,
                  border: `1px solid ${withAlpha(t.statusError, 0.35)}`,
                  borderRadius: 6,
                  boxShadow: `0 4px 16px ${t.shadowPopup}`,
                }}
              >
                {line}
              </div>
            ))}
          </div>
        )}

        {/* MIDI 选轨浮层 */}
        {pending && (
          <div
            className="os-modal-backdrop"
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 30,
              display: 'grid',
              placeItems: 'center',
              padding: 16,
              background: t.overlayScrim,
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="选择导入的音符轨"
              style={{
                width: 'min(100%, 520px)',
                maxHeight: '90%',
                overflowY: 'auto',
                padding: 16,
                borderRadius: 8,
                background: t.popup,
                color: t.text,
                border: `1px solid ${t.borderSubtle}`,
                boxShadow: `0 16px 40px ${t.shadowPopup}, 0 4px 12px ${t.shadowPopup}`,
              }}
            >
              <strong style={{ fontSize: 13, fontWeight: 600, color: t.textEmphasis }}>
                选择导入的音符轨（{pending.name} · {pending.input.tempo} BPM · {pending.input.ticksPerBeat} PPQ）
              </strong>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 12 }}>
                {pending.input.tracks.map((track) => (
                  <button
                    key={track.index}
                    type="button"
                    className="os-btn"
                    style={{ height: 'auto', padding: '5px 10px', fontSize: 12 }}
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
                    type="button"
                    className="os-btn"
                    style={{
                      height: 'auto',
                      padding: '5px 10px',
                      fontSize: 12,
                      background: t.controlFillChecked,
                      color: t.textOnAccent,
                      borderColor: t.controlBorderChecked,
                      fontWeight: 600,
                    }}
                    title="把文件里所有音符轨落成多条人声轨"
                    onClick={() => {
                      studio.applyMidiTracks(pending.input);
                      setPending(null);
                    }}
                  >
                    导入全部音符轨（{pending.input.tracks.length} 轨）
                  </button>
                )}
                <button type="button" className="os-btn" style={{ height: 'auto', padding: '5px 10px', fontSize: 12, color: t.textSecondary }} onClick={() => setPending(null)}>取消</button>
              </div>
              {pending.input.warnings.length > 0 && (
                <p style={{ fontFamily: EDITOR_FONTS.mono, fontSize: 11, color: t.textSecondary, marginTop: 8, marginBottom: 0, lineHeight: 1.5 }}>
                  {pending.input.warnings.join('；')}
                </p>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
