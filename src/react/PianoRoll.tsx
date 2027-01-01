'use client';

/**
 * 钢琴窗视图层（react-konva）。
 *
 * 只做两件事：坐标 ↔ 数据、指针 → 编辑动作。状态全在 useScoreEditor。
 * 拖动期间用本地 draft 表达，松手才 commit 一次 —— 一次连续拖动 = 一步撤销。
 * 歌词画在音符矩形内部（不再单独占行）；画布底部是音素编辑 lane，
 * 块宽度 = 推理实际供值的音素时长（段内有效序列），拖共享边界即改音素时长。
 * 段视图的相对秒统一换算回绝对 tick（段起点 tick + 秒×网格），与音符网格共用坐标函数，缩放不漂移。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { KonvaEventObject } from 'konva/lib/Node';
import Konva from 'konva';
import { Group, Layer, Line, Rect, Stage, Text } from 'react-konva';
import { HotkeysProvider, defineHotkey, useHotkey, useHotkeys } from '@tanstack/react-hotkeys';
import type { Studio } from './use-score-editor';
import { AUTO_SNAP_MIN_PX } from './snap-grid';
import { NOTE_RESIZE_ZONE_PX, canStartNoteResize, type CanvasGestureHandler, type GesturePoint, type PianoOverlayContext, type PianoOverlaySpec } from './types';
import type { PhonemeBlock } from '../core/segment';
import { phonemeDisplayLabel, splitPhonemeTokenPrefix } from '../core/phoneme-token';
import { secToTick, tickToSec } from '../core/timeline';
import { CANVAS_SHORTCUTS, RESERVED_HOTKEYS, canvasShortcutRowOptions, type CanvasShortcutId } from './shortcuts';
import { useEditorTheme, notePaletteOf, phonemePaletteOf, baseColorOf, activeTrackColorIndex, crisp, withAlpha, EDITOR_FONTS } from './theme';

/** 视图动画：拖拽即时；非拖拽位移/出入场/编辑反馈走 Konva tween；缩放动画由 use-studio 的 rAF 逼近承载。 */
const ANIM_MOVE = 0.12;
const ANIM_FADE = 0.16;
const ANIM_FLASH = 0.22;
const GHOST_LIMIT = 40;
const FLASH_LIMIT = 20;
const EASE_OUT = Konva.Easings.EaseOut;

/** 左侧键位栏宽度 / 顶部标尺 / 段状态带 / 底部音素编辑 lane 的高度。 */
const LEFT = 64;
const RULER_H = 32;
const SEG_H = 4;
const GRID_TOP = RULER_H + SEG_H;
const LANE_H = 36;
const HANDLE_ZONE = 5;
const MAX_MIDI = 127;
const RESIZE_ZONE = NOTE_RESIZE_ZONE_PX;
const BLACK_KEY = new Set([1, 3, 6, 8, 10]);

interface Geom {
  start: number;
  length: number;
  midi: number;
}

type Drag =
  | { kind: 'move'; ids: string[]; anchor: string; anchorStart: number; anchorMidi: number; grab: number; dx: number; dy: number; moved: boolean; drawnId?: string }
  | { kind: 'resize'; id: string; endTick: number }
  | { kind: 'marquee'; fromTick: number; fromMidi: number; toTick: number; toMidi: number; additive: boolean }
  | { kind: 'phoneme'; segmentIndex: number; blockIndex: number; sec: number; grab: number }
  | { kind: 'phoneme-edge'; segmentIndex: number; edge: 'head' | 'tail'; sec: number; grab: number }
  /** FL 心智：右键/中键拖拽平移视图（从空白或键位栏发起，划过音符不删）。 */
  | { kind: 'pan'; baseScrollX: number; baseScrollY: number; startX: number; startY: number }
  /** 右键删除会话：按住右键划过音符连续删除。 */
  | { kind: 'erase' }
  /** 标尺按住拖动 scrub。 */
  | { kind: 'scrub' }
  | null;

/** 触屏专有手势（dragRef 状态机之外）：键位栏/音素 lane 滑动视作滚轮、双指捏合缩放。
 * 单指的音符选中/移动/平移/创建/框选/音素边界/scrub 复用 dragRef 与鼠标同一套提交路径。 */
type TouchGesture =
  | { kind: 'rows'; lastY: number; startY: number; midi: number; moved: boolean }
  | { kind: 'time'; lastX: number; startX: number; moved: boolean }
  | { kind: 'pinch'; dist: number }
  | null;

const clampMidi = (value: number): number => Math.min(MAX_MIDI, Math.max(0, Math.round(value)));

/** 触屏阈值：滑动手势生效位移 / 长按时长 / 捏合起效最小指距。 */
const TOUCH_SLOP = 8;
const LONG_PRESS_MS = 500;
const PINCH_MIN_DIST = 24;

/** TanStack Hotkeys scope：画布层常驻；菜单层独占，打开时挂起画布层。 */
const CANVAS_SCOPE = 'omni-score-canvas';
const MENU_SCOPE = 'omni-score-menu';

/** 删除退场的音符残影：按几何量存储，渲染时换算像素，视图变化时仍能对位。 */
interface GhostNoteModel {
  key: number;
  start: number;
  length: number;
  midi: number;
  fill: string;
  opacity: number;
  stroke: string;
  strokeWidth: number;
}

/** 松手/边界提交的一闪而过反馈。 */
interface FlashModel {
  key: number;
  kind: 'note' | 'line';
  start: number;
  length: number;
  midi: number;
  tick: number;
}

/** 音符最后一次渲染的视觉快照（供 ghost/flash 取色取形）。 */
interface NoteVisual {
  start: number;
  length: number;
  midi: number;
  fill: string;
  opacity: number;
  stroke: string;
  strokeWidth: number;
}

type PianoRollProps = {
  studio: Studio;
  rollRef?: RefObject<HTMLDivElement | null>;
  overlays?: PianoOverlaySpec[];
  gesture?: CanvasGestureHandler;
  noteOpacity?: number;
};

export default function PianoRoll(props: PianoRollProps) {
  return (
    <HotkeysProvider scope={CANVAS_SCOPE}>
      <PianoRollCanvas {...props} />
    </HotkeysProvider>
  );
}

function PianoRollCanvas({ studio, rollRef, overlays, gesture, noteOpacity = 1 }: PianoRollProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 960, h: 480 });
  const [drag, setDrag] = useState<Drag>(null);
  const [draft, setDraft] = useState<Map<string, Geom>>(new Map());
  const [focused, setFocused] = useState(false);
  const [ghosts, setGhosts] = useState<GhostNoteModel[]>([]);
  const [flashes, setFlashes] = useState<FlashModel[]>([]);
  const [activePianoKey, setActivePianoKey] = useState<number | null>(null);
  const [hoverHandleTick, setHoverHandleTick] = useState<number | null>(null);
  /** 音符操作菜单（点击/选择工具：桌面右键；点击工具触屏长按）。坐标为画布内像素。 */
  const [menu, setMenu] = useState<{ x: number; y: number; noteId: string } | null>(null);
  /** 音素序列右键重写浮层：锚定指针位置并夹在画布内。 */
  const [phonemeEdit, setPhonemeEdit] = useState<{
    carrierId: string;
    tokenIndex: number;
    initialToken: string;
    label: string;
    x: number;
    y: number;
  } | null>(null);
  const dragRef = useRef<Drag>(null);
  const gestureRef = useRef<CanvasGestureHandler | undefined>(gesture);
  gestureRef.current = gesture;
  const gestureCapturedRef = useRef(false);
  const gestureLastRef = useRef<GesturePoint | null>(null);
  const touchRef = useRef<TouchGesture>(null);
  const activePointers = useRef(new Map<number, { x: number; y: number }>());
  const longPress = useRef<{ timer: number; x: number; y: number; id: string } | null>(null);
  const overlayKey = useRef(0);
  const knownIds = useRef<Set<string> | null>(null);
  const visual = useRef(new Map<string, NoteVisual>());
  const lastViewKey = useRef<string | null>(null);
  const { view, doc, notes } = studio;
  const theme = useEditorTheme();
  const tokens = theme.tokens;
  const trackIdx = activeTrackColorIndex(theme, studio.activeTrackId, doc.tracks);
  const palette = useMemo(() => notePaletteOf(theme, trackIdx), [theme, trackIdx]);
  const phonemePalette = useMemo(() => phonemePaletteOf(theme, trackIdx), [theme, trackIdx]);
  const trackBaseColor = baseColorOf(theme, trackIdx);
  const selectedNoteBorder = palette.selectedBorder || tokens.accent;
  const mutedNoteText = palette.mutedText || tokens.textSecondary;
  const px = view.pxPerTick;
  const rowH = view.rowHeight;
  const ppq = doc.ticksPerBeat;
  const gridH = Math.max(80, size.h - GRID_TOP - LANE_H);
  const gridBottom = size.h - LANE_H;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const sync = (): void => {
      const next = { w: Math.max(320, host.clientWidth), h: Math.max(280, host.clientHeight) };
      setSize(next);
      studio.setRollViewport({ gridW: next.w - LEFT, gridH: Math.max(80, next.h - GRID_TOP - LANE_H) });
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 歌词编辑点外自动退出：编辑开着时点击编辑框（含候选拼音按钮）以外的任何位置都关
  // 编辑——document 捕获阶段 pointerdown 兜底画布外的豁免区（transport/工具栏编辑组/
  // 预览区的 data-keep-selection）与 main 之外的顶栏。只关编辑不动选区，豁免区原本
  // 的"不清选区"语义不受影响；监听 pointer 而非 mouse 是因为触屏画布 pointerdown
  // preventDefault 会阻断兼容鼠标事件。画布内点空白/其他音符的原生失焦链路不变，
  // 本监听先行只关编辑，后续 Konva 路径照常（幂等）。
  useEffect(() => {
    if (!studio.editing) return undefined;
    const setEditing = studio.setEditing;
    const onPointerDown = (e: PointerEvent): void => {
      if (e.target instanceof HTMLElement && e.target.closest('[data-lyric-editor]')) return;
      setEditing(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [studio.editing, studio.setEditing]);

  // ── 坐标 ──
  const xOf = (tick: number): number => LEFT + tick * px - view.scrollX;
  const yOf = (midi: number): number => GRID_TOP + (MAX_MIDI - midi) * rowH - view.scrollY;
  const tickAt = (x: number): number => (x - LEFT + view.scrollX) / px;
  const midiAt = (y: number): number => MAX_MIDI - Math.floor((y - GRID_TOP + view.scrollY) / rowH);
  const spanTick = notes.reduce((max, note) => Math.max(max, note.start + note.length), 0);
  const clampScroll = (next: Partial<{ scrollX: number; scrollY: number }>): void => {
    studio.setView((prev) => ({
      ...prev,
      scrollX: next.scrollX === undefined ? prev.scrollX : Math.max(0, Math.min(Math.max(0, spanTick * px - (size.w - LEFT)), next.scrollX)),
      scrollY: next.scrollY === undefined ? prev.scrollY : Math.max(0, Math.min(Math.max(0, 128 * rowH - gridH), next.scrollY)),
    }));
  };

  // ── 视口范围（虚拟化：只画看得见的面板行、拍线、音符、音节） ──
  const viewport = useMemo(() => {
    const fromTick = Math.max(0, Math.floor(view.scrollX / px) - 1);
    const toTick = Math.ceil((view.scrollX + size.w - LEFT) / px) + 1;
    const topRow = Math.max(0, Math.floor(view.scrollY / rowH));
    const bottomRow = Math.min(127, topRow + Math.ceil(gridH / rowH) + 1);
    return { fromTick, toTick, midiHigh: MAX_MIDI - topRow, midiLow: MAX_MIDI - bottomRow };
  }, [px, rowH, view.scrollX, view.scrollY, size.w, gridH]);

  const beats = useMemo(() => {
    const items: Array<{ tick: number; bar: boolean; label: boolean }> = [];
    for (let tick = Math.floor(viewport.fromTick / ppq) * ppq; tick <= viewport.toTick; tick += ppq) {
      const beat = Math.round(tick / ppq);
      items.push({ tick, bar: beat % 4 === 0, label: beat % 16 === 0 });
    }
    return items;
  }, [ppq, viewport]);

  /** 细分吸附线（纯展示）：步长 ppq / view.snap（自动吸附开启时即当前吸附步长），间距过密时省略。 */
  const subdivisions = useMemo(() => {
    const step = view.snap > 0 ? ppq / view.snap : 0;
    if (step <= 0 || step * px < AUTO_SNAP_MIN_PX) return [];
    const items: number[] = [];
    for (let tick = Math.floor(viewport.fromTick / step) * step; tick <= viewport.toTick; tick += step) {
      items.push(tick);
    }
    return items;
  }, [ppq, view.snap, px, viewport]);

  const rows = useMemo(() => {
    const items: Array<{ midi: number; y: number; black: boolean }> = [];
    for (let midi = viewport.midiLow; midi <= viewport.midiHigh; midi += 1) {
      items.push({ midi, y: GRID_TOP + (MAX_MIDI - midi) * rowH - view.scrollY, black: BLACK_KEY.has(midi % 12) });
    }
    return items;
  }, [viewport, rowH, view.scrollY]);

  /** 段视图（相对秒）→ 绝对 tick：段起点 + 秒折算。
   * 拖拽音素边界期间，受影响段的块时序用本地 live 值重排（松手才提交）。 */
  const offset = (segmentStartTick: number, sec: number): number => segmentStartTick + secToTick(sec, doc.tempo, ppq);
  const phonemeCells = useMemo(() => {
    const live = drag?.kind === 'phoneme' ? drag : null;
    const liveEdge = drag?.kind === 'phoneme-edge' ? drag : null;
    const cells: Array<{
      from: number;
      to: number;
      block: PhonemeBlock;
      tokenIndex: number;
      unitLanguage?: string;
      dragging: boolean;
    }> = [];
    for (const item of studio.views) {
      const blocks = item.blocks;
      const bi = live && live.segmentIndex === item.segment.index ? live.blockIndex : -1;
      const boundary = bi >= 0 ? item.boundaries[bi] : undefined;
      const livePos = bi >= 0 && boundary && !boundary.locked
        ? Math.min(Math.max(live!.sec, boundary.minPositionSec), boundary.maxPositionSec)
        : null;
      const edgeBoundary = liveEdge && liveEdge.segmentIndex === item.segment.index
        ? (liveEdge.edge === 'head' ? item.headBoundary : item.tailBoundary)
        : undefined;
      const liveEdgePos = edgeBoundary && !edgeBoundary.locked
        ? Math.min(Math.max(liveEdge!.sec, edgeBoundary.minPositionSec), edgeBoundary.maxPositionSec)
        : null;
      let startSec = blocks[0]?.startSec ?? 0;
      let currentGroup = -1;
      let localIndex = 0;
      for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i]!;
        if (block.groupIndex !== currentGroup) {
          currentGroup = block.groupIndex;
          localIndex = 0;
        }
        const tokenIndex = localIndex;
        localIndex += 1;
        const cellStartSec = i === 0 && liveEdgePos !== null && liveEdge?.edge === 'head' ? liveEdgePos : startSec;
        const baseEnd = i < blocks.length - 1
          ? item.boundaries[i]?.positionSec ?? startSec + block.durSec
          : block.startSec + block.durSec;
        const endSec = i === blocks.length - 1 && liveEdgePos !== null && liveEdge?.edge === 'tail'
          ? liveEdgePos
          : i === bi && livePos !== null ? livePos : baseEnd;
        const edgeDragging = liveEdgePos !== null && ((liveEdge?.edge === 'head' && i === 0) || (liveEdge?.edge === 'tail' && i === blocks.length - 1));
        cells.push({
          from: offset(item.segment.startTick, cellStartSec),
          to: offset(item.segment.startTick, endSec),
          block,
          tokenIndex,
          unitLanguage: item.payload.syllables[block.groupIndex]?.language,
          dragging: edgeDragging || (bi >= 0 && (i === bi || i === bi + 1)),
        });
        startSec = endSec;
      }
    }
    return cells;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studio.views, drag, doc.tempo, ppq]);

  const playheadTick = secToTick(studio.playhead, doc.tempo, ppq);
  /** 拖动音素边界时，当前共享边界/首尾边缘的绝对 tick（高亮线位置）。 */
  const draggingBoundary = useMemo(() => {
    if (drag?.kind === 'phoneme-edge') {
      const item = studio.views.find((v) => v.segment.index === drag.segmentIndex);
      const boundary = item ? (drag.edge === 'head' ? item.headBoundary : item.tailBoundary) : undefined;
      if (!item || !boundary || boundary.locked) return null;
      const pos = Math.min(Math.max(drag.sec, boundary.minPositionSec), boundary.maxPositionSec);
      return offset(item.segment.startTick, pos);
    }
    if (drag?.kind !== 'phoneme') return null;
    const item = studio.views.find((v) => v.segment.index === drag.segmentIndex);
    const boundary = item?.boundaries[drag.blockIndex];
    if (!item || !boundary || boundary.locked) return null;
    const pos = Math.min(Math.max(drag.sec, boundary.minPositionSec), boundary.maxPositionSec);
    return offset(item.segment.startTick, pos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studio.views, drag]);
  const notesShown = useMemo(
    () =>
      notes
        .map((note) => (draft.has(note.id) ? { ...note, ...draft.get(note.id)! } : note))
        .filter((note) => note.start + note.length >= viewport.fromTick && note.start <= viewport.toTick),
    [notes, draft, viewport],
  );

  // ── 视图变换：滚动即时套用；缩放由 use-studio 逐帧动画推进（viewKey 每帧变化 → 音符即时落位，不叠 tween）──
  const viewKey = `${px}|${rowH}|${view.scrollX}|${view.scrollY}`;
  const viewChanged = lastViewKey.current !== null && lastViewKey.current !== viewKey;
  useEffect(() => {
    lastViewKey.current = viewKey;
  });

  // 出入场 diff：对 doc 全量 id 集合对比，虚拟化滚入视口的音符不算"出现"，不误触发淡入
  const enterSet = useMemo(() => {
    const prev = knownIds.current;
    if (!prev) return new Set<string>();
    const added = new Set<string>();
    for (const note of notes) if (!prev.has(note.id)) added.add(note.id);
    return added;
  }, [notes]);

  useEffect(() => {
    const prev = knownIds.current;
    const alive = new Set<string>();
    for (const note of notes) alive.add(note.id);
    knownIds.current = alive;
    if (!prev) return;
    for (const id of prev) {
      if (alive.has(id)) continue;
      const snap = visual.current.get(id);
      if (!snap) continue;
      const key = ++overlayKey.current;
      setGhosts((items) => [...items, { key, ...snap }].slice(-GHOST_LIMIT));
    }
    for (const id of [...visual.current.keys()]) if (!alive.has(id)) visual.current.delete(id);
  }, [notes]);

  const pushFlash = (flash: Omit<FlashModel, 'key'>): void => {
    const key = ++overlayKey.current;
    setFlashes((items) => [...items, { ...flash, key }].slice(-FLASH_LIMIT));
  };

  // 播放时自动跟随播放头
  useEffect(() => {
    if (!studio.playing) return;
    const x = LEFT + playheadTick * px - view.scrollX;
    if (x > size.w - 90 || x < LEFT + 6) clampScroll({ scrollX: playheadTick * px - (size.w - LEFT) * 0.2 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playheadTick]);

  const snapUnit = (): number => (view.snap > 0 ? Math.max(1, ppq / view.snap) : 30);
  const pointOf = (e: KonvaEventObject<MouseEvent | PointerEvent>): { x: number; y: number } | null =>
    e.target.getStage()?.getPointerPosition() ?? null;
  /** React style 之外的动态 cursor 改写（hover/拖拽）结束时统一回到这个基准。 */
  const baseCursor = view.tool === 'draw' ? 'crosshair' : 'default';
  const gestureActive = gesture?.active === true;

  const gesturePointOf = (
    e: KonvaEventObject<MouseEvent | PointerEvent>,
    point: { x: number; y: number },
  ): GesturePoint => ({
    x: point.x,
    y: point.y,
    tick: tickAt(point.x),
    midi: MAX_MIDI - (point.y - GRID_TOP + view.scrollY) / rowH,
    inGrid: point.x >= LEFT && point.x <= size.w && point.y >= GRID_TOP && point.y <= GRID_TOP + gridH,
    button: e.evt.button,
    shift: e.evt.shiftKey,
    ctrl: e.evt.ctrlKey,
    meta: e.evt.metaKey,
    alt: e.evt.altKey,
  });

  /** 询问宿主是否接管本次按下；接管后记录捕获，后续 move/up 只路由给宿主。 */
  const tryGestureDown = (
    e: KonvaEventObject<MouseEvent | PointerEvent>,
    point: { x: number; y: number },
  ): boolean => {
    const handler = gestureRef.current;
    if (!handler?.active) return false;
    const gp = gesturePointOf(e, point);
    if (!handler.onDown(gp, studio)) return false;
    gestureCapturedRef.current = true;
    gestureLastRef.current = gp;
    return true;
  };

  const gestureMoveAt = (
    e: KonvaEventObject<MouseEvent | PointerEvent>,
    point: { x: number; y: number },
  ): void => {
    const gp = gesturePointOf(e, point);
    gestureLastRef.current = gp;
    gestureRef.current?.onMove?.(gp, studio);
  };

  const finishGesture = (
    e: KonvaEventObject<MouseEvent | PointerEvent>,
    cancelled = false,
  ): void => {
    gestureCapturedRef.current = false;
    const handler = gestureRef.current;
    const point = pointOf(e);
    const gp = point ? gesturePointOf(e, point) : gestureLastRef.current;
    gestureLastRef.current = null;
    if (cancelled) {
      handler?.onCancel?.();
      return;
    }
    if (gp) handler?.onUp?.(gp, studio);
  };

  /** 指针锚定的水平缩放（Ctrl+滚轮 / 标尺与 lane 上滚轮共用）：目标与锚点交给 studio 动画器。 */
  const zoomHorizontal = (point: { x: number; y: number } | null, deltaY: number): void => {
    const anchorTick = point ? tickAt(point.x) : view.scrollX / px;
    const offsetLeft = point ? point.x - LEFT : size.w * 0.4;
    studio.zoomTime(Math.exp(-deltaY * 0.0016), anchorTick, offsetLeft);
  };

  /** 指针行锚定的行高缩放（Alt+滚轮 / 键位栏上滚轮共用）：缩放后锚点内容仍留在指针下。 */
  const zoomVertical = (point: { x: number; y: number } | null, deltaY: number): void => {
    const anchorMidi = point
      ? MAX_MIDI - (point.y - GRID_TOP + view.scrollY) / rowH
      : MAX_MIDI - (view.scrollY + gridH / 2) / rowH;
    const offsetTop = point ? point.y - GRID_TOP : gridH / 2;
    studio.zoomRows(Math.exp(-deltaY * 0.0016), anchorMidi, offsetTop);
  };

  const startPan = (point: { x: number; y: number }, e?: KonvaEventObject<MouseEvent | PointerEvent>): void => {
    studio.stopViewAnim();
    const evt = e?.evt;
    if (evt && 'button' in evt && evt.button === 1) evt.preventDefault();
    const stage = e ? e.target.getStage() : null;
    if (stage) stage.container().style.cursor = 'grabbing';
    dragRef.current = { kind: 'pan', baseScrollX: view.scrollX, baseScrollY: view.scrollY, startX: point.x, startY: point.y };
  };

  /** hover 光标：任何工具下只要本次按下会进入右缘改时值，就显示左右箭头。 */
  const updateNoteCursor = (e: KonvaEventObject<MouseEvent>, note: { id: string; start: number; length: number }): void => {
    if (dragRef.current || gestureActive) return;
    const stage = e.target.getStage();
    const point = pointOf(e);
    if (!stage || !point) return;
    const rightEdge = LEFT + (note.start + note.length) * px - view.scrollX;
    const resize = canStartNoteResize({
      pointX: point.x,
      rightEdge,
      resizeZonePx: RESIZE_ZONE,
      selectionSize: studio.selection.size,
      noteSelected: studio.selection.has(note.id),
      additive: e.evt.shiftKey || e.evt.ctrlKey || e.evt.metaKey,
    });
    stage.container().style.cursor = resize ? 'ew-resize' : baseCursor;
  };

  /** 左键/单指按下音符的公共路径：选中 → 右缘 resize 或整体 move 拖拽。 */
  const noteDownAction = (id: string, point: { x: number; y: number }, additive: boolean): void => {
    const note = notes.find((item) => item.id === id);
    if (!note) return;
    const rightEdge = LEFT + (note.start + note.length) * px - view.scrollX;
    const resize = canStartNoteResize({
      pointX: point.x,
      rightEdge,
      resizeZonePx: RESIZE_ZONE,
      selectionSize: studio.selection.size,
      noteSelected: studio.selection.has(id),
      additive,
    });
    let selected = studio.selection;
    if (additive) {
      const next = new Set(selected);
      if (next.has(id) && next.size > 1) next.delete(id);
      else next.add(id);
      studio.setSelection(next);
      selected = next;
      if (!next.has(id)) return;
    } else if (!selected.has(id)) {
      studio.setSelection(new Set([id]));
      selected = new Set([id]);
      // 焦点转移到新音符：旧音符的歌词编辑面板随之关闭
      if (studio.editing && studio.editing.id !== id) studio.setEditing(null);
    }
    if (resize && selected.size === 1) {
      const endTick = Math.max(note.start + 1, studio.snapFor(tickAt(point.x)));
      const live: Drag = { kind: 'resize', id, endTick };
      dragRef.current = live;
      setDrag(live);
      setDraft(new Map([[id, { start: note.start, length: endTick - note.start, midi: note.midi }]]));
      return;
    }
    const live: Drag = { kind: 'move', ids: [...selected], anchor: id, anchorStart: note.start, anchorMidi: note.midi, grab: tickAt(point.x) - note.start, dx: 0, dy: 0, moved: false };
    dragRef.current = live;
    setDrag(live);
    const base = new Map<string, Geom>();
    for (const item of notes) if (selected.has(item.id)) base.set(item.id, { start: item.start, length: item.length, midi: item.midi });
    setDraft(base);
  };

  /** 点击工具的音符操作菜单。菜单锚定指针位置并夹在画布内（右缘预留填词视图宽度 190）。 */
  const openMenu = (noteId: string, point: { x: number; y: number }): void => {
    setMenu({
      x: Math.min(Math.max(8, point.x), size.w - 190),
      y: Math.min(Math.max(GRID_TOP + 4, point.y), size.h - 150),
      noteId,
    });
  };

  const clearLongPress = (): void => {
    if (longPress.current) {
      window.clearTimeout(longPress.current.timer);
      longPress.current = null;
    }
  };

  const onNoteDown = (e: KonvaEventObject<MouseEvent>, id: string): void => {
    e.cancelBubble = true;
    const point = pointOf(e);
    if (!point) return;
    if (e.evt.button === 1) {
      startPan(point, e);
      return;
    }
    if (e.evt.button === 2) {
      if (view.tool !== 'draw') {
        // 点击/选择工具：右键 = 音符操作菜单（未选中先聚焦；已选中保留选区以操作整个选区）
        if (!studio.selection.has(id)) studio.setSelection(new Set([id]));
        openMenu(id, point);
        return;
      }
      studio.removeNotes([id]);
      dragRef.current = { kind: 'erase' };
      return;
    }
    noteDownAction(id, point, e.evt.shiftKey || e.evt.ctrlKey || e.evt.metaKey);
  };

  /** lane 手柄按下：仅左键发起边界拖拽；右键吞掉不进入平移，也不误拖边界。 */
  const onLaneDown = (e: KonvaEventObject<MouseEvent>, segmentIndex: number, segmentStartTick: number, blockIndex: number): void => {
    if (e.evt.button !== 0) {
      if (e.evt.button === 2) e.cancelBubble = true;
      return;
    }
    e.cancelBubble = true;
    setMenu(null);
    setPhonemeEdit(null);
    const point = pointOf(e);
    if (!point) return;
    laneDownAt(point, segmentIndex, segmentStartTick, blockIndex);
  };

  const laneDownAt = (point: { x: number; y: number }, segmentIndex: number, segmentStartTick: number, blockIndex: number): void => {
    const item = studio.views.find((v) => v.segment.index === segmentIndex);
    const left = item?.blocks[blockIndex];
    const right = item?.blocks[blockIndex + 1];
    const boundary = item?.boundaries[blockIndex];
    if (!item || !left || !right || !boundary || boundary.locked) return;
    // 抓住边界本身：按下记录指针相对边界的偏移（grab），按下不吸附不跳变；
    // 拖动中边界 = clamp(指针 + grab)，指针超出可动范围时边界钉在极限，松手落点与高亮线一致
    const pointerSec = tickToSec(Math.max(0, tickAt(point.x)) - segmentStartTick, doc.tempo, ppq);
    const boundarySec = boundary.positionSec;
    const live: Drag = { kind: 'phoneme', segmentIndex, blockIndex, sec: boundarySec, grab: boundarySec - pointerSec };
    dragRef.current = live;
    setDrag(live);
  };

  const onLaneEdgeDown = (e: KonvaEventObject<MouseEvent>, segmentIndex: number, edge: 'head' | 'tail'): void => {
    if (e.evt.button !== 0) {
      if (e.evt.button === 2) e.cancelBubble = true;
      return;
    }
    e.cancelBubble = true;
    setMenu(null);
    setPhonemeEdit(null);
    const point = pointOf(e);
    if (!point) return;
    laneEdgeDownAt(point, segmentIndex, edge);
  };

  const laneEdgeDownAt = (point: { x: number; y: number }, segmentIndex: number, edge: 'head' | 'tail'): void => {
    const item = studio.views.find((v) => v.segment.index === segmentIndex);
    const boundary = item ? (edge === 'head' ? item.headBoundary : item.tailBoundary) : undefined;
    if (!item || !boundary || boundary.locked) return;
    const pointerSec = tickToSec(Math.max(0, tickAt(point.x)) - item.segment.startTick, doc.tempo, ppq);
    const boundarySec = boundary.positionSec;
    const live: Drag = { kind: 'phoneme-edge', segmentIndex, edge, sec: boundarySec, grab: boundarySec - pointerSec };
    dragRef.current = live;
    setDrag(live);
  };

  const onStageDown = (e: KonvaEventObject<MouseEvent>): void => {
    const point = pointOf(e);
    if (!point) return;
    setMenu(null);
    setPhonemeEdit(null);
    if (tryGestureDown(e, point)) {
      e.evt.preventDefault();
      return;
    }
    if (e.evt.button === 1 || e.evt.button === 2) {
      startPan(point, e);
      return;
    }
    stageDownAt(point, e.evt.shiftKey || e.evt.ctrlKey || e.evt.metaKey, e.evt.ctrlKey || e.evt.metaKey);
  };

  /** 网格/标尺/状态带的空白按下（鼠标左键与触屏单指共用；右键/中键已在入口转为平移）。
   * ctrlDrag：按住 Ctrl/Cmd 拖动 = 框选音符（追加选区），覆盖 tap 的平移与 draw 的画音符。 */
  const stageDownAt = (point: { x: number; y: number }, additive: boolean, ctrlDrag = false): void => {
    if (point.y >= size.h - LANE_H) {
      // 音素 lane 空白点击：同样视为"非音符区域"，取消选中
      studio.resetFocus();
      return;
    }
    if (point.y < GRID_TOP) {
      if (point.y <= RULER_H) {
        // 标尺区点击 = seek（秒从时间轴 0 起，与段排程基准一致），按住拖动 scrub
        studio.seek(tickToSec(Math.max(0, tickAt(point.x)), doc.tempo, ppq));
        studio.resetFocus();
        dragRef.current = { kind: 'scrub' };
      } else {
        studio.resetFocus();
      }
      return;
    }
    const raw = tickAt(point.x);
    const midi = clampMidi(midiAt(point.y));
    if (view.tool === 'draw' && !ctrlDrag) {
      // 按下即创建（长度跟随最近 resize 过的音符，默认四分之一音符），按住拖动 = 移动刚画的音符；
      // 时长调整只经音符右缘 resize（松手后进行）
      const snapped = Math.max(0, studio.snapFor(raw));
      const created = studio.createNote(snapped, midi);
      const live: Drag = { kind: 'move', ids: [created.id], anchor: created.id, anchorStart: created.start, anchorMidi: created.midi, grab: raw - snapped, dx: 0, dy: 0, moved: false, drawnId: created.id };
      dragRef.current = live;
      setDrag(live);
      setDraft(new Map([[created.id, { start: created.start, length: created.length, midi: created.midi }]]));
      return;
    }
    if (view.tool === 'tap' && !ctrlDrag) {
      // 点击工具：空白处点击重置音符焦点，拖拽仍平移画布；按住 Ctrl/Cmd 拖动 = 追加框选
      if (!additive) studio.resetFocus();
      startPan(point);
      return;
    }
    const live: Drag = { kind: 'marquee', fromTick: raw, fromMidi: midi, toTick: raw, toMidi: midi, additive };
    dragRef.current = live;
    setDrag(live);
    if (!additive) {
      studio.resetFocus();
    }
  };

  const onStageMove = (e: KonvaEventObject<MouseEvent>): void => {
    const point = pointOf(e);
    if (!point) return;
    if (gestureCapturedRef.current) {
      gestureMoveAt(e, point);
      return;
    }
    if (!dragRef.current) return;
    dragMoveAt(point);
  };

  /** 拖拽推进（鼠标 mousemove 与触屏 pointermove 共用；draft 更新，松手才提交）。 */
  const dragMoveAt = (point: { x: number; y: number }): void => {
    const current = dragRef.current;
    if (!current) return;
    const raw = tickAt(point.x);
    if (current.kind === 'pan') {
      clampScroll({ scrollX: current.baseScrollX - (point.x - current.startX), scrollY: current.baseScrollY - (point.y - current.startY) });
      return;
    }
    if (current.kind === 'scrub') {
      studio.seek(tickToSec(Math.max(0, tickAt(point.x)), doc.tempo, ppq));
      return;
    }
    if (current.kind === 'erase') return;
    if (current.kind === 'resize') {
      const note = notes.find((item) => item.id === current.id);
      if (!note) return;
      const endTick = Math.max(note.start + 1, studio.snapFor(raw));
      const next: Drag = { ...current, endTick };
      dragRef.current = next;
      setDraft(new Map([[current.id, { start: note.start, length: endTick - note.start, midi: note.midi }]]));
      return;
    }
    if (current.kind === 'marquee') {
      const next: Drag = { ...current, toTick: raw, toMidi: clampMidi(midiAt(point.y)) };
      dragRef.current = next;
      setDrag(next);
      return;
    }
    if (current.kind === 'phoneme') {
      const item = studio.views.find((v) => v.segment.index === current.segmentIndex);
      const boundary = item?.boundaries[current.blockIndex];
      if (!item || !boundary || boundary.locked) return;
      const sec = Math.min(
        Math.max(tickToSec(Math.max(0, raw) - item.segment.startTick, doc.tempo, ppq) + current.grab, boundary.minPositionSec),
        boundary.maxPositionSec,
      );
      const next: Drag = { ...current, sec };
      dragRef.current = next;
      setDrag(next);
      return;
    }
    if (current.kind === 'phoneme-edge') {
      const item = studio.views.find((v) => v.segment.index === current.segmentIndex);
      const boundary = item ? (current.edge === 'head' ? item.headBoundary : item.tailBoundary) : undefined;
      if (!item || !boundary || boundary.locked) return;
      const sec = Math.min(
        Math.max(tickToSec(Math.max(0, raw) - item.segment.startTick, doc.tempo, ppq) + current.grab, boundary.minPositionSec),
        boundary.maxPositionSec,
      );
      const next: Drag = { ...current, sec };
      dragRef.current = next;
      setDrag(next);
      return;
    }
    const target = Math.max(0, studio.snapFor(raw - current.grab));
    const dx = target - current.anchorStart;
    const dy = clampMidi(midiAt(point.y)) - current.anchorMidi;
    if (dx === current.dx && dy === current.dy) return;
    const next: Drag = { ...current, dx, dy, moved: true };
    dragRef.current = next;
    setDraft((prev) => {
      const moved = new Map<string, Geom>();
      for (const [id, item] of prev) {
        moved.set(id, { start: Math.max(0, item.start + (dx - current.dx)), length: item.length, midi: clampMidi(item.midi + (dy - current.dy)) });
      }
      return moved;
    });
  };

  const onStageUp = (e: KonvaEventObject<MouseEvent>): void => {
    if (gestureCapturedRef.current) {
      finishGesture(e);
      setActivePianoKey(null);
      return;
    }
    dragUpAt(e);
    setActivePianoKey(null);
  };

  /** 拖拽收尾提交（鼠标 mouseup 与触屏 pointerup 共用）。 */
  const dragUpAt = (e: KonvaEventObject<MouseEvent | PointerEvent>): void => {
    const current = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    setDraft(new Map());
    if (current?.kind === 'pan' || current?.kind === 'erase') {
      const stage = e.target.getStage();
      if (stage) stage.container().style.cursor = baseCursor;
    }
    if (!current) return;
    if (current.kind === 'pan' || current.kind === 'scrub' || current.kind === 'erase') return;
    if (current.kind === 'move') {
      const anchorSnap = visual.current.get(current.anchor);
      if (anchorSnap) pushFlash({ kind: 'note', start: anchorSnap.start, length: anchorSnap.length, midi: anchorSnap.midi, tick: 0 });
      if (current.moved) {
        studio.patchNotes(new Set(current.ids), (note) => ({ ...note, start: Math.max(0, note.start + current.dx), midi: clampMidi(note.midi + current.dy) }));
        if (current.dy) studio.audition(clampMidi(current.anchorMidi + current.dy));
      }
      return;
    }
    if (current.kind === 'resize') {
      const snap = visual.current.get(current.id);
      if (snap) pushFlash({ kind: 'note', start: snap.start, length: snap.length, midi: snap.midi, tick: 0 });
      studio.resizeNote(current.id, current.endTick);
      const stage = e.target.getStage();
      if (stage) stage.container().style.cursor = baseCursor;
      return;
    }
    if (current.kind === 'marquee') {
      studio.selectBox(current.fromTick, current.toTick, current.fromMidi, current.toMidi, current.additive);
      return;
    }
    if (current.kind === 'phoneme') {
      studio.adjustPhonemeBoundary(current.segmentIndex, current.blockIndex, current.sec);
      const item = studio.views.find((v) => v.segment.index === current.segmentIndex);
      if (item) pushFlash({ kind: 'line', start: 0, length: 0, midi: 0, tick: offset(item.segment.startTick, current.sec) });
      return;
    }
    if (current.kind === 'phoneme-edge') {
      studio.adjustPhonemeEdgeBoundary(current.segmentIndex, current.edge, current.sec);
      const item = studio.views.find((v) => v.segment.index === current.segmentIndex);
      if (item) pushFlash({ kind: 'line', start: 0, length: 0, midi: 0, tick: offset(item.segment.startTick, current.sec) });
      return;
    }
  };

  /** 区域感知滚轮（FL 心智）：标尺/音素 lane 上 = 时间轴缩放；键位栏上 = 行高缩放；
   * 网格上 Ctrl = 水平缩放、Alt = 垂直缩放、Shift = 横滚、默认 = 双轴滚动（缩放/滚动均走动画）。 */
  const onWheel = (e: KonvaEventObject<WheelEvent>): void => {
    e.evt.preventDefault();
    const point = pointOf(e);
    if (!point) return;
    if (point.y <= RULER_H || point.y >= size.h - LANE_H) {
      zoomHorizontal(point, e.evt.deltaY);
      return;
    }
    if (point.x <= LEFT) {
      zoomVertical(point, e.evt.deltaY);
      return;
    }
    if (e.evt.ctrlKey || e.evt.metaKey) {
      zoomHorizontal(point, e.evt.deltaY);
      return;
    }
    if (e.evt.altKey) {
      zoomVertical(point, e.evt.deltaY);
      return;
    }
    studio.scrollBy(e.evt.shiftKey ? e.evt.deltaY : e.evt.deltaX, e.evt.shiftKey ? 0 : e.evt.deltaY);
  };

  // ── 触屏（pointer 事件，pointerType ≠ mouse）：单指复用 dragRef 与鼠标同一套提交路径；
  // 键位栏/音素 lane 滑动视作滚轮（行高/时间缩放）；双指捏合同时缩放时间轴与行高；
  // 点击工具下音符长按弹操作菜单。pointerdown preventDefault 阻断浏览器兼容鼠标事件
  // 与页面手势（host 另有 touch-action: none）。 ──
  const isTouchPointer = (e: KonvaEventObject<PointerEvent>): boolean => e.evt.pointerType !== 'mouse';

  const pinchDist = (): number => {
    const pts = [...activePointers.current.values()];
    return pts.length >= 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
  };

  const pinchMid = (): { x: number; y: number } => {
    const pts = [...activePointers.current.values()];
    return { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
  };

  /** 第二指落下：终止单指手势草稿（未提交直接丢弃）与长按，接管为捏合缩放。 */
  const beginPinch = (point: { x: number; y: number }, pointerId: number): void => {
    clearLongPress();
    dragRef.current = null;
    setDrag(null);
    setDraft(new Map());
    setActivePianoKey(null);
    studio.noteOff();
    activePointers.current.set(pointerId, point);
    touchRef.current = { kind: 'pinch', dist: pinchDist() };
  };

  /** 触屏音符上单指按下：行为同鼠标左键；点击工具叠加长按菜单。 */
  const onNotePointerDown = (e: KonvaEventObject<PointerEvent>, id: string): void => {
    if (!isTouchPointer(e)) return;
    e.cancelBubble = true;
    e.evt.preventDefault();
    const point = pointOf(e);
    if (!point) return;
    setMenu(null);
    activePointers.current.set(e.evt.pointerId, point);
    if (activePointers.current.size >= 2) {
      beginPinch(point, e.evt.pointerId);
      return;
    }
    hostRef.current?.focus();
    noteDownAction(id, point, false);
    if (view.tool === 'tap') {
      clearLongPress();
      longPress.current = {
        timer: window.setTimeout(() => {
          longPress.current = null;
          // 长按成立：丢弃已建立的拖拽草稿，后续 move 不再拖动音符
          dragRef.current = null;
          setDrag(null);
          setDraft(new Map());
          openMenu(id, point);
        }, LONG_PRESS_MS),
        x: point.x,
        y: point.y,
        id,
      };
    }
  };

  /** 触屏 lane 手柄按下：与鼠标同一音素边界拖拽（cancelBubble 避免落进 lane 滑动手势）。 */
  const onLanePointerDown = (e: KonvaEventObject<PointerEvent>, segmentIndex: number, segmentStartTick: number, blockIndex: number): void => {
    if (!isTouchPointer(e)) return;
    e.cancelBubble = true;
    e.evt.preventDefault();
    const point = pointOf(e);
    if (!point) return;
    setMenu(null);
    activePointers.current.set(e.evt.pointerId, point);
    if (activePointers.current.size >= 2) {
      beginPinch(point, e.evt.pointerId);
      return;
    }
    hostRef.current?.focus();
    laneDownAt(point, segmentIndex, segmentStartTick, blockIndex);
  };

  const onLaneEdgePointerDown = (e: KonvaEventObject<PointerEvent>, segmentIndex: number, edge: 'head' | 'tail'): void => {
    if (!isTouchPointer(e)) return;
    e.cancelBubble = true;
    e.evt.preventDefault();
    const point = pointOf(e);
    if (!point) return;
    setMenu(null);
    setPhonemeEdit(null);
    activePointers.current.set(e.evt.pointerId, point);
    if (activePointers.current.size >= 2) {
      beginPinch(point, e.evt.pointerId);
      return;
    }
    hostRef.current?.focus();
    laneEdgeDownAt(point, segmentIndex, edge);
  };

  const onStagePointerDown = (e: KonvaEventObject<PointerEvent>): void => {
    if (!isTouchPointer(e)) return;
    e.evt.preventDefault();
    const point = pointOf(e);
    if (!point) return;
    setMenu(null);
    if (activePointers.current.size === 0 && tryGestureDown(e, point)) {
      hostRef.current?.focus();
      return;
    }
    activePointers.current.set(e.evt.pointerId, point);
    if (activePointers.current.size >= 2) {
      beginPinch(point, e.evt.pointerId);
      return;
    }
    hostRef.current?.focus();
    if (point.y < GRID_TOP) {
      // 标尺/段状态带：保留现有 seek/scrub 语义（播放头相关本轮不动）
      stageDownAt(point, false);
      return;
    }
    if (point.x <= LEFT) {
      // 键位栏：按下即持续发声直到抬指；滑动视作滚轮 = 行高缩放（发声取消）
      const midi = clampMidi(midiAt(point.y));
      touchRef.current = { kind: 'rows', lastY: point.y, startY: point.y, midi, moved: false };
      setActivePianoKey(midi);
      studio.noteOn(midi);
      // window 层兜底画布外抬指（Konva stage 收不到）
      window.addEventListener('pointerup', () => studio.noteOff(), { once: true });
      return;
    }
    if (point.y >= size.h - LANE_H) {
      // 音素 lane 空白：点按 = 取消选中（抬起判定），滑动视作滚轮 = 时间轴缩放
      touchRef.current = { kind: 'time', lastX: point.x, startX: point.x, moved: false };
      return;
    }
    stageDownAt(point, false);
    // 长按空白（select 工具除外：按下即框选）= 丢弃平移/画音符草稿，转入框选（替换选区）
    if (view.tool !== 'select') {
      clearLongPress();
      longPress.current = {
        timer: window.setTimeout(() => {
          longPress.current = null;
          // draw 模式按下即已创建音符：长按转框选前回收它，不留意外残笔
          const pending = dragRef.current;
          if (pending?.kind === 'move' && pending.drawnId) studio.removeNotes([pending.drawnId]);
          dragRef.current = null;
          setDrag(null);
          setDraft(new Map());
          if (studio.selection.size || studio.editing) {
            studio.setSelection(new Set());
            studio.setEditing(null);
          }
          const fromTick = tickAt(point.x);
          const fromMidi = clampMidi(midiAt(point.y));
          const live: Drag = { kind: 'marquee', fromTick, fromMidi, toTick: fromTick, toMidi: fromMidi, additive: false };
          dragRef.current = live;
          setDrag(live);
        }, LONG_PRESS_MS),
        x: point.x,
        y: point.y,
        id: '',
      };
    }
  };

  const onStagePointerMove = (e: KonvaEventObject<PointerEvent>): void => {
    if (!isTouchPointer(e)) return;
    const point = pointOf(e);
    if (!point) return;
    if (gestureCapturedRef.current) {
      gestureMoveAt(e, point);
      return;
    }
    if (activePointers.current.has(e.evt.pointerId)) activePointers.current.set(e.evt.pointerId, point);
    if (longPress.current) {
      const lp = longPress.current;
      if (Math.hypot(point.x - lp.x, point.y - lp.y) > TOUCH_SLOP) clearLongPress();
    }
    const touch = touchRef.current;
    if (touch?.kind === 'pinch') {
      const dist = pinchDist();
      if (dist >= PINCH_MIN_DIST) {
        if (touch.dist >= PINCH_MIN_DIST) {
          const factor = dist / touch.dist;
          const mid = pinchMid();
          // 捏合：时间轴与行高同因子缩放，锚点 = 两指中点下的内容
          studio.zoomTime(factor, tickAt(mid.x), mid.x - LEFT);
          studio.zoomRows(factor, midiAt(mid.y), mid.y - GRID_TOP);
        }
        touchRef.current = { kind: 'pinch', dist };
      }
      return;
    }
    if (touch?.kind === 'rows') {
      const dy = point.y - touch.lastY;
      const moved = touch.moved || Math.abs(point.y - touch.startY) > TOUCH_SLOP;
      if (moved) {
        if (dy !== 0) zoomVertical(point, dy);
        setActivePianoKey(null);
        studio.noteOff();
      }
      touchRef.current = { ...touch, lastY: point.y, moved };
      return;
    }
    if (touch?.kind === 'time') {
      const dx = point.x - touch.lastX;
      const moved = touch.moved || Math.abs(point.x - touch.startX) > TOUCH_SLOP;
      if (moved) {
        if (dx !== 0) zoomHorizontal(point, dx);
      }
      touchRef.current = { ...touch, lastX: point.x, moved };
      return;
    }
    if (touch) return;
    dragMoveAt(point);
  };

  const onStagePointerUp = (e: KonvaEventObject<PointerEvent>): void => {
    if (!isTouchPointer(e)) return;
    if (gestureCapturedRef.current) {
      finishGesture(e);
      setActivePianoKey(null);
      studio.noteOff();
      return;
    }
    const wasPinch = touchRef.current?.kind === 'pinch';
    activePointers.current.delete(e.evt.pointerId);
    clearLongPress();
    if (activePointers.current.size >= 2) return;
    if (activePointers.current.size === 1) {
      // 捏合收指：剩一指不再派生新手势，等待最后一指抬起
      touchRef.current = null;
      return;
    }
    const touch = touchRef.current;
    touchRef.current = null;
    setActivePianoKey(null);
    studio.noteOff();
    if (touch?.kind === 'rows' && !touch.moved) {
      // 点按试听已在按下时发声，抬指仅做失焦清理
      if (studio.selection.size || studio.editing) {
        studio.setSelection(new Set());
        studio.setEditing(null);
      }
      return;
    }
    if (touch?.kind === 'time' && !touch.moved) {
      if (studio.selection.size || studio.editing) {
        studio.setSelection(new Set());
        studio.setEditing(null);
      }
      return;
    }
    if (touch || wasPinch) return;
    dragUpAt(e);
  };

  const onStagePointerCancel = (e: KonvaEventObject<PointerEvent>): void => {
    if (!isTouchPointer(e)) return;
    if (gestureCapturedRef.current) {
      finishGesture(e, true);
      setActivePianoKey(null);
      studio.noteOff();
      return;
    }
    activePointers.current.delete(e.evt.pointerId);
    clearLongPress();
    touchRef.current = null;
    dragRef.current = null;
    setDrag(null);
    setDraft(new Map());
    setActivePianoKey(null);
    studio.noteOff();
  };

  // ── 键盘快捷键：声明式注册（键位目录见 shortcuts.ts）──
  // 画布层仅在焦点位于画布内时生效；ignoreInputs 让输入框 / 按钮等原生控件自行处理按键，
  // 命中即 preventDefault + stopPropagation（浏览器原生行为在画布上失效）。
  // 菜单打开时 NoteMenu 的独占 scope 会挂起本层（见下方渲染处）。
  const shortcutActions: Record<CanvasShortcutId, () => void> = {
    'transport.toggle': () => void studio.play(),
    'transport.stop': () => studio.stop(),
    'edit.undo': () => studio.undo(),
    'edit.redo': () => studio.redo(),
    'edit.selectAll': () => studio.setSelection(new Set(studio.notes.map((note) => note.id))),
    'edit.delete': () => studio.removeSelection(),
    'edit.escape': () => {
      studio.setEditing(null);
      studio.setSelection(new Set());
    },
    'edit.nudgeLeft': () => studio.nudgeSelection(-snapUnit(), 0),
    'edit.nudgeRight': () => studio.nudgeSelection(snapUnit(), 0),
    'edit.nudgeUp': () => studio.nudgeSelection(0, 1),
    'edit.nudgeDown': () => studio.nudgeSelection(0, -1),
    'edit.resizeLeft': () =>
      studio.patchNotes(new Set(studio.selection), (note) => ({ ...note, length: Math.max(1, note.length - snapUnit()) })),
    'edit.resizeRight': () =>
      studio.patchNotes(new Set(studio.selection), (note) => ({ ...note, length: Math.max(1, note.length + snapUnit()) })),
    'edit.merge': () => studio.mergeGroups(),
    'edit.split': () => studio.splitGroups(),
    'view.home': () => {
      studio.stopViewAnim();
      clampScroll({ scrollX: 0 });
      studio.seek(0);
    },
    'view.end': () => {
      studio.stopViewAnim();
      clampScroll({ scrollX: spanTick * px });
      studio.seek(studio.totalSeconds);
    },
    'view.pageUp': () => {
      studio.stopViewAnim();
      clampScroll({ scrollY: view.scrollY - gridH });
    },
    'view.pageDown': () => {
      studio.stopViewAnim();
      clampScroll({ scrollY: view.scrollY + gridH });
    },
    'view.zoomIn': () => studio.zoom(1),
    'view.zoomOut': () => studio.zoom(-1),
    'view.zoomReset': () => studio.resetZoom(),
    'tool.cycle': () => studio.setView((prev) => ({ ...prev, tool: prev.tool === 'tap' ? 'draw' : prev.tool === 'draw' ? 'select' : 'tap' })),
    'tool.cycleSnap': () => studio.cycleSnap(),
  };

  useHotkeys(
    [
      ...CANVAS_SHORTCUTS.map((spec) =>
        defineHotkey({
          hotkey: spec.hotkey,
          callback: shortcutActions[spec.id],
          options: canvasShortcutRowOptions(spec),
        }),
      ),
      // 占位接管（尚无功能）：保存/查找/打印/收藏/源码/刷新/查找下一个——先让浏览器让路
      ...RESERVED_HOTKEYS.map((hotkey) => defineHotkey({ hotkey, callback: () => {} })),
    ],
    { target: hostRef, ignoreInputs: true },
  );

  const editingBox = useMemo(() => {
    const editing = studio.editing;
    if (!editing) return null;
    const note = notes.find((item) => item.id === editing.id);
    if (!note) return null;
    const rowTop = yOf(note.midi);
    const inside = rowTop > GRID_TOP && rowTop < size.h - 60;
    return {
      left: Math.min(Math.max(LEFT, xOf(note.start)), size.w - 210),
      top: inside ? Math.min(size.h - 74, rowTop + rowH + 3) : GRID_TOP + 3,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studio.editing, notes, px, rowH, view.scrollX, view.scrollY, size.w, size.h]);

  const hint = noteHint(studio);
  const noteAlpha = Math.min(1, Math.max(0, noteOpacity));
  const underOverlays = overlays?.filter((item) => item.slot === 'under-notes') ?? [];
  const overOverlays = overlays?.filter((item) => item.slot === 'over-notes') ?? [];
  const overlayContext: PianoOverlayContext = {
    xOf,
    yOf,
    midiAtY: midiAt,
    rowHeight: rowH,
    grid: { left: LEFT, top: GRID_TOP, width: Math.max(0, size.w - LEFT), height: gridH },
    viewportTicks: { from: viewport.fromTick, to: viewport.toTick },
    studio,
  };
  const shell: CSSProperties = {
    position: 'relative',
    flex: 1,
    minHeight: 320,
    background: tokens.canvas,
    overflow: 'hidden',
    cursor: gestureActive ? (gesture?.cursor ?? baseCursor) : baseCursor,
    outline: 'none',
    touchAction: 'none',
    userSelect: 'none',
    WebkitUserSelect: 'none',
    WebkitTouchCallout: 'none',
    boxShadow: focused ? `inset 0 0 0 1px ${tokens.accentMuted}` : undefined,
  };
  const statusFillOf = (status: string): string => {
    if (status === 'ready') return tokens.statusSuccess;
    if (status === 'rendering') return tokens.accent;
    if (status === 'queued') return tokens.statusWarning;
    if (status === 'failed') return tokens.statusError;
    return tokens.borderSubtle;
  };

  return (
    <div
      ref={(el) => {
        hostRef.current = el;
        if (rollRef) rollRef.current = el;
      }}
      tabIndex={0}
      style={shell}
      onMouseDown={(e) => e.currentTarget.focus()}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <Stage
        width={size.w}
        height={size.h}
        onMouseDown={onStageDown}
        onMouseMove={onStageMove}
        onMouseUp={onStageUp}
        onMouseLeave={onStageUp}
        onWheel={onWheel}
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerUp}
        onPointerCancel={onStagePointerCancel}
        onContextMenu={(e) => e.evt.preventDefault()}
      >
        <Layer listening={false}>
          <Rect x={0} y={0} width={size.w} height={size.h} fill={tokens.canvas} />
          <Group clipX={LEFT} clipY={GRID_TOP} clipWidth={Math.max(0, size.w - LEFT)} clipHeight={Math.max(0, gridBottom - GRID_TOP)}>
            {rows.map((row) => (
              <Rect key={`bg${row.midi}`} x={LEFT} y={row.y} width={size.w - LEFT} height={rowH + 0.5} fill={row.black ? tokens.rowBlack : tokens.rowWhite} />
            ))}
          </Group>
          <Group clipX={LEFT} clipY={GRID_TOP} clipWidth={Math.max(0, size.w - LEFT)} clipHeight={Math.max(0, gridBottom - GRID_TOP)}>
            {rows.map((row) =>
              row.midi % 12 === 0 ? (
                <Line key={`oct${row.midi}`} points={[LEFT, crisp(row.y + rowH), size.w, crisp(row.y + rowH)]} stroke={tokens.octaveDivider} strokeWidth={1} opacity={0.7} />
              ) : null,
            )}
            {subdivisions.map((tick) => (
              <Line key={`sub${tick}`} points={[crisp(xOf(tick)), GRID_TOP, crisp(xOf(tick)), gridBottom]} stroke={tokens.gridSubdivision} strokeWidth={1} />
            ))}
            {beats.map((beat) => (
              <Line key={`beat${beat.tick}`} points={[crisp(xOf(beat.tick)), GRID_TOP, crisp(xOf(beat.tick)), gridBottom]} stroke={beat.bar ? tokens.gridBar : tokens.gridBeat} strokeWidth={1} />
            ))}
          </Group>
        </Layer>

        {underOverlays.length > 0 && (
          <Layer listening={false}>
            <Group
              clipX={LEFT}
              clipY={GRID_TOP}
              clipWidth={Math.max(0, size.w - LEFT)}
              clipHeight={Math.max(0, gridH)}
            >
              {underOverlays.map((spec) => (
                <Group key={spec.id} listening={false} opacity={spec.opacity ?? 1}>
                  {spec.render(overlayContext)}
                </Group>
              ))}
            </Group>
          </Layer>
        )}

        <Layer listening={!gestureActive} opacity={noteAlpha}>
          {notesShown.map((note) => {
            const selected = studio.selection.has(note.id);
            const muted = studio.dropped.has(note.id);
            const unknown = !muted && studio.unknownNotes.has(note.id) && draft.size === 0;
            const lyric = studio.syllableByNote.get(note.id)?.lyric ?? note.lyric.trim();
            const noteWidth = note.length * px;
            const width = Math.max(2, noteWidth - 1.5);
            const pressed = (drag?.kind === 'move' || drag?.kind === 'resize') && draft.has(note.id);
            const fill = muted ? palette.mutedFill : pressed || selected ? palette.selectedFill : palette.fill;
            const stroke = unknown ? tokens.noteError : muted ? palette.mutedBorder : selected || pressed ? selectedNoteBorder : palette.border;
            const strokeWidth = unknown || selected || pressed ? 1.5 : 1;
            const opacity = muted ? 0.5 : 1;
            visual.current.set(note.id, { start: note.start, length: note.length, midi: note.midi, fill, opacity, stroke, strokeWidth });
            return (
              <AnimatedNote
                key={note.id}
                tx={xOf(note.start)}
                ty={yOf(note.midi)}
                animate={!viewChanged && !draft.has(note.id)}
                entering={enterSet.has(note.id)}
                opacity={opacity}
                onMouseDown={(e) => onNoteDown(e, note.id)}
                onPointerDown={(e) => onNotePointerDown(e, note.id)}
                onMouseMove={(e) => {
                  if (dragRef.current) {
                    if (dragRef.current.kind === 'erase') studio.removeNotes([note.id]);
                    return;
                  }
                  updateNoteCursor(e, note);
                }}
                onMouseLeave={(e) => {
                  if (dragRef.current) return;
                  const stage = e.target.getStage();
                  if (stage) stage.container().style.cursor = baseCursor;
                }}
                onDblClick={(e) => {
                  e.cancelBubble = true;
                  studio.setSelection(new Set([note.id]));
                  studio.setEditing({ id: note.id, field: 'lyric' });
                }}
              >
                <Rect
                  x={0.75}
                  y={0.75}
                  width={width}
                  height={Math.max(3, rowH - 1.5)}
                  cornerRadius={2}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                />
                {lyric && noteWidth > 26 && (
                  <Text
                    text={lyric}
                    x={4}
                    y={1}
                    width={Math.max(0, width - 8)}
                    height={Math.max(3, rowH - 2)}
                    align="center"
                    verticalAlign="middle"
                    wrap="none"
                    fontSize={11}
                    fill={muted ? mutedNoteText : palette.text}
                    fontFamily={EDITOR_FONTS.sans}
                    listening={false}
                  />
                )}
                {selected && !muted && width > 14 && (
                  <Rect
                    x={width - 5}
                    y={(rowH - Math.max(2, rowH * 0.4)) / 2}
                    width={2}
                    height={Math.max(2, rowH * 0.4)}
                    fill={palette.text}
                    opacity={0.55}
                    listening={false}
                  />
                )}
              </AnimatedNote>
            );
          })}
          {ghosts.map((g) => (
            <GhostNote
              key={g.key}
              ghost={g}
              xOf={xOf}
              yOf={yOf}
              px={px}
              rowH={rowH}
              onDone={() => setGhosts((items) => items.filter((item) => item.key !== g.key))}
            />
          ))}
          {flashes.map((f) => (
            <FlashMark
              key={f.key}
              flash={f}
              xOf={xOf}
              yOf={yOf}
              px={px}
              rowH={rowH}
              gridBottom={gridBottom}
              noteStroke={selectedNoteBorder}
              lineColor={phonemePalette.activeLine}
              onDone={() => setFlashes((items) => items.filter((item) => item.key !== f.key))}
            />
          ))}
        </Layer>

        {overOverlays.length > 0 && (
          <Layer listening={false}>
            <Group
              clipX={LEFT}
              clipY={GRID_TOP}
              clipWidth={Math.max(0, size.w - LEFT)}
              clipHeight={Math.max(0, gridH)}
            >
              {overOverlays.map((spec) => (
                <Group key={spec.id} listening={false} opacity={spec.opacity ?? 1}>
                  {spec.render(overlayContext)}
                </Group>
              ))}
            </Group>
          </Layer>
        )}

        {/* 键位栏 + 标尺 + 段状态带 + 底部音素编辑 lane（默认吃事件：琴键与边界手柄可点） */}
        <Layer>
          <Rect x={0} y={0} width={size.w} height={RULER_H} fill={tokens.panel} />
          <Rect x={0} y={RULER_H} width={LEFT} height={SEG_H} fill={tokens.panel} />
          <Rect x={0} y={size.h - LANE_H} width={size.w} height={LANE_H} fill={tokens.panel} />
          {/* 左侧琴键：整块白键铺底，黑键只画左半段露出右侧白键底色 */}
          <Rect x={0} y={GRID_TOP} width={LEFT} height={gridH} fill={tokens.keyWhite} listening={false} />
          <Group clipX={0} clipY={GRID_TOP} clipWidth={LEFT} clipHeight={Math.max(0, gridBottom - GRID_TOP)}>
          {rows.map((row) => (
            <Group key={`key${row.midi}`}>
              <Rect
                x={0}
                y={row.y}
                width={LEFT}
                height={rowH}
                fill={row.black ? 'transparent' : tokens.keyWhite}
                onMouseDown={(e) => {
                  e.cancelBubble = true;
                  if (e.evt.button === 0) {
                    setActivePianoKey(row.midi);
                    studio.noteOn(row.midi);
                    // 持续发声直到松开：window 层兜底画布外松手（Stage mouseup 收不到）
                    window.addEventListener('mouseup', () => {
                      studio.noteOff();
                      setActivePianoKey(null);
                    }, { once: true });
                    if (studio.selection.size || studio.editing) {
                      studio.setSelection(new Set());
                      studio.setEditing(null);
                    }
                  } else {
                    const point = pointOf(e);
                    if (point) startPan(point, e);
                  }
                }}
              />
              <Line points={[0, crisp(row.y + rowH), LEFT, crisp(row.y + rowH)]} stroke={tokens.keyDivider} strokeWidth={1} listening={false} />
              {row.black && (
                <Rect
                  x={0}
                  y={crisp(row.y)}
                  width={LEFT * 0.6}
                  height={Math.max(3, rowH)}
                  fill={tokens.keyBlack}
                  cornerRadius={2}
                  listening={false}
                />
              )}
              {activePianoKey === row.midi && (
                <Rect
                  x={0}
                  y={row.y}
                  width={row.black ? LEFT * 0.6 : LEFT}
                  height={Math.max(3, rowH)}
                  fill={trackBaseColor}
                  opacity={row.black ? 0.95 : 0.8}
                  listening={false}
                />
              )}
              {row.midi % 12 === 0 && rowH >= 11 && (
                <Text
                  text={`C${Math.floor(row.midi / 12) - 1}`}
                  x={0}
                  y={row.y}
                  width={LEFT - 6}
                  height={rowH}
                  align="right"
                  verticalAlign="middle"
                  fontSize={10}
                  fill={tokens.keyBlack}
                  fontFamily={EDITOR_FONTS.mono}
                  listening={false}
                />
              )}
            </Group>
          ))}
          </Group>
          <Group clipX={LEFT} clipY={0} clipWidth={Math.max(0, size.w - LEFT)} clipHeight={RULER_H} listening={false}>
            {beats.map((beat) => (
              <Group key={`tick${beat.tick}`}>
                <Line
                  points={[crisp(xOf(beat.tick)), beat.bar ? RULER_H - 13 : RULER_H - 7, crisp(xOf(beat.tick)), RULER_H]}
                  stroke={beat.bar ? tokens.rulerBarTick : tokens.rulerBeatTick}
                  strokeWidth={1}
                />
                {beat.bar && (ppq * px >= 36 || beat.label) && (
                  <Text
                    text={`${Math.round(beat.tick / ppq / 4) + 1}`}
                    x={xOf(beat.tick) + 4}
                    y={4}
                    fontSize={11}
                    fill={tokens.rulerBeatScale}
                    fontFamily={EDITOR_FONTS.mono}
                  />
                )}
              </Group>
            ))}
          </Group>
          <Line points={[crisp(LEFT), 0, crisp(LEFT), gridBottom]} stroke={tokens.borderSubtle} strokeWidth={1} listening={false} />
          <Line points={[0, crisp(RULER_H), size.w, crisp(RULER_H)]} stroke={tokens.borderSubtle} strokeWidth={1} listening={false} />
          <Line points={[0, crisp(GRID_TOP), size.w, crisp(GRID_TOP)]} stroke={tokens.borderSubtle} strokeWidth={1} listening={false} />
          <Line points={[0, crisp(gridBottom), size.w, crisp(gridBottom)]} stroke={tokens.borderSubtle} strokeWidth={1} listening={false} />
          <Text
            text="音素"
            x={0}
            y={size.h - LANE_H}
            width={LEFT}
            height={LANE_H}
            align="center"
            verticalAlign="middle"
            fontSize={10}
            fill={tokens.textSecondary}
            fontFamily={EDITOR_FONTS.sans}
            listening={false}
          />
          {studio.views.map((item) => {
            const from = Math.max(LEFT, xOf(item.segment.startTick));
            const to = Math.min(size.w, xOf(item.segment.endTick));
            if (to <= LEFT || from >= size.w) return null;
            return (
              <Rect
                key={`seg${item.segment.index}`}
                x={from}
                y={RULER_H}
                width={Math.max(2, to - from)}
                height={SEG_H}
                fill={statusFillOf(item.status)}
                opacity={item.status === 'idle' ? 0.4 : 0.8}
              />
            );
          })}
          {!studio.resolverReady && notes.some((note) => note.lyric.trim() !== '' && !note.syllable) && (
            <Text text="词典未就绪：无显式音素的歌词待声库加载" x={LEFT + 6} y={size.h - LANE_H / 2 - 6} fontSize={10} fill={tokens.textSecondary} fontFamily={EDITOR_FONTS.sans} listening={false} />
          )}
          <Group clipX={LEFT} clipY={size.h - LANE_H} clipWidth={Math.max(0, size.w - LEFT)} clipHeight={LANE_H}>
          {phonemeCells.map((cell, i) => {
            const from = xOf(cell.from);
            const width = (cell.to - cell.from) * px;
            if (from + width < LEFT || from > size.w) return null;
            const y = size.h - LANE_H + 5;
            const rest = cell.block.rest;
            const unknown = cell.block.unknown;
            const carrierId = cell.block.carrierId;
            const editablePhoneme = !rest && !cell.block.locked && carrierId !== null;
            const editingThis = phonemeEdit !== null && phonemeEdit.carrierId === carrierId && phonemeEdit.tokenIndex === cell.tokenIndex;
            const label = phonemeDisplayLabel(cell.block.token, cell.unitLanguage);
            return (
              <Group
                key={`phon${i}`}
                onMouseDown={(e) => {
                  if (e.evt.button !== 2) return;
                  e.cancelBubble = true;
                  e.evt.preventDefault();
                  setMenu(null);
                }}
                onContextMenu={(e) => {
                  e.evt.preventDefault();
                  e.cancelBubble = true;
                  if (!editablePhoneme || !carrierId) return;
                  const point = pointOf(e);
                  if (!point) return;
                  setPhonemeEdit({
                    carrierId,
                    tokenIndex: cell.tokenIndex,
                    initialToken: cell.block.token,
                    label,
                    x: Math.min(Math.max(LEFT + 4, point.x), Math.max(LEFT + 4, size.w - 236)),
                    y: Math.max(GRID_TOP + 4, size.h - LANE_H - 96),
                  });
                }}
              >
                <Rect
                  x={from}
                  y={size.h - LANE_H}
                  width={Math.max(1, width)}
                  height={LANE_H}
                  fill="transparent"
                />
                <Rect
                  x={from}
                  y={y}
                  width={Math.max(1, width)}
                  height={LANE_H - 10}
                  cornerRadius={2}
                  fill={unknown ? phonemePalette.unknownFill : rest ? phonemePalette.restFill : cell.dragging ? phonemePalette.voiceDraggingFill : phonemePalette.voiceFill}
                  stroke={editingThis ? phonemePalette.activeLine : unknown ? phonemePalette.unknownBorder : rest ? phonemePalette.restBorder : cell.dragging ? phonemePalette.activeLine : phonemePalette.voiceBorder}
                  strokeWidth={editingThis || cell.dragging ? 1.5 : 1}
                  dash={rest ? [3, 3] : undefined}
                  listening={false}
                />
                {width > 24 && (
                  <Text
                    text={label}
                    x={from + 2}
                    y={y}
                    width={width - 4}
                    height={LANE_H - 10}
                    align="center"
                    verticalAlign="middle"
                    wrap="none"
                    fontSize={11}
                    fill={unknown ? phonemePalette.unknownText : rest ? phonemePalette.restText : phonemePalette.textOnVoice}
                    fontFamily={EDITOR_FONTS.mono}
                    listening={false}
                  />
                )}
              </Group>
            );
          })}
          </Group>
          {/* 拖动中的边界高亮线 + 手柄悬停提示线 */}
          {draggingBoundary !== null && (
            <Line points={[crisp(xOf(draggingBoundary)), size.h - LANE_H, crisp(xOf(draggingBoundary)), size.h]} stroke={phonemePalette.activeLine} strokeWidth={2} listening={false} />
          )}
          {!drag && hoverHandleTick !== null && (
            <Line points={[crisp(xOf(hoverHandleTick)), size.h - LANE_H, crisp(xOf(hoverHandleTick)), size.h]} stroke={phonemePalette.hoverLine} strokeWidth={1} listening={false} />
          )}
          {/* 可拖共享边界手柄：非 locked 边界（无视音符边界，不跨相邻音素） */}
          {studio.views.map((item) =>
            item.blocks.flatMap((block, i) => {
              const right = item.blocks[i + 1];
              const boundary = item.boundaries[i];
              if (!right || !boundary || boundary.locked) return [];
              const boundaryTick = offset(item.segment.startTick, boundary.positionSec);
              const x = xOf(boundaryTick);
              if (x < LEFT - 2 || x > size.w + 2) return [];
              return [
                <Rect
                  key={`handle${item.segment.index}-${i}`}
                  x={x - HANDLE_ZONE / 2}
                  y={size.h - LANE_H + 1}
                  width={HANDLE_ZONE}
                  height={LANE_H - 2}
                  fill="transparent"
                  onMouseEnter={(e) => {
                    e.cancelBubble = true;
                    if (dragRef.current) return;
                    setHoverHandleTick(boundaryTick);
                    const stage = e.target.getStage();
                    if (stage) stage.container().style.cursor = 'col-resize';
                  }}
                  onMouseLeave={(e) => {
                    setHoverHandleTick(null);
                    const stage = e.target.getStage();
                    if (stage) stage.container().style.cursor = baseCursor;
                  }}
                  onMouseDown={(e) => onLaneDown(e, item.segment.index, item.segment.startTick, i)}
                  onPointerDown={(e) => onLanePointerDown(e, item.segment.index, item.segment.startTick, i)}
                />,
              ];
            }),
          )}
          {/* 句首左缘 / 句尾右缘手柄（与首尾垫 SP 转移时长；无垫 SP 的 locked 边缘不画） */}
          {studio.views.flatMap((item) =>
            (['head', 'tail'] as const).flatMap((edge) => {
              const boundary = edge === 'head' ? item.headBoundary : item.tailBoundary;
              if (!item.blocks.length || !boundary || boundary.locked) return [];
              const boundaryTick = offset(item.segment.startTick, boundary.positionSec);
              const x = xOf(boundaryTick);
              if (x < LEFT - 2 || x > size.w + 2) return [];
              return [
                <Rect
                  key={`edgeHandle${item.segment.index}-${edge}`}
                  x={x - HANDLE_ZONE / 2}
                  y={size.h - LANE_H + 1}
                  width={HANDLE_ZONE}
                  height={LANE_H - 2}
                  fill="transparent"
                  onMouseEnter={(e) => {
                    e.cancelBubble = true;
                    if (dragRef.current) return;
                    setHoverHandleTick(boundaryTick);
                    const stage = e.target.getStage();
                    if (stage) stage.container().style.cursor = 'col-resize';
                  }}
                  onMouseLeave={(e) => {
                    setHoverHandleTick(null);
                    const stage = e.target.getStage();
                    if (stage) stage.container().style.cursor = baseCursor;
                  }}
                  onMouseDown={(e) => onLaneEdgeDown(e, item.segment.index, edge)}
                  onPointerDown={(e) => onLaneEdgePointerDown(e, item.segment.index, edge)}
                />,
              ];
            }),
          )}
        </Layer>

        {drag?.kind === 'marquee' && (
          <Layer listening={false}>
            {/* 选框置顶并归属网格区剪裁（置顶 overlay 惯例） */}
            <Group clipX={LEFT} clipY={GRID_TOP} clipWidth={Math.max(0, size.w - LEFT)} clipHeight={Math.max(0, size.h - GRID_TOP - LANE_H)}>
              <Rect
                x={Math.min(xOf(drag.fromTick), xOf(drag.toTick))}
                y={Math.min(yOf(drag.fromMidi), yOf(drag.toMidi))}
                width={Math.abs(drag.toTick - drag.fromTick) * px}
                height={Math.abs(drag.toMidi - drag.fromMidi) * rowH + rowH}
                fill={tokens.selectionFill}
                stroke={tokens.selectionBorder}
                strokeWidth={1}
                dash={[4, 3]}
              />
            </Group>
          </Layer>
        )}

        <Layer listening={false}>
          {/* 播放头归属内容列：缩放动画逐帧改写 scrollX/px，xOf 漂移越界时剪裁在键位栏之外 */}
          <Group clipX={LEFT} clipY={0} clipWidth={Math.max(0, size.w - LEFT)} clipHeight={size.h}>
            <Line points={[crisp(xOf(playheadTick)), 0, crisp(xOf(playheadTick)), size.h]} stroke={tokens.playhead} strokeWidth={1} />
            <Line closed points={[xOf(playheadTick) - 5, 0, xOf(playheadTick) + 5, 0, xOf(playheadTick), 7]} fill={tokens.playhead} />
          </Group>
        </Layer>
      </Stage>

      {editingBox && studio.editing && <LyricEditor studio={studio} left={editingBox.left} top={editingBox.top} refocus={() => hostRef.current?.focus()} />}
      {menu && (
        <HotkeysProvider scope={MENU_SCOPE} exclusive>
          <NoteMenu studio={studio} menu={menu} onClose={() => setMenu(null)} />
        </HotkeysProvider>
      )}
      {phonemeEdit && (
        <HotkeysProvider scope={MENU_SCOPE} exclusive>
          <PhonemeTokenEditor
            studio={studio}
            edit={phonemeEdit}
            onClose={() => {
              setPhonemeEdit(null);
              hostRef.current?.focus();
            }}
          />
        </HotkeysProvider>
      )}
      {hint && (
        <div
          style={{
            position: 'absolute',
            right: 10,
            top: GRID_TOP + 6,
            fontSize: 11,
            color: studio.dropped.size ? tokens.statusError : tokens.textSecondary,
            fontFamily: EDITOR_FONTS.sans,
            pointerEvents: 'none',
            background: withAlpha(tokens.popup, 0.88),
            padding: '2px 8px',
            borderRadius: 4,
            border: `1px solid ${tokens.borderSubtle}`,
          }}
        >
          {hint}
        </div>
      )}
    </div>
  );
}

function noteHint(studio: Studio): string {
  const parts: string[] = [];
  if (studio.dropped.size) parts.push(`${studio.dropped.size} 个音符因重叠不发音（灰显）`);
  if (studio.unknownLyrics.length) parts.push(`词典未命中：${studio.unknownLyrics.slice(0, 10).join(' ')}`);
  if (!studio.dropped.size && !studio.unknownLyrics.length && studio.selection.size) parts.push(`已选 ${studio.selection.size} 个音符`);
  return parts.join(' · ');
}

/** 音符容器：位置交给 Konva tween —— React props 给目标值，effect 在 paint 前把节点
 * 回退到旧位置再滑向新位置；拖拽（draft 覆盖）与视图变换传 animate=false 即时落位。
 * entering（真正新增，非虚拟化滚入）做一次淡入。 */
function AnimatedNote({
  tx,
  ty,
  animate,
  entering,
  opacity,
  onMouseDown,
  onPointerDown,
  onMouseMove,
  onMouseLeave,
  onDblClick,
  children,
}: {
  tx: number;
  ty: number;
  animate: boolean;
  entering: boolean;
  opacity: number;
  onMouseDown: (e: KonvaEventObject<MouseEvent>) => void;
  onPointerDown: (e: KonvaEventObject<PointerEvent>) => void;
  onMouseMove: (e: KonvaEventObject<MouseEvent>) => void;
  onMouseLeave: (e: KonvaEventObject<MouseEvent>) => void;
  onDblClick: (e: KonvaEventObject<MouseEvent>) => void;
  children: ReactNode;
}) {
  const ref = useRef<Konva.Group | null>(null);
  const pos = useRef<{ x: number; y: number } | null>(null);
  const tween = useRef<Konva.Tween | null>(null);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const last = pos.current;
    pos.current = { x: tx, y: ty };
    if (!last) {
      node.position({ x: tx, y: ty });
      return;
    }
    if (last.x === tx && last.y === ty) return;
    tween.current?.destroy();
    if (!animate) {
      node.position({ x: tx, y: ty });
      return;
    }
    node.position(last);
    tween.current = node.to({ x: tx, y: ty, duration: ANIM_MOVE, easing: EASE_OUT });
  }, [tx, ty, animate]);

  // 入场淡入独立槽位且仅挂载期运行：与位移 tween 共用 destroy 会把 opacity 卡在 0（音符隐形但可命中）
  useLayoutEffect(() => {
    if (!entering) return;
    const node = ref.current;
    if (!node) return;
    node.opacity(0);
    const fade = node.to({ opacity: 1, duration: ANIM_FADE, easing: EASE_OUT });
    return () => fade.destroy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(
    () => () => {
      tween.current?.destroy();
    },
    [],
  );

  return (
    <Group ref={ref} x={tx} y={ty} opacity={opacity} onMouseDown={onMouseDown} onPointerDown={onPointerDown} onMouseMove={onMouseMove} onMouseLeave={onMouseLeave} onDblClick={onDblClick}>
      {children}
    </Group>
  );
}

/** 音符操作菜单（画布内 DOM 浮层）：作用于选区——右键/长按的音符未选中时已先聚焦。 */
function NoteMenu({
  studio,
  menu,
  onClose,
}: {
  studio: Studio;
  menu: { x: number; y: number; noteId: string };
  onClose: () => void;
}) {
  const theme = useEditorTheme();
  const t = theme.tokens;
  const multi = studio.selection.size > 1 && studio.selection.has(menu.noteId);
  const [filling, setFilling] = useState(false);
  const [fillText, setFillText] = useState('');
  const fillRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (filling) fillRef.current?.focus();
  }, [filling]);

  // 菜单层独占键盘（外层画布 scope 挂起）：Esc 关闭菜单；输入框中同样生效。
  useHotkey('Escape', onClose);

  const box: CSSProperties = {
    position: 'absolute',
    left: menu.x,
    top: menu.y,
    zIndex: 10,
    display: 'flex',
    flexDirection: 'column',
    minWidth: 144,
    padding: 4,
    gap: 2,
    background: withAlpha(t.popup, 0.97),
    border: `1px solid ${t.border}`,
    borderRadius: 6,
    boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
  };
  const run = (action: () => void): void => {
    action();
    onClose();
  };

  const applyFill = (): void => {
    if (fillText.trim()) studio.fillLyrics(multi ? studio.selection : new Set([menu.noteId]), fillText);
    onClose();
  };

  if (filling) {
    return (
      <div
        style={{ ...box, minWidth: 184, gap: 6 }}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <input
          ref={fillRef}
          value={fillText}
          maxLength={200}
          placeholder="你 好 世 界"
          onChange={(e) => setFillText(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') applyFill();
            else if (e.key === 'Escape') onClose();
          }}
          style={{ height: 24, padding: '0 8px', fontSize: 12, background: t.input, color: t.text, border: `1px solid ${t.border}`, borderRadius: 4, outline: 'none', minWidth: 0, fontFamily: EDITOR_FONTS.sans }}
        />
        <div style={{ fontSize: 10, color: t.textSecondary, padding: '0 2px', whiteSpace: 'normal', fontFamily: EDITOR_FONTS.sans }}>
          空格分段 · 按时间顺序填入 {multi ? studio.selection.size : 1} 个音符 · 回车确认 / Esc 取消
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          <MenuButton primary flex={1} textAlign="center" onClick={applyFill}>填入</MenuButton>
          <MenuButton flex={1} textAlign="center" onClick={onClose}>取消</MenuButton>
        </div>
      </div>
    );
  }

  return (
    <div
      style={box}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {studio.selection.size <= 1 && (
        <MenuButton
          onClick={() => run(() => {
            studio.setSelection(new Set([menu.noteId]));
            studio.setEditing({ id: menu.noteId, field: 'lyric' });
          })}
        >
          编辑歌词
        </MenuButton>
      )}
      <MenuButton onClick={() => setFilling(true)}>填入歌词</MenuButton>
      <MenuButton onClick={() => run(() => (multi ? studio.removeSelection() : studio.removeNotes([menu.noteId])))}>
        删除{multi ? `（${studio.selection.size}）` : ''}
      </MenuButton>
      <MenuButton onClick={() => run(() => studio.splitGroups())}>拆分</MenuButton>
      {multi && <MenuButton onClick={() => run(() => studio.mergeGroups())}>合并拖音</MenuButton>}
      <MenuButton
        onClick={() => run(() => { void studio.predictPhonemes(multi ? [...studio.selection] : [menu.noteId]); })}
      >
        音素时长预测
      </MenuButton>
    </div>
  );
}

function MenuButton({
  children,
  onClick,
  primary = false,
  flex,
  textAlign = 'left',
}: {
  children: ReactNode;
  onClick: () => void;
  primary?: boolean;
  flex?: number;
  textAlign?: 'left' | 'center';
}) {
  const theme = useEditorTheme();
  const t = theme.tokens;
  const [hover, setHover] = useState(false);
  const background = primary ? (hover ? t.accentHover : t.accent) : hover ? t.raised : 'transparent';
  return (
    <button
      type="button"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
      style={{
        height: 26,
        padding: '0 8px',
        fontSize: 12,
        textAlign,
        background,
        color: primary ? t.textOnAccent : t.text,
        border: 'none',
        borderRadius: 4,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        flex,
        fontFamily: EDITOR_FONTS.sans,
      }}
    >
      {children}
    </button>
  );
}

/** 删除退场残影：淡出后自摘。 */
function GhostNote({
  ghost,
  xOf,
  yOf,
  px,
  rowH,
  onDone,
}: {
  ghost: GhostNoteModel;
  xOf: (tick: number) => number;
  yOf: (midi: number) => number;
  px: number;
  rowH: number;
  onDone: () => void;
}) {
  const ref = useRef<Konva.Rect | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const tween = node.to({ opacity: 0, duration: ANIM_FADE, easing: EASE_OUT, onFinish: onDone });
    return () => {
      tween.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Rect
      ref={ref}
      x={xOf(ghost.start) + 0.75}
      y={yOf(ghost.midi) + 0.75}
      width={Math.max(2, ghost.length * px - 1.5)}
      height={Math.max(3, rowH - 1.5)}
      cornerRadius={2}
      fill={ghost.fill}
      opacity={ghost.opacity}
      stroke={ghost.stroke}
      strokeWidth={ghost.strokeWidth}
      listening={false}
    />
  );
}

/** 编辑反馈闪光：音符松手闪描边、音素边界提交闪高亮线，透明度衰减后自摘。 */
function FlashMark({
  flash,
  xOf,
  yOf,
  px,
  rowH,
  gridBottom,
  noteStroke,
  lineColor,
  onDone,
}: {
  flash: FlashModel;
  xOf: (tick: number) => number;
  yOf: (midi: number) => number;
  px: number;
  rowH: number;
  gridBottom: number;
  noteStroke: string;
  lineColor: string;
  onDone: () => void;
}) {
  const ref = useRef<Konva.Rect | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const tween = node.to({ opacity: 0, duration: ANIM_FLASH, easing: EASE_OUT, onFinish: onDone });
    return () => {
      tween.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (flash.kind === 'note') {
    return (
      <Rect
        ref={ref}
        x={xOf(flash.start) + 0.75}
        y={yOf(flash.midi) + 0.75}
        width={Math.max(2, flash.length * px - 1.5)}
        height={Math.max(3, rowH - 1.5)}
        cornerRadius={2}
        stroke={noteStroke}
        strokeWidth={1.5}
        listening={false}
      />
    );
  }
  return <Rect ref={ref} x={xOf(flash.tick) - 1} y={gridBottom} width={2} height={LANE_H} fill={lineColor} listening={false} />;
}

/** 音素序列右键重写浮层：单框编辑完整 token（含 lang/ 前缀），回车提交、Esc/点外部取消。 */
function PhonemeTokenEditor({
  studio,
  edit,
  onClose,
}: {
  studio: Studio;
  edit: { carrierId: string; tokenIndex: number; initialToken: string; label: string; x: number; y: number };
  onClose: () => void;
}) {
  const theme = useEditorTheme();
  const t = theme.tokens;
  const [draft, setDraft] = useState(edit.initialToken);
  const [localErr, setLocalErr] = useState('');
  const [attempted, setAttempted] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent): void => {
      if (e.target instanceof HTMLElement && e.target.closest('[data-phoneme-editor]')) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  useHotkey('Escape', onClose);

  const commit = (): void => {
    const clean = draft.trim();
    if (!clean || /\s/.test(clean) || !splitPhonemeTokenPrefix(clean).name) {
      setLocalErr('格式：音素 或 lang/音素（不含空格）');
      return;
    }
    if (clean === edit.initialToken) {
      onClose();
      return;
    }
    setAttempted(true);
    if (studio.rewritePhoneme(edit.carrierId, edit.tokenIndex, clean)) {
      onClose();
    }
  };

  const errorText = localErr || (attempted ? studio.error || '重写未应用' : '');

  return (
    <div
      data-phoneme-editor
      style={{
        position: 'absolute',
        left: edit.x,
        top: edit.y,
        zIndex: 11,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        width: 228,
        padding: 8,
        background: withAlpha(t.popup, 0.97),
        border: `1px solid ${t.border}`,
        borderRadius: 4,
        boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: t.textSecondary, fontFamily: EDITOR_FONTS.sans }}>
        <span>重写音素</span>
        <span style={{ fontFamily: EDITOR_FONTS.mono }}>{edit.label}</span>
      </div>
      <input
        ref={inputRef}
        value={draft}
        maxLength={64}
        placeholder="en/h 或 h"
        onChange={(e) => {
          setDraft(e.target.value);
          setLocalErr('');
          setAttempted(false);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') onClose();
        }}
        style={{ height: 26, padding: '0 8px', fontSize: 12, background: t.input, color: t.text, border: `1px solid ${errorText ? t.statusError : t.border}`, borderRadius: 3, outline: 'none', fontFamily: EDITOR_FONTS.mono }}
      />
      {errorText ? (
        <div style={{ fontSize: 10, color: t.statusError, fontFamily: EDITOR_FONTS.sans }}>{errorText}</div>
      ) : (
        <div style={{ fontSize: 10, color: t.textSecondary, fontFamily: EDITOR_FONTS.sans }}>
          可带语言前缀（如 en/h）；留空前缀则随单元语言 · 回车确认 / Esc 取消
        </div>
      )}
      <div style={{ display: 'flex', gap: 4 }}>
        <MenuButton primary flex={1} textAlign="center" onClick={commit}>确认</MenuButton>
        <MenuButton flex={1} textAlign="center" onClick={onClose}>取消</MenuButton>
      </div>
    </div>
  );
}

/** 歌词编辑（DOM 覆盖层：中文输入法需要真实 input）；双击音符或右键菜单打开，发音/音素修改移至音素序列。 */
function LyricEditor({ studio, left, top, refocus }: { studio: Studio; left: number; top: number; refocus: () => void }) {
  const theme = useEditorTheme();
  const t = theme.tokens;
  const editing = studio.editing;
  const note = editing ? studio.notes.find((item) => item.id === editing.id) : undefined;
  const [lyric, setLyric] = useState(note?.lyric ?? '');
  const lastId = useRef<string | null>(null);
  const lyricRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (lastId.current === editing?.id) return;
    lastId.current = editing?.id ?? null;
    setLyric(note?.lyric ?? '');
  }, [editing?.id, note?.lyric]);

  useEffect(() => {
    if (!editing) return;
    lyricRef.current?.focus();
  }, [editing?.id, editing?.field]);

  if (!editing || !note) return null;

  const save = (backwards = false): void => {
    if (lyric !== note.lyric) studio.patchText(note.id, lyric);
    studio.advanceEditing(note.id, backwards);
  };

  return (
    <div
      data-lyric-editor
      style={{ position: 'absolute', left, top, zIndex: 4, display: 'flex', background: withAlpha(t.popup, 0.97), border: `1px solid ${t.border}`, padding: 6, borderRadius: 4, boxShadow: '0 4px 14px rgba(0,0,0,0.4)' }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div>
        <input
          ref={lyricRef}
          value={lyric}
          maxLength={64}
          placeholder="字/音节"
          onChange={(e) => setLyric(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') save(e.shiftKey);
            else if (e.key === 'Escape') {
              studio.setEditing(null);
              refocus();
            }
          }}
          style={{ height: 24, width: 56, padding: '0 6px', fontSize: 12, textAlign: 'center', background: t.input, color: t.text, border: `1px solid ${t.border}`, borderRadius: 4, outline: 'none', fontFamily: EDITOR_FONTS.sans }}
        />
        <div style={{ fontSize: 10, color: t.textSecondary, textAlign: 'center', marginTop: 3, fontFamily: EDITOR_FONTS.sans }}>歌词</div>
      </div>
    </div>
  );
}
