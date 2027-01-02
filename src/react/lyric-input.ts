import type { LyricInputHookInput } from './types';

export type LyricInputHook = (input: LyricInputHookInput) => readonly string[] | undefined;

/**
 * 调用宿主歌词输入钩子得到逐音符音节文本：
 * 钩子返回与 noteIds 等长的数组时按位置对齐（trim 后原样保留）；未提供、返回 undefined
 * 或返回长度不匹配的数组时回退默认规则（单音符取 trim 原文，批量填词按空白分段）。
 */
export function resolveLyricInput(
  hook: LyricInputHook | undefined,
  rawText: string,
  noteIds: readonly string[],
  trackId: string,
): string[] {
  const result = hook?.({ text: rawText, noteIds, trackId });
  if (result && result.length === noteIds.length) return result.map((item) => String(item ?? '').trim());
  if (noteIds.length === 1) return [rawText.trim()];
  return rawText.trim().split(/\s+/).filter(Boolean);
}
