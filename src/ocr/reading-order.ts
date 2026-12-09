import type { OcrLine } from "./types.ts";

/**
 * Reading order of text lines: recursive XY-cut in the page's deskewed frame.
 *
 * At every step the widest empty gap between the items is found along each axis. A horizontal gap (between rows)
 * splits the block into top and bottom. A vertical gap splits it into left and right only if both sides look like
 * running text ("a column": at least `MIN_COLUMN_LINES` lines with a median of at least `MIN_COLUMN_WORDS` words);
 * otherwise the sides are cells of the same rows (table, form, label/value pairs) and are read across, row by row.
 */

export const MIN_COLUMN_LINES = 3;
export const MIN_COLUMN_WORDS = 3;
/** A vertical gap must be at least this many median line heights wide to be a gutter. */
const GUTTER_HEIGHTS = 1;
/** A vertical gap must also be this much wider than the widest horizontal gap to win over it. */
const GUTTER_DOMINANCE = 1.2;
/** Lines whose centres differ by less than this many line heights belong to one row. */
const ROW_TOLERANCE = 0.6;

export type OrderItem<T> = {
  ref: T;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  words: number;
};

export function orderLines(lines: OcrLine[]): OcrLine[] {
  if (lines.length <= 1) return lines.slice();
  const skew = estimateSkew(lines);
  const cs = Math.cos(-skew);
  const sn = Math.sin(-skew);
  const items: OrderItem<OcrLine>[] = lines.map((line) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [x, y] of line.quad) {
      xs.push(x * cs - y * sn);
      ys.push(x * sn + y * cs);
    }
    return {
      ref: line,
      x0: Math.min(...xs),
      y0: Math.min(...ys),
      x1: Math.max(...xs),
      y1: Math.max(...ys),
      words: line.words.length,
    };
  });
  return orderItems(items).map((i) => i.ref);
}

/** Page skew: median direction of the long lines, in radians. */
export function estimateSkew(lines: OcrLine[]): number {
  const angles: number[] = [];
  for (const l of lines) {
    const [p0, p1, , p3] = l.quad;
    const w = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const h = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
    if (h > 0 && w / h > 4) angles.push(Math.atan2(p1[1] - p0[1], p1[0] - p0[0]));
  }
  if (angles.length === 0) return 0;
  angles.sort((a, b) => a - b);
  return angles[angles.length >> 1]!;
}

type Gap = { size: number; at: number };

/** Widest empty interval between the [lo, hi] extents of the items along one axis. */
function widestGap<T>(items: OrderItem<T>[], lo: "x0" | "y0", hi: "x1" | "y1"): Gap {
  const sorted = items.slice().sort((a, b) => a[lo] - b[lo]);
  let reach = sorted[0]![hi];
  let best: Gap = { size: 0, at: 0 };
  for (let i = 1; i < sorted.length; i++) {
    const g = sorted[i]![lo] - reach;
    if (g > best.size) best = { size: g, at: (sorted[i]![lo] + reach) / 2 };
    reach = Math.max(reach, sorted[i]![hi]);
  }
  return best;
}

function median(values: number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  return s[s.length >> 1] ?? 0;
}

function isColumn<T>(side: OrderItem<T>[]): boolean {
  return side.length >= MIN_COLUMN_LINES && median(side.map((i) => i.words)) >= MIN_COLUMN_WORDS;
}

function rowMajor<T>(items: OrderItem<T>[], medHeight: number): OrderItem<T>[] {
  const sorted = items.slice().sort((a, b) => a.y0 + a.y1 - (b.y0 + b.y1));
  const rows: { cy: number; items: OrderItem<T>[] }[] = [];
  for (const it of sorted) {
    const cy = (it.y0 + it.y1) / 2;
    const row = rows[rows.length - 1];
    if (row && Math.abs(cy - row.cy) < ROW_TOLERANCE * medHeight) {
      row.items.push(it);
      row.cy = row.items.reduce((a, b) => a + (b.y0 + b.y1) / 2, 0) / row.items.length;
    } else {
      rows.push({ cy, items: [it] });
    }
  }
  return rows.flatMap((r) => r.items.sort((a, b) => a.x0 - b.x0));
}

export function orderItems<T>(items: OrderItem<T>[]): OrderItem<T>[] {
  if (items.length <= 1) return items.slice();
  const med = median(items.map((i) => i.y1 - i.y0)) || 10;
  const gy = widestGap(items, "y0", "y1");
  const gx = widestGap(items, "x0", "x1");

  const split = (axis: "x" | "y", at: number): OrderItem<T>[] | null => {
    const lo = axis === "x" ? "x0" : "y0";
    const hi = axis === "x" ? "x1" : "y1";
    const first = items.filter((i) => (i[lo] + i[hi]) / 2 < at);
    const second = items.filter((i) => (i[lo] + i[hi]) / 2 >= at);
    if (!first.length || !second.length) return null;
    if (axis === "x" && !(isColumn(first) && isColumn(second))) return null;
    return orderItems(first).concat(orderItems(second));
  };

  const gutterFirst = gx.size >= GUTTER_HEIGHTS * med && gx.size > gy.size * GUTTER_DOMINANCE;
  if (gutterFirst) {
    const r = split("x", gx.at);
    if (r) return r;
  }
  if (gy.size > 0) {
    const r = split("y", gy.at);
    if (r) return r;
  }
  if (!gutterFirst && gx.size > 0) {
    const r = split("x", gx.at);
    if (r) return r;
  }
  return rowMajor(items, med);
}
