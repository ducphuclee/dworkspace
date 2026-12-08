// Pure helpers for the chart widgets. No DOM access at load time, so the
// module can be bundled and run under Node.
import type { GroupBucket, PropDef } from '../types';
import { t } from '../i18n';
import { formatDay, formatMonth } from '../format';

export interface ChartPoint {
  key: string;
  label: string;
  value: number;
  color: string;
}

// Eight theme colours (--chart-1 … --chart-8, defined per theme in
// dashboard.css) that stay readable on both the light and the dark card. The
// first is the accent, so a single-series chart looks like the rest of the app.
// These are CSS variables, so consumers must use them as colour strings only
// (fill, background), never parse them as hex.
export const PALETTE: string[] = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
  'var(--chart-7)',
  'var(--chart-8)',
];

/** A date bucket key as a label: 'YYYY-MM' as a month, 'YYYY-MM-DD' as a day,
 *  'YYYY' and anything else as the raw key. */
function dateLabel(key: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) return formatDay(key) || key;
  const m = /^(\d{4})-(\d{2})$/.exec(key);
  if (m) return formatMonth(Number(m[1]), Number(m[2]) - 1, 'short') || key;
  return key;
}

/** Buckets → points. Labels: option name for select/multiselect, person name
 *  when the map knows it, t('No value') for an empty key, Yes/No for checkbox,
 *  a formatted month or day for date, the raw key otherwise. Colour: the
 *  option's own colour when it has one, else the palette by position; the empty
 *  bucket is grey (var(--muted)) and does not use up a palette position. */
export function toPoints(
  groups: GroupBucket[],
  prop: PropDef | undefined,
  people?: Map<string, string>,
): ChartPoint[] {
  const options = new Map((prop?.options ?? []).map((o) => [o.id, o]));
  let next = 0;
  return groups.map((g) => {
    let label: string;
    let color: string;
    if (g.key === '') {
      label = t('No value');
      color = 'var(--muted)';
    } else {
      color = PALETTE[next % PALETTE.length];
      next++;
      if (prop?.type === 'checkbox') {
        label = g.key === 'true' ? t('Yes') : t('No');
      } else if (prop?.type === 'select' || prop?.type === 'multiselect') {
        const opt = options.get(g.key);
        label = opt?.name ?? g.key;
        if (opt?.color) color = opt.color;
      } else if (prop?.type === 'person') {
        label = people?.get(g.key) ?? g.key;
      } else if (prop?.type === 'date') {
        label = dateLabel(g.key);
      } else {
        label = g.key;
      }
    }
    return { key: g.key, label, value: g.value ?? 0, color };
  });
}

/** Horizontal bars: the row height is the available height split evenly over
 *  the rows, kept between HBAR_ROW_MIN and HBAR_ROW_MAX. */
export const HBAR_ROW_MIN = 18;
export const HBAR_ROW_MAX = 30;

export function barRowHeight(availableH: number, rows: number): number {
  return Math.min(HBAR_ROW_MAX, Math.max(HBAR_ROW_MIN, availableH / Math.max(1, rows)));
}

/** Which x-axis labels to draw so they do not overlap. Each label needs
 *  longest chars * 6.5 + 8 px, so with n labels in plotW px the labels are k
 *  slots apart, k = ceil(n * estimate / plotW). When k > 1 the first label is
 *  always drawn; the last is drawn if it is at least k slots from the first,
 *  and it displaces any other label within k slots of it. */
export function thinLabels(labels: string[], plotW: number): boolean[] {
  const n = labels.length;
  const longest = Math.max(0, ...labels.map((l) => Array.from(l).length));
  const est = longest * 6.5 + 8;
  const k = plotW > 0 ? Math.max(1, Math.ceil((n * est) / plotW)) : Math.max(1, n);
  if (k <= 1) return labels.map(() => true);
  const last = n - 1;
  const showLast = last >= k;
  return labels.map((_, i) => {
    if (i === 0) return true;
    if (i === last) return showLast;
    if (showLast && last - i < k) return false;
    return i % k === 0;
  });
}

/** "Nice" axis maximum: the smallest 1, 2, 2.5, 5 or 10 times a power of ten
 *  that is at least max. Zero or negative gives 1. */
export function niceMax(max: number): number {
  if (!(max > 0) || !Number.isFinite(max)) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(max) + 1e-12));
  const f = max / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * exp;
}

/** Axis for a chart whose largest value is maxValue. Ticks start at 0 and are
 *  evenly spaced by the smallest 1, 2, 2.5 or 5 times a power of ten that
 *  reaches maxValue in at most five steps; the last tick is the axis top.
 *  With integer=true the step is a whole number, so every tick is a whole
 *  number. Zero or negative gives [0, 1]. */
export function axisTicks(maxValue: number, integer: boolean): { max: number; ticks: number[] } {
  if (!(maxValue > 0) || !Number.isFinite(maxValue)) return { max: 1, ticks: [0, 1] };
  // Strips binary float noise such as 0.30000000000000004.
  const clean = (x: number) => Number(x.toPrecision(12));
  const first = Math.floor(Math.log10(maxValue)) - 1;
  for (let e = first; e < first + 400; e++) {
    for (const m of [1, 2, 2.5, 5]) {
      const step = clean(m * Math.pow(10, e));
      if (integer && (step < 1 || !Number.isInteger(step))) continue;
      const n = Math.ceil(maxValue / step - 1e-9);
      if (n >= 1 && n <= 5) {
        const ticks = Array.from({ length: n + 1 }, (_, k) => clean(k * step));
        return { max: ticks[n], ticks };
      }
    }
  }
  return { max: 1, ticks: [0, 1] };
}

/** Whether a bar chart should lay its bars out horizontally: more than six
 *  bars, or the longest label (in characters, at about 7px each) would not fit
 *  its vertical slot. width is the plot width the vertical bars would share. */
export function preferHorizontal(labels: string[], width: number): boolean {
  if (labels.length === 0) return false;
  if (labels.length > 6) return true;
  const longest = Math.max(...labels.map((l) => Array.from(l).length));
  return longest * 7 > width / labels.length;
}

/** SVG path for a pie slice from fraction `start` to `end` (0 = 12 o'clock,
 *  clockwise, 1 = a full turn). A full circle is drawn as two half arcs,
 *  because an arc whose start and end coincide draws nothing. */
export function arcPath(cx: number, cy: number, r: number, start: number, end: number): string {
  const f = (n: number) => n.toFixed(3);
  if (end - start >= 1) {
    return `M${f(cx)} ${f(cy - r)}A${f(r)} ${f(r)} 0 1 1 ${f(cx)} ${f(cy + r)}A${f(r)} ${f(r)} 0 1 1 ${f(cx)} ${f(cy - r)}Z`;
  }
  if (end <= start) return '';
  const point = (frac: number) => {
    const a = -Math.PI / 2 + frac * 2 * Math.PI;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  const [x1, y1] = point(start);
  const [x2, y2] = point(end);
  const large = end - start > 0.5 ? 1 : 0;
  return `M${f(cx)} ${f(cy)}L${f(x1)} ${f(y1)}A${f(r)} ${f(r)} 0 ${large} 1 ${f(x2)} ${f(y2)}Z`;
}
