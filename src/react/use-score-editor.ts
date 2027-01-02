/**
 * 钢琴窗测试台的状态编排（文档 + 历史 + 视图 + 选段 + 渲染缓存 + 播放）。
 *
 * 三条主线：
 * ① 编辑：StudioDoc 快照式历史（undo/redo），选中集独立于文档；
 * ② 切段缓存：整棵时间轴解析一次 → 段 → 每段渲染状态 → 指纹。指纹命中即复用波形，
 *    所以「反复听同一选区且路径上没改音符」不会重新送 GPU（已敲定的缓存口径），
 *    换选区也不会让缓存失效（段边界与选区无关）；缓存只在当前页面实例的内存里，
 *    刷新、离开页面或退出标签页后重进都必须重新渲染（音频不落盘）。
 * ③ 播放：段按整轴绝对秒排进 AudioContext，播放头由 ctx.currentTime 推导，
 *    只渲染选区内的段也不影响音画对齐（未就绪的段就是静音空洞）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from 'react';
import { autoSnapDivision } from './snap-grid';
import {
  addNotes,
  deleteNotes,
  mapNotes,
  mergeSelection,
  resizeNote as resizeNoteOp,
  fillLyrics as fillLyricsDoc,
  setLyric,
  setTempo as setTempoDoc,
  shiftNotes,
  splitSelection,
  applyAutomationDurations,
  applySyllableUnits,
  setPhonemeSequencePositions,
  type SyllableUnitInput,
} from '../core/doc-ops';
import {
  curveGridLength,
  ensureCurve as ensureCurveDoc,
  paintCurve as paintCurveDoc,
  paintCurveLine as paintCurveLineDoc,
  removeCurve as removeCurveDoc,
  resizeCurveGrid as resizeCurveGridDoc,
  setCurveStep as setCurveStepDoc,
  setCurveValue as setCurveValueDoc,
  setCurveValueAtTick as setCurveValueAtTickDoc,
  setCurveValues as setCurveValuesDoc,
  type CurvePoint,
} from '../core/curves';
import {
  addAudioClip,
  audioClipEndTick,
  audioClipStartSec,
  moveAudioClip as moveAudioClipDoc,
  patchAudioClip as patchAudioClipDoc,
  removeAudioClip as removeAudioClipDoc,
  splitAudioClip as splitAudioClipDoc,
  trimAudioClip as trimAudioClipDoc,
  type AudioClipPatch,
} from '../core/audio';
import {
  addTrack as addTrackDoc,
  findVocalTrack,
  moveTrack as moveTrackDoc,
  removeTrack as removeTrackDoc,
  renameTrack as renameTrackDoc,
  suggestTrackName,
} from '../core/tracks';
import { DEFAULT_NOTE_LYRIC, makeNote, playbackWindow, resolveTimeline, secToTick, snapTick, splitSegments } from '../core/timeline';
import {
  buildSegmentPayloadDetailed,
  groupViews,
  segmentPhonemeSequenceKey,
  validSequencePositions,
  type GroupView,
  type PhonemeBlock,
  type PhonemeBoundaryView,
  type SegmentPayload,
  type SyllableResolver,
} from '../core/segment';
import { phrasePhonemeLane, soundingTickIntervalsFromSegments } from '../core/edge-padding';
import { rewriteGroupPhonemeToken, splitPhonemeTokenPrefix } from '../core/phoneme-token';
import { resolveLyricInput } from './lyric-input';
import type { SegmentPhonemePlanResult } from '../core/phonemes';
import { defaultFingerprint } from '../core/fingerprint';
import {
  applyAudioReadyToStore,
  createReadyAudioStore,
  hasReadyFingerprint,
  readTrackReadyAudio,
  retainTrackReadyAudio,
  transitionAudioReady,
  type AudioReadyStatus,
  type ReadyAudioStore,
  type TrackAudioReadyEvent,
} from '../core/audio-ready';
import { RenderQueue, type QueueItem } from './render-queue';
import { downloadBlob, encodeWav, getStudioPlayer, stamp, type PlayableClip } from './audio-engine';
import {
  decodeAudioFile,
  getAudioAsset,
  getAudioAssetsVersion,
  subscribeAudioAssets,
} from './audio-assets';
import { importToDoc, importTracksToDoc, writeDocMidi, type MidiImport } from '../core/midi';
import { assertImportableDoc } from '../core/format';
import {
  DEFAULT_REST_SPLIT,
  defaultCurveStep,
  emptyAudioTrack,
  emptyCurves,
  emptyDoc,
  emptyVocalTrack,
  type AudioTrack,
  type ResolvedTimeline,
  type Segment,
  type StudioDoc,
  type StudioNote,
  type StudioTrack,
  type Syllable,
  type VocalCurves,
  type VocalTrack,
} from '../core/types';
import type { EditorBackend, RenderStageEvent, UseScoreEditorOptions, VoicePrepStatus } from './types';

/** 工具：tap = 点击（选中/菜单/拖画布，库乐队心智，触屏友好，默认）；select = 框选；draw = 拖画音符。 */
export type Tool = 'tap' | 'select' | 'draw';
export type SegmentStatus = 'idle' | 'queued' | 'rendering' | 'ready' | 'failed';

export interface ViewState {
  pxPerTick: number;
  rowHeight: number;
  scrollX: number;
  scrollY: number;
  /** 当前生效的吸附分母（每拍分母），0 = 吸附关闭；开启时由自动吸附按缩放维护。 */
  snap: number;
  /** 自动吸附开关：开启后吸附步长自动匹配当前缩放下显示的最小音符时值。 */
  snapEnabled: boolean;
  tool: Tool;
}

export interface SegmentResult {
  samples: Float32Array;
  sampleRate: number;
  /** samples[0] 相对 segment.startSec 的偏移秒（默认 0；保留头边距 SP 时为负）。 */
  offsetSec?: number;
}

export interface SegmentView {
  segment: Segment;
  /** 段的中立契约载荷（音节/成员/有效音素时长/边距/曲线）。 */
  payload: SegmentPayload;
  fingerprint: string;
  status: SegmentStatus;
  /** 音频就绪状态机当前状态（绿/橙段状态带数据源）：就绪 = 当前活跃轨道该段已有可播放音频。 */
  audioReady: AudioReadyStatus;
  audio: SegmentResult | null;
  /** UI 派生视图：组时轴表现（groupViews 从 segment + payload 推导）。 */
  groups: GroupView[];
  /** UI 派生视图：逐音素时长条（phrasePhonemeBlocks：DS 词时间线，声母在拍点前、韵母对齐音符起点）。 */
  blocks: PhonemeBlock[];
  /** UI 派生视图：逐内部边界元数据（boundaries[i].positionSec = blocks[i+1].startSec）。 */
  boundaries: PhonemeBoundaryView[];
  /** 首音素左边缘（序列起点，可越出段边界伸入句间空隙），positionSec = blocks[0].startSec。 */
  headBoundary: PhonemeBoundaryView;
  /** 末音素右边缘（序列终点，可越出段边界伸入句间空隙），positionSec = 末块右端。 */
  tailBoundary: PhonemeBoundaryView;
  /** 段三层计划原始结果（用户偏移换算基准；UI 展示请用 boundaries）。 */
  plan: SegmentPhonemePlanResult;
}

/** 段音频在整轴上的排程起点（秒）：startSec 加宿主声明的波形偏移。 */
export function segmentAudioAtSec(segment: Pick<Segment, 'startSec'>, offsetSec?: number): number {
  return segment.startSec + (offsetSec !== undefined && Number.isFinite(offsetSec) ? offsetSec : 0);
}

/** 队列任务：键 = 段指纹，排序依据 = 段起点；view 快照随任务走（执行时不再回头查表）。 */
interface RenderTask extends QueueItem {
  index: number;
  trackId: string;
  view: SegmentView;
}

const MAX_TICK = 1 << 26;
/** 编辑后空闲多久开始预渲染（ms）：太短会被连续编辑反复打断，太长等于没预热。 */
const PREWARM_DEBOUNCE_MS = 1000;
/** 播放中同步播放头给队列的节流间隔（ms）：并发档位按剩余时间重算，不必逐帧。 */
const CURSOR_SYNC_MS = 500;
/** 视图动画（useStudio 内 rAF）：指数逼近时间常量与兜底时长；连续滚轮手势可中途改目标。 */
const VIEW_TAU_SEC = 0.055;
const VIEW_MAX_SEC = 0.4;
const DEFAULT_PX_PER_TICK = 0.25;

/** 时间轴缩放动画轴：锚定内容 tick 在动画期间保持屏幕 x（scrollX = anchorTick·cur − offsetLeft）。 */
interface TimeZoomAnim {
  target: number;
  cur: number;
  anchorTick: number;
  offsetLeft: number;
  /** scrollX 上限基准（tick）：键盘/工具栏收敛在内容末尾；滚轮路径不设上限（null，与原语义一致）。 */
  spanMax: number | null;
}

/** 行高缩放动画轴：锚定内容 midi 在动画期间保持屏幕 y。 */
interface RowZoomAnim {
  target: number;
  cur: number;
  anchorMidi: number;
  offsetTop: number;
}

/** 滚动动画轴（水平/垂直同构）：目标位置按滚轮事件累积，rAF 逼近；每帧按当前视口 clamp。 */
interface ScrollAxisAnim {
  target: number;
  cur: number;
}

interface ViewAnimState {
  raf: number;
  last: number;
  startedAt: number;
  time: TimeZoomAnim | null;
  rows: RowZoomAnim | null;
  scrollX: ScrollAxisAnim | null;
  scrollY: ScrollAxisAnim | null;
}

/** 指数逼近：快进慢收的连续缩放/滚动手感；收敛阈值按相对量取，终值精确落到 target。 */
function approachView(cur: number, target: number, dt: number): number {
  const diff = target - cur;
  if (Math.abs(diff) <= Math.max(Math.abs(target), Math.abs(cur), 1e-6) * 3e-4) return target;
  return cur + diff * (1 - Math.exp(-dt / VIEW_TAU_SEC));
}

/** 动画帧的 scrollX：锚点恒定 + 可选内容末尾上限（与即时版各入口的 clamp 语义逐条一致）。 */
function zoomScrollX(anim: TimeZoomAnim, gridW: number): number {
  const anchored = Math.max(0, anim.anchorTick * anim.cur - anim.offsetLeft);
  if (anim.spanMax === null) return anchored;
  return Math.min(Math.max(0, anim.spanMax * anim.cur - gridW), anchored);
}

/** 动画帧的 scrollY：锚点恒定 + 行总高上限。 */
function zoomScrollY(anim: RowZoomAnim, gridH: number): number {
  return Math.min(Math.max(0, 128 * anim.cur - gridH), Math.max(0, (127 - anim.anchorMidi) * anim.cur - anim.offsetTop));
}

/** 音符跨度（tick）：键盘/工具栏缩放的 scrollX 上限基准。 */
function spanTickOf(notes: readonly StudioNote[]): number {
  return notes.reduce((max, note) => Math.max(max, note.start + note.length), 0);
}

/** 空轨的稳定空音符数组（避免每次渲染产生新引用）。 */
const EMPTY_NOTES: StudioNote[] = [];

/** 当前活动轨的内容跨度（tick）：人声轨看音符、音频轨看片段终点。 */
function activeSpanTickOf(doc: StudioDoc, trackId: string): number {
  const track = doc.tracks.find((item) => item.id === trackId);
  if (!track) return 0;
  if (track.kind === 'vocal') return spanTickOf(track.notes);
  return track.clips.reduce((max, clip) => Math.max(max, audioClipEndTick(doc, clip)), 0);
}

export function useScoreEditor(options: UseScoreEditorOptions) {
  const {
    backend,
    initialDoc,
    doc: controlledDoc,
    onDocChange,
    voiceId,
    language = 'zh',
    renderConfig,
    restSplitSeconds: restSplitOption,
    storagePrefix = 'omni-score',
    transformCommit,
    suspendAutoPrewarm = false,
    activeTrackId: controlledActiveTrackId,
    defaultActiveTrackId,
    onActiveTrackChange,
  } = options;
  const restSplitSeconds = restSplitOption ?? DEFAULT_REST_SPLIT;
  const prewarmStorageKey = `${storagePrefix}-prewarm`;

  // ── 工程 / 历史 / 选区 / 视图 ──
  const [docState, setDocState] = useState<StudioDoc>(() => initialDoc ?? emptyDoc());
  const doc = controlledDoc ?? docState;
  // 活动轨：当前编辑/播放的人声轨或音频轨（找不到时退回第一条轨）；受控 activeTrackId 优先。
  const [activeTrackIdState, setActiveTrackIdState] = useState<string>(
    () => defaultActiveTrackId ?? doc.tracks[0]?.id ?? '',
  );
  const activeTrackId = controlledActiveTrackId ?? activeTrackIdState;
  const activeTrack: StudioTrack = doc.tracks.find((track) => track.id === activeTrackId) ?? doc.tracks[0];
  const activeVocal: VocalTrack | undefined = activeTrack?.kind === 'vocal' ? activeTrack : undefined;
  const activeAudio: AudioTrack | undefined = activeTrack?.kind === 'audio' ? activeTrack : undefined;
  const notes = activeVocal?.notes ?? EMPTY_NOTES;
  const activeCurves: VocalCurves = activeVocal?.curves ?? emptyCurves(defaultCurveStep(doc.ticksPerBeat));
  const activeTrackIdRef = useRef(activeTrack?.id ?? '');
  activeTrackIdRef.current = activeTrack?.id ?? '';
  const switchActiveTrackId = useCallback((nextId: string): void => {
    activeTrackIdRef.current = nextId;
    setActiveTrackIdState(nextId);
    onActiveTrackChangeRef.current?.(nextId);
  }, []);
  const prevActiveTrackRef = useRef(activeTrack?.id);
  useEffect(() => {
    if (prevActiveTrackRef.current === activeTrack?.id) return undefined;
    prevActiveTrackRef.current = activeTrack?.id;
    setSelection(new Set<string>());
    setEditing(null);
    return undefined;
  }, [activeTrack?.id]);
  const activeVocalIdRef = useRef<string | undefined>(activeVocal?.id);
  activeVocalIdRef.current = activeVocal?.id;
  const docRef = useRef(doc);
  const onDocChangeRef = useRef(onDocChange);
  onDocChangeRef.current = onDocChange;
  const transformCommitRef = useRef(transformCommit);
  transformCommitRef.current = transformCommit;
  const backendRef = useRef(backend);
  backendRef.current = backend;
  const [past, setPast] = useState<StudioDoc[]>([]);
  const [future, setFuture] = useState<StudioDoc[]>([]);
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [view, setViewBase] = useState<ViewState>({
    pxPerTick: DEFAULT_PX_PER_TICK,
    rowHeight: 16,
    scrollX: 0,
    scrollY: (127 - 76) * 16,
    snap: autoSnapDivision(DEFAULT_PX_PER_TICK, doc.ticksPerBeat),
    snapEnabled: true,
    tool: 'draw',
  });
  const [editing, setEditing] = useState<{ id: string; field: 'lyric' } | null>(null);
  /** PianoRoll 回报的网格区尺寸（px），供 zoom 做视口中心锚定；动画器经 ref 读实时值，state 供渲染消费者（预览区）订阅。 */
  const rollViewportRef = useRef({ gridW: 600, gridH: 400 });
  const [rollViewport, setRollViewportState] = useState({ gridW: 600, gridH: 400 });
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  });

  // ── 视图动画（rAF 指数逼近）：缩放（锚点内容保持屏幕位置）与滚轮滚动（目标位置累积）。
  // 连续手势可中途改目标（retarget）；拖拽平移仍即时；用户发起的平移/跳转在手势起点显式
  // stopViewAnim() 终止动画；播放头自动跟随不终止——动画期间 scroll 每帧由动画器覆盖，
  // 结束后跟随自然恢复。同一轴上滚动与缩放并发时滚动优先（后到的手势接管该轴，缩放轴继续
  // 推进 scale/行高），滚动收敛后钉在落点直至动画整体结束。 ──
  const viewAnimRef = useRef<ViewAnimState | null>(null);

  const stopViewAnim = useCallback((): void => {
    const anim = viewAnimRef.current;
    if (!anim) return;
    cancelAnimationFrame(anim.raf);
    viewAnimRef.current = null;
  }, []);

  useEffect(() => () => stopViewAnim(), [stopViewAnim]);

  const startViewAnim = useCallback(
    (patch: { time?: TimeZoomAnim; rows?: RowZoomAnim; scrollX?: ScrollAxisAnim | null; scrollY?: ScrollAxisAnim | null }): void => {
      const running = viewAnimRef.current;
      if (running) {
        if (patch.time) running.time = patch.time;
        if (patch.rows) running.rows = patch.rows;
        if (patch.scrollX !== undefined) running.scrollX = patch.scrollX;
        if (patch.scrollY !== undefined) running.scrollY = patch.scrollY;
        running.startedAt = performance.now();
        return;
      }
      const anim: ViewAnimState = {
        raf: 0,
        last: 0,
        startedAt: performance.now(),
        time: patch.time ?? null,
        rows: patch.rows ?? null,
        scrollX: patch.scrollX ?? null,
        scrollY: patch.scrollY ?? null,
      };
      viewAnimRef.current = anim;
      const step = (ts: number): void => {
        if (viewAnimRef.current !== anim) return;
        const dt = anim.last ? Math.min((ts - anim.last) / 1000, 0.064) : 1 / 60;
        anim.last = ts;
        const settle = (ts - anim.startedAt) / 1000 >= VIEW_MAX_SEC;
        const { gridW, gridH } = rollViewportRef.current;
        if (anim.time) anim.time.cur = settle ? anim.time.target : approachView(anim.time.cur, anim.time.target, dt);
        if (anim.rows) anim.rows.cur = settle ? anim.rows.target : approachView(anim.rows.cur, anim.rows.target, dt);
        const pxNow = anim.time ? anim.time.cur : viewRef.current.pxPerTick;
        const rowNow = anim.rows ? anim.rows.cur : viewRef.current.rowHeight;
        const maxX = anim.scrollX ? Math.max(0, activeSpanTickOf(docRef.current, activeTrackIdRef.current) * pxNow - gridW) : 0;
        const maxY = anim.scrollY ? Math.max(0, 128 * rowNow - gridH) : 0;
        if (anim.scrollX) {
          anim.scrollX.target = Math.max(0, Math.min(maxX, anim.scrollX.target));
          anim.scrollX.cur = settle ? anim.scrollX.target : approachView(anim.scrollX.cur, anim.scrollX.target, dt);
        }
        if (anim.scrollY) {
          anim.scrollY.target = Math.max(0, Math.min(maxY, anim.scrollY.target));
          anim.scrollY.cur = settle ? anim.scrollY.target : approachView(anim.scrollY.cur, anim.scrollY.target, dt);
        }
        const ppqNow = docRef.current.ticksPerBeat;
        setViewBase((prev) => {
          const nextPx = anim.time ? anim.time.cur : prev.pxPerTick;
          return {
            ...prev,
            ...(anim.time ? { pxPerTick: nextPx } : {}),
            snap: prev.snapEnabled === false ? 0 : autoSnapDivision(nextPx, ppqNow),
            ...(anim.rows ? { rowHeight: anim.rows.cur } : {}),
            ...(anim.scrollX ? { scrollX: Math.max(0, Math.min(maxX, anim.scrollX.cur)) } : anim.time ? { scrollX: zoomScrollX(anim.time, gridW) } : {}),
            ...(anim.scrollY ? { scrollY: Math.max(0, Math.min(maxY, anim.scrollY.cur)) } : anim.rows ? { scrollY: zoomScrollY(anim.rows, gridH) } : {}),
          };
        });
        if (
          (!anim.time || anim.time.cur === anim.time.target) &&
          (!anim.rows || anim.rows.cur === anim.rows.target) &&
          (!anim.scrollX || anim.scrollX.cur === anim.scrollX.target) &&
          (!anim.scrollY || anim.scrollY.cur === anim.scrollY.target)
        ) {
          viewAnimRef.current = null;
          return;
        }
        anim.raf = requestAnimationFrame(step);
      };
      anim.raf = requestAnimationFrame(step);
    },
    [],
  );

  // ── 宿主适配器侧：发音/词典准备、渲染校验 ──
  const [voicePrep, setVoicePrep] = useState({ busy: false, text: '', error: '', entries: 0, ready: false });
  const lexicon = voicePrep;
  const resolverReady = backend.prepareVoice ? voicePrep.ready : true;
  const configError = useMemo(() => backend.validateConfig?.(renderConfig) ?? null, [backend, renderConfig]);
  const hasSynth = Boolean(backend.renderSegment);
  const canRenderBackend = backend.canRender ? backend.canRender(renderConfig) : true;
  const [error, setError] = useState('');
  const [log, setLog] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    if (!backend.prepareVoice) {
      setVoicePrep({ busy: false, text: '', error: '', entries: 0, ready: true });
      return undefined;
    }
    if (!voiceId) {
      setVoicePrep({ busy: false, text: '', error: '', entries: 0, ready: false });
      return undefined;
    }
    setVoicePrep({ busy: true, text: '声库加载中…', error: '', entries: 0, ready: false });
    const report = (status: VoicePrepStatus): void => {
      if (cancelled) return;
      setVoicePrep((prev) => ({
        busy: status.busy ?? prev.busy,
        text: status.text ?? prev.text,
        error: status.error ?? prev.error,
        entries: status.entries ?? prev.entries,
        ready: status.ready ?? prev.ready,
      }));
    };
    void backend.prepareVoice(voiceId, language, report).then(() => {
      if (cancelled) return;
      setVoicePrep((prev) => ({ ...prev, busy: false }));
    }).catch((e) => {
      if (cancelled) return;
      setVoicePrep({
        busy: false,
        text: '',
        error: e instanceof Error ? e.message : String(e),
        entries: 0,
        ready: false,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [backend, voiceId, language]);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(prewarmStorageKey);
      if (saved !== null) setAutoPrewarmState(saved !== '0');
    } catch {
      /* 本地存储不可用时保持默认开 */
    }
  }, [prewarmStorageKey]);

  const setAutoPrewarm = useCallback((value: boolean): void => {
    setAutoPrewarmState(value);
    try {
      window.localStorage.setItem(prewarmStorageKey, value ? '1' : '0');
    } catch {
      /* 本地存储不可用时仅本次会话生效 */
    }
    if (value) return;
    // 关掉只影响「未播放时的自动预热」：在飞任务让它跑完，不再发新的；播放中不动（那是补漏不是预热）。
    const { playing: nowPlaying, paused: nowPaused } = latestRef.current;
    if (!nowPlaying && !nowPaused) queueRef.current?.setTasks([]);
  }, [prewarmStorageKey]);

  // ── 渲染与播放 ──
  const [readyStore, setReadyStore] = useState<ReadyAudioStore>(() => createReadyAudioStore());
  /** 在飞任务的指纹集（队列快照）：段状态带据此标「渲染中」。 */
  const [activeKeys, setActiveKeys] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [progress, setProgress] = useState('');
  const [rendering, setRendering] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const [playing, setPlaying] = useState(false);
  /** 暂停中（transport 停在当前位置，恢复从当前位置继续；后台渲染不受影响）。 */
  const [paused, setPaused] = useState(false);
  /** 播放头停住等待声源渲染的段 index（null = 未在等待）。 */
  const [awaitSeg, setAwaitSeg] = useState<number | null>(null);
  /** 编辑后自动预渲染（默认开）；关掉后只在按下播放时补渲染。 */
  const [autoPrewarm, setAutoPrewarmState] = useState(true);
  const playheadRef = useRef(0);
  /** 就绪表 / 失败 / 段视图的同步镜像：队列与调度回调读最新值，不等 React flush。 */
  const readyStoreRef = useRef<ReadyAudioStore>(readyStore);
  readyStoreRef.current = readyStore;
  const onActiveTrackChangeRef = useRef(onActiveTrackChange);
  onActiveTrackChangeRef.current = onActiveTrackChange;
  const failedRef = useRef(failed);
  const viewsRef = useRef<SegmentView[]>([]);
  /** 上一次交给播放器的段索引集：轨道切换后用于停掉/清掉已不存在的段声源。 */
  const scheduledIndexesRef = useRef<ReadonlySet<number>>(new Set<number>());
  const targetKeysRef = useRef<ReadonlySet<number>>(new Set<number>());
  /** 队列任务执行时需要的最新上下文（宿主渲染配置 / 运输态）。 */
  const latestRef = useRef({ renderConfig, playing, paused });

  const note = useCallback((message: string): void => {
    setLog((lines) => [`${new Date().toLocaleTimeString()} ${message}`, ...lines].slice(0, 80));
  }, []);

  /** 统一“音频就绪”写入口：内部渲染结果与宿主 onAudioReady 事件共用同一状态源与播放器同步。 */
  const applyAudioReady = useCallback((event: TrackAudioReadyEvent): void => {
    const next = applyAudioReadyToStore(readyStoreRef.current, event);
    readyStoreRef.current = next;
    setReadyStore(next);

    if (event.audio) {
      if (event.audio.fingerprint) {
        const fp = event.audio.fingerprint;
        setFailed((prev) => {
          if (!prev.has(fp)) return prev;
          const n = new Set(prev);
          n.delete(fp);
          failedRef.current = n;
          return n;
        });
      }
      if (event.trackId === activeTrackIdRef.current) {
        const view = viewsRef.current.find((v) => v.segment.index === event.segmentIndex);
        const startSec = view?.segment.startSec;
        if (startSec !== undefined) {
          getStudioPlayer().upsertSegment({
            index: event.segmentIndex,
            atSec: startSec + (event.audio.offsetSec ?? 0),
            samples: event.audio.samples,
            sampleRate: event.audio.sampleRate,
          });
        }
      }
    } else if (event.trackId === activeTrackIdRef.current) {
      getStudioPlayer().invalidateSegment(event.segmentIndex);
    }
  }, []);

  useEffect(() => {
    const subscribe = backend.onAudioReady;
    if (!subscribe) return undefined;
    const listener = (event: { trackId?: string; segmentIndex: number; audio: TrackAudioReadyEvent['audio'] }): void => {
      const trackId = event.trackId ?? activeTrackIdRef.current;
      if (!trackId || !Number.isInteger(event.segmentIndex) || event.segmentIndex < 0) return;
      if (!docRef.current.tracks.some((t) => t.id === trackId)) return;
      applyAudioReady({ trackId, segmentIndex: event.segmentIndex, audio: event.audio });
    };
    const unsubscribe = subscribe(listener);
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [backend, applyAudioReady]);

  const apply = useCallback((next: StudioDoc): void => {
    docRef.current = next;
    setDocState(next);
    onDocChangeRef.current?.(next);
  }, []);

  useEffect(() => {
    if (controlledDoc !== undefined) docRef.current = controlledDoc;
  }, [controlledDoc]);

  /** 提交一次编辑并压历史（拖动结束、歌词落盘都走这里，拖动过程用 draft 不入栈）。 */
  const commit = useCallback((next: StudioDoc): void => {
    const prev = docRef.current;
    const mapped = transformCommitRef.current ? transformCommitRef.current(prev, next) : next;
    if (mapped === prev) return;
    setPast((stack) => [...stack.slice(-150), prev]);
    setFuture([]);
    apply(mapped);
  }, [apply]);

  const undo = useCallback((): void => {
    setPast((stack) => {
      const prev = stack[stack.length - 1];
      if (!prev) return stack;
      setFuture((f) => [docRef.current, ...f]);
      apply(prev);
      return stack.slice(0, -1);
    });
  }, [apply]);

  const redo = useCallback((): void => {
    setFuture((stack) => {
      const next = stack[0];
      if (!next) return stack;
      setPast((p) => [...p, docRef.current]);
      apply(next);
      return stack.slice(1);
    });
  }, [apply]);

  /** 曲速（BPM）：入撤销栈可回退；值不变时不产生历史。 */
  const setTempo = useCallback((bpm: number): void => {
    const next = setTempoDoc(docRef.current, bpm);
    if (next !== docRef.current) commit(next);
  }, [commit]);

  // ── 时间轴解析（整轴一次；选区只过滤要渲染的段，不动段边界）──
  // 活动轨为音频轨时没有可渲染的人声段；反之只解析当前人声轨。
  const timeline = useMemo<ResolvedTimeline>(() => {
    if (!activeVocal) return { notes: [], dropped: [], curves: emptyCurves(defaultCurveStep(doc.ticksPerBeat)) };
    return resolveTimeline(doc, 0, MAX_TICK, activeVocal.id);
  }, [doc, activeVocal]);
  const segments = useMemo(() => splitSegments(timeline, restSplitSeconds), [timeline, restSplitSeconds]);
  const dropped = useMemo(() => new Set(timeline.dropped), [timeline.dropped]);

  // 音频资产后补登记时触发重算：可播放片段与导出混音都按 assetId 取 PCM。
  const assetsVersion = useSyncExternalStore(subscribeAudioAssets, getAudioAssetsVersion, getAudioAssetsVersion);
  const audioClips = useMemo<PlayableClip[]>(() => {
    const list: PlayableClip[] = [];
    for (const track of doc.tracks) {
      if (track.kind !== 'audio') continue;
      for (const clip of track.clips) {
        const asset = getAudioAsset(clip.assetId);
        if (!asset) continue;
        list.push({
          key: `${track.id}:${clip.id}`,
          atSec: audioClipStartSec(doc, clip),
          offsetSec: clip.offsetSec,
          durationSec: clip.durationSec,
          gain: clip.gain ?? 1,
          samples: asset.samples,
          sampleRate: asset.sampleRate,
        });
      }
    }
    return list;
  }, [doc, assetsVersion]);
  const audioSpanSec = useMemo(
    () => doc.tracks.reduce((max, track) => (track.kind === 'audio'
      ? track.clips.reduce((inner, clip) => Math.max(inner, audioClipStartSec(doc, clip) + clip.durationSec), max)
      : max), 0),
    [doc],
  );
  const vocalEndSec = segments.length ? segments[segments.length - 1].endSec : 0;
  const totalSeconds = Math.max(vocalEndSec, audioSpanSec);
  const resolve = useMemo<SyllableResolver | undefined>(() => {
    const fn = backend.resolveSyllable;
    return fn ? (lyric, pinyin) => fn(lyric, pinyin) : undefined;
  }, [backend]);

  /** 选区跨度（tick）；未选 = 全曲。 */
  const selectionSpan = useMemo(() => {
    if (!selection.size) return null;
    let from = Infinity;
    let to = -Infinity;
    for (const item of notes) {
      if (!selection.has(item.id)) continue;
      from = Math.min(from, item.start);
      to = Math.max(to, item.start + item.length);
    }
    return Number.isFinite(from) && to > from ? { from, to } : null;
  }, [notes, selection]);

  const targetKeys = useMemo(() => {
    if (!selectionSpan) return new Set(segments.map((s) => s.index));
    const hits = new Set<number>();
    for (const segment of segments) {
      if (segment.startTick < selectionSpan.to && segment.endTick > selectionSpan.from) hits.add(segment.index);
    }
    return hits;
  }, [segments, selectionSpan]);

  /** 段 → 中立契约载荷 + 指纹 + 已缓存波形 + UI 派生视图（groups/blocks/boundaries）。 */
  const views = useMemo<SegmentView[]>(() => {
    const built = segments.map((segment) => {
      const sequenceKey = segmentPhonemeSequenceKey(segment);
      const stored = sequenceKey ? activeVocal?.phonemeSequences?.[sequenceKey] : undefined;
      const detailed = buildSegmentPayloadDetailed(segment, resolve, {
        language,
        trackLanguage: activeVocal?.language,
        curveLayers: activeVocal?.curveLayers,
        ...(stored ? { sequencePositions: stored } : {}),
      });
      const payload = detailed.payload;
      const fingerprint = backend.fingerprint
        ? backend.fingerprint({ segment, payload, config: renderConfig })
        : defaultFingerprint(payload, renderConfig);
      const trackId = activeVocal?.id ?? '';
      const audio = readTrackReadyAudio(readyStore, trackId, segment.index, fingerprint);
      const audioReady = transitionAudioReady('notReady', audio ? { type: 'audio-received' } : { type: 'audio-revoked' });
      const groups = groupViews(segment, payload.syllables, payload.members);
      const { blocks, boundaries, headBoundary, tailBoundary } = phrasePhonemeLane(groups, segment.notes, payload, detailed.plan, {
        language,
        trackLanguage: activeVocal?.language,
      });
      const view: SegmentView = {
        segment,
        payload,
        fingerprint,
        status: audio ? 'ready' : 'idle' as SegmentStatus,
        audioReady,
        audio,
        groups,
        blocks,
        boundaries,
        headBoundary,
        tailBoundary,
        plan: detailed.plan,
      };
      const seqEnd = tailBoundary.positionSec;
      const seqStart = headBoundary.positionSec;
      return { view, seqStart, seqEnd };
    });
    return built.map(({ view }, index) => {
      const prev = built[index - 1];
      const next = built[index + 1];
      // 外缘最多拖到相邻句序列的末/首边界（或全局时间 0），序列间不重叠。
      const prevEndRel = prev ? prev.view.segment.startSec + prev.seqEnd - view.segment.startSec : undefined;
      const nextStartRel = next ? next.view.segment.startSec + next.seqStart - view.segment.startSec : undefined;
      const floorHeadMin = -view.segment.startSec;
      const headMin = Math.min(
        prevEndRel !== undefined ? Math.max(prevEndRel, floorHeadMin) : floorHeadMin,
        view.headBoundary.positionSec,
      );
      const tailMax = nextStartRel !== undefined
        ? Math.max(nextStartRel, view.tailBoundary.positionSec)
        : view.tailBoundary.maxPositionSec;
      return {
        ...view,
        headBoundary: { ...view.headBoundary, minPositionSec: headMin },
        tailBoundary: { ...view.tailBoundary, maxPositionSec: tailMax },
      };
    });
    // voicePrep.ready/entries：未命中音节不落盘 syllable，词典就绪后需重算 payload 解除 unknown 缓存。
  }, [segments, resolve, backend, language, renderConfig, readyStore, activeVocal?.id, activeVocal?.language, activeVocal?.curveLayers, activeVocal?.phonemeSequences, resolverReady, voicePrep.entries]);

  /** 当前人声轨发声位置（tick 区间）：由当前音素块实时派生，排除休止组与 SP/AP 音素。 */
  const soundingIntervals = useMemo(
    () => soundingTickIntervalsFromSegments(
      views.map((item) => ({ startTick: item.segment.startTick, blocks: item.blocks })),
      doc.tempo,
      doc.ticksPerBeat,
    ),
    [views, doc.tempo, doc.ticksPerBeat],
  );

  const viewsWithStatus = useMemo<SegmentView[]>(() => views.map((item) => ({
    ...item,
    status: item.audio
      ? 'ready'
      : activeKeys.has(item.fingerprint)
        ? 'rendering'
        : failed.has(item.fingerprint)
          ? 'failed'
          : targetKeys.has(item.segment.index)
            ? 'queued'
            : 'idle',
  })), [views, activeKeys, failed, targetKeys]);

  /** 镜像同步（渲染期直接赋值）：队列与调度回调读最新事实，不等 effect 落地——
   *  否则编辑后一帧内完成的任务会通过 stale 检查，把过期音频写进播放器。 */
  viewsRef.current = viewsWithStatus;
  readyStoreRef.current = readyStore;
  failedRef.current = failed;
  latestRef.current = { renderConfig, playing, paused };
  targetKeysRef.current = targetKeys;

  /** 音符 → 音节/组（UI 的歌词行、红标与编辑面板共用）。 */
  const layout = useMemo(() => {
    const syllableByNote = new Map<string, Syllable>();
    const groupByNote = new Map<string, GroupView>();
    const unknownNotes = new Set<string>();
    for (const item of viewsWithStatus) {
      for (const group of item.groups) {
        const syllable = {
          lyric: group.lyric,
          pinyin: group.pinyin,
          phonemes: group.phonemes,
          unknown: group.unknown,
        };
        for (const id of group.ids) {
          syllableByNote.set(id, syllable);
          groupByNote.set(id, group);
          if (group.unknown && !group.rest) unknownNotes.add(id);
        }
      }
    }
    return { syllableByNote, groupByNote, unknownNotes };
  }, [viewsWithStatus]);

  const unknownLyrics = useMemo(() => {
    const set = new Set<string>();
    for (const item of viewsWithStatus) {
      if (!targetKeys.has(item.segment.index)) continue;
      for (const lyric of item.payload.unknown) set.add(lyric);
    }
    return [...set];
  }, [viewsWithStatus, targetKeys]);

  const summary = useMemo(() => {
    const target = viewsWithStatus.filter((v) => targetKeys.has(v.segment.index));
    const ready = target.filter((v) => v.audio).length;
    return `${ready}/${target.length} 段有声${selectionSpan ? '（选区内）' : '（全曲）'} · ${segments.length} 段 / ${totalSeconds.toFixed(1)}s`;
  }, [viewsWithStatus, targetKeys, selectionSpan, segments.length, totalSeconds]);

  const playbackMissingCount = useMemo(
    () => viewsWithStatus.filter((v) => targetKeys.has(v.segment.index) && !v.audio).length,
    [viewsWithStatus, targetKeys],
  );

  // ── 播放调度（缓存段增量注册进播放器；段引用未变时 upsert 自动跳过） ──
  const schedule = useCallback((): void => {
    const player = getStudioPlayer();
    player.setDuration(totalSeconds);
    player.setAudioClips(audioClips);
    const currentIndexes = new Set<number>();
    for (const v of viewsWithStatus) {
      currentIndexes.add(v.segment.index);
      const audio = readTrackReadyAudio(readyStoreRef.current, activeVocalIdRef.current ?? '', v.segment.index, v.fingerprint);
      if (audio) {
        player.upsertSegment({
          index: v.segment.index,
          atSec: segmentAudioAtSec(v.segment, audio.offsetSec),
          samples: audio.samples,
          sampleRate: audio.sampleRate,
        });
      } else {
        // 编辑/重切后该段内容已变：旧波形必须立即失效，否则播放头会播出过期音频。
        player.invalidateSegment(v.segment.index);
      }
    }
    // 切换/删除轨道后不再存在的段索引：停掉已排声源并清掉播放器缓存
    for (const index of scheduledIndexesRef.current) {
      if (!currentIndexes.has(index)) player.invalidateSegment(index);
    }
    scheduledIndexesRef.current = currentIndexes;
    // 播放中段边界变化（编辑/重切）同步期望表，后续未排段才会按新位置调度
    player.updateExpect(viewsWithStatus.filter((v) => targetKeys.has(v.segment.index)).map((v) => ({
      index: v.segment.index,
      atSec: segmentAudioAtSec(v.segment, readTrackReadyAudio(readyStoreRef.current, activeVocalIdRef.current ?? '', v.segment.index, v.fingerprint)?.offsetSec),
    })));
  }, [viewsWithStatus, totalSeconds, targetKeys, audioClips]);

  useEffect(() => {
    schedule();
  }, [schedule]);

  const cancelRender = useCallback((): void => {
    // ■ 停止是显式「别再生成」：预热也不许自启，直到下一次编辑（待渲染集合变化）。
    userCancelledRef.current = true;
    busyRef.current = false; // 取消不是「补齐完成」，别让 onChange 报队列清空
    queueRef.current?.cancel();
    setProgress('');
    note('已取消生成');
  }, [note]);

  /** 停止（transport ■）：回本次播放起点，并取消后台渲染。 */
  const stop = useCallback((): void => {
    cancelRender();
    const player = getStudioPlayer();
    player.stop();
    playheadRef.current = player.position;
    setPlayhead(player.position);
    setAwaitSeg(null);
    setPlaying(false);
    setPaused(false);
  }, [cancelRender]);

  /** 暂停（标准交互）：播放头冻结在当前位置；会话与后台渲染保留，恢复从暂停点继续。 */
  const pause = useCallback((): void => {
    const player = getStudioPlayer();
    player.pause();
    playheadRef.current = player.position;
    setPlayhead(player.position);
    setAwaitSeg(null);
    setPlaying(false);
    setPaused(true);
  }, []);

  /** 渲染队列：单例于 hook 生命周期内；待办集整表替换，并发与顺序由队列自己算。 */
  const queueRef = useRef<RenderQueue<RenderTask> | null>(null);
  const busyRef = useRef(false);
  if (!queueRef.current) {
    queueRef.current = new RenderQueue<RenderTask>({
      run: async (task, signal) => {
        const { renderConfig: config } = latestRef.current;
        const item = task.view;
        const api = backendRef.current;
        if (!api.renderSegment) {
          note(`段 ${item.segment.index + 1} 跳过：主机未提供合成后端`);
          return;
        }
        const onEvent = (event: RenderStageEvent): void => {
          const lanes = queueRef.current?.snapshot.inflight.length ?? 1;
          setProgress(`渲染 ${lanes} 路 · 段 ${item.segment.index + 1} ${event.stage} ${event.status ?? ''}`.trim());
        };
        const outcome = await api.renderSegment({
          segment: item.segment,
          payload: item.payload,
          config,
          onEvent,
          signal,
        });
        // 渲染期间工程被改：该指纹已不属于任何当前段 → 丢弃过期结果，不入缓存也不进播放器。
        if (!viewsRef.current.some((v) => v.fingerprint === task.key)) {
          note(`段 ${item.segment.index + 1} 结果已过期（渲染期间被编辑），已丢弃`);
          return;
        }
        const offsetSec = outcome.offsetSec !== undefined && Number.isFinite(outcome.offsetSec) ? outcome.offsetSec : 0;
        applyAudioReady({
          trackId: task.trackId || activeTrackIdRef.current,
          segmentIndex: item.segment.index,
          audio: {
            samples: outcome.samples,
            sampleRate: outcome.sampleRate,
            ...(offsetSec !== 0 ? { offsetSec } : {}),
            fingerprint: task.key,
          },
        });
        note(outcome.log ?? `段 ${item.segment.index + 1} 完成`);
      },
      isSettled: (key) => hasReadyFingerprint(readyStoreRef.current, key) || failedRef.current.has(key),
      onSettled: (task, error) => {
        if (!error) return;
        // 渲染期间工程被改：该指纹已不属于当前任何段 → 失败结论无主，不标记也不通知播放器。
        if (!viewsRef.current.some((v) => v.fingerprint === task.key)) {
          note(`段 ${task.index + 1} 失败结果已过期（渲染期间被编辑），忽略`);
          return;
        }
        // 单段失败不中断队列：标记该段（播放器跳过），后续段继续发。
        const message = error instanceof Error ? error.message : String(error);
        const next = new Set(failedRef.current).add(task.key);
        failedRef.current = next;
        setFailed(next);
        getStudioPlayer().failSegment(task.index);
        setError(message);
        note(`段 ${task.index + 1} 失败：${message}（后续段继续渲染）`);
      },
      onChange: (snapshot) => {
        setActiveKeys(new Set(snapshot.inflight));
        const busy = snapshot.inflight.length > 0 || snapshot.pending > 0;
        setRendering(busy);
        if (busy) {
          const labels = snapshot.inflight
            .map((key) => viewsRef.current.find((v) => v.fingerprint === key)?.segment.index)
            .filter((index): index is number => index !== undefined)
            .map((index) => index + 1);
          setProgress(`渲染 ${snapshot.inflight.length} 路${labels.length ? `（段 ${labels.join('、')}）` : ''}${snapshot.pending ? ` · 待发 ${snapshot.pending}` : ''}`);
        } else {
          setProgress('');
        }
        if (busyRef.current && !busy) note('队列已清空：缺失段全部补齐');
        busyRef.current = busy;
      },
    });
  }

  /** 把当前待渲染段整表交给队列（scope：all = 全曲预热；target = 播放选区）。 */
  const syncQueue = useCallback((scope: 'all' | 'target'): void => {
    const queue = queueRef.current;
    if (!queue) return;
    const queueTrackId = activeVocalIdRef.current ?? '';
    const tasks: RenderTask[] = viewsRef.current
      .filter((v) => (scope === 'all' || targetKeysRef.current.has(v.segment.index))
        && !readTrackReadyAudio(readyStoreRef.current, queueTrackId, v.segment.index, v.fingerprint)
        && !failedRef.current.has(v.fingerprint)
        && v.payload.unknown.length === 0)
      .map((v) => ({ key: v.fingerprint, atSec: v.segment.startSec, index: v.segment.index, trackId: queueTrackId, view: v }));
    queue.setTasks(tasks);
  }, []);

  /** 待渲染集合变化（含编辑、播放中改词）：预热全曲 / 播放中只补选区。 */
  const pendingSignature = useMemo(
    () => viewsWithStatus.filter((v) => !v.audio && !failed.has(v.fingerprint) && !v.payload.unknown.length).map((v) => v.fingerprint).join(','),
    [viewsWithStatus, failed],
  );
  const canRender = hasSynth && canRenderBackend && resolverReady && !configError;
  /** 用户显式停止过（■）：预热不得自启，直到待渲染集合变化（下次编辑）。 */
  const userCancelledRef = useRef(false);
  useEffect(() => {
    userCancelledRef.current = false;
  }, [pendingSignature]);
  useEffect(() => {
    const transporting = playing || paused;
    // 宿主挂起、或关掉预热且未在播放 → 不自动发；播放中的补漏与开关/挂起无关。
    if (!canRender || ((suspendAutoPrewarm || !autoPrewarm) && !transporting)) return undefined;
    const timer = window.setTimeout(() => {
      if (userCancelledRef.current && !transporting) return;
      syncQueue(transporting ? 'target' : 'all');
      queueRef.current?.start();
    }, PREWARM_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // pendingSignature 而非 viewsWithStatus：只有「待渲染集合」变了才需要重新整表交给队列。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPrewarm, suspendAutoPrewarm, canRender, pendingSignature, playing, paused, syncQueue]);

  /** 播放头同步给队列（节流）：并发档位按「距下一段还有多久」重算。 */
  useEffect(() => {
    const queue = queueRef.current;
    if (!queue) return undefined;
    if (!playing && !paused) {
      queue.setCursor(playheadRef.current, false);
      return undefined;
    }
    queue.setCursor(playheadRef.current, playing);
    const timer = window.setInterval(() => queue.setCursor(playheadRef.current, playing), CURSOR_SYNC_MS);
    return () => window.clearInterval(timer);
  }, [playing, paused]);


  /** 失败段给第二次机会：清 hook 与播放器的失败标记（队列候选恢复、播放器重新调度），
   *  由再次要求播放（播放/恢复）触发。 */
  const clearFailedAll = useCallback((): void => {
    const cleared = new Set<string>();
    failedRef.current = cleared;
    setFailed(cleared);
    getStudioPlayer().clearFailed();
  }, []);

  /** 唯一播放入口（标准交互）：未播→播放；播放中→暂停；暂停中→恢复。
   * 按下即响应——播放头立即走；缺失段后台渲染，未就绪自动等待，就绪续播，失败段跳过。 */
  const play = useCallback(async (): Promise<void> => {
    const player = getStudioPlayer();
    if (playing) {
      pause();
      return;
    }
    if (!totalSeconds) {
      setError('先画一些带歌词的音符或添加音频片段再播放');
      return;
    }
    const target = viewsWithStatus.filter((v) => targetKeys.has(v.segment.index));
    if (!target.length && !audioClips.length) {
      setError(resolverReady
        ? '没有可播放的段：选区里至少需要一个带歌词的音符'
        : lexicon.error || (voiceId ? '声库信息加载中，请稍后重试' : '请先选择声库'));
      return;
    }
    const missing = target.filter((v) => !v.audio);
    if (paused) {
      // 恢复：会话与播放窗口保留，本次播放起点不变；失败段自动重试（清标记后队列重发），
      // 缺失段继续补渲染（start 幂等，不会起第二个循环）
      setError('');
      clearFailedAll();
      player.prime();
      player.resume();
      setPlaying(true);
      setPaused(false);
      if (backend.renderSegment) {
        syncQueue('target');
        queueRef.current?.start();
      }
      return;
    }
    if (missing.length) {
      if (!backend.renderSegment) {
        if (missing.length === target.length) {
          setError('当前没有已就绪的音频，且未提供合成后端');
          return;
        }
      } else {
        if (backend.canRender && !backend.canRender(renderConfig)) {
          setError(backend.renderDisabledReason?.(renderConfig, 'play') ?? '当前无法生成音频');
          return;
        }
        if (unknownLyrics.length) {
          setError(!resolverReady && backend.prepareVoice
            ? '声库词典未就绪，无法解析无显式音素的歌词'
            : `音节未解析或未命中：${unknownLyrics.slice(0, 8).join(' ')}（可补显式音素或改发音覆写）`);
          return;
        }
        if (configError) {
          setError(configError);
          return;
        }
        clearFailedAll();
      }
    }
    const range = playbackWindow({
      totalSeconds,
      tempo: doc.tempo,
      ticksPerBeat: doc.ticksPerBeat,
      selection: selectionSpan,
      currentSec: playheadRef.current,
    });
    setError('');
    player.onAwait = (index) => setAwaitSeg(index);
    player.prime(); // 播放头立即走的前提：AudioContext 必须在本次点击手势内解锁
    schedule();
    player.expect(target.map((v) => ({ index: v.segment.index, atSec: segmentAudioAtSec(v.segment, v.audio?.offsetSec) })));
    player.playCloud(range.fromSec, range.toSec);
    setPlaying(true);
    setPaused(false);
    if (!missing.length) {
      note(target.length ? `${target.length} 段音频已就绪` : `播放 ${audioClips.length} 个音频片段`);
      return;
    }
    if (backend.renderSegment) {
      note(`播放 ${target.length} 段，其中 ${missing.length} 段边播边生成`);
      syncQueue('target');
      queueRef.current?.start();
      queueRef.current?.setCursor(range.fromSec, true);
    } else {
      note(`播放已就绪段，等待宿主补齐其余 ${missing.length} 段音频`);
    }
  }, [playing, paused, pause, totalSeconds, viewsWithStatus, targetKeys, audioClips, backend, renderConfig, resolverReady, unknownLyrics, configError, voiceId, lexicon.error, doc.tempo, doc.ticksPerBeat, selectionSpan, note, schedule, syncQueue, clearFailedAll]);

  const seek = useCallback((seconds: number): void => {
    const value = Math.max(0, Math.min(totalSeconds, seconds));
    const actual = getStudioPlayer().seek(value);
    playheadRef.current = actual;
    setPlayhead(actual);
  }, [totalSeconds]);

  // 播放头由 AudioContext 推导，rAF 只负责把它搬进渲染
  useEffect(() => {
    if (!playing) return undefined;
    let raf = 0;
    const step = (): void => {
      const player = getStudioPlayer();
      playheadRef.current = player.position;
      setPlayhead(player.position);
      if (player.tick() === 'ended') setPlaying(false);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // 播放器是模块级单例：页面卸载只停播放，AudioContext 留待复用，杜绝 HMR/重挂产生孤儿实例
  useEffect(() => () => getStudioPlayer().stop(), []);

  // ── 编辑动作（供 roll 与快捷键共用） ──
  const snapFor = useCallback((tick: number): number => snapTick(tick, docRef.current.ticksPerBeat, view.snap), [view.snap]);

  // 新画音符的默认长度（tick）：跟随最近 resize 过的音符；从未调整过时用四分之一音符（1 拍）
  const drawLengthRef = useRef<number | null>(null);

  /** 链接组件参数：音节→音素 resolver（不读拼音字段）、轨道/缺省语言与断段阈值。 */
  const linkOptions = useCallback((trackId?: string) => {
    const track = findVocalTrack(docRef.current, trackId);
    const lang = (track?.language ?? language ?? 'zh').trim().toLowerCase() || undefined;
    return {
      resolve: backendRef.current.resolveSyllable,
      ...(lang ? { language: lang } : {}),
      restSplitSeconds,
    };
  }, [language, restSplitSeconds]);

  /** 把当前视图中已解析但尚未落盘（旧文档 fallback 歌词）的音节写进文档，供时长编辑/预测挂载计划。 */
  const ensureItemSyllables = useCallback((baseDoc: StudioDoc, item: SegmentView): StudioDoc => {
    const track = findVocalTrack(baseDoc, activeVocalIdRef.current);
    if (!track) return baseDoc;
    const byId = new Map(track.notes.map((note) => [note.id, note]));
    const units: SyllableUnitInput[] = [];
    item.groups.forEach((group, index) => {
      if (group.rest || group.unknown) return;
      const syllable = item.payload.syllables[index];
      if (!syllable || syllable.phonemes.length === 0) return;
      const carrierId = group.ids[0];
      if (!carrierId) return;
      const carrier = byId.get(carrierId);
      if (!carrier || carrier.syllable) return;
      units.push({
        noteIds: [...group.ids],
        phonemes: [...syllable.phonemes],
        ...(syllable.language ? { language: syllable.language } : {}),
      });
    });
    return units.length ? applySyllableUnits(baseDoc, units, activeVocalIdRef.current) : baseDoc;
  }, []);

  const createNote = useCallback((start: number, midi: number): { id: string; start: number; length: number; midi: number } => {
    const doc = docRef.current;
    const trackId = activeVocalIdRef.current;
    const length = Math.max(1, drawLengthRef.current ?? doc.ticksPerBeat);
    const snapped = Math.max(0, snapFor(start));
    const created = makeNote(snapped, length, midi, DEFAULT_NOTE_LYRIC);
    const next = addNotes(doc, [created], trackId, linkOptions(trackId));
    commit(next);
    setSelection(new Set([created.id]));
    setEditing(null);
    getStudioPlayer().audition(midi);
    return { id: created.id, start: created.start, length: created.length, midi: created.midi };
  }, [commit, snapFor, linkOptions]);

  const moveSelection = useCallback((ids: ReadonlySet<string>, deltaTick: number, deltaMidi: number): void => {
    const trackId = activeVocalIdRef.current;
    commit(shiftNotes(docRef.current, ids, deltaTick, deltaMidi, trackId, linkOptions(trackId)));
  }, [commit, linkOptions]);

  /** 覆写歌词（音节输入）：先经宿主 lyricInput 钩子（可选汉字→音节转换），再重建音节序列。 */
  const patchText = useCallback((id: string, lyricValue: string): void => {
    const base = docRef.current;
    const trackId = activeVocalIdRef.current;
    if (!trackId) return;
    const [syllableText = ''] = resolveLyricInput(backendRef.current.lyricInput, lyricValue, [id], trackId);
    const next = setLyric(base, id, syllableText, trackId, linkOptions(trackId));
    if (next !== base) commit(next);
  }, [commit, linkOptions]);

  const patchLyric = useCallback((id: string, value: string): void => {
    patchText(id, value);
  }, [patchText]);

  /** 选区批量填词：经宿主 lyricInput 钩子（若有）或空白分段得到逐音符音节文本，一次提交整单撤销。 */
  const fillLyrics = useCallback((ids: ReadonlySet<string>, text: string): void => {
    const base = docRef.current;
    const trackId = activeVocalIdRef.current;
    if (!trackId) return;
    const track = findVocalTrack(base, trackId);
    if (!track) return;
    const targets = track.notes
      .filter((note) => ids.has(note.id))
      .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const noteIds = targets.map((note) => note.id);
    const lyrics = resolveLyricInput(backendRef.current.lyricInput, text, noteIds, trackId);
    if (!lyrics.length) return;
    const next = fillLyricsDoc(base, ids, lyrics, trackId, linkOptions(trackId));
    if (next !== base) commit(next);
  }, [commit, linkOptions]);

  const mergeGroups = useCallback((): void => {
    const selected = new Set(selection);
    commit(mergeSelection(docRef.current, selected, activeVocalIdRef.current));
  }, [selection, commit]);

  /** 歌词回车后移到相邻音符；Shift+Enter 回退。 */
  const advanceEditing = useCallback((id: string, backwards = false): void => {
    const ordered = [...(findVocalTrack(docRef.current, activeVocalIdRef.current)?.notes ?? [])].sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
    const index = ordered.findIndex((n) => n.id === id);
    const nextNote = ordered[index + (backwards ? -1 : 1)];
    if (!nextNote) {
      setEditing(null);
      return;
    }
    setSelection(new Set([nextNote.id]));
    setEditing({ id: nextNote.id, field: 'lyric' });
  }, []);

  const removeSelection = useCallback((): void => {
    if (!selection.size) return;
    const trackId = activeVocalIdRef.current;
    commit(deleteNotes(docRef.current, selection, trackId, linkOptions(trackId)));
    setSelection(new Set<string>());
  }, [selection, commit, linkOptions]);

  /** 右键删除/滑动连删：逐个删除，selection 里同步剔除，避免残留死 id。 */
  const removeNotes = useCallback((ids: readonly string[]): void => {
    if (!ids.length) return;
    const trackId = activeVocalIdRef.current;
    commit(deleteNotes(docRef.current, new Set(ids), trackId, linkOptions(trackId)));
    setSelection((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
  }, [commit, linkOptions]);

  const nudgeSelection = useCallback((deltaTick: number, deltaMidi: number): void => {
    if (!selection.size || (!deltaTick && !deltaMidi)) return;
    const trackId = activeVocalIdRef.current;
    commit(shiftNotes(docRef.current, selection, deltaTick, deltaMidi, trackId, linkOptions(trackId)));
    if (deltaMidi) {
      const first = (findVocalTrack(docRef.current, trackId)?.notes ?? []).find((item) => selection.has(item.id));
      if (first) getStudioPlayer().audition(first.midi);
    }
  }, [selection, commit, linkOptions]);

  const selectBox = useCallback((fromTick: number, toTick: number, midiA: number, midiB: number, additive: boolean): void => {
    const lo = Math.min(fromTick, toTick);
    const hi = Math.max(fromTick, toTick);
    const high = Math.max(midiA, midiB);
    const low = Math.min(midiA, midiB);
    const hits = (findVocalTrack(docRef.current, activeVocalIdRef.current)?.notes ?? [])
      .filter((n) => n.start < hi && n.start + n.length > lo && n.midi >= low && n.midi <= high)
      .map((n) => n.id);
    setSelection((prev) => (additive ? new Set([...prev, ...hits]) : new Set(hits)));
  }, []);

  /** 重置音符焦点：清空选区并关闭歌词编辑面板。 */
  const resetFocus = useCallback((): void => {
    setSelection((prev) => (prev.size ? new Set<string>() : prev));
    setEditing((prev) => (prev === null ? prev : null));
  }, []);

  const toggleNote = useCallback((id: string, additive: boolean): void => {
    setSelection((prev) => {
      if (!additive) return new Set([id]);
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // ── 多轨 / 参数曲线 / 音频片段 ──
  const setActiveTrack = useCallback((id: string): void => {
    const current = docRef.current;
    if (id === activeTrackIdRef.current) return;
    if (!current.tracks.some((track) => track.id === id)) return;
    switchActiveTrackId(id);
    setSelection(new Set<string>());
    setEditing(null);
  }, [switchActiveTrackId]);

  const addVocalTrack = useCallback((name?: string): string => {
    const current = docRef.current;
    const track = emptyVocalTrack(name?.trim() || suggestTrackName(current, 'vocal'), {
      stepTick: defaultCurveStep(current.ticksPerBeat),
    });
    commit(addTrackDoc(current, track));
    switchActiveTrackId(track.id);
    setSelection(new Set<string>());
    setEditing(null);
    return track.id;
  }, [commit, switchActiveTrackId]);

  const addAudioTrack = useCallback((name?: string): string => {
    const current = docRef.current;
    const track = emptyAudioTrack(name?.trim() || suggestTrackName(current, 'audio'));
    commit(addTrackDoc(current, track));
    switchActiveTrackId(track.id);
    setSelection(new Set<string>());
    setEditing(null);
    return track.id;
  }, [commit, switchActiveTrackId]);

  const renameTrack = useCallback((id: string, name: string): void => {
    const clean = name.trim();
    if (!clean) return;
    try {
      const next = renameTrackDoc(docRef.current, id, clean);
      if (next !== docRef.current) commit(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [commit]);

  const removeTrack = useCallback((id: string): void => {
    const current = docRef.current;
    if (current.tracks.length <= 1) return;
    try {
      const next = removeTrackDoc(current, id);
      if (next === current) return;
      commit(next);
      if (activeTrackIdRef.current === id) {
        const fallback = next.tracks[0];
        switchActiveTrackId(fallback.id);
        setSelection(new Set<string>());
        setEditing(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [commit, switchActiveTrackId]);

  const reorderTrack = useCallback((id: string, toIndex: number): void => {
    try {
      const next = moveTrackDoc(docRef.current, id, toIndex);
      if (next !== docRef.current) commit(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [commit]);

  /** 曲线写操作公共壳：只作用于当前活动人声轨；非法输入转成界面错误。 */
  const applyCurveOp = useCallback((op: (current: StudioDoc, trackId: string) => StudioDoc): void => {
    const trackId = activeVocalIdRef.current;
    if (!trackId) return;
    try {
      const next = op(docRef.current, trackId);
      if (next !== docRef.current) commit(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [commit]);

  /** 新建曲线：缺省长度覆盖当前轨音符跨度（与现有曲线共用网格）。 */
  const addCurve = useCallback((curveId: string, options?: { value?: number; length?: number }): void => {
    applyCurveOp((current, trackId) => {
      const track = findVocalTrack(current, trackId);
      if (!track) return current;
      const step = Math.max(1, track.curves.stepTick || defaultCurveStep(current.ticksPerBeat));
      const span = spanTickOf(track.notes);
      const length = options?.length ?? Math.max(curveGridLength(track.curves), span > 0 ? Math.ceil(span / step) + 1 : 0);
      return ensureCurveDoc(current, trackId, curveId, { value: options?.value ?? 0, length });
    });
  }, [applyCurveOp]);

  const removeCurve = useCallback((curveId: string): void => {
    applyCurveOp((current, trackId) => removeCurveDoc(current, trackId, curveId));
  }, [applyCurveOp]);

  const setCurveValues = useCallback((curveId: string, values: readonly number[]): void => {
    applyCurveOp((current, trackId) => setCurveValuesDoc(current, trackId, curveId, values));
  }, [applyCurveOp]);

  const setCurveValue = useCallback((curveId: string, index: number, value: number): void => {
    applyCurveOp((current, trackId) => setCurveValueDoc(current, trackId, curveId, index, value));
  }, [applyCurveOp]);

  const setCurveValueAtTick = useCallback((curveId: string, tick: number, value: number): void => {
    applyCurveOp((current, trackId) => setCurveValueAtTickDoc(current, trackId, curveId, tick, value));
  }, [applyCurveOp]);

  const paintCurve = useCallback((curveId: string, fromIndex: number, toIndex: number, value: number): void => {
    applyCurveOp((current, trackId) => paintCurveDoc(current, trackId, curveId, fromIndex, toIndex, value));
  }, [applyCurveOp]);

  const paintCurveLine = useCallback((curveId: string, points: readonly CurvePoint[]): void => {
    applyCurveOp((current, trackId) => paintCurveLineDoc(current, trackId, curveId, points));
  }, [applyCurveOp]);

  const resizeCurveGrid = useCallback((length: number, fill?: number | ((curveId: string) => number)): void => {
    applyCurveOp((current, trackId) => resizeCurveGridDoc(current, trackId, length, fill));
  }, [applyCurveOp]);

  const setCurveStep = useCallback((stepTick: number): void => {
    applyCurveOp((current, trackId) => setCurveStepDoc(current, trackId, stepTick));
  }, [applyCurveOp]);

  /** 音频片段写操作公共壳：非法裁剪/拆分转成界面错误。 */
  const applyAudioOp = useCallback((op: (current: StudioDoc) => StudioDoc): void => {
    try {
      const next = op(docRef.current);
      if (next !== docRef.current) commit(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [commit]);

  const patchAudioClip = useCallback((trackId: string, clipId: string, patch: AudioClipPatch): void => {
    applyAudioOp((current) => patchAudioClipDoc(current, trackId, clipId, patch));
  }, [applyAudioOp]);

  const moveAudioClip = useCallback((trackId: string, clipId: string, startTick: number): void => {
    applyAudioOp((current) => moveAudioClipDoc(current, trackId, clipId, startTick));
  }, [applyAudioOp]);

  const trimAudioClip = useCallback((trackId: string, clipId: string, edge: 'start' | 'end', tick: number): void => {
    applyAudioOp((current) => trimAudioClipDoc(current, trackId, clipId, edge, tick));
  }, [applyAudioOp]);

  const splitAudioClip = useCallback((trackId: string, clipId: string, atTick: number): void => {
    applyAudioOp((current) => splitAudioClipDoc(current, trackId, clipId, atTick));
  }, [applyAudioOp]);

  const removeAudioClip = useCallback((trackId: string, clipId: string): void => {
    applyAudioOp((current) => removeAudioClipDoc(current, trackId, clipId));
  }, [applyAudioOp]);

  /** 导入音频文件：解码为单声道资产并登记，作为片段落到活动/首条音频轨（没有则新建一条）。 */
  const importAudioFile = useCallback(async (file: File, options?: { trackId?: string; startTick?: number }): Promise<void> => {
    try {
      const asset = await decodeAudioFile(file, file.name);
      let next = docRef.current;
      let trackId = options?.trackId
        ?? (next.tracks.find((track) => track.id === activeTrackIdRef.current && track.kind === 'audio')?.id
          ?? next.tracks.find((track) => track.kind === 'audio')?.id);
      if (!trackId || !next.tracks.some((track) => track.id === trackId && track.kind === 'audio')) {
        const created = emptyAudioTrack(suggestTrackName(next, 'audio'));
        next = addTrackDoc(next, created);
        trackId = created.id;
      }
      const startTick = options?.startTick
        ?? Math.max(0, snapFor(secToTick(playheadRef.current, next.tempo, next.ticksPerBeat)));
      next = addAudioClip(next, trackId, {
        assetId: asset.id,
        name: asset.name,
        startTick,
        offsetSec: 0,
        durationSec: asset.durationSec,
      });
      commit(next);
      switchActiveTrackId(trackId);
      setSelection(new Set<string>());
      setEditing(null);
      setError('');
      note(`导入音频 ${asset.name}：${asset.durationSec.toFixed(1)}s`);
    } catch (e) {
      setError(`音频导入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [commit, note, snapFor, switchActiveTrackId]);

  // ── 文件进出 ──
  const exportMidi = useCallback((): void => {
    const current = docRef.current;
    const track = findVocalTrack(current, activeVocalIdRef.current);
    const bytes = writeDocMidi(current, track?.id);
    downloadBlob(new Blob([bytes as unknown as BlobPart], { type: 'audio/midi' }), `${current.name}-${stamp()}.mid`);
    note(`导出 .mid ${Math.round(bytes.length / 1024)}KB（${track?.notes.length ?? 0} 音符）`);
  }, [note]);

  const exportWav = useCallback((): void => {
    const ready = viewsWithStatus.filter((v) => v.audio);
    if (!ready.length && !audioClips.length) {
      setError('没有已渲染的段或音频片段可导出');
      return;
    }
    const sampleRate = Math.max(
      1,
      ...ready.map((v) => v.audio!.sampleRate),
      ...audioClips.map((clip) => clip.sampleRate),
    );
    const length = Math.max(1, Math.ceil(totalSeconds * sampleRate));
    const merged = new Float32Array(length);
    for (const item of ready) {
      const at = Math.round(segmentAudioAtSec(item.segment, item.audio!.offsetSec) * sampleRate);
      const samples = item.audio!.samples;
      const skip = at < 0 ? Math.min(samples.length, -at) : 0;
      const dest = Math.max(0, at);
      const count = Math.min(samples.length - skip, Math.max(0, length - dest));
      if (count > 0) merged.set(samples.subarray(skip, skip + count), dest);
    }
    // 音频片段按素材裁剪窗口线性插值重采样到目标采样率，带增益混入
    for (const clip of audioClips) {
      const dstStart = Math.round(clip.atSec * sampleRate);
      if (dstStart >= length) continue;
      const gain = clip.gain ?? 1;
      const srcRate = clip.sampleRate;
      const srcOffset = clip.offsetSec * srcRate;
      const dstCount = Math.min(Math.round(clip.durationSec * sampleRate), length - dstStart);
      for (let i = 0; i < dstCount; i += 1) {
        const i0 = Math.floor(srcOffset + (i / sampleRate) * srcRate);
        if (i0 >= clip.samples.length) break;
        const frac = srcOffset + (i / sampleRate) * srcRate - i0;
        const i1 = Math.min(clip.samples.length - 1, i0 + 1);
        const value = clip.samples[i0] + (clip.samples[i1] - clip.samples[i0]) * frac;
        merged[dstStart + i] += value * gain;
      }
    }
    downloadBlob(encodeWav(merged, sampleRate), `${docRef.current.name}-${stamp()}.wav`);
    note(`导出 .wav ${(length / sampleRate).toFixed(1)}s / ${ready.length} 段${audioClips.length ? ` / ${audioClips.length} 音频片段` : ''}`);
  }, [viewsWithStatus, audioClips, totalSeconds, note]);

  /** 用第三方适配器或外部导入产出的 StudioDoc 整体替换当前工程，并重置选区/活动轨/滚动/播放头。 */
  const replaceDoc = useCallback((next: StudioDoc, options?: { warnings?: readonly string[]; message?: string; emptyError?: string }): boolean => {
    try {
      assertImportableDoc(next);
    } catch (e) {
      const fallback = e instanceof Error ? e.message : String(e);
      setError(options?.emptyError || fallback);
      return false;
    }
    const vocals = next.tracks.filter((track): track is VocalTrack => track.kind === 'vocal');
    const total = vocals.reduce((sum, track) => sum + track.notes.length, 0);
    const first = vocals[0] ?? next.tracks[0];
    commit(next);
    if (first) {
      switchActiveTrackId(first.id);
    }
    setSelection(new Set<string>());
    stopViewAnim();
    setViewBase((prev) => ({ ...prev, scrollX: 0 }));
    seek(0);
    setError('');
    for (const warning of options?.warnings ?? []) note(warning);
    note(options?.message ?? `导入 ${next.name || '未命名'}：${total} 音符 / ${next.tempo}BPM / ${next.ticksPerBeat} PPQ`);
    return true;
  }, [commit, seek, note, stopViewAnim, switchActiveTrackId]);

  /** 把已解析的 .mid 候选轨落成可编辑工程（选轨由页面做，解析不丢告警）。 */
  const applyMidi = useCallback((input: MidiImport, trackIndex?: number): void => {
    const next = importToDoc(input, input.name || 'imported', trackIndex);
    const first = next.tracks[0];
    const count = first?.kind === 'vocal' ? first.notes.length : 0;
    replaceDoc(next, {
      warnings: input.warnings,
      emptyError: input.warnings.join('；') || '该轨没有可导入的音符',
      message: `导入 ${input.name || '未命名'}：${count} 音符 / ${input.tempo}BPM / ${next.ticksPerBeat} PPQ`,
    });
  }, [replaceDoc]);

  /** 把 .mid 的多条音符轨一次性落成多条人声轨（缺省全部）；同样替换当前工程。 */
  const applyMidiTracks = useCallback((input: MidiImport, trackIndexes?: readonly number[]): void => {
    const next = importTracksToDoc(input, input.name || 'imported', trackIndexes);
    const total = next.tracks.reduce((sum, track) => sum + (track.kind === 'vocal' ? track.notes.length : 0), 0);
    replaceDoc(next, {
      warnings: input.warnings,
      emptyError: input.warnings.join('；') || '这些轨没有可导入的音符',
      message: `导入 ${input.name || '未命名'}：${next.tracks.length} 条人声轨 / ${total} 音符 / ${input.tempo}BPM / ${next.ticksPerBeat} PPQ`,
    });
  }, [replaceDoc]);

  /** 拖拽音素共享边界：直接写入显式序列边界位置（序列自身即真相），其余边界纹丝不动。 */
  const adjustPhonemeBoundary = useCallback((segmentIndex: number, blockIndex: number, boundarySec: number): void => {
    const item = viewsWithStatus.find((v) => v.segment.index === segmentIndex);
    if (!item) return;
    const boundary = item.boundaries[blockIndex];
    if (!boundary || boundary.locked) return;
    const desired = Math.min(Math.max(boundarySec, boundary.minPositionSec), boundary.maxPositionSec);
    if (Math.abs(desired - boundary.positionSec) < 1e-9) return;
    const positions = sequencePositionsOf(item);
    positions[blockIndex + 1] = desired;
    const key = segmentPhonemeSequenceKey(item.segment);
    if (!key) return;
    try {
      const next = setPhonemeSequencePositions(
        docRef.current, key, positions, activeVocalIdRef.current,
        unitSyncFromPositions(item.groups, item.payload.syllables, positions),
      );
      if (next !== docRef.current) commit(next);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const left = item.blocks[blockIndex];
    const right = item.blocks[blockIndex + 1];
    note(`段 ${item.segment.index + 1} 音素「${left?.token ?? ''}/${right?.token ?? ''}」边界 ${desired.toFixed(3)}s`);
  }, [viewsWithStatus, commit, note]);

  /** 拖拽句首/句尾音素边缘：序列外缘可跨句间空隙自由伸缩，撞到相邻序列边界即停，只改变首/末音素时长。 */
  const adjustPhonemeEdgeBoundary = useCallback((segmentIndex: number, edge: 'head' | 'tail', boundarySec: number): void => {
    const item = viewsWithStatus.find((v) => v.segment.index === segmentIndex);
    if (!item) return;
    const boundary = edge === 'head' ? item.headBoundary : item.tailBoundary;
    if (!boundary || boundary.locked) return;
    const desired = Math.min(Math.max(boundarySec, boundary.minPositionSec), boundary.maxPositionSec);
    if (Math.abs(desired - boundary.positionSec) < 1e-9) return;
    const positions = sequencePositionsOf(item);
    positions[edge === 'head' ? 0 : positions.length - 1] = desired;
    const key = segmentPhonemeSequenceKey(item.segment);
    if (!key) return;
    try {
      const next = setPhonemeSequencePositions(
        docRef.current, key, positions, activeVocalIdRef.current,
        unitSyncFromPositions(item.groups, item.payload.syllables, positions),
      );
      if (next !== docRef.current) commit(next);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    note(`段 ${item.segment.index + 1} ${edge === 'head' ? '句首' : '句尾'}音素边界 ${desired.toFixed(3)}s`);
  }, [viewsWithStatus, commit, note]);

  /** 重写单个非休止音素 token：只改该 token，所有音素位置/时长与其余音节数据保持不变。 */
  const rewritePhoneme = useCallback((carrierId: string, tokenIndex: number, nextToken: string): boolean => {
    const clean = nextToken.trim();
    if (!clean || /\s/.test(clean) || !splitPhonemeTokenPrefix(clean).name) {
      setError('音素需为单个非空 token（可带 lang/ 前缀），不能包含空格');
      return false;
    }
    const item = viewsWithStatus.find((v) =>
      v.blocks.some((block) => !block.rest && block.carrierId === carrierId));
    if (!item) {
      setError('目标音素不可编辑');
      return false;
    }
    let blockIndex = -1;
    {
      let currentGroup = -1;
      let counter = 0;
      for (let i = 0; i < item.blocks.length; i += 1) {
        const b = item.blocks[i]!;
        if (b.groupIndex !== currentGroup) {
          currentGroup = b.groupIndex;
          counter = 0;
        }
        if (b.carrierId === carrierId && counter === tokenIndex) {
          blockIndex = i;
          break;
        }
        counter += 1;
      }
    }
    if (blockIndex < 0) {
      setError('未找到对应音素');
      return false;
    }
    const block = item.blocks[blockIndex]!;
    const group = item.groups[block.groupIndex];
    if (!group || block.rest || group.rest || group.synthetic || block.carrierId !== carrierId) {
      setError('仅非休止实音块支持重写');
      return false;
    }
    const curTokens = [...group.phonemes];
    if (tokenIndex >= curTokens.length) {
      setError('音素下标越界');
      return false;
    }
    if (curTokens[tokenIndex] === clean) return true;

    const targetPositions = sequencePositionsOf(item);
    const trackId = activeVocalIdRef.current;
    const sequenceKey = segmentPhonemeSequenceKey(item.segment);
    const stored = sequenceKey ? findVocalTrack(docRef.current, trackId)?.phonemeSequences?.[sequenceKey] : undefined;
    try {
      const rawBase = docRef.current;
      const carrier = findVocalTrack(rawBase, trackId)?.notes.find((n) => n.id === carrierId);
      const base = carrier && !carrier.syllable
        ? applySyllableUnits(rawBase, [{
            noteIds: [carrierId],
            phonemes: curTokens,
            language: item.payload.syllables[block.groupIndex]?.language,
          }], trackId)
        : rawBase;
      let next = rewriteGroupPhonemeToken(base, {
        carrierId,
        tokenIndex,
        token: clean,
        basePhonemes: curTokens,
        language: item.payload.syllables[block.groupIndex]?.language,
      }, trackId);
      if (sequenceKey && !validSequencePositions(stored, item.blocks.length)) {
        next = setPhonemeSequencePositions(next, sequenceKey, targetPositions, trackId);
      }
      if (next !== rawBase) commit(next);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
    note(`音素已重写为「${clean}」`);
    return true;
  }, [viewsWithStatus, commit, note]);

  /** 手动触发音素时长预测（音符右键菜单）：整段原子校验后写编辑层，保留用户层相对编辑。 */
  const predictPhonemes = useCallback(async (noteIds: readonly string[]): Promise<void> => {
    if (!noteIds.length) return;
    if (!backend.predictDurations) {
      setError('当前环境不支持音素时长预测');
      return;
    }
    if (backend.canRender && !backend.canRender(renderConfig)) {
      setError(backend.renderDisabledReason?.(renderConfig, 'predict') ?? '当前无法调用音素时长预测');
      return;
    }
    const want = new Set(noteIds);
    const targets = viewsWithStatus.filter((v) => v.groups.some((g) => g.ids.some((id) => want.has(id))));
    if (!targets.length) {
      setError('音符尚未进入任何可渲染的段（需要词典就绪或显式音素）');
      return;
    }
    const base = docRef.current;
    const trackId = activeVocalIdRef.current;
    let next = base;
    let touched = 0;
    for (const item of targets) {
      if (item.payload.unknown.length) {
        note(`段 ${item.segment.index + 1} 含未解析音节，已跳过预测`);
        continue;
      }
      try {
        note(`段 ${item.segment.index + 1} 音素时长预测中…`);
        const durations = await backend.predictDurations({
          segment: item.segment,
          payload: item.payload,
          config: renderConfig,
          onEvent: () => {},
        });
        const total = item.payload.syllables.reduce((sum, syllable) => sum + syllable.phonemes.length, 0);
        if (
          !Array.isArray(durations)
          || durations.length !== total
          || durations.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        ) {
          note(`段 ${item.segment.index + 1} 预测输出长度或数值非法，已整段跳过`);
          continue;
        }
        let cursor = 0;
        let valid = true;
        const slices: Array<{ carrierId: string; durations: number[] }> = [];
        for (let gi = 0; gi < item.payload.syllables.length; gi += 1) {
          const syllable = item.payload.syllables[gi]!;
          const size = syllable.phonemes.length;
          const piece = durations.slice(cursor, cursor + size);
          cursor += size;
          const group = item.groups[gi];
          if (!group || group.rest) continue;
          const sum = piece.reduce((acc, value) => acc + value, 0);
          const carrierId = group.ids[0];
          if (!carrierId || piece.length !== size || !(sum > 0)) {
            valid = false;
            break;
          }
          slices.push({ carrierId, durations: piece.map((value) => value / sum * Math.max(0, group.endSec - group.startSec)) });
        }
        if (!valid || !slices.length) {
          note(`段 ${item.segment.index + 1} 预测输出含零和/缺失音节，已整段跳过`);
          continue;
        }
        const working = ensureItemSyllables(next, item);
        next = applyAutomationDurations(working, slices, trackId);
        touched += 1;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        note(`段 ${item.segment.index + 1} 音素时长预测失败`);
      }
    }
    if (docRef.current !== base) {
      note('预测期间工程被编辑，结果已丢弃');
      return;
    }
    if (!touched) return;
    commit(next);
    note(`音素时长预测完成：${touched} 段已写入编辑层，用户层相对编辑保留并继续生效`);
  }, [viewsWithStatus, backend, renderConfig, ensureItemSyllables, commit, note]);

  const clearStaleAudio = useCallback((): void => {
    const trackId = activeTrackIdRef.current;
    const currentAtIndex = new Map(viewsWithStatus.map((v) => [v.segment.index, v.fingerprint] as const));
    let removed = 0;
    const next = retainTrackReadyAudio(readyStoreRef.current, trackId, (entry, index) => {
      const curFp = currentAtIndex.get(index);
      const keep = curFp !== undefined && (entry.fingerprint === undefined || entry.fingerprint === curFp);
      if (!keep) removed += 1;
      return keep;
    });
    readyStoreRef.current = next;
    setReadyStore(next);
    note(`清出 ${removed} 段过期缓存`);
  }, [viewsWithStatus, note]);

  // ── 缩放/滚动入口（滚轮 / 键盘 / 工具栏 / 菜单）：缩放走锚点语义（与原即时版逐条一致），
  // 并以 scrollX/scrollY: null 接管该轴上可能在途的滚动动画；滚动入口见 scrollBy ──

  /** 时间轴缩放（滚轮）：factor 乘到当前目标上（连续手势合并 retarget），scrollX 不设内容末尾上限。 */
  const zoomTime = useCallback((factor: number, anchorTick: number, offsetLeft: number): void => {
    const running = viewAnimRef.current?.time;
    startViewAnim({
      time: {
        target: Math.min(4, Math.max(0.02, (running?.target ?? viewRef.current.pxPerTick) * factor)),
        cur: running?.cur ?? viewRef.current.pxPerTick,
        anchorTick,
        offsetLeft,
        spanMax: null,
      },
      scrollX: null,
    });
  }, [startViewAnim]);

  /** 行高缩放（滚轮）：factor 乘到当前目标上，锚点行保持指针下。 */
  const zoomRows = useCallback((factor: number, anchorMidi: number, offsetTop: number): void => {
    const running = viewAnimRef.current?.rows;
    startViewAnim({
      rows: {
        target: Math.min(40, Math.max(6, (running?.target ?? viewRef.current.rowHeight) * factor)),
        cur: running?.cur ?? viewRef.current.rowHeight,
        anchorMidi,
        offsetTop,
      },
      scrollY: null,
    });
  }, [startViewAnim]);

  /** 视口中心锚定的连续缩放（±0.5 档/次，因子 2^±0.5）；网格宽度由 PianoRoll 同步。 */
  const zoom = useCallback((direction: 1 | -1): void => {
    const { gridW } = rollViewportRef.current;
    const prev = viewRef.current;
    const running = viewAnimRef.current?.time;
    startViewAnim({
      time: {
        target: Math.min(4, Math.max(0.02, (running?.target ?? prev.pxPerTick) * Math.pow(2, direction * 0.5))),
        cur: running?.cur ?? prev.pxPerTick,
        anchorTick: (prev.scrollX + gridW / 2) / prev.pxPerTick,
        offsetLeft: gridW / 2,
        spanMax: activeSpanTickOf(docRef.current, activeTrackIdRef.current),
      },
      scrollX: null,
    });
  }, [startViewAnim]);

  /** Ctrl+0：时间轴复位到默认比例（视口中心锚定，不设内容末尾上限，与原语义一致）。 */
  const resetZoom = useCallback((): void => {
    const { gridW } = rollViewportRef.current;
    const prev = viewRef.current;
    startViewAnim({
      time: {
        target: DEFAULT_PX_PER_TICK,
        cur: viewAnimRef.current?.time?.cur ?? prev.pxPerTick,
        anchorTick: (prev.scrollX + gridW / 2) / prev.pxPerTick,
        offsetLeft: gridW / 2,
        spanMax: null,
      },
      scrollX: null,
    });
  }, [startViewAnim]);

  /** 滚轮滚动动画：目标位置按事件累积（base 取在途 target，快滚不丢档），rAF 逼近，逐帧按视口 clamp。
   *  拖拽平移不经此入口（保持即时跟手）；缩放入口以 scrollX/scrollY: null 接管该轴。 */
  const scrollBy = useCallback((dx: number, dy: number): void => {
    const { gridW, gridH } = rollViewportRef.current;
    const prev = viewRef.current;
    const running = viewAnimRef.current;
    const patch: { scrollX?: ScrollAxisAnim; scrollY?: ScrollAxisAnim } = {};
    if (dx) {
      const maxX = Math.max(0, activeSpanTickOf(docRef.current, activeTrackIdRef.current) * prev.pxPerTick - gridW);
      patch.scrollX = {
        cur: running?.scrollX?.cur ?? prev.scrollX,
        target: Math.max(0, Math.min(maxX, (running?.scrollX?.target ?? prev.scrollX) + dx)),
      };
    }
    if (dy) {
      const maxY = Math.max(0, 128 * prev.rowHeight - gridH);
      patch.scrollY = {
        cur: running?.scrollY?.cur ?? prev.scrollY,
        target: Math.max(0, Math.min(maxY, (running?.scrollY?.target ?? prev.scrollY) + dy)),
      };
    }
    if (patch.scrollX || patch.scrollY) startViewAnim(patch);
  }, [startViewAnim]);

  /** 自动吸附开关（Q / 工具栏按钮）：关闭时 view.snap 置 0，重新开启时按当前缩放恢复自动步长。 */
  const cycleSnap = useCallback((): void => {
    setViewBase((prev) => {
      const snapEnabled = !(prev.snapEnabled ?? true);
      return {
        ...prev,
        snapEnabled,
        snap: snapEnabled ? autoSnapDivision(prev.pxPerTick, docRef.current.ticksPerBeat) : 0,
      };
    });
  }, []);

  /** 视图写入入口：开关切换或 pxPerTick 变化时同步维护生效的 view.snap。 */
  const setView = useCallback((action: SetStateAction<ViewState>): void => {
    setViewBase((prev) => {
      const next = typeof action === 'function' ? action(prev) : action;
      const prevEnabled = prev.snapEnabled ?? true;
      const snapEnabled = next.snapEnabled ?? true;
      if (snapEnabled !== prevEnabled || next.pxPerTick !== prev.pxPerTick) {
        const snap = snapEnabled ? autoSnapDivision(next.pxPerTick, docRef.current.ticksPerBeat) : 0;
        return next.snap === snap ? next : { ...next, snap };
      }
      return next;
    });
  }, []);

  return {
    doc,
    soundingIntervals,
    notes,
    activeTrackId: activeTrack?.id ?? '',
    activeTrack,
    activeVocal,
    activeAudio,
    curves: activeCurves,
    audioClips,
    view,
    setView,
    selection,
    setSelection,
    editing,
    setEditing,
    resetFocus,
    timeline,
    dropped,
    segments,
    views: viewsWithStatus,
    targetKeys,
    selectionSpan,
    syllableByNote: layout.syllableByNote,
    groupByNote: layout.groupByNote,
    unknownNotes: layout.unknownNotes,
    unknownLyrics,
    totalSeconds,
    playhead,
    playing,
    progress,
    rendering,
    playbackMissingCount,
    summary,
    status: () => summary,
    error,
    setError,
    log,
    lexicon,
    resolverReady,
    configError,
    hasSynth,
    canRender,
    commit,
    apply,
    undo,
    redo,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    createNote,
    moveSelection,
    patchLyric,
    patchText,
    fillLyrics,
    advanceEditing,
    removeSelection,
    removeNotes,
    nudgeSelection,
    selectBox,
    toggleNote,
    resizeNote: (id: string, endTick: number): void => {
      const trackId = activeVocalIdRef.current;
      commit(resizeNoteOp(docRef.current, id, endTick, trackId));
      const resized = (findVocalTrack(docRef.current, trackId)?.notes ?? []).find((item) => item.id === id);
      if (resized) drawLengthRef.current = resized.length;
    },
    patchNotes: (ids: ReadonlySet<string>, fn: (note: StudioNote) => StudioNote) => {
      const trackId = activeVocalIdRef.current;
      commit(mapNotes(docRef.current, ids, fn, trackId, linkOptions(trackId)));
    },
    mergeGroups,
    splitGroups: () => commit(splitSelection(docRef.current, new Set(selection), activeVocalIdRef.current)),
    setActiveTrack,
    addVocalTrack,
    addAudioTrack,
    renameTrack,
    removeTrack,
    reorderTrack,
    addCurve,
    removeCurve,
    setCurveValues,
    setCurveValue,
    setCurveValueAtTick,
    paintCurve,
    paintCurveLine,
    resizeCurveGrid,
    setCurveStep,
    importAudioFile,
    patchAudioClip,
    moveAudioClip,
    trimAudioClip,
    splitAudioClip,
    removeAudioClip,
    snapFor,
    zoom,
    zoomTime,
    zoomRows,
    resetZoom,
    scrollBy,
    stopViewAnim,
    setRollViewport: (next: { gridW: number; gridH: number }): void => {
      rollViewportRef.current = next;
      setRollViewportState(next);
    },
    rollViewport,
    cycleSnap,
    cancelRender,
    autoPrewarm,
    setAutoPrewarm,
    awaitingSegment: awaitSeg,
    paused,
    play,
    pause,
    stop,
    seek,
    audition: (midi: number) => getStudioPlayer().audition(midi),
    noteOn: (midi: number) => getStudioPlayer().noteOn(midi),
    noteOff: () => getStudioPlayer().noteOff(),
    setTempo,
    exportMidi,
    replaceDoc,
    applyMidi,
    applyMidiTracks,
    exportWav,
    adjustPhonemeBoundary,
    adjustPhonemeEdgeBoundary,
    rewritePhoneme,
    predictPhonemes,
    clearStaleAudio,
    candidatesOf: (lyric: string) => backend.pinyinCandidates?.(lyric) ?? [],
  };
}

/** 段未垫序列的 N+1 个边界位置（相对段起点秒）：首外缘、内部边界、末外缘。 */
function sequencePositionsOf(item: Pick<SegmentView, 'headBoundary' | 'boundaries' | 'tailBoundary'>): number[] {
  return [
    item.headBoundary.positionSec,
    ...item.boundaries.map((b) => b.positionSec),
    item.tailBoundary.positionSec,
  ];
}

/** 把整段序列位置切回各非休止音节的逐音素时长，供同步 syllable.automation 并清除旧 user 比例层。 */
function unitSyncFromPositions(
  groups: readonly GroupView[],
  syllables: SegmentPayload['syllables'],
  positions: readonly number[],
): Array<{ carrierId: string; durations: number[] }> {
  const out: Array<{ carrierId: string; durations: number[] }> = [];
  let cursor = 0;
  for (let gi = 0; gi < groups.length; gi += 1) {
    const group = groups[gi]!;
    const size = syllables[gi]?.phonemes.length ?? group.phonemes.length;
    const carrierId = group.ids[0];
    if (!group.rest && size > 0 && carrierId) {
      const durations: number[] = [];
      for (let k = 0; k < size; k += 1) durations.push(positions[cursor + k + 1]! - positions[cursor + k]!);
      out.push({ carrierId, durations });
    }
    cursor += size;
  }
  return out;
}

export type Studio = ReturnType<typeof useScoreEditor>;
