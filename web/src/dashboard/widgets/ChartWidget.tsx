import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { DashboardWidget, PropDef, WidgetResult } from '../../types';
import { t } from '../../i18n';
import { formatNumber } from '../../format';
import { WIDGETS } from '../widgetRegistry';
import { arcPath, axisTicks, toPoints } from '../chartData';
import type { ChartPoint } from '../chartData';

// Used until the body has been measured, and whenever it measures empty.
const FALLBACK = { w: 400, h: 200 };

// Room for the axis labels around the plot area, in viewBox units.
const TOP = 8;
const RIGHT = 8;
const BOTTOM = 22;
const TICK_CHARS = 7; // rough width of one axis label character at 11px

/** Measure the chart box so the viewBox has the same aspect ratio as the
 *  real box: the drawing then scales without distortion. */
function useBoxSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(FALLBACK);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      const h = Math.round(entry.contentRect.height);
      if (w <= 0 || h <= 0) return;
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, size };
}

function shorten(s: string, max: number): string {
  const cs = Array.from(s);
  return cs.length > max ? cs.slice(0, max - 1).join('') + '…' : s;
}

function describe(p: ChartPoint): string {
  return `${p.label}: ${formatNumber(p.value)}`;
}

interface Frame {
  max: number;
  left: number;
  plotW: number;
  plotH: number;
  ticks: { y: number; label: string }[];
}

/** Axis geometry for a bar or line chart. Ticks come from axisTicks; they are
 *  whole numbers when every value is one. */
function frame(values: number[], w: number, h: number): Frame {
  const integer = values.every((v) => Number.isInteger(v));
  const axis = axisTicks(Math.max(0, ...values), integer);
  const max = axis.max;
  const plotH = Math.max(10, h - TOP - BOTTOM);
  const ticks = axis.ticks.map((v) => ({
    y: TOP + plotH - (v / max) * plotH,
    label: formatNumber(v, { notation: 'compact', maximumFractionDigits: 1 }),
  }));
  const widest = Math.max(...ticks.map((tk) => tk.label.length));
  const left = Math.max(28, widest * TICK_CHARS + 10);
  return { max, left, plotW: Math.max(10, w - left - RIGHT), plotH, ticks };
}

function Axes({ f, w }: { f: Frame; w: number }) {
  return (
    <g>
      {f.ticks.map((tk, k) => (
        <line
          key={`g${k}`}
          className={k === 0 ? 'dash-chart-axis' : 'dash-chart-grid'}
          x1={f.left}
          x2={w - RIGHT}
          y1={tk.y}
          y2={tk.y}
        />
      ))}
      {f.ticks.map((tk, k) => (
        <text key={`t${k}`} className="dash-chart-tick" x={f.left - 6} y={tk.y + 4} textAnchor="end">
          {tk.label}
        </text>
      ))}
    </g>
  );
}

function BarChart({ points, w, h, label }: { points: ChartPoint[]; w: number; h: number; label: string }) {
  const f = frame(points.map((p) => p.value), w, h);
  const slot = f.plotW / points.length;
  const barW = Math.min(64, slot * 0.6);
  const maxChars = Math.max(3, Math.floor(slot / TICK_CHARS));
  return (
    <svg className="dash-chart" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={label}>
      <Axes f={f} w={w} />
      {points.map((p, i) => {
        const bh = (Math.max(0, p.value) / f.max) * f.plotH;
        const x = f.left + slot * i;
        return (
          <g key={i}>
            <rect x={x + (slot - barW) / 2} y={TOP + f.plotH - bh} width={barW} height={bh} rx={2} style={{ fill: p.color }}>
              <title>{describe(p)}</title>
            </rect>
            <text className="dash-chart-label" x={x + slot / 2} y={h - 6} textAnchor="middle">
              <title>{describe(p)}</title>
              {shorten(p.label, maxChars)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function LineChart({ points, w, h, label }: { points: ChartPoint[]; w: number; h: number; label: string }) {
  const f = frame(points.map((p) => p.value), w, h);
  const slot = f.plotW / points.length;
  const maxChars = Math.max(3, Math.floor(slot / TICK_CHARS));
  const xy = points.map((p, i) => ({
    x: f.left + slot * i + slot / 2,
    y: TOP + f.plotH - (Math.max(0, p.value) / f.max) * f.plotH,
  }));
  return (
    <svg className="dash-chart" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={label}>
      <Axes f={f} w={w} />
      {points.length > 1 && (
        <polyline className="dash-chart-line" points={xy.map((c) => `${c.x},${c.y}`).join(' ')} />
      )}
      {points.map((p, i) => (
        <g key={i}>
          <circle className="dash-chart-dot" cx={xy[i].x} cy={xy[i].y} r={3.5} style={{ fill: p.color }}>
            <title>{describe(p)}</title>
          </circle>
          <text className="dash-chart-label" x={f.left + slot * i + slot / 2} y={h - 6} textAnchor="middle">
            <title>{describe(p)}</title>
            {shorten(p.label, maxChars)}
          </text>
        </g>
      ))}
    </svg>
  );
}

function PieChart({ points, w, h, label }: { points: ChartPoint[]; w: number; h: number; label: string }) {
  // The donut takes the left part of the box; the legend sits beside it.
  const sw = Math.max(40, Math.round(w * 0.6));
  const cx = sw / 2;
  const cy = h / 2;
  const r = Math.max(10, Math.min(sw, h) / 2 - 4);
  const total = points.reduce((s, p) => s + Math.max(0, p.value), 0);
  let start = 0;
  const slices = points
    .filter((p) => p.value > 0)
    .map((p) => {
      const end = start + p.value / total;
      const d = arcPath(cx, cy, r, start, end);
      start = end;
      return { p, d };
    });
  return (
    <div className="dash-chart-pie">
      <svg className="dash-chart" viewBox={`0 0 ${sw} ${h}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={label}>
        {slices.map(({ p, d }, i) => (
          <path key={i} className="dash-chart-slice" d={d} style={{ fill: p.color }}>
            <title>{describe(p)}</title>
          </path>
        ))}
        <circle className="dash-chart-hole" cx={cx} cy={cy} r={r * 0.58} />
      </svg>
      <ul className="dash-legend">
        {points.map((p, i) => (
          <li key={i}>
            <span className="dash-legend-swatch" style={{ background: p.color }} />
            <span className="dash-legend-label" title={p.label}>{p.label}</span>
            <span className="dash-legend-value">{formatNumber(p.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function ChartWidget({
  result,
  widget,
  prop,
  people,
}: {
  result?: WidgetResult;
  widget: DashboardWidget;
  prop?: PropDef;
  people?: Map<string, string>;
}) {
  const { ref, size } = useBoxSize();
  const points = result ? toPoints(result.groups ?? [], prop, people) : [];
  const total = points.reduce((s, p) => s + Math.max(0, p.value), 0);
  const label = widget.title || WIDGETS[widget.type].label();

  let body: ReactNode;
  if (!result) {
    body = <div className="dash-skeleton" />;
  } else if (points.length === 0 || (widget.type === 'pie' && total <= 0)) {
    body = <div className="dash-empty">{t('No data')}</div>;
  } else if (widget.type === 'pie') {
    body = <PieChart points={points} w={size.w} h={size.h} label={label} />;
  } else if (widget.type === 'line') {
    body = <LineChart points={points} w={size.w} h={size.h} label={label} />;
  } else {
    body = <BarChart points={points} w={size.w} h={size.h} label={label} />;
  }

  return (
    <div className="dash-chart-root">
      <div className="dash-chart-box" ref={ref}>
        {body}
      </div>
      {result?.truncated && points.length > 0 && (
        <div className="dash-chart-note">{t('Showing the first {n}', { n: formatNumber(points.length) })}</div>
      )}
    </div>
  );
}
