import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { DashboardWidget, PropDef, WidgetResult } from '../../types';
import { t } from '../../i18n';
import { formatNumber } from '../../format';
import { WIDGETS } from '../widgetRegistry';
import {
  HBAR_ROW_MIN,
  PALETTE,
  arcPath,
  axisTicks,
  barRowHeight,
  preferHorizontal,
  thinLabels,
  toPoints,
} from '../chartData';
import type { ChartPoint } from '../chartData';

// Used only where ResizeObserver does not exist, and the box cannot be measured.
const FALLBACK = { w: 400, h: 200 };

interface BoxSize {
  w: number;
  h: number;
}

// Room for the axis labels around the plot area, in viewBox units.
const TOP = 8;
const RIGHT = 8;
const BOTTOM = 22;
const TICK_CHARS = 7; // rough width of one axis label character at 11px
// Horizontal bars: the share of the width the label column may take. Row height
// adapts to the box (see barRowHeight); the bar is a fixed share of its row.
const LABEL_SHARE = 0.4;
const BAR_SHARE = 0.62;
// Width of the pie box below which the legend moves under the donut.
const PIE_STACK_W = 380;

/** Measure the chart box so the viewBox has the same aspect ratio as the
 *  real box: the drawing then scales without distortion.
 *
 *  The size is null until the box is measured. The first measure runs in a
 *  layout effect, which React completes before the browser paints, so the chart
 *  is drawn once at the real size. Later changes come from a ResizeObserver;
 *  its callback also runs before paint, and flushSync applies the new size in
 *  that same frame rather than on a later render. */
function useBoxSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<BoxSize | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // A zero-size box (hidden, or not yet laid out) is not a size; keep waiting.
    const apply = (w: number, h: number): boolean => {
      if (w <= 0 || h <= 0) return false;
      setSize((prev) => (prev && prev.w === w && prev.h === h ? prev : { w, h }));
      return true;
    };
    const rect = el.getBoundingClientRect();
    const measured = apply(Math.round(rect.width), Math.round(rect.height));
    if (typeof ResizeObserver === 'undefined') {
      if (!measured) setSize(FALLBACK);
      return;
    }
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      flushSync(() => {
        apply(Math.round(width), Math.round(height));
      });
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

/** Bar layout: horizontal when preferHorizontal says so. A horizontal chart
 *  keeps the first rows that fit at the minimum row height; the rest are cut. */
function barLayout(points: ChartPoint[], w: number, h: number): { horizontal: boolean; shown: ChartPoint[] } {
  const f = frame(points.map((p) => p.value), w, h);
  if (!preferHorizontal(points.map((p) => p.label), f.plotW)) return { horizontal: false, shown: points };
  const fit = Math.max(1, Math.floor((h - TOP - BOTTOM) / HBAR_ROW_MIN));
  return { horizontal: true, shown: points.slice(0, fit) };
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
  const showLabel = thinLabels(points.map((p) => p.label), f.plotW);
  // A thinned label owns the slots of the ones it skips, so it may be longer.
  const shownCount = Math.max(1, showLabel.filter(Boolean).length);
  const maxChars = Math.max(3, Math.floor((slot * points.length) / shownCount / TICK_CHARS));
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
            {showLabel[i] && (
              <text className="dash-chart-label" x={x + slot / 2} y={h - 6} textAnchor="middle">
                <title>{describe(p)}</title>
                {shorten(p.label, maxChars)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** Horizontal bars: labels in a left column, bars growing to the right with the
 *  value at each bar's end, and a thin axis at zero. Rows start at the top and
 *  are barRowHeight tall; each bar is BAR_SHARE of its row. */
function HorizontalBars({ points, w, h, label }: { points: ChartPoint[]; w: number; h: number; label: string }) {
  const max = Math.max(0, ...points.map((p) => p.value)) || 1;
  const longest = Math.max(...points.map((p) => Array.from(p.label).length));
  const labelW = Math.min(Math.floor(w * LABEL_SHARE), longest * TICK_CHARS + 8);
  const labelChars = Math.max(3, Math.floor((labelW - 8) / TICK_CHARS));
  const values = points.map((p) => formatNumber(p.value));
  // Room at the end of the longest bar for its value text.
  const valueW = Math.max(...values.map((s) => Array.from(s).length)) * TICK_CHARS + 6;
  const x0 = labelW + 4; // the zero line
  const barMax = Math.max(10, w - x0 - valueW - RIGHT);
  const rowH = barRowHeight(h - TOP - BOTTOM, points.length);
  const barH = rowH * BAR_SHARE;
  return (
    <svg className="dash-chart" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={label}>
      <line className="dash-chart-axis" x1={x0} x2={x0} y1={TOP} y2={TOP + points.length * rowH} />
      {points.map((p, i) => {
        const cy = TOP + i * rowH + rowH / 2;
        const bw = (Math.max(0, p.value) / max) * barMax;
        return (
          <g key={i}>
            <text className="dash-chart-label" x={labelW - 6} y={cy + 4} textAnchor="end">
              <title>{describe(p)}</title>
              {shorten(p.label, labelChars)}
            </text>
            <rect x={x0 + 1} y={cy - barH / 2} width={bw} height={barH} rx={2} style={{ fill: p.color }}>
              <title>{describe(p)}</title>
            </rect>
            <text className="dash-chart-value" x={x0 + 1 + bw + 4} y={cy + 4}>
              {values[i]}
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
  const showLabel = thinLabels(points.map((p) => p.label), f.plotW);
  // A thinned label owns the slots of the ones it skips, so it may be longer.
  const shownCount = Math.max(1, showLabel.filter(Boolean).length);
  const maxChars = Math.max(3, Math.floor((slot * points.length) / shownCount / TICK_CHARS));
  // One colour for the line, its area and its dots.
  const colour = PALETTE[0];
  const xy = points.map((p, i) => ({
    x: f.left + slot * i + slot / 2,
    y: TOP + f.plotH - (Math.max(0, p.value) / f.max) * f.plotH,
  }));
  const line = xy.map((c) => `${c.x},${c.y}`).join(' ');
  const base = TOP + f.plotH;
  return (
    <svg className="dash-chart" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={label}>
      <Axes f={f} w={w} />
      {points.length > 1 && (
        <>
          <polygon
            className="dash-chart-area"
            points={`${xy[0].x},${base} ${line} ${xy[xy.length - 1].x},${base}`}
            style={{ fill: colour, fillOpacity: 0.08, stroke: 'none' }}
          />
          <polyline className="dash-chart-line" points={line} style={{ stroke: colour, fill: 'none' }} />
        </>
      )}
      {points.map((p, i) => (
        <g key={i}>
          <circle className="dash-chart-dot" cx={xy[i].x} cy={xy[i].y} r={3} style={{ fill: colour }}>
            <title>{describe(p)}</title>
          </circle>
          {showLabel[i] && (
            <text className="dash-chart-label" x={f.left + slot * i + slot / 2} y={h - 6} textAnchor="middle">
              <title>{describe(p)}</title>
              {shorten(p.label, maxChars)}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}

function PieChart({ points, w, h, label }: { points: ChartPoint[]; w: number; h: number; label: string }) {
  // The donut takes the left part of the box and the legend sits beside it.
  // In a narrow box the legend goes under the donut instead (the class lets
  // the stylesheet stack them) and the donut takes the top 60% of the height.
  const stack = w < PIE_STACK_W;
  const sw = stack ? Math.max(40, Math.round(w)) : Math.max(40, Math.round(w * 0.6));
  const sh = stack ? Math.max(40, Math.round(h * 0.6)) : h;
  const cx = sw / 2;
  const cy = sh / 2;
  const r = Math.max(10, Math.min(sw, sh) / 2 - 4);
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
    <div className={'dash-chart-pie' + (stack ? ' dash-chart-pie--stack' : '')}>
      <svg className="dash-chart" viewBox={`0 0 ${sw} ${sh}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={label}>
        {slices.map(({ p, d }, i) => (
          <path key={i} className="dash-chart-slice" d={d} style={{ fill: p.color }}>
            <title>{describe(p)}</title>
          </path>
        ))}
        <circle className="dash-chart-hole" cx={cx} cy={cy} r={r * 0.58} />
      </svg>
      <ul className="dash-legend">
        {points.map((p, i) => {
          const share = total > 0 ? Math.max(0, p.value) / total : 0;
          const pct = formatNumber(share, { style: 'percent', maximumFractionDigits: 0 });
          return (
            <li key={i}>
              <span className="dash-legend-swatch" style={{ background: p.color }} />
              <span className="dash-legend-label" title={p.label}>{p.label}</span>
              <span className="dash-legend-value">{`${formatNumber(p.value)} · ${pct}`}</span>
            </li>
          );
        })}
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
  const bars = widget.type === 'bar' && size && points.length > 0 ? barLayout(points, size.w, size.h) : null;
  const shown = bars ? bars.shown : points;

  let body: ReactNode;
  if (!size) {
    // Not measured yet: the empty box is painted, and the layout effect fills it.
    body = null;
  } else if (!result) {
    body = <div className="dash-skeleton" />;
  } else if (points.length === 0 || (widget.type === 'pie' && total <= 0)) {
    body = <div className="dash-empty">{t('No data')}</div>;
  } else if (widget.type === 'pie') {
    body = <PieChart points={points} w={size.w} h={size.h} label={label} />;
  } else if (widget.type === 'line') {
    body = <LineChart points={points} w={size.w} h={size.h} label={label} />;
  } else if (bars?.horizontal) {
    body = <HorizontalBars points={shown} w={size.w} h={size.h} label={label} />;
  } else {
    body = <BarChart points={points} w={size.w} h={size.h} label={label} />;
  }

  const cut = shown.length < points.length;
  return (
    <div className="dash-chart-root">
      <div className="dash-chart-box" ref={ref}>
        {body}
      </div>
      {(result?.truncated || cut) && shown.length > 0 && (
        <div className="dash-chart-note">{t('Showing the first {n}', { n: formatNumber(shown.length) })}</div>
      )}
    </div>
  );
}
