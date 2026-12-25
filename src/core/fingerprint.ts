/**
 * 规范 JSON + FNV-1a 64 哈希工具（纯函数，无依赖）。
 *
 * 编辑器默认用它给「段载荷 + 宿主配置」做缓存键；宿主也可以注入自己的指纹函数。
 * SegmentPayload 已纯契约化（不含 UI 派生视图 groups/blocks），因此默认指纹只覆盖渲染契约字段。
 */
import type { SegmentPayload } from './segment';

export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

/** FNV-1a 64（BigInt），输出 16 位十六进制。 */
export function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.codePointAt(i) ?? 0);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** 默认段指纹：载荷 + 宿主配置的规范 JSON。 */
export function defaultFingerprint(payload: SegmentPayload, config: unknown): string {
  return fnv1a64(canonical({ payload, config }));
}
