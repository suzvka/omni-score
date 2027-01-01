'use client';

/** 窗口工具栏：左侧窗口分组下拉菜单，紧邻右侧平铺当前分组的全部对等窗口 chip（只区分焦点/非焦点）。 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { WindowGroup } from './types';
import { EDITOR_FONTS, useEditorTheme } from './theme';

export interface WindowBarItem {
  id: string;
  label: string;
  color?: string;
}

export interface WindowBarProps {
  groupLabel: string;
  groups: readonly WindowGroup[];
  activeGroupId: string;
  items: readonly WindowBarItem[];
  focusedWindowId: string;
  onSelectGroup: (groupId: string) => void;
  onFocusWindow: (windowId: string) => void;
}

export default function WindowBar({
  groupLabel,
  groups,
  activeGroupId,
  items,
  focusedWindowId,
  onSelectGroup,
  onFocusWindow,
}: WindowBarProps) {
  const { tokens: t } = useEditorTheme();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onPointerDown = (e: PointerEvent): void => {
      if (!(e.target instanceof HTMLElement)) return;
      if (menuWrapRef.current?.contains(e.target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  return (
    <div
      className="os-window-bar"
      data-os-window-bar
      style={{
        boxSizing: 'border-box',
        height: 32,
        minHeight: 32,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '0 8px',
        background: t.panel,
        borderBottom: `1px solid ${t.borderSubtle}`,
        fontFamily: EDITOR_FONTS.sans,
        fontSize: 11,
        color: t.text,
        overflow: 'visible',
        userSelect: 'none',
      }}
    >
      <div ref={menuWrapRef} style={{ position: 'relative', flexShrink: 0 }}>
        <button
          type="button"
          className="os-window-menu-btn"
          data-window-menu-button
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title="切换窗口分组"
          onClick={() => setMenuOpen((v) => !v)}
          style={{
            height: 24,
            padding: '0 8px',
            borderRadius: 3,
            border: `1px solid ${menuOpen ? t.accentMuted : t.controlBorder}`,
            background: menuOpen ? t.toolButtonChecked : t.raised,
            color: t.textEmphasis,
            fontSize: 11,
            fontWeight: 600,
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            whiteSpace: 'nowrap',
          }}
        >
          {groupLabel}
          <svg width={10} height={10} viewBox="0 0 10 10" aria-hidden="true" style={{ flexShrink: 0 }}>
            <path d="M2.2 3.6 5 6.4 7.8 3.6" fill="none" stroke={t.iconSecondary || t.textSecondary} strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        {menuOpen && (
          <div
            role="menu"
            aria-label="窗口分组"
            data-window-menu-list
            style={{
              position: 'absolute',
              top: 'calc(100% + 4px)',
              left: 0,
              zIndex: 30,
              minWidth: 156,
              padding: 4,
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
              background: t.popup,
              border: `1px solid ${t.border}`,
              borderRadius: 4,
              boxShadow: `0 8px 24px ${t.shadowPopup}`,
            }}
          >
            {groups.map((g) => {
              const active = g.id === activeGroupId;
              return (
                <button
                  key={g.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className="os-window-menu-item"
                  data-window-group-id={g.id}
                  data-active={active}
                  onClick={() => {
                    onSelectGroup(g.id);
                    setMenuOpen(false);
                  }}
                  style={{
                    height: 28,
                    padding: '0 10px',
                    borderRadius: 3,
                    border: 'none',
                    background: active ? t.toolButtonChecked : 'transparent',
                    color: active ? t.textEmphasis : t.text,
                    fontSize: 12,
                    cursor: 'pointer',
                    textAlign: 'left',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    whiteSpace: 'nowrap',
                  }}
                >
                  <span>{g.label}</span>
                  {active ? (
                    <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true">
                      <path d="M2.2 6.2 4.8 8.8 9.8 3.4" fill="none" stroke={t.accent} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div
        className="os-window-bar-windows"
        data-os-window-group="windows"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          flex: '1 1 auto',
          minWidth: 0,
          overflowX: 'auto',
          overflowY: 'hidden',
          scrollbarWidth: 'none',
        }}
      >
        {items.map((w) => {
          const focused = focusedWindowId === w.id;
          return (
            <button
              key={w.id}
              type="button"
              data-focus-window-id={w.id}
              data-focused={focused}
              aria-pressed={focused}
              title={`${w.label}：点击设为焦点窗口（焦点 90% / 非焦点 60%）`}
              onClick={() => onFocusWindow(w.id)}
              style={{
                height: 22,
                padding: '0 8px',
                borderRadius: 3,
                border: 'none',
                background: focused ? t.toolButtonChecked : 'transparent',
                color: focused ? t.textEmphasis : t.textSecondary,
                boxShadow: focused ? `inset 0 0 0 1px ${t.accent}` : `inset 0 0 0 1px ${t.borderSubtle}`,
                cursor: 'pointer',
                fontSize: 11,
                whiteSpace: 'nowrap',
                flexShrink: 0,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              } as CSSProperties}
            >
              <span style={{ width: 3, height: 11, borderRadius: 1, background: w.color ?? t.accent, display: 'inline-block', flexShrink: 0 }} />
              {w.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
