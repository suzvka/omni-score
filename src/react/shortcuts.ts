/**
 * 快捷键目录（单一数据源）。
 *
 * 画布层的 useHotkeys 注册（PianoRoll）与帮助面板（ScoreEditor）都从这里取：
 * 键位、分组、说明只写一份，避免「改了绑定忘了改文档」。
 * 键位字符串由 TanStack Hotkeys 的 RegisterableHotkey 类型在编译期校验；
 * Mod = macOS Command / 其他平台 Control。
 */
import type { RegisterableHotkey } from '@tanstack/react-hotkeys';

export type ShortcutGroup = '播放' | '编辑' | '视图' | '工具';

export interface CanvasShortcutSpec {
  id: string;
  hotkey: RegisterableHotkey;
  group: ShortcutGroup;
  description: string;
  /** 开关型动作：按住不连发（长按只触发一次）。 */
  requireReset?: boolean;
}

/** 画布焦点作用域快捷键；id 稳定，PianoRoll 的 handler 表必须穷举每个 id。 */
export const CANVAS_SHORTCUTS = [
  { id: 'transport.toggle', hotkey: { default: 'Space', alternates: ['Mod+Enter'] }, group: '播放', description: '播放 / 暂停', requireReset: true },
  { id: 'transport.stop', hotkey: 'Shift+Space', group: '播放', description: '停止并回到起点', requireReset: true },

  { id: 'edit.undo', hotkey: 'Mod+Z', group: '编辑', description: '撤销' },
  { id: 'edit.redo', hotkey: { default: 'Mod+Shift+Z', alternates: ['Mod+Y'] }, group: '编辑', description: '重做' },
  { id: 'edit.selectAll', hotkey: 'Mod+A', group: '编辑', description: '全选' },
  { id: 'edit.delete', hotkey: { default: 'Delete', alternates: ['Backspace'] }, group: '编辑', description: '删除选中' },
  { id: 'edit.escape', hotkey: 'Escape', group: '编辑', description: '取消编辑 / 清选区' },
  { id: 'edit.nudgeLeft', hotkey: 'ArrowLeft', group: '编辑', description: '按吸附左移' },
  { id: 'edit.nudgeRight', hotkey: 'ArrowRight', group: '编辑', description: '按吸附右移' },
  { id: 'edit.nudgeUp', hotkey: 'ArrowUp', group: '编辑', description: '上移半音' },
  { id: 'edit.nudgeDown', hotkey: 'ArrowDown', group: '编辑', description: '下移半音' },
  { id: 'edit.resizeLeft', hotkey: 'Alt+ArrowLeft', group: '编辑', description: '缩短音符' },
  { id: 'edit.resizeRight', hotkey: 'Alt+ArrowRight', group: '编辑', description: '延长音符' },
  { id: 'edit.merge', hotkey: 'G', group: '编辑', description: '合并拖音' },
  { id: 'edit.split', hotkey: 'H', group: '编辑', description: '拆分' },

  { id: 'view.home', hotkey: 'Home', group: '视图', description: '跳到开头' },
  { id: 'view.end', hotkey: 'End', group: '视图', description: '跳到结尾' },
  { id: 'view.pageUp', hotkey: 'PageUp', group: '视图', description: '上翻一屏' },
  { id: 'view.pageDown', hotkey: 'PageDown', group: '视图', description: '下翻一屏' },
  { id: 'view.zoomIn', hotkey: { default: 'Mod+=', alternates: ['Mod++', '=', '+'] }, group: '视图', description: '放大时间轴' },
  { id: 'view.zoomOut', hotkey: { default: 'Mod+-', alternates: ['Mod+_', '-', '_'] }, group: '视图', description: '缩小时间轴' },
  { id: 'view.zoomReset', hotkey: 'Mod+0', group: '视图', description: '缩放复位' },

  { id: 'tool.cycle', hotkey: 'T', group: '工具', description: '切换工具', requireReset: true },
  { id: 'tool.cycleSnap', hotkey: 'Q', group: '工具', description: '开关自动吸附', requireReset: true },
] as const satisfies readonly CanvasShortcutSpec[];

export type CanvasShortcutId = (typeof CANVAS_SHORTCUTS)[number]['id'];

/** 目录条目 → useHotkeys 行选项（仅开关型动作带 requireReset）。 */
export function canvasShortcutRowOptions(spec: CanvasShortcutSpec): { requireReset: true } | undefined {
  return spec.requireReset ? { requireReset: true } : undefined;
}

/**
 * 画布接管但暂无功能的浏览器按键（占位拦截，避免 Ctrl+S 弹保存框等）。
 * 与画布层同 scope 注册，命中后仅 preventDefault。
 */
export const RESERVED_HOTKEYS = [
  'F3', 'F5', 'Mod+R', 'Mod+S', 'Mod+F', 'Mod+D', 'Mod+U', 'Mod+G', 'Mod+P',
] as const;

/** 帮助面板：画布快捷键按分组展开（与注册表同源）。 */
export const SHORTCUT_GROUPS: ReadonlyArray<{ title: ShortcutGroup; entries: ReadonlyArray<CanvasShortcutSpec> }> = (
  ['播放', '编辑', '视图', '工具'] as const
).map((title) => ({
  title,
  entries: (CANVAS_SHORTCUTS as readonly CanvasShortcutSpec[]).filter((spec) => spec.group === title),
}));

/** 帮助面板：不属于画布层键盘注册的交互（输入框本地按键 / 鼠标 / 滚轮）。 */
export const SHORTCUT_NOTE_GROUPS: ReadonlyArray<{ title: string; lines: ReadonlyArray<string> }> = [
  {
    title: '歌词编辑',
    lines: ['双击音符改词 · 回车下一字 · Shift+回车上一字 · Tab 拼音覆写'],
  },
  {
    title: '鼠标与滚轮',
    lines: [
      '音符工具右键删音符（滑动连删）· 点击/选择工具右键开音符菜单 · 右键/中键拖动平移视图 · 标尺拖动 scrub',
      '网格：滚轮滚动 · Shift+滚轮横滚 · Ctrl+滚轮时间缩放 · Alt+滚轮行高缩放',
      '标尺 / 音素 lane 上滚轮时间缩放 · 键位栏上滚轮行高缩放',
    ],
  },
];
