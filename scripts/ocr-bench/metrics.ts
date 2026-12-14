// Pure scoring functions for the OCR benchmark (no I/O).
export type Box = [number, number, number, number]; // x0,y0,x1,y1 (pt, top-left origin)
export type RefWord = { t: string; box?: Box };
export type HypWord = { t: string; box: Box; page: number };

export const normWs = (s: string) => s.replace(/\s+/g, " ").trim();
const QUOTES: Record<string, string> = { "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'", "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u00ab": '"', "\u00bb": '"', "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2212": "-", "\u00ad": "" };
/** Lenient: case-fold, NFKC (ligatures, nbsp), unify quotes/dashes, drop soft hyphens, collapse whitespace. */
export const lenient = (s: string) =>
  normWs(s.normalize("NFKC").replace(/[\u2018-\u201f\u00ab\u00bb\u2010-\u2014\u2212\u00ad]/g, (c) => QUOTES[c] ?? c).toLowerCase());

export function levenshtein<T>(a: ArrayLike<T>, b: ArrayLike<T>): number {
  const n = a.length, m = b.length;
  if (!n) return m;
  if (!m) return n;
  let prev = new Uint32Array(m + 1), cur = new Uint32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    const ai = a[i - 1];
    for (let j = 1; j <= m; j++) {
      const c = ai === b[j - 1] ? 0 : 1;
      const v = prev[j - 1]! + c, d = prev[j]! + 1, ins = cur[j - 1]! + 1;
      cur[j] = v < d ? (v < ins ? v : ins) : d < ins ? d : ins;
    }
    [prev, cur] = [cur, prev];
  }
  return prev[m]!;
}
export const cer = (ref: string, hyp: string) => (ref.length ? levenshtein([...ref], [...hyp]) / [...ref].length : hyp.length ? 1 : 0);
export const wer = (ref: string[], hyp: string[]) => (ref.length ? levenshtein(ref, hyp) / ref.length : hyp.length ? 1 : 0);

export function lcsLen(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  let prev = new Uint32Array(b.length + 1), cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    [prev, cur] = [cur, prev];
  }
  return prev[b.length]!;
}
/** Bag-of-words F1 (order-insensitive) vs LCS F1 (order-sensitive). gap = bag - lcs ~ reading-order damage. */
export function orderScores(ref: string[], hyp: string[]) {
  const cnt = new Map<string, number>();
  for (const w of ref) cnt.set(w, (cnt.get(w) ?? 0) + 1);
  let inter = 0;
  for (const w of hyp) { const c = cnt.get(w) ?? 0; if (c > 0) { inter++; cnt.set(w, c - 1); } }
  const f1 = (x: number) => (ref.length + hyp.length ? (2 * x) / (ref.length + hyp.length) : 1);
  const bag = f1(inter), seq = f1(lcsLen(ref, hyp));
  return { bagF1: bag, seqF1: seq, orderGap: Math.max(0, bag - seq) };
}

/** Order words by geometry: cluster into rows by vertical centre, then left to right. Engine-agnostic reading order for forms/receipts. */
export function geoOrder<T extends { box?: Box }>(words: T[]): T[] {
  const w = words.filter((x) => x.box);
  const none = words.filter((x) => !x.box);
  if (!w.length) return words;
  const hs = w.map((x) => x.box![3] - x.box![1]).sort((a, b) => a - b);
  const medH = hs[Math.floor(hs.length / 2)]!;
  const sorted = [...w].sort((a, b) => a.box![1] + a.box![3] - (b.box![1] + b.box![3]));
  const rows: T[][] = [];
  let rowC = -1e9, n = 0;
  for (const x of sorted) {
    const c = (x.box![1] + x.box![3]) / 2;
    if (rows.length && Math.abs(c - rowC / n) < medH * 0.6) { rows[rows.length - 1]!.push(x); rowC += c; n++; }
    else { rows.push([x]); rowC = c; n = 1; }
  }
  return [...rows.flatMap((r) => r.sort((a, b) => a.box![0] - b.box![0])), ...none];
}

/** Map a box from the stored (unrotated) page frame to the visible frame after /Rotate=R (clockwise). W,H = stored page size. */
export function toVisible(b: Box, R: number, W: number, H: number): Box {
  const [x0, y0, x1, y1] = b;
  const f = (x: number, y: number): [number, number] => (R === 90 ? [H - y, x] : R === 180 ? [W - x, H - y] : R === 270 ? [y, W - x] : [x, y]);
  const p = [f(x0, y0), f(x1, y1)];
  return [Math.min(p[0]![0], p[1]![0]), Math.min(p[0]![1], p[1]![1]), Math.max(p[0]![0], p[1]![0]), Math.max(p[0]![1], p[1]![1])];
}

/** Levenshtein alignment on tokens; returns index pairs of exactly matching tokens (ref idx, hyp idx). */
export function alignMatches(ref: string[], hyp: string[]): Array<[number, number]> {
  const n = ref.length, m = hyp.length;
  const W = m + 1;
  const D = new Uint16Array((n + 1) * W);
  for (let j = 0; j <= m; j++) D[j] = Math.min(65535, j);
  for (let i = 1; i <= n; i++) {
    D[i * W] = Math.min(65535, i);
    for (let j = 1; j <= m; j++) {
      const c = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      D[i * W + j] = Math.min(D[(i - 1) * W + j - 1]! + c, D[(i - 1) * W + j]! + 1, D[i * W + j - 1]! + 1);
    }
  }
  const out: Array<[number, number]> = [];
  let i = n, j = m;
  while (i > 0 && j > 0) {
    const c = ref[i - 1] === hyp[j - 1] ? 0 : 1;
    if (D[i * W + j] === D[(i - 1) * W + j - 1]! + c) { if (!c) out.push([i - 1, j - 1]); i--; j--; }
    else if (D[i * W + j] === D[(i - 1) * W + j]! + 1) i--;
    else j--;
  }
  return out.reverse();
}

export const median = (a: number[]) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), h = s.length >> 1;
  return s.length % 2 ? s[h]! : (s[h - 1]! + s[h]!) / 2;
};
export const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
export const pct = (a: number[], p: number) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };

export function geometry(pairs: Array<{ ref: Box; hyp: Box }>) {
  if (!pairs.length) return null;
  const iou: number[] = [], cov: number[] = [], adx: number[] = [], ady: number[] = [], dyn: number[] = [];
  for (const { ref: g, hyp: l } of pairs) {
    const ix = Math.max(0, Math.min(g[2], l[2]) - Math.max(g[0], l[0])), iy = Math.max(0, Math.min(g[3], l[3]) - Math.max(g[1], l[1]));
    const inter = ix * iy, ga = Math.max(1e-6, (g[2] - g[0]) * (g[3] - g[1])), la = Math.max(1e-6, (l[2] - l[0]) * (l[3] - l[1]));
    iou.push(inter / (ga + la - inter)); cov.push(inter / ga);
    const dx = (l[0] + l[2]) / 2 - (g[0] + g[2]) / 2, dy = (l[1] + l[3]) / 2 - (g[1] + g[3]) / 2;
    adx.push(Math.abs(dx)); ady.push(Math.abs(dy)); dyn.push(Math.abs(dy) / Math.max(1, g[3] - g[1]));
  }
  return { n: pairs.length, medIoU: median(iou), medCoverage: median(cov), p10Coverage: pct(cov, 0.1), medAbsDx: median(adx), medAbsDy: median(ady), medAbsDyNorm: median(dyn), p90AbsDyNorm: pct(dyn, 0.9) };
}
