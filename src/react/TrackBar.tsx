'use client';

/**
 * 轨道栏（最小 UI）：列出全部轨道（人声/音频），点击切换活动轨，
 * 支持新增人声轨/音频轨、重命名（✎ 或双击）、删除（至少保留一条）。
 */
import { useState } from 'react';
import type { CSSProperties } from 'react';
import type { Studio } from './use-score-editor';

const chip: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 2,
  padding: '2px 4px',
  borderRadius: 8,
  border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
  background: 'var(--os-bg-chip, rgba(21, 28, 41, 0.9))',
};

const ghostBtn: CSSProperties = {
  border: 'none',
  background: 'transparent',
  color: 'var(--os-text-secondary, #94a3b8)',
  cursor: 'pointer',
  fontSize: 12,
  lineHeight: 1,
  padding: '2px 4px',
  borderRadius: 5,
};

const addBtn: CSSProperties = {
  padding: '4px 9px',
  fontSize: 12,
  cursor: 'pointer',
  borderRadius: 8,
  border: '1px dashed var(--os-border-strong, rgba(148, 163, 184, 0.35))',
  background: 'transparent',
  color: 'var(--os-text-secondary, #94a3b8)',
};

const renameInput: CSSProperties = {
  width: 96,
  padding: '2px 6px',
  fontSize: 12,
  background: 'var(--os-bg-input, #0a0e17)',
  color: 'var(--os-text-primary, #f1f5f9)',
  border: '1px solid var(--os-accent-cyan, #22d3ee)',
  borderRadius: 5,
  outline: 'none',
};

export default function TrackBar({ studio }: { studio: Studio }) {
  const { doc, activeTrackId } = studio;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const beginRename = (id: string, name: string): void => {
    setRenamingId(id);
    setDraft(name);
  };

  const commitRename = (id: string): void => {
    setRenamingId((current) => (current === id ? null : current));
    studio.renameTrack(id, draft);
  };

  return (
    <div
      className="os-panel"
      data-keep-selection
      style={{ flexShrink: 0, marginTop: 8, padding: '5px 10px', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
    >
      <span style={{ fontSize: 11, color: 'var(--os-text-muted, #64748b)', letterSpacing: 1, marginRight: 2 }}>轨道</span>
      {doc.tracks.map((track) => {
        const active = track.id === activeTrackId;
        const renaming = renamingId === track.id;
        return (
          <div
            key={track.id}
            style={{
              ...chip,
              borderColor: active ? 'rgba(34, 211, 238, 0.55)' : 'var(--os-border-strong, rgba(148, 163, 184, 0.28))',
              background: active ? 'rgba(34, 211, 238, 0.16)' : 'var(--os-bg-chip, rgba(21, 28, 41, 0.9))',
            }}
          >
            {renaming ? (
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => commitRename(track.id)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter') commitRename(track.id);
                  else if (e.key === 'Escape') setRenamingId(null);
                }}
                aria-label="轨道名称"
                style={renameInput}
              />
            ) : (
              <button
                type="button"
                onClick={() => studio.setActiveTrack(track.id)}
                onDoubleClick={() => beginRename(track.id, track.name)}
                title={`${track.kind === 'vocal' ? '人声轨' : '音频轨'}：点击切换，双击重命名`}
                style={{
                  ...ghostBtn,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  color: active ? 'var(--os-tone-cyan-soft, #a5f3fc)' : 'var(--os-text-primary, #f1f5f9)',
                  fontSize: 12,
                  fontWeight: active ? 600 : 400,
                }}
              >
                <span style={{ fontSize: 9, letterSpacing: 1, opacity: 0.7 }}>{track.kind === 'vocal' ? '人声' : '音频'}</span>
                {track.name}
              </button>
            )}
            {!renaming && (
              <button
                type="button"
                title="重命名轨道"
                aria-label={`重命名 ${track.name}`}
                onClick={() => beginRename(track.id, track.name)}
                style={ghostBtn}
              >
                ✎
              </button>
            )}
            {doc.tracks.length > 1 && (
              <button
                type="button"
                title="删除轨道"
                aria-label={`删除 ${track.name}`}
                onClick={() => studio.removeTrack(track.id)}
                style={ghostBtn}
              >
                ×
              </button>
            )}
          </div>
        );
      })}
      <button type="button" style={addBtn} onClick={() => studio.addVocalTrack()} title="新增人声轨（音符 + 歌词 + 参数曲线）">
        ＋ 人声轨
      </button>
      <button type="button" style={addBtn} onClick={() => studio.addAudioTrack()} title="新增音频轨（波形片段）">
        ＋ 音频轨
      </button>
    </div>
  );
}
