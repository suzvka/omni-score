'use client';

/**
 * 人声轨参数曲线编辑 lane。
 *
 * 时间轴与 PianoRoll 共用同一套 x 映射（LEFT + tick·pxPerTick − scrollX），
 * 所有曲线共享 track.curves 的 tick 网格，因此每条曲线的采样点天然落在同一竖线上。
 * 库不理解曲线含义：值域/标签/颜色来自宿主传入的 CurvePreset，缺省按 0..1 显示与编辑。
 * 交互：在绘图区按住拖动 = 用折线画笔写入当前选中曲线（松手才入撤销栈）；单击 = 写一个采样点。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { curveGridLength, type CurvePoint } from '../core/curves';
import { secToTick } from '../core/timeline';
import type { CurvePreset } from './types';
import type { Studio } from './use-score-editor';
import { crisp, EDITOR_FONTS, useEditorTheme, withAlpha } from './theme';
import { IconAdd, IconDelete } from './icons';

/** 与 PianoRoll 的键位栏宽度一致，保证横向对齐。 */
const LEFT = 64;
const PAD_Y = 10;

export interface CurveLaneProps {
  studio: Studio;
  /** 宿主预置曲线（id、显示值域、默认值、颜色）；缺省按 0..1 与自动配色。 */
  presets?: readonly CurvePreset[];
  /** 曲线绘图区高度（px），缺省 128。 */
  height?: number;
}

function presetOf(presets: readonly CurvePreset[] | undefined, id: string): CurvePreset | undefined {
  return presets?.find((item) => item.id === id);
}

function colorOf(presets: readonly CurvePreset[] | undefined, id: string, index: number, palette: readonly string[]): string {
  const fallback = palette[((index % palette.length) + palette.length) % palette.length];
  return presetOf(presets, id)?.color ?? fallback ?? '#9bbaff';
}

export default function CurveLane({ studio, presets, height = 128 }: CurveLaneProps) {
  const theme = useEditorTheme();
  const t = theme.tokens;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const clipId = `os-curve-clip-${uid}`;
  const axisClipId = `os-curve-axis-${uid}`;
  const gradPrefix = `os-curve-grad-${uid}`;
  const [width, setWidth] = useState(800);
  const [selected, setSelected] = useState<string | null>(null);
  const [newId, setNewId] = useState('');
  const [stroke, setStroke] = useState<CurvePoint[] | null>(null);
  const strokeRef = useRef<CurvePoint[] | null>(null);

  const { doc, view, curves: grid } = studio;
  const px = view.pxPerTick;
  const graphCurves = grid.curves;
  const activeId = selected && graphCurves.some((curve) => curve.id === selected) ? selected : graphCurves[0]?.id ?? null;
  const activeIndex = activeId ? graphCurves.findIndex((curve) => curve.id === activeId) : 0;
  const activePreset = activeId ? presetOf(presets, activeId) : undefined;
  const min = activePreset?.min ?? 0;
  const maxRaw = activePreset?.max ?? 1;
  const max = maxRaw > min ? maxRaw : min + 1;
  const activeColor = activeId ? colorOf(presets, activeId, activeIndex, theme.baseColors) : t.accent;
  const step = grid.stepTick > 0 ? grid.stepTick : 1;
  const pointCount = curveGridLength(grid);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const sync = (): void => setWidth(Math.max(240, host.clientWidth));
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const xOfTick = useCallback((tick: number): number => LEFT + tick * px - view.scrollX, [px, view.scrollX]);
  const yOfValueIn = useCallback((value: number, lo: number, hi: number): number => {
    const range = hi > lo ? hi - lo : 1;
    const norm = Math.min(1, Math.max(0, (value - lo) / range));
    return PAD_Y + (1 - norm) * (height - PAD_Y * 2);
  }, [height]);
  const yOfActive = useCallback((value: number): number => yOfValueIn(value, min, max), [yOfValueIn, min, max]);

  const beatLines = useMemo(() => {
    const ppq = doc.ticksPerBeat > 0 ? doc.ticksPerBeat : 480;
    const fromTick = view.scrollX / px;
    const toTick = (view.scrollX + width - LEFT) / px;
    let stepTicks = ppq;
    while (stepTicks * px < 14) stepTicks *= 2;
    const lines: Array<{ tick: number; bar: boolean }> = [];
    for (let tick = Math.floor(fromTick / stepTicks) * stepTicks; tick <= toTick && lines.length < 600; tick += stepTicks) {
      if (tick < 0) continue;
      lines.push({ tick, bar: stepTicks === ppq && Math.round(tick / ppq) % 4 === 0 });
    }
    return lines;
  }, [doc.ticksPerBeat, px, view.scrollX, width]);

  const playheadX = xOfTick(secToTick(studio.playhead, doc.tempo, doc.ticksPerBeat));
  const strokePoints = stroke && stroke.length
    ? stroke.map((point) => `${xOfTick(point.tick).toFixed(2)},${yOfActive(point.value).toFixed(2)}`).join(' ')
    : null;

  const addCurve = (raw: string, value?: number): void => {
    const id = raw.trim();
    if (!id) return;
    if (graphCurves.some((curve) => curve.id === id)) {
      setSelected(id);
      setNewId('');
      return;
    }
    studio.addCurve(id, value === undefined ? undefined : { value });
    setSelected(id);
    setNewId('');
  };

  const clearActive = (): void => {
    if (!activeId) return;
    studio.setCurveValues(activeId, Array<number>(pointCount).fill(activePreset?.value ?? 0));
  };

  const pointAt = (e: ReactPointerEvent<SVGSVGElement>): CurvePoint | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    const tick = Math.max(0, Math.round((e.clientX - rect.left - LEFT + view.scrollX) / px));
    const localY = Math.min(height - PAD_Y, Math.max(PAD_Y, e.clientY - rect.top));
    const norm = 1 - (localY - PAD_Y) / (height - PAD_Y * 2);
    const value = Math.round((min + norm * (max - min)) * 10000) / 10000;
    return { tick, value };
  };

  const beginStroke = (e: ReactPointerEvent<SVGSVGElement>): void => {
    if (e.button !== 0 || !activeId) return;
    e.preventDefault();
    const point = pointAt(e);
    if (!point) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    strokeRef.current = [point];
    setStroke([point]);
  };

  const moveStroke = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const points = strokeRef.current;
    if (!points) return;
    const point = pointAt(e);
    if (!point) return;
    const last = points[points.length - 1];
    if (last && last.tick === point.tick && last.value === point.value) return;
    const next = [...points, point];
    strokeRef.current = next;
    setStroke(next);
  };

  const endStroke = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const points = strokeRef.current;
    if (!points) return;
    strokeRef.current = null;
    setStroke(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!activeId || !points.length) return;
    if (points.length === 1) studio.setCurveValueAtTick(activeId, points[0].tick, points[0].value);
    else studio.paintCurveLine(activeId, points);
  };

  const renderCurve = (curve: { id: string; values: number[] }, index: number) => {
    const isActive = curve.id === activeId;
    const color = colorOf(presets, curve.id, index, theme.baseColors);
    const preset = presetOf(presets, curve.id);
    const lo = preset?.min ?? 0;
    const hiRaw = preset?.max ?? 1;
    const hi = hiRaw > lo ? hiRaw : lo + 1;
    const values = curve.values;
    if (!values.length) return null;
    const fromIdx = Math.max(0, Math.floor(view.scrollX / px / step) - 1);
    const toIdx = Math.min(values.length - 1, Math.ceil((view.scrollX + width - LEFT) / px / step) + 1);
    if (fromIdx > toIdx) return null;
    const coords: Array<{ x: number; y: number }> = [];
    for (let i = fromIdx; i <= toIdx; i += 1) {
      coords.push({ x: xOfTick(i * step), y: yOfValueIn(values[i], lo, hi) });
    }
    const points = coords.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');
    const showDots = isActive && step * px >= 14 && coords.length <= 240;
    const first = coords[0];
    const last = coords[coords.length - 1];
    const fillPoints = first && last ? `${first.x.toFixed(2)},${height} ${points} ${last.x.toFixed(2)},${height}` : '';
    return (
      <g key={curve.id} opacity={isActive ? 1 : 0.3}>
        {isActive && coords.length > 1 ? (
          <polygon points={fillPoints} fill={`url(#${gradPrefix}-${index})`} stroke="none" />
        ) : null}
        {coords.length > 1 ? (
          <polyline points={points} fill="none" stroke={color} strokeWidth={isActive ? 1.6 : 1} strokeLinejoin="round" strokeLinecap="round" />
        ) : null}
        {coords.length === 1 || showDots ? (
          coords.map((p, i) => (
            <circle
              key={i}
              cx={p.x}
              cy={p.y}
              r={isActive ? 2.5 : 1.6}
              fill={isActive ? t.curveAnchor : color}
              stroke={isActive ? color : 'none'}
              strokeWidth={isActive ? 1 : 0}
            />
          ))
        ) : null}
      </g>
    );
  };

  const unresolvedPresets = (presets ?? []).filter(
    (preset) => !graphCurves.some((curve) => curve.id === preset.id),
  );
  const smallBtn: CSSProperties = {
    height: 22,
    minHeight: 22,
    padding: '0 6px',
    fontSize: 11,
    borderRadius: 3,
  };

  return (
    <div style={{ flexShrink: 0, background: t.canvas, fontFamily: EDITOR_FONTS.sans }}>
      <div
        style={{
          height: 32,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'nowrap',
          padding: '0 8px',
          background: t.panel,
          borderTop: `1px solid ${t.borderSubtle}`,
          borderBottom: `1px solid ${t.borderSubtle}`,
        }}
      >
        <span style={{ fontSize: 11, color: t.textSecondary, flexShrink: 0 }}>参数</span>

        <div className="os-curve-strip" style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', gap: 2, overflowX: 'auto', overflowY: 'hidden' }}>
          {graphCurves.map((curve, index) => {
            const active = curve.id === activeId;
            const color = colorOf(presets, curve.id, index, theme.baseColors);
            const preset = presetOf(presets, curve.id);
            return (
              <button
                key={curve.id}
                type="button"
                onClick={() => setSelected(curve.id)}
                title={`${curve.id} · ${preset?.min ?? 0}..${preset?.max ?? 1}`}
                style={{
                  height: 22,
                  flexShrink: 0,
                  padding: '0 7px',
                  fontSize: 11,
                  cursor: 'pointer',
                  borderRadius: 3,
                  border: 'none',
                  background: active ? t.toolButtonChecked : 'transparent',
                  boxShadow: active ? `inset 0 -2px 0 ${color || t.accent}` : 'none',
                  color: active ? t.textEmphasis : t.textSecondary,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  whiteSpace: 'nowrap',
                }}
              >
                <span style={{ width: 3, height: 11, borderRadius: 1, background: color, display: 'inline-block', flexShrink: 0 }} />
                {preset?.label ?? curve.id}
              </button>
            );
          })}
          {unresolvedPresets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="os-curve-add-preset"
              title={`添加曲线 ${preset.id}`}
              onClick={() => addCurve(preset.id, preset.value)}
              style={{
                height: 22,
                flexShrink: 0,
                padding: '0 5px',
                fontSize: 11,
                cursor: 'pointer',
                border: 'none',
                borderRadius: 3,
                background: 'transparent',
                color: t.textSecondary,
                whiteSpace: 'nowrap',
              }}
            >
              ＋ {preset.label ?? preset.id}
            </button>
          ))}
        </div>

        <div style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {activeId && (
            <>
              <button type="button" className="os-btn" onClick={clearActive} style={smallBtn} title="把当前曲线所有采样点重置为默认值">
                清零
              </button>
              <button
                type="button"
                className="os-icon-btn"
                onClick={() => {
                  studio.removeCurve(activeId);
                  setSelected(null);
                }}
                style={{ width: 22, height: 22, color: t.iconSecondary }}
                title="删除曲线"
                aria-label="删除曲线"
              >
                <IconDelete size={12} />
              </button>
            </>
          )}
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10, color: t.textSecondary, fontFamily: EDITOR_FONTS.mono, marginLeft: 2 }}>
            step
            <input
              key={grid.stepTick}
              className="os-input"
              type="number"
              min={1}
              defaultValue={grid.stepTick}
              aria-label="曲线步长（tick）"
              title={`曲线步长（tick）· 共 ${pointCount} 个采样点`}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
              onBlur={(e) => {
                const value = Number(e.target.value);
                if (Number.isFinite(value) && value > 0 && value !== grid.stepTick) studio.setCurveStep(value);
                else e.target.value = String(grid.stepTick);
              }}
              style={{ width: 48, height: 22, minHeight: 22, padding: '0 4px', fontSize: 11, fontFamily: EDITOR_FONTS.mono }}
            />
          </label>
          <input
            value={newId}
            className="os-input"
            onChange={(e) => setNewId(e.target.value)}
            placeholder="曲线 id"
            aria-label="新曲线 id"
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') addCurve(newId);
            }}
            style={{ width: 64, height: 22, minHeight: 22, padding: '0 5px', fontSize: 11, marginLeft: 2 }}
          />
          <button
            type="button"
            className="os-icon-btn"
            onClick={() => addCurve(newId)}
            style={{ width: 22, height: 22, color: t.iconSecondary }}
            title="添加一条任意 id 的曲线"
            aria-label="添加曲线"
          >
            <IconAdd size={12} />
          </button>
        </div>
      </div>

      <div ref={hostRef} style={{ position: 'relative', height, cursor: activeId ? 'crosshair' : 'default', touchAction: 'none', background: t.canvas }}>
        <svg
          ref={svgRef}
          width={width}
          height={height}
          style={{ display: 'block', userSelect: 'none' }}
          onPointerDown={beginStroke}
          onPointerMove={moveStroke}
          onPointerUp={endStroke}
          onPointerCancel={endStroke}
        >
          <defs>
            <clipPath id={clipId}>
              <rect x={LEFT} y={0} width={Math.max(0, width - LEFT)} height={height} />
            </clipPath>
            <clipPath id={axisClipId}>
              <rect x={0} y={0} width={LEFT} height={height} />
            </clipPath>
            {graphCurves.map((curve, index) => {
              const color = colorOf(presets, curve.id, index, theme.baseColors);
              return (
                <linearGradient key={curve.id} id={`${gradPrefix}-${index}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={color} stopOpacity={0.28} />
                  <stop offset="100%" stopColor={color} stopOpacity={0.04} />
                </linearGradient>
              );
            })}
          </defs>
          <rect x={0} y={0} width={width} height={height} fill={t.canvas} />
          <g clipPath={`url(#${clipId})`}>
            {beatLines.map(({ tick, bar }) => {
              const x = crisp(xOfTick(tick));
              return (
                <line
                  key={tick}
                  x1={x}
                  y1={0}
                  x2={x}
                  y2={height}
                  stroke={bar ? t.gridBar : t.gridBeat}
                  strokeWidth={1}
                />
              );
            })}
            <line
              x1={LEFT}
              y1={crisp(height / 2)}
              x2={width}
              y2={crisp(height / 2)}
              stroke={t.curveGuide}
              strokeWidth={1}
              strokeDasharray="3 4"
              opacity={0.55}
            />
            {activeId ? (
              <line
                x1={LEFT}
                y1={crisp(yOfActive(activePreset?.value ?? 0))}
                x2={width}
                y2={crisp(yOfActive(activePreset?.value ?? 0))}
                stroke={withAlpha(t.curveGuide, 0.25)}
                strokeWidth={1}
              />
            ) : null}
            {graphCurves.map((curve, index) => renderCurve(curve, index))}
            {strokePoints ? (
              <>
                <polyline points={strokePoints} fill="none" stroke={activeColor} strokeWidth={2.4} strokeLinejoin="round" strokeLinecap="round" />
                {stroke && stroke.length <= 80 ? stroke.map((point, i) => (
                  <circle key={i} cx={xOfTick(point.tick)} cy={yOfActive(point.value)} r={2.5} fill={t.textEmphasis} stroke={activeColor} strokeWidth={1} />
                )) : null}
              </>
            ) : null}
            {playheadX >= LEFT && playheadX <= width ? (
              <line x1={crisp(playheadX, 1.5)} y1={0} x2={crisp(playheadX, 1.5)} y2={height} stroke={t.playhead} strokeWidth={1.5} opacity={0.9} />
            ) : null}
          </g>

          {/* 左侧值轴：名称在顶栏当前曲线 Tab 已展示，这里只放上下限数值避免拥挤 */}
          <rect x={0} y={0} width={LEFT} height={height} fill={t.panel} />
          <g clipPath={`url(#${axisClipId})`}>
            <text x={7} y={13} fontSize={10} fill={t.textSecondary} fontFamily={EDITOR_FONTS.mono}>
              {max}
            </text>
            <text x={7} y={height - 6} fontSize={10} fill={t.textSecondary} fontFamily={EDITOR_FONTS.mono}>
              {min}
            </text>
            <line x1={crisp(LEFT - 5)} y1={12} x2={crisp(LEFT - 1)} y2={12} stroke={t.textSecondary} strokeWidth={1} />
            <line x1={crisp(LEFT - 5)} y1={crisp(height - 6)} x2={crisp(LEFT - 1)} y2={crisp(height - 6)} stroke={t.textSecondary} strokeWidth={1} />
          </g>
          <line x1={crisp(LEFT)} y1={0} x2={crisp(LEFT)} y2={height} stroke={t.borderSubtle} strokeWidth={1} />

          {graphCurves.length === 0 && (
            <text x={LEFT + Math.max(0, width - LEFT) / 2} y={height / 2} textAnchor="middle" fontSize={12} fill={t.textSecondary} fontFamily={EDITOR_FONTS.sans}>
              还没有参数曲线：添加曲线后在此按住拖动绘制
            </text>
          )}
        </svg>
      </div>
    </div>
  );
}
