'use client';

/**
 * 人声轨参数曲线编辑 lane（最小 UI）。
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

/** 与 PianoRoll 的键位栏宽度一致，保证横向对齐。 */
const LEFT = 70;
const PAD_Y = 10;
const FALLBACK_COLORS = ['#22d3ee', '#a78bfa', '#f472b6', '#fbbf24', '#34d399', '#f97316', '#60a5fa'];

const chipStyle: CSSProperties = {
  padding: '2px 7px',
  fontSize: 11,
  cursor: 'pointer',
  borderRadius: 6,
  border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
  background: 'transparent',
  color: 'var(--os-text-secondary, #94a3b8)',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
};

const smallInput: CSSProperties = {
  width: 88,
  padding: '2px 6px',
  fontSize: 11,
  background: 'var(--os-bg-input, #0a0e17)',
  color: 'var(--os-text-primary, #f1f5f9)',
  border: '1px solid var(--os-border-strong, rgba(148, 163, 184, 0.28))',
  borderRadius: 6,
  outline: 'none',
};

export interface CurveLaneProps {
  studio: Studio;
  /** 宿主预置曲线（id、显示值域、默认值、颜色）；缺省按 0..1 与自动配色。 */
  presets?: readonly CurvePreset[];
  /** 曲线绘图区高度（px），缺省 132。 */
  height?: number;
}

function presetOf(presets: readonly CurvePreset[] | undefined, id: string): CurvePreset | undefined {
  return presets?.find((item) => item.id === id);
}

function colorOf(presets: readonly CurvePreset[] | undefined, id: string, index: number): string {
  return presetOf(presets, id)?.color ?? FALLBACK_COLORS[Math.max(0, index) % FALLBACK_COLORS.length];
}

export default function CurveLane({ studio, presets, height = 132 }: CurveLaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const rawId = useId();
  const clipId = `os-curve-clip-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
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
  const activeColor = activeId ? colorOf(presets, activeId, activeIndex) : FALLBACK_COLORS[0];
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
    const color = colorOf(presets, curve.id, index);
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
    const showDots = isActive && step * px >= 4 && coords.length <= 240;
    return (
      <g key={curve.id} opacity={isActive ? 1 : 0.42}>
        {coords.length > 1 ? (
          <polyline points={points} fill="none" stroke={color} strokeWidth={isActive ? 2 : 1.2} strokeLinejoin="round" strokeLinecap="round" />
        ) : null}
        {coords.length === 1 || showDots ? (
          coords.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={isActive ? 2.4 : 1.8} fill={color} />)
        ) : null}
      </g>
    );
  };

  const unresolvedPresets = (presets ?? []).filter((preset) => !graphCurves.some((curve) => curve.id === preset.id));

  return (
    <div style={{ flexShrink: 0, borderTop: '1px solid var(--os-border-subtle, rgba(148, 163, 184, 0.16))', background: 'var(--os-canvas, #12161c)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '5px 10px' }}>
        <span style={{ fontSize: 11, color: 'var(--os-text-muted, #64748b)', letterSpacing: 1 }}>参数曲线</span>
        {graphCurves.map((curve, index) => {
          const active = curve.id === activeId;
          const color = colorOf(presets, curve.id, index);
          const preset = presetOf(presets, curve.id);
          return (
            <button
              key={curve.id}
              type="button"
              onClick={() => setSelected(curve.id)}
              title={`${curve.id} · ${preset?.min ?? 0}..${preset?.max ?? 1}`}
              style={{
                ...chipStyle,
                borderColor: active ? color : 'var(--os-border-strong, rgba(148, 163, 184, 0.28))',
                background: active ? `${color}22` : 'transparent',
                color: active ? color : 'var(--os-text-secondary, #94a3b8)',
              }}
            >
              <span style={{ width: 8, height: 8, borderRadius: 4, background: color, display: 'inline-block' }} />
              {preset?.label ?? curve.id}
            </button>
          );
        })}
        {unresolvedPresets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            title={`添加曲线 ${preset.id}`}
            onClick={() => addCurve(preset.id, preset.value)}
            style={{ ...chipStyle, borderStyle: 'dashed' }}
          >
            ＋ {preset.label ?? preset.id}
          </button>
        ))}
        <input
          value={newId}
          onChange={(e) => setNewId(e.target.value)}
          placeholder="曲线 id"
          aria-label="新曲线 id"
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') addCurve(newId);
          }}
          style={smallInput}
        />
        <button type="button" onClick={() => addCurve(newId)} style={chipStyle} title="添加一条任意 id 的曲线">
          ＋ 添加
        </button>
        {activeId && (
          <>
            <button type="button" onClick={clearActive} style={chipStyle} title="把当前曲线所有采样点置 0">
              清零
            </button>
            <button
              type="button"
              onClick={() => {
                studio.removeCurve(activeId);
                setSelected(null);
              }}
              style={chipStyle}
            >
              删除曲线
            </button>
          </>
        )}
        <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--os-text-muted, #64748b)', fontFamily: "'JetBrains Mono', ui-monospace, monospace", display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          step
          <input
            key={grid.stepTick}
            type="number"
            min={1}
            defaultValue={grid.stepTick}
            aria-label="曲线步长（tick）"
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            }}
            onBlur={(e) => {
              const value = Number(e.target.value);
              if (Number.isFinite(value) && value > 0 && value !== grid.stepTick) studio.setCurveStep(value);
              else e.target.value = String(grid.stepTick);
            }}
            style={{ ...smallInput, width: 54, padding: '1px 4px' }}
          />
          tick · {pointCount} 点
        </span>
      </div>
      <div ref={hostRef} style={{ position: 'relative', height, cursor: activeId ? 'crosshair' : 'default', touchAction: 'none' }}>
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
          </defs>
          <rect x={0} y={0} width={width} height={height} fill="var(--os-canvas, #12161c)" />
          <rect x={0} y={0} width={LEFT} height={height} fill="rgba(148, 163, 184, 0.05)" />
          <line x1={LEFT} y1={0} x2={LEFT} y2={height} stroke="rgba(148, 163, 184, 0.24)" />
          {beatLines.map(({ tick, bar }) => {
            const x = xOfTick(tick);
            return (
              <line
                key={tick}
                x1={x}
                y1={0}
                x2={x}
                y2={height}
                stroke={bar ? 'rgba(148, 163, 184, 0.22)' : 'rgba(148, 163, 184, 0.09)'}
              />
            );
          })}
          <line x1={LEFT} y1={height / 2} x2={width} y2={height / 2} stroke="rgba(148, 163, 184, 0.08)" strokeDasharray="3 4" />
          <text x={8} y={15} fontSize={10} fill="#8b98aa" fontFamily="system-ui, sans-serif">
            {activePreset?.label ?? activeId ?? '无曲线'}
          </text>
          <text x={8} y={height - 5} fontSize={9} fill="#5d6776" fontFamily="ui-monospace, monospace">
            {min}..{max}
          </text>
          <g clipPath={`url(#${clipId})`}>
            {graphCurves.map((curve, index) => renderCurve(curve, index))}
            {strokePoints ? (
              <>
                <polyline points={strokePoints} fill="none" stroke={activeColor} strokeWidth={2.6} strokeLinejoin="round" strokeLinecap="round" />
                {stroke && stroke.length <= 80 ? stroke.map((point, i) => (
                  <circle key={i} cx={xOfTick(point.tick)} cy={yOfActive(point.value)} r={2.2} fill="#ffffff" stroke={activeColor} strokeWidth={1} />
                )) : null}
              </>
            ) : null}
            {playheadX >= LEFT && playheadX <= width ? (
              <line x1={playheadX} y1={0} x2={playheadX} y2={height} stroke="#22d3ee" strokeWidth={1.5} opacity={0.9} />
            ) : null}
          </g>
          {graphCurves.length === 0 && (
            <text x={LEFT + Math.max(0, width - LEFT) / 2} y={height / 2} textAnchor="middle" fontSize={12} fill="#64748b" fontFamily="system-ui, sans-serif">
              还没有参数曲线：添加曲线后在此按住拖动绘制
            </text>
          )}
        </svg>
      </div>
    </div>
  );
}
