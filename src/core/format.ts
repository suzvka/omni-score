/**
 * 第三方格式导入导出适配契约（格式无关，omni-score 不内置具体格式实现）。
 *
 * 宿主自行实现适配器（如 MIDI、DSPX、USTX），用 defineScoreAdapter 做轻量校验；
 * 导入侧经 parse 产出带 candidates/warnings 的预览，选定后由 toDoc 落成 StudioDoc，
 * 交给编辑器的 replaceDoc 替换当前工程；导出侧由 fromDoc 直接把 StudioDoc 写成字节。
 * 本模块不含任何全局注册表或副作用。
 */
import type { StudioDoc } from './types';

/** 供宿主 UI 展示与挑选的导入候选（如一条 MIDI 轨、一个 singing clip）。 */
export interface FormatCandidate {
  /** 适配器内稳定唯一的字符串标识。 */
  id: string;
  label: string;
  noteCount: number;
  lyricCount?: number;
  language?: string;
  /** 附加说明（歌手、音域、时间位置等）。 */
  detail?: string;
}

/** parse 结果的基础信封：无论适配器内部附带什么载荷，都保证候选与告警可读。 */
export interface ScoreImportPreview {
  name: string;
  candidates: FormatCandidate[];
  warnings: string[];
}

export interface ScoreImportSelection {
  /** 选中的候选 id；缺省由适配器决定默认候选（通常为第一个）。 */
  candidateIds?: readonly string[];
}

export interface ScoreExportOptions {
  /** 要导出的人声轨 id；缺省为第一条人声轨。 */
  trackId?: string;
  /** 允许适配器定义额外的导出参数（如压缩开关）。 */
  [key: string]: unknown;
}

export interface ScoreFormatAdapter<TParsed extends ScoreImportPreview = ScoreImportPreview> {
  id: string;
  label: string;
  /** 小写带点扩展名列表，如 ['.dspx']。 */
  extensions: readonly string[];
  mimeType?: string;
  sniff?(bytes: Uint8Array): boolean;
  parse?(bytes: Uint8Array): TParsed | Promise<TParsed>;
  toDoc?(parsed: TParsed, selection?: ScoreImportSelection): StudioDoc;
  fromDoc?(doc: StudioDoc, options?: ScoreExportOptions): Uint8Array | Promise<Uint8Array>;
}

const EXTENSION_RE = /^\.[a-z0-9]+$/;

/**
 * 校验一个格式适配器定义并原样返回（类型收窄辅助，不执行任何注册）。
 */
export function defineScoreAdapter<TParsed extends ScoreImportPreview>(
  adapter: ScoreFormatAdapter<TParsed>,
): ScoreFormatAdapter<TParsed> {
  if (adapter === null || typeof adapter !== 'object') {
    throw new Error('格式适配器必须是一个对象');
  }
  if (typeof adapter.id !== 'string' || adapter.id.trim() === '') {
    throw new Error('格式适配器的 id 必须是非空字符串');
  }
  if (typeof adapter.label !== 'string' || adapter.label.trim() === '') {
    throw new Error(`格式适配器 ${adapter.id} 的 label 必须是非空字符串`);
  }
  if (!Array.isArray(adapter.extensions) || adapter.extensions.length === 0) {
    throw new Error(`格式适配器 ${adapter.id} 的 extensions 必须是非空数组`);
  }
  for (const ext of adapter.extensions) {
    if (typeof ext !== 'string' || !EXTENSION_RE.test(ext)) {
      throw new Error(`格式适配器 ${adapter.id} 的扩展名 ${JSON.stringify(ext)} 无效：必须是小写带点形式（如 ".dspx"）`);
    }
  }
  const hasParse = typeof adapter.parse === 'function';
  const hasToDoc = typeof adapter.toDoc === 'function';
  if (hasParse !== hasToDoc) {
    throw new Error(`格式适配器 ${adapter.id} 的 parse 与 toDoc 必须成对提供`);
  }
  if (!hasParse && typeof adapter.fromDoc !== 'function') {
    throw new Error(`格式适配器 ${adapter.id} 至少需要提供导入（parse + toDoc）或导出（fromDoc）能力`);
  }
  return adapter;
}

/**
 * 校验一个待替换进编辑器的人声工程文档；不合法时抛出中文错误。
 */
export function assertImportableDoc(next: StudioDoc): void {
  if (next === null || typeof next !== 'object' || next.version !== 2) {
    throw new Error('导入的乐谱必须是 version 为 2 的 StudioDoc');
  }
  if (!Array.isArray(next.tracks) || next.tracks.length === 0) {
    throw new Error('导入的乐谱没有任何轨道');
  }
  const vocals = next.tracks.filter((track) => track !== null && typeof track === 'object' && track.kind === 'vocal');
  if (vocals.length === 0) {
    throw new Error('导入的乐谱至少需要一条人声轨（vocal）');
  }
  const total = vocals.reduce((sum, track) => sum + (Array.isArray(track.notes) ? track.notes.length : 0), 0);
  if (total === 0) {
    throw new Error('导入的乐谱人声轨里没有音符');
  }
}
