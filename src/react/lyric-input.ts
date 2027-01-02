import type { LyricInputHookInput } from './types';

export type LyricInputHook = (input: LyricInputHookInput) => readonly string[] | undefined;

/**
 * 调用宿主歌词输入钩子得到逐音符音节文本：
 * 钩子返回数组时按返回数组对齐 noteIds（trim 后原样保留）；未提供或返回 undefined 时，
 * 单音符取 trim 原文，批量填词按空白分段。
 */
export function resolveLyricInput(
  hook: LyricInputHook | undefined,
  rawText: string,
  noteIds: readonly string[],
  trackId: string,
): string[] {
  const result = hook?.({ text: rawText, noteIds, trackId });
  if (result) return result.map((item) => String(item ?? '').trim());
  if (noteIds.length === 1) return [rawText.trim()];
  return rawText.trim().split(/\s+/).filter(Boolean);
}
