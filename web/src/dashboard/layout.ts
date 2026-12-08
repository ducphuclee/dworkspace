// Pure grid maths for the dashboard canvas: no React, no DOM. The canvas
// renders what these return; the tests pin the numbers.

export const ROW_UNIT = 72; // px per h
export const ROW_GAP = 12; // px between rows and columns

export interface PackedItem {
  id: string;
  index: number;
  span: number;
}

/** One column of a row: a single widget, or several same-width widgets stacked
 *  top to bottom. `span` is the column count the cell takes. */
export interface PackedCell {
  span: number;
  items: PackedItem[];
}

export interface PackedRow {
  cells: PackedCell[];
  /** Flat list in order; each item's span is its cell's span. */
  items: PackedItem[];
  h: number;
}

const COLS = 12;

function clampSize(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(COLS, Math.max(1, Math.round(n)));
}

/** Scales widths so they sum to exactly 12, every span ≥ 1. Largest remainder
 *  on integers (no floats), ties to the earlier item. */
function scaleSpans(widths: number[]): number[] {
  const total = widths.reduce((a, b) => a + b, 0);
  const base = widths.map((w) => Math.floor((w * COLS) / total));
  const rem = widths.map((w) => (w * COLS) % total);
  let left = COLS - base.reduce((a, b) => a + b, 0);
  const order = widths.map((_, i) => i).sort((a, b) => rem[b] - rem[a] || a - b);
  for (const i of order) {
    if (left <= 0) break;
    base[i] += 1;
    left -= 1;
  }
  return base;
}

/** Greedy rows: a widget joins the row while the widths (clamped 1..12) sum to
 *  ≤ 12, else it starts a new row. Row h = tallest h (clamped 1..12).
 *
 *  Within a row, adjacent widgets with the same clamped width share one cell
 *  (stacked top to bottom) while their summed h stays ≤ row h, so a cell never
 *  makes the row taller. `solo` widgets (the add tile) are never merged.
 *  Cell spans are the cell widths scaled so every row sums to exactly 12
 *  (largest remainder, every span ≥ 1, ties to the earlier cell). */
export function packRows(widgets: { id: string; w: number; h: number; solo?: boolean }[]): PackedRow[] {
  type Entry = { id: string; index: number; w: number; h: number; solo: boolean };
  const rows: Entry[][] = [];
  let width = 0;
  widgets.forEach((wd, index) => {
    const w = clampSize(wd.w);
    const entry: Entry = { id: wd.id, index, w, h: clampSize(wd.h), solo: wd.solo === true };
    const cur = rows[rows.length - 1];
    if (cur && width + w <= COLS) {
      cur.push(entry);
      width += w;
    } else {
      rows.push([entry]);
      width = w;
    }
  });
  return rows.map((members) => {
    const rowH = Math.max(...members.map((m) => m.h));
    const groups: Entry[][] = [];
    let stacked = 0;
    for (const m of members) {
      const cur = groups[groups.length - 1];
      if (cur && !m.solo && !cur[0].solo && cur[0].w === m.w && stacked + m.h <= rowH) {
        cur.push(m);
        stacked += m.h;
      } else {
        groups.push([m]);
        stacked = m.h;
      }
    }
    const spans = scaleSpans(groups.map((g) => g[0].w));
    const cells: PackedCell[] = groups.map((g, k) => ({
      span: spans[k],
      items: g.map((m) => ({ id: m.id, index: m.index, span: spans[k] })),
    }));
    return {
      cells,
      items: cells.flatMap((c) => c.items),
      h: rowH,
    };
  });
}

/** Moves list[from] so it ends up before the element that was at index `to`
 *  (to = list.length → end). from === to or to === from + 1 → same list. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  const next = list.slice();
  if (from < 0 || from >= next.length || to < 0 || to > next.length) return next;
  if (from === to || to === from + 1) return next;
  const [item] = next.splice(from, 1);
  next.splice(to > from ? to - 1 : to, 0, item);
  return next;
}

export function rowHeightPx(h: number): number {
  return h * ROW_UNIT + (h - 1) * ROW_GAP;
}
