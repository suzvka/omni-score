'use client';

/**
 * 超薄轨道栏：列出全部轨道（人声/音频），点击切换活动轨，
 * 支持新增人声轨/音频轨、重命名（图标或双击）、删除（至少保留一条）。
 */
import { useState } from 'react';
import type { CSSProperties } from 'react';
import type { StudioTrack } from '../core/types';
import { baseColorOf, EDITOR_FONTS, useEditorTheme } from './theme';
import { IconAdd, IconClose, IconEdit } from './icons';

export interface TrackBarProps {
  tracks: readonly StudioTrack[];
  activeTrackId?: string;
  onSelectTrack?(id: string): void;
  onAddVocalTrack?(): void;
  onAddAudioTrack?(): void;
  onRenameTrack?(id: string, name: string): void;
  onRemoveTrack?(id: string): void;
}

export default function TrackBar(props: TrackBarProps) {
  const { tracks, activeTrackId, onSelectTrack, onAddVocalTrack, onAddAudioTrack, onRenameTrack, onRemoveTrack } = props;
  const theme = useEditorTheme();
  const t = theme.tokens;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const beginRename = (id: string, name: string): void => {
    if (!onRenameTrack) return;
    setRenamingId(id);
    setDraft(name);
  };

  const commitRename = (id: string): void => {
    setRenamingId((current) => (current === id ? null : current));
    onRenameTrack?.(id, draft);
  };

  const actionBtn: CSSProperties = {
    width: 18,
    height: 20,
    padding: 0,
    border: 'none',
    borderRadius: 3,
    background: 'transparent',
    color: t.iconSecondary,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  };

  return (
    <div
      className="os-trackbar"
      data-track-bar
      data-keep-selection
      style={{
        height: 28,
        minHeight: 28,
        flexShrink: 0,
        padding: '0 8px',
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'nowrap',
        gap: 4,
        overflowX: 'auto',
        overflowY: 'hidden',
        background: t.panel,
        borderBottom: `1px solid ${t.borderSubtle}`,
        fontFamily: EDITOR_FONTS.sans,
      }}
    >
      <span style={{ fontSize: 10, color: t.textSecondary, marginRight: 2, flexShrink: 0 }}>轨道</span>
      {tracks.map((track, trackIndex) => {
        const active = track.id === activeTrackId;
        const renaming = renamingId === track.id;
        const color = baseColorOf(theme, trackIndex);
        return (
          <div
            key={track.id}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 1,
              height: 22,
              padding: '0 3px',
              flexShrink: 0,
              borderRadius: 3,
              background: active ? t.toolButtonChecked : 'transparent',
              border: `1px solid ${active ? t.toolButtonBorderChecked : 'transparent'}`,
            }}
          >
            {renaming ? (
              <input
                autoFocus
                className="os-input"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => commitRename(track.id)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter') commitRename(track.id);
                  else if (e.key === 'Escape') setRenamingId(null);
                }}
                aria-label="轨道名称"
                style={{
                  width: 92,
                  height: 20,
                  minHeight: 20,
                  padding: '0 5px',
                  fontSize: 11,
                  background: t.input,
                  color: t.text,
                  borderColor: t.accent,
                }}
              />
            ) : (
              <button
                type="button"
                onClick={() => onSelectTrack?.(track.id)}
                onDoubleClick={onRenameTrack ? () => beginRename(track.id, track.name) : undefined}
                title={`${track.kind === 'vocal' ? '人声轨' : '音频轨'}：点击切换，双击重命名`}
                style={{
                  height: 20,
                  padding: '0 3px',
                  border: 'none',
                  background: 'transparent',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  color: active ? t.textEmphasis : t.text,
                  fontFamily: EDITOR_FONTS.sans,
                  fontSize: 11,
                  fontWeight: active ? 600 : 400,
                  whiteSpace: 'nowrap',
                }}
              >
                <span style={{ width: 5, height: 5, borderRadius: '50%', background: color, flexShrink: 0 }} />
                <span style={{ fontSize: 10, color: t.textSecondary, fontWeight: 400 }}>{track.kind === 'vocal' ? '人声' : '音频'}</span>
                <span style={{ maxWidth: 108, overflow: 'hidden', textOverflow: 'ellipsis' }}>{track.name}</span>
              </button>
            )}
            {!renaming && onRenameTrack && (
              <button
                type="button"
                className="os-track-action"
                title="重命名轨道"
                aria-label={`重命名 ${track.name}`}
                onClick={() => beginRename(track.id, track.name)}
                style={actionBtn}
              >
                <IconEdit size={11} />
              </button>
            )}
            {onRemoveTrack && tracks.length > 1 && (
              <button
                type="button"
                className="os-track-action"
                title="删除轨道"
                aria-label={`删除 ${track.name}`}
                onClick={() => onRemoveTrack(track.id)}
                style={actionBtn}
              >
                <IconClose size={11} />
              </button>
            )}
          </div>
        );
      })}
      {(onAddVocalTrack || onAddAudioTrack) && (
        <span style={{ width: 1, height: 14, background: t.borderSubtle, margin: '0 2px', flexShrink: 0 }} />
      )}
      {onAddVocalTrack && (
        <button
          type="button"
          className="os-btn"
          style={{ height: 22, padding: '0 6px', fontSize: 11, flexShrink: 0, background: 'transparent', color: t.textSecondary }}
          onClick={() => onAddVocalTrack()}
          title="新增人声轨（音符 + 歌词 + 参数曲线）"
        >
          <IconAdd size={11} />
          人声
        </button>
      )}
      {onAddAudioTrack && (
        <button
          type="button"
          className="os-btn"
          style={{ height: 22, padding: '0 6px', fontSize: 11, flexShrink: 0, background: 'transparent', color: t.textSecondary }}
          onClick={() => onAddAudioTrack()}
          title="新增音频轨（波形片段）"
        >
          <IconAdd size={11} />
          音频
        </button>
      )}
    </div>
  );
}
