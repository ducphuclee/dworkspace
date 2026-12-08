// Pure helpers for the chart widgets. No DOM access at load time, so the
// module can be bundled and run under Node.
import type { GroupBucket, PropDef } from '../types';
import { t } from '../i18n';

export interface ChartPoint {
  key: string;
  label: string;
  value: number;
  color: string;
}

// Eight colours that stay readable on both the light and the dark card. The
// first is the accent green, so a single-series chart looks like the rest of
// the app.
export const PALETTE: string[] = [
  '#2f7d4f',
  '#3b78c4',
  '#c8861a',
  '#8b5cd6',
  '#c4554d',
  '#2a9d99',
  '#c0508a',
  '#7a8291',
];

/** Buckets → points. Labels: option name for select/multiselect, person name
 *  when the map knows it, t('No value') for an empty key, Yes/No for checkbox,
 *  the raw key otherwise. Colour: the option's own colour when it has one,
 *  else the palette by position. */
export function toPoints(
  groups: GroupBucket[],
  prop: PropDef | undefined,
  people?: Map<string, string>,
): ChartPoint[] {
  const options = new Map((prop?.options ?? []).map((o) => [o.id, o]));
  return groups.map((g, i) => {
    let label: string;
    let color = PALETTE[i % PALETTE.length];
    if (g.key === '') {
      label = t('No value');
    } else if (prop?.type === 'checkbox') {
      label = g.key === 'true' ? t('Yes') : t('No');
    } else if (prop?.type === 'select' || prop?.type === 'multiselect') {
      const opt = options.get(g.key);
      label = opt?.name ?? g.key;
      if (opt?.color) color = opt.color;
    } else if (prop?.type === 'person') {
      label = people?.get(g.key) ?? g.key;
    } else {
      label = g.key;
    }
    return { key: g.key, label, value: g.value ?? 0, color };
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
