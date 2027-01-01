'use client';

import { createContext, createElement, useContext, useMemo, type CSSProperties, type ReactNode } from 'react';
import { BASE_COLORS_DARK, BASE_COLORS_LIGHT, DARK_TOKENS, LIGHT_TOKENS } from './theme-data';

export type EditorThemeMode = 'dark' | 'light';
export type ThemeTokens = { -readonly [K in keyof typeof DARK_TOKENS]: string };

export interface EditorTheme {
  mode: EditorThemeMode;
  tokens: ThemeTokens;
  baseColors: readonly string[];
}

export const DARK_THEME: EditorTheme = {
  mode: 'dark',
  tokens: DARK_TOKENS as ThemeTokens,
  baseColors: BASE_COLORS_DARK,
};

export const LIGHT_THEME: EditorTheme = {
  mode: 'light',
  tokens: LIGHT_TOKENS as ThemeTokens,
  baseColors: BASE_COLORS_LIGHT,
};

export const THEMES: Record<EditorThemeMode, EditorTheme> = {
  dark: DARK_THEME,
  light: LIGHT_THEME,
};

const FONT_SANS = "'Inter', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif";
const FONT_MONO = "'JetBrains Mono', ui-monospace, 'Cascadia Mono', Consolas, monospace";
export const EDITOR_FONTS = { sans: FONT_SANS, mono: FONT_MONO } as const;

function hexToRgb(color: string): [number, number, number, number] {
  let hex = color.trim().replace(/^#/, '');
  if (hex.length === 3 || hex.length === 4) hex = hex.split('').map((c) => c + c).join('');
  const r = parseInt(hex.slice(0, 2), 16) || 0;
  const g = parseInt(hex.slice(2, 4), 16) || 0;
  const b = parseInt(hex.slice(4, 6), 16) || 0;
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  return [r, g, b, a];
}

function toHexByte(v: number): string {
  return Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0');
}

export function withAlpha(color: string, alpha: number): string {
  const [r, g, b, a] = hexToRgb(color);
  const next = Math.min(1, Math.max(0, a * alpha));
  return `rgba(${r}, ${g}, ${b}, ${Number(next.toFixed(3))})`;
}

export function mixColors(bg: string, fg: string, ratio: number): string {
  const [br, bgG, bb] = hexToRgb(bg);
  const [fr, fgG, fb] = hexToRgb(fg);
  const t = Math.min(1, Math.max(0, ratio));
  return `#${toHexByte(br + (fr - br) * t)}${toHexByte(bgG + (fgG - bgG) * t)}${toHexByte(bb + (fb - bb) * t)}`;
}

function srgbChannelToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function linearToSrgbChannel(v: number): number {
  const x = Math.min(1, Math.max(0, v));
  const srgb = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  return srgb * 255;
}

function rgbToOklab(rgb: [number, number, number]): [number, number, number] {
  const r = srgbChannelToLinear(rgb[0]);
  const g = srgbChannelToLinear(rgb[1]);
  const b = srgbChannelToLinear(rgb[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToRgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  return [
    linearToSrgbChannel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgbChannel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgbChannel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

export function oklchL(color: string): number {
  const [r, g, b] = hexToRgb(color);
  return rgbToOklab([r, g, b])[0];
}

export function adjustLightness(color: string, deltaL: number): string {
  const [r, g, b, a] = hexToRgb(color);
  const [L, oa, ob] = rgbToOklab([r, g, b]);
  const nextL = Math.min(1, Math.max(0, L + deltaL));
  const [nr, ng, nb] = oklabToRgb(nextL, oa, ob);
  return a < 1 ? `#${toHexByte(nr)}${toHexByte(ng)}${toHexByte(nb)}${toHexByte(a * 255)}` : `#${toHexByte(nr)}${toHexByte(ng)}${toHexByte(nb)}`;
}

/** 把 1px / 2px 线条中心对齐到物理像素，避免半像素模糊。 */
export function crisp(value: number, lineWidth = 1): number {
  const offset = (lineWidth / 2) % 1;
  return Math.round(value - offset) + offset;
}

export function baseColorOf(theme: EditorTheme, trackIndex: number): string {
  const list = theme.baseColors;
  if (!list.length) return theme.tokens.accent;
  const idx = ((Math.trunc(trackIndex) % list.length) + list.length) % list.length;
  return list[idx] ?? theme.tokens.accent;
}

/** 轨道在 doc.tracks 中的序号（用作色板索引，与参考软件 trackColorIndex 一致）。 */
export function activeTrackColorIndex(theme: EditorTheme, trackId: string, tracks: readonly { id: string }[]): number {
  const index = tracks.findIndex((t) => t.id === trackId);
  return index >= 0 ? index % theme.baseColors.length : 0;
}

export interface NotePalette {
  fill: string;
  border: string;
  text: string;
  selectedFill: string;
  selectedBorder: string;
  overlapFill: string;
  overlapBorder: string;
  mutedFill: string;
  mutedBorder: string;
  mutedText: string;
}

export function notePaletteOf(theme: EditorTheme, trackIndex: number): NotePalette {
  const base = baseColorOf(theme, trackIndex);
  const selectedDelta = theme.mode === 'light' ? 0.1 : 0.15;
  const foreground = oklchL(base) > 0.7 ? '#000000' : '#ffffff';
  return {
    fill: base,
    border: adjustLightness(base, -0.1),
    text: foreground,
    selectedFill: adjustLightness(base, selectedDelta),
    selectedBorder: theme.tokens.noteSelectedBorder,
    overlapFill: adjustLightness(base, -0.15),
    overlapBorder: adjustLightness(base, -0.15),
    mutedFill: theme.tokens.clipMutedFill,
    mutedBorder: theme.tokens.clipMutedLine,
    mutedText: theme.tokens.clipMutedText,
  };
}

export function phonemePaletteOf(theme: EditorTheme, trackIndex: number) {
  const base = baseColorOf(theme, trackIndex);
  return {
    voiceFill: withAlpha(base, 0.32),
    voiceBorder: withAlpha(base, 0.62),
    voiceDraggingFill: withAlpha(base, 0.52),
    text: theme.tokens.phonemeText,
    textOnVoice: theme.mode === 'dark' ? '#e2e8f4' : theme.tokens.text,
    restFill: theme.mode === 'dark' ? withAlpha(base, 0.08) : withAlpha(base, 0.12),
    restBorder: theme.tokens.borderSubtle,
    restText: theme.tokens.textSecondary,
    unknownFill: withAlpha(theme.tokens.statusError, 0.2),
    unknownBorder: withAlpha(theme.tokens.statusError, 0.7),
    unknownText: theme.tokens.statusError,
    activeLine: theme.tokens.accent,
    hoverLine: withAlpha(theme.tokens.accent, 0.7),
  };
}

export function themeCssVars(theme: EditorTheme): CSSProperties {
  const t = theme.tokens;
  return {
    '--os-t-window': t.window,
    '--os-t-panel': t.panel,
    '--os-t-raised': t.raised,
    '--os-t-sunken': t.sunken,
    '--os-t-input': t.input,
    '--os-t-popup': t.popup,
    '--os-t-sidebar': t.sidebar,
    '--os-t-text': t.text,
    '--os-t-text-secondary': t.textSecondary,
    '--os-t-text-emphasis': t.textEmphasis,
    '--os-t-accent': t.accent,
    '--os-t-accent-hover': t.accentHover,
    '--os-t-accent-ink': t.textOnAccent,
    '--os-t-border-subtle': t.borderSubtle,
    '--os-t-border': t.border,
    '--os-t-control-fill': t.controlFill,
    '--os-t-control-fill-hover': t.controlFillHover,
    '--os-t-control-fill-checked': t.controlFillChecked,
    '--os-t-control-border': t.controlBorder,
    '--os-t-control-border-checked': t.controlBorderChecked,
    '--os-t-tool-checked': t.toolButtonChecked,
    '--os-t-tool-checked-hover': t.toolButtonCheckedHover,
    '--os-t-tool-border-checked': t.toolButtonBorderChecked,
    '--os-t-scrollbar': t.scrollbarHandle,
    '--os-t-scrollbar-hover': t.scrollbarHandleHover,
    '--os-t-status-error': t.statusError,
    '--os-t-status-success': t.statusSuccess,
    '--os-t-status-warning': t.statusWarning,
    '--os-t-status-info': t.statusInfo,
    '--os-t-playhead': t.playhead,
    '--os-t-scrim': t.overlayScrim,
    '--os-t-shadow-popup': t.shadowPopup,
    '--os-t-canvas': t.canvas,
  } as CSSProperties;
}

const EditorThemeContext = createContext<EditorTheme>(DARK_THEME);

export function EditorThemeProvider({ mode = 'dark', theme, children }: { mode?: EditorThemeMode; theme?: EditorTheme; children: ReactNode }) {
  const value = useMemo(() => theme ?? THEMES[mode] ?? DARK_THEME, [theme, mode]);
  return createElement(EditorThemeContext.Provider, { value }, children);
}

export function useEditorTheme(): EditorTheme {
  return useContext(EditorThemeContext);
}
