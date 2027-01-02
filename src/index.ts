/**
 * @yungui/omni-score 纯函数核心（零 React / DOM / 网络依赖）。
 *
 * 工程文档模型 + 纯函数编辑 + 时间轴解析/切段 + 音素时长计划 + MIDI 导入导出 +
 * 段载荷构建。React 编辑器组件从 `@yungui/omni-score/react` 导出。
 */
export * from './core/types';
export * from './core/tracks';
export * from './core/curves';
export * from './core/curve-layers';
export * from './core/audio';
export * from './core/timeline';
export * from './core/doc-ops';
export * from './core/phonemes';
export * from './core/phoneme-token';
export * from './core/note-syllable-link';
export * from './core/midi';
export * from './core/edge-padding';
export * from './core/segment';
export * from './core/fingerprint';
export * from './core/osr';
export * from './core/format';
export * from './core/audio-ready';
