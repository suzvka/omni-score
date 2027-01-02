/**
 * @yungui/omni-score React 编辑器入口（`@yungui/omni-score/react`）。
 *
 * 只需要 React + Konva + WebAudio 运行环境；认证/网络/词典/合成等宿主
 * 能力通过 `EditorBackend` 注入。纯文档模型与编辑原语从 `@yungui/omni-score` 导出。
 */
export { default as ScoreEditor } from './ScoreEditor';
export { default as PianoRoll } from './PianoRoll';
export { default as PianoOverview } from './PianoOverview';
export type { PianoOverviewProps } from './PianoOverview';
export { default as TrackBar } from './TrackBar';
export type { TrackBarProps } from './TrackBar';
export { default as CurveStage } from './CurveStage';
export type { CurveStageProps, CurveStageItem } from './CurveStage';
export { default as WindowBar } from './WindowBar';
export type { WindowBarProps, WindowBarItem } from './WindowBar';
export { default as AudioTrackEditor } from './AudioTrackEditor';
export { useScoreEditor } from './use-score-editor';
export { resolveLyricInput } from './lyric-input';
export type { LyricInputHook } from './lyric-input';
export { autoSnapDivision, AUTO_SNAP_MIN_PX } from './snap-grid';
export { clipPointsToTickIntervals, isTickInIntervals, resolveCurveVisibleIntervals } from './window-layers';
export { NOTE_RESIZE_ZONE_PX, canStartNoteResize, PIANO_ROLL_WINDOW_ID } from './types';
export {
  DARK_THEME,
  LIGHT_THEME,
  THEMES,
  EditorThemeProvider,
  useEditorTheme,
  baseColorOf,
  notePaletteOf,
  phonemePaletteOf,
} from './theme';
export type { EditorTheme, EditorThemeMode, ThemeTokens } from './theme';
export { RenderQueue, orderByPlayback, planConcurrency } from './render-queue';
export { StudioPlayer, getStudioPlayer, encodeWav, downloadBlob, stamp } from './audio-engine';
export {
  computeAssetPeaks,
  createAudioAsset,
  decodeAudioFile,
  getAudioAsset,
  getAudioAssetsVersion,
  listAudioAssets,
  registerAudioAsset,
  removeAudioAsset,
  subscribeAudioAssets,
} from './audio-assets';
export type { AudioAsset, AudioAssetInput } from './audio-assets';
export type {
  EditorBackend,
  LyricInputHookInput,
  RenderStageEvent,
  SegmentRenderInput,
  SegmentRenderResult,
  VoicePrepStatus,
  UseScoreEditorOptions,
  ScoreEditorProps,
  CurvePreset,
  WindowGroup,
  CurveWindowSpec,
  CurveVisibilityPolicy,
  TickInterval,
  CurveWindowContext,
  CurveValuePoint,
  CurveGroupScope,
  AudioReadyEvent,
  AudioReadyPcm,
  AudioReadyStatus,
  PianoOverlayContext,
  PianoOverlaySpec,
  GesturePoint,
  CanvasGestureHandler,
  SyllableSpec,
  PhonemeAutomationLayer,
  PhonemeUserLayer,
} from './types';
export type {
  Studio,
  Tool,
  SegmentStatus,
  ViewState,
  SegmentResult,
  SegmentView,
} from './use-score-editor';
export type { QueueItem, QueueSnapshot, RenderQueueOptions } from './render-queue';
export type { PlayableSegment, PlayableClip } from './audio-engine';
