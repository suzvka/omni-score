/**
 * 快捷键目录不变量：id 唯一、绑定不重复、分组覆盖完整、格式化不抛错。
 * 注册端（PianoRoll）与帮助面板（ScoreEditor）都消费同一份目录，这里守住一致性。
 */
import { describe, expect, it } from 'vitest';
import { formatForDisplay, normalizeHotkey, type RegisterableHotkey } from '@tanstack/react-hotkeys';
import {
  CANVAS_SHORTCUTS,
  RESERVED_HOTKEYS,
  SHORTCUT_GROUPS,
  SHORTCUT_NOTE_GROUPS,
  type CanvasShortcutSpec,
} from '../src/react/shortcuts';

/** 把一条目录键位展开成默认 + 所有备用和弦（本目录不含顺序序列）。 */
function rawBindings(hotkey: RegisterableHotkey): string[] {
  if (typeof hotkey === 'string') return [hotkey];
  if (Array.isArray(hotkey)) return [JSON.stringify(hotkey)];
  const chord = hotkey as { default?: string | null; alternates?: readonly unknown[] };
  return [chord.default, ...(chord.alternates ?? [])].filter((item): item is string => typeof item === 'string');
}

describe('快捷键目录', () => {
  it('id 唯一', () => {
    const ids = CANVAS_SHORTCUTS.map((spec) => spec.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('画布层与占位拦截无重复绑定（归一化后）', () => {
    const chords = [
      ...CANVAS_SHORTCUTS.flatMap((spec) => rawBindings(spec.hotkey)),
      ...RESERVED_HOTKEYS,
    ].map((chord) => normalizeHotkey(chord, 'windows'));
    const duplicates = chords.filter((chord, index) => chords.indexOf(chord) !== index);
    expect(duplicates).toEqual([]);
  });

  it('帮助分组按顺序覆盖全部快捷键', () => {
    expect(SHORTCUT_GROUPS.map((group) => group.title)).toEqual(['播放', '编辑', '视图', '工具']);
    const grouped = SHORTCUT_GROUPS.flatMap((group) => group.entries);
    expect(grouped).toHaveLength(CANVAS_SHORTCUTS.length);
    expect(new Set(grouped.map((spec) => spec.id))).toEqual(new Set(CANVAS_SHORTCUTS.map((spec) => spec.id)));
    for (const group of SHORTCUT_GROUPS) {
      for (const entry of group.entries) expect(entry.group).toBe(group.title);
    }
    for (const group of SHORTCUT_NOTE_GROUPS) expect(group.lines.length).toBeGreaterThan(0);
  });

  it('所有目录键位都能被格式化且非空', () => {
    for (const spec of CANVAS_SHORTCUTS as readonly CanvasShortcutSpec[]) {
      const label = formatForDisplay(spec.hotkey, { platform: 'windows', alternatesSeparator: ' / ' });
      expect(label.trim().length).toBeGreaterThan(0);
    }
  });
});
