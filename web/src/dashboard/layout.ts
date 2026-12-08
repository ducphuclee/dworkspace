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

export const COLS = 12;
const MAX_H = 12;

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

// ---- Free placement -------------------------------------------------------
//
// A Box is a widget on the 12-column grid: x is the left column, y the top row
// (row units), w and h the size. Two boxes collide when their cell rectangles
// share at least one cell; touching edges do not collide. Horizontal gaps are
// allowed. Every function here returns new objects and never mutates its input.
// Output order equals input order; callers render by readingOrder.

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutWidget {
  id: string;
  w: number;
  h: number;
  x?: number;
  y?: number;
}

function clampInt(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

/** Copy with size and position forced into the grid: w 1..12, h 1..12,
 *  x 0..12-w, y ≥ 0. */
function normalize(b: { id: string; x: number; y: number; w: number; h: number }): Box {
  const w = clampInt(b.w, 1, COLS);
  return {
    id: b.id,
    x: clampInt(b.x, 0, COLS - w),
    y: clampInt(b.y, 0, Number.MAX_SAFE_INTEGER),
    w,
    h: clampInt(b.h, 1, MAX_H),
  };
}

export function collides(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Smallest y ≤ maxY at which `b` (its x, w, h) overlaps none of `obstacles`.
 *  Any clear y above a box's own top lies at 0 or on the bottom edge of an
 *  obstacle, so only those candidates are tried. Returns maxY when none
 *  qualifies; callers pass a maxY that is already clear. */
function lowestClear(b: Box, obstacles: Box[], maxY: number): number {
  const candidates = [0, ...obstacles.map((o) => o.y + o.h)]
    .filter((c) => c <= maxY)
    .sort((p, q) => p - q);
  for (const y of candidates) {
    const probe: Box = { ...b, y };
    if (!obstacles.some((o) => collides(probe, o))) return y;
  }
  return maxY;
}

/** Vertical settle, the one place the ordering rule lives. Boxes are visited in
 *  (y, x, index) order of their current y and each drops to the smallest y ≥ 0
 *  that clears the boxes already placed. `pinned` (an index, or null) is placed
 *  first at its current y and is never moved; the rest settle around it.
 *  Idempotent: a settled layout is a fixed point, because every box that sits
 *  above 0 is held up by an earlier box whose bottom edge it touches. Returns
 *  copies in input order. */
function settle(boxes: Box[], pinned: number | null): Box[] {
  const out = boxes.map((b) => ({ ...b }));
  const order = out
    .map((_, i) => i)
    .sort((p, q) => out[p].y - out[q].y || out[p].x - out[q].x || p - q);
  const placed: Box[] = [];
  if (pinned !== null) placed.push(out[pinned]);
  for (const i of order) {
    if (i === pinned) continue;
    out[i].y = lowestClear(out[i], placed, Number.POSITIVE_INFINITY);
    placed.push(out[i]);
  }
  return out;
}

/** Pushes boxes away from the moved box at `movedIndex` (its position is taken
 *  as given). Other boxes are visited in (y, x, index) order; a box that
 *  overlaps the moved box or an already-pushed box drops to the bottom edge of
 *  the highest-bottomed box it overlaps, repeating until it is clear. Boxes
 *  that overlap nothing stay where they are. */
function pushAside(boxes: Box[], movedIndex: number): Box[] {
  const out = boxes.map((b) => ({ ...b }));
  const order = out
    .map((_, i) => i)
    .sort((p, q) => out[p].y - out[q].y || out[p].x - out[q].x || p - q);
  const settled: Box[] = [out[movedIndex]];
  for (const i of order) {
    if (i === movedIndex) continue;
    const b = out[i];
    for (;;) {
      const hits = settled.filter((s) => collides(b, s));
      if (hits.length === 0) break;
      b.y = Math.max(...hits.map((s) => s.y + s.h));
    }
    settled.push(b);
  }
  return out;
}

/** Vertical compaction: every box sits at the smallest y ≥ 0 that overlaps no
 *  box placed before it, visiting boxes in (y, x, index) order. Stable and
 *  idempotent; closes vertical gaps and never leaves an overlap. */
export function compact(boxes: Box[]): Box[] {
  return settle(boxes, null);
}

/** Move one box to (x, y), x clamped 0..12-w, y ≥ 0.
 *  Rule, in order:
 *  1. The moved box takes the clamped target.
 *  2. Push: every box it overlaps moves down to the bottom edge of the box it
 *     overlaps (the lowest such bottom when it overlaps several), cascading
 *     through pushed boxes until nothing overlaps. Pushed boxes never move up.
 *  3. Rise: the moved box may rise, but only to the smallest y at or above its
 *     target at which it overlaps nothing. So it keeps its target when a box
 *     sits directly above that blocks it, and rises as far as the space above
 *     is free.
 *  4. Settle: every other box is compacted (as in compact) with the moved box
 *     placed first at its y from step 3. */
export function moveBox(boxes: Box[], id: string, x: number, y: number): Box[] {
  const i = boxes.findIndex((b) => b.id === id);
  if (i < 0) return boxes.map((b) => ({ ...b }));
  const target = normalize({ ...boxes[i], x, y });
  const withTarget = boxes.map((b, k) => (k === i ? target : { ...b }));
  const pushed = pushAside(withTarget, i);
  const others = pushed.filter((_, k) => k !== i);
  pushed[i] = { ...pushed[i], y: lowestClear(pushed[i], others, target.y) };
  return settle(pushed, i);
}

/** Resize one box: w clamped 1..12-x, h clamped 1..12. The box keeps x and y.
 *  Boxes it now overlaps are pushed down (as in moveBox), then the rest is
 *  compacted with the resized box placed first at its own y. */
export function resizeBox(boxes: Box[], id: string, w: number, h: number): Box[] {
  const i = boxes.findIndex((b) => b.id === id);
  if (i < 0) return boxes.map((b) => ({ ...b }));
  const cur = normalize(boxes[i]);
  const resized: Box = {
    ...cur,
    w: clampInt(w, 1, COLS - cur.x),
    h: clampInt(h, 1, MAX_H),
  };
  const withResized = boxes.map((b, k) => (k === i ? resized : { ...b }));
  return settle(pushAside(withResized, i), i);
}

/** Reading order for one column (mobile) and for keyboard focus: by (y, x).
 *  Ties keep input order. Returns copies. */
export function readingOrder(boxes: Box[]): Box[] {
  return boxes
    .map((b) => ({ ...b }))
    .sort((p, q) => p.y - q.y || p.x - q.x);
}

/** Grid height in rows (max y+h, 0 when empty). */
export function gridRows(boxes: Box[]): number {
  return boxes.reduce((m, b) => Math.max(m, b.y + b.h), 0);
}

/** Cell under a point: col = floor(px / (colW + gap)) clamped 0..11,
 *  row = floor(py / (ROW_UNIT + ROW_GAP)) ≥ 0. */
export function cellAt(px: number, py: number, gridWidth: number): { col: number; row: number } {
  const colW = (gridWidth - ROW_GAP * (COLS - 1)) / COLS;
  const colStep = colW + ROW_GAP;
  const rowStep = ROW_UNIT + ROW_GAP;
  const col = colStep > 0 ? Math.floor(px / colStep) : 0;
  const row = Math.floor(py / rowStep);
  return { col: Math.min(COLS - 1, Math.max(0, col)), row: Math.max(0, row) };
}

function hasXY(wd: LayoutWidget): wd is LayoutWidget & { x: number; y: number } {
  return typeof wd.x === 'number' && typeof wd.y === 'number';
}

/** Legacy conversion from packRows geometry. Rows stack by their h (row
 *  units); within a row, cells run left to right by their spans. A single-item
 *  cell takes the row h; a stacked cell's items go top to bottom at their own h. */
function legacyBoxes(widgets: LayoutWidget[]): Box[] {
  const rows = packRows(widgets.map((wd) => ({ id: wd.id, w: wd.w, h: wd.h })));
  const found: { index: number; box: Box }[] = [];
  let rowY = 0;
  for (const row of rows) {
    let x = 0;
    for (const cell of row.cells) {
      if (cell.items.length === 1) {
        const it = cell.items[0];
        found.push({ index: it.index, box: { id: it.id, x, y: rowY, w: cell.span, h: row.h } });
      } else {
        let y = rowY;
        for (const it of cell.items) {
          const h = clampSize(widgets[it.index].h);
          found.push({ index: it.index, box: { id: it.id, x, y, w: cell.span, h } });
          y += h;
        }
      }
      x += cell.span;
    }
    rowY += row.h;
  }
  return found.sort((p, q) => p.index - q.index).map((f) => f.box);
}

/** First spot for `size` at or below row `fromY` that overlaps none of
 *  `obstacles`, scanning rows top to bottom and columns left to right. */
function firstFreeSpot(size: Box, obstacles: Box[], fromY: number): { x: number; y: number } {
  for (let y = fromY; ; y++) {
    for (let x = 0; x + size.w <= COLS; x++) {
      const probe: Box = { ...size, x, y };
      if (!obstacles.some((o) => collides(probe, o))) return { x, y };
    }
  }
}

/** Boxes for display. No widget has a position: legacy conversion from
 *  packRows (the dashboard looks as it did). Otherwise widgets with both x and
 *  y keep them (clamped; sizes clamped), and the rest are placed one by one at
 *  the first free spot from the current bottom row, so new widgets land at the
 *  end. The result is compacted. */
export function resolveLayout(widgets: LayoutWidget[]): Box[] {
  if (!widgets.some(hasXY)) return compact(legacyBoxes(widgets));
  const out: Box[] = [];
  const placed: Box[] = [];
  for (const wd of widgets) {
    if (hasXY(wd)) {
      const b = normalize({ id: wd.id, x: wd.x, y: wd.y, w: wd.w, h: wd.h });
      out.push(b);
      placed.push(b);
    } else {
      const size = normalize({ id: wd.id, x: 0, y: 0, w: wd.w, h: wd.h });
      const spot = firstFreeSpot(size, placed, gridRows(placed));
      const b: Box = { ...size, ...spot };
      out.push(b);
      placed.push(b);
    }
  }
  return compact(out);
}
