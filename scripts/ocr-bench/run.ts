// OCR benchmark runner. Engine-agnostic: scores any (pdf)=>pdf-with-text-layer or (pdf)=>{pages:[{words}]}.
// Usage: npx pnpm@10 bench:ocr -- [--filter s] [--out f.json] [--compare old.json] [--engine mod.ts | --engine-cmd 'cmd {in} {out}']
//        [--tessdata dir] [--timeout sec] [--no-shim] [--list] [--holdout]
// --holdout: score only the independent hold-out set (corpus/holdout.manifest.json, built by fetch_real.py --holdout).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as M from "./metrics.ts";
import type { Box } from "./metrics.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2).filter((x) => x !== "--");
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (k: string) => argv.includes(k);
const enginePath = opt("--engine") ?? (opt("--engine-cmd") ? undefined : join(HERE, "engines/current.ts"));
const engineCmd = opt("--engine-cmd");
const filter = opt("--filter"), outFile = opt("--out"), compareFile = opt("--compare");
const timeoutS = Number(opt("--timeout") ?? 600);
const tessdata = opt("--tessdata") ?? process.env.TESSDATA_PREFIX;

// ---------- corpus ----------
type Word = [string, number?, number?, number?, number?];
type Page = { kind: "scan" | "digital"; w: number; h: number; rot: number; dpi: number; words: Word[] };
type Item = { id: string; file: string; category: string; tier: string; real: boolean; needs: string[]; lang: string | null; orderMode: "strict" | "geometric"; source: string; licence: string; desc: string; geometry?: boolean; gtPartial?: boolean; pages: Page[] };
const holdout = flag("--holdout");
function loadManifests(): Item[] {
  const items: Item[] = [];
  const sets: [string, string[]][] = holdout
    ? [["holdout.manifest.json", ["fetch_real.py", "--holdout"]]]
    : [["synthetic.manifest.json", ["gen_corpus.py"]], ["real.manifest.json", ["fetch_real.py"]]];
  for (const [mf, gen] of sets) {
    const p = join(HERE, "corpus", mf);
    if (!existsSync(p)) { console.error(`[bench] ${mf} missing -> python3 ${gen.join(" ")}`); spawnSync("python3", [join(HERE, gen[0]!), ...gen.slice(1)], { stdio: "inherit", cwd: HERE }); }
    if (existsSync(p)) items.push(...(JSON.parse(readFileSync(p, "utf8")) as Item[]));
  }
  return items.filter((i) => existsSync(join(HERE, "corpus", i.file)));
}

// ---------- helpers ----------
const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28 });
const ents = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&");
type PdfInfo = { pages: number; sizes: [number, number][]; rots: number[] };
function pdfinfo(f: string): PdfInfo {
  const o = sh("pdfinfo", ["-f", "1", "-l", "9999", f]).stdout;
  const sizes: [number, number][] = [], rots: number[] = [];
  for (const m of o.matchAll(/Page\s+(\d+) size:\s+([\d.]+) x ([\d.]+)/g)) sizes[+m[1]! - 1] = [+m[2]!, +m[3]!];
  for (const m of o.matchAll(/Page\s+(\d+) rot:\s+(\d+)/g)) rots[+m[1]! - 1] = +m[2]!;
  return { pages: +(o.match(/Pages:\s+(\d+)/)?.[1] ?? 0), sizes, rots };
}
function bboxWords(f: string): { t: string; box: Box }[][] {
  const o = sh("pdftotext", ["-bbox", f, "-"]).stdout;
  const pages: { t: string; box: Box }[][] = [];
  for (const pg of o.split("<page ").slice(1))
    pages.push([...pg.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)].map((m) => ({ t: ents(m[5]!), box: [+m[1]!, +m[2]!, +m[3]!, +m[4]!] as Box })));
  return pages;
}
const pageTexts = (f: string, mode: string[]) => sh("pdftotext", [...mode, f, "-"]).stdout.split("\f").slice(0, -1);
const cap = (x: number) => Math.min(1, x);
const toks = (s: string) => M.lenient(s).split(" ").filter(Boolean);
function readPgm(p: string) { const b = readFileSync(p); let i = 0, f: string[] = []; while (f.length < 4) { while (b[i] === 10 || b[i] === 32) i++; if (b[i] === 35) { while (b[i] !== 10) i++; continue; } let s = ""; while (b[i]! > 32) s += String.fromCharCode(b[i++]!); f.push(s); } return { w: +f[1]!, h: +f[2]!, d: b.subarray(i + 1) }; }
function renderDiff(a: string, b: string, tmp: string, n: number): number[] | null {
  sh("pdftoppm", ["-r", "36", "-gray", "-f", "1", "-l", String(n), a, join(tmp, "ra")]); sh("pdftoppm", ["-r", "36", "-gray", "-f", "1", "-l", String(n), b, join(tmp, "rb")]);
  const fa = readdirSync(tmp).filter((x) => x.startsWith("ra-")).sort(), fb = readdirSync(tmp).filter((x) => x.startsWith("rb-")).sort();
  const out: number[] = [];
  for (let i = 0; i < Math.min(fa.length, fb.length); i++) {
    const A = readPgm(join(tmp, fa[i]!)), B = readPgm(join(tmp, fb[i]!)); if (A.w !== B.w || A.h !== B.h) { out.push(NaN); continue; }
    let s = 0; for (let k = 0; k < A.d.length; k++) s += Math.abs(A.d[k]! - B.d[k]!); out.push(s / A.d.length / 255);
  }
  for (const x of [...fa, ...fb]) rmSync(join(tmp, x)); return out;
}

// ---------- engine call (isolated process) ----------
function workerEnv(rssLog: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, OCR_BENCH_RSS_LOG: rssLog };
  if (tessdata) env.TESSDATA_PREFIX = tessdata;
  if (!flag("--no-shim")) env.PATH = join(HERE, "shims") + ":" + process.env.PATH;
  return env;
}
const workerArgs = () => (engineCmd ? ["--engine-cmd", engineCmd] : ["--engine", enginePath!]);
function runWorker(extra: string[], rssLog: string, timeout: number) {
  const r = spawnSync(process.execPath, ["--import", "tsx", join(HERE, "worker.ts"), ...workerArgs(), ...extra], { encoding: "utf8", env: workerEnv(rssLog), timeout: timeout * 1000, maxBuffer: 1 << 26 });
  const m = r.stdout?.split("@@RESULT@@")[1];
  if (!m) return { error: r.error ? `worker: ${r.error.message}` : `worker died (signal ${r.signal}, code ${r.status}) ${(r.stderr ?? "").slice(-300)}` } as any;
  return JSON.parse(m);
}

// ---------- scoring one item ----------
async function scoreItem(it: Item, tmp: string) {
  const res: any = { id: it.id, category: it.category, tier: it.tier, real: it.real, lang: it.lang, nPages: it.pages.length };
  const inPdf = join(tmp, "in.pdf"), outF = join(tmp, "out.bin"), rssLog = join(tmp, "rss.log");
  copyFileSync(join(HERE, "corpus", it.file), inPdf); writeFileSync(rssLog, ""); rmSync(outF, { force: true });
  const inInfo = pdfinfo(inPdf);
  const w = runWorker(["--in", inPdf, "--out", outF, "--lang", it.lang ?? ""], rssLog, timeoutS);
  const nScan = it.pages.filter((p) => p.kind === "scan").length || 1;
  res.engineMs = w.ms; res.msPerScanPage = w.ms / nScan;
  const rss = readFileSync(rssLog, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
  res.peakChildRssMB = rss.length ? Math.max(...rss.map((r) => +r[1]!)) / 1024 : null; res.workerRssMB = w.rss ? w.rss / 1024 : null;
  res.childCalls = rss.length;
  // reference
  type RW = { t: string; box?: Box };
  let hypPages: { t: string; box?: Box }[][]; let plainPages: string[] | null = null; let rotsOut = it.pages.map((p) => p.rot);
  let pdfOut = false;
  if (w.error || !existsSync(outF)) { res.status = "error"; res.error = w.error ?? "no output"; hypPages = it.pages.map(() => []); }
  else if (w.kind === "pdf") {
    pdfOut = true; res.status = "ok";
    const info = pdfinfo(outF); rotsOut = info.rots;
    hypPages = bboxWords(outF);
    res.variants = {};
    const variants: Record<string, string[]> = { plain: pageTexts(outF, []), layout: pageTexts(outF, ["-layout"]), raw: pageTexts(outF, ["-raw"]) };
    plainPages = variants.plain!;
    res._variants = variants;
    // integrity
    const imgs = (f: string) => Math.max(0, sh("pdfimages", ["-list", f]).stdout.trim().split("\n").length - 2);
    const sameGeom = info.pages === inInfo.pages && info.sizes.every((s, i) => Math.abs(s[0] - inInfo.sizes[i]![0]) < 0.5 && Math.abs(s[1] - inInfo.sizes[i]![1]) < 0.5);
    const sameRot = info.rots.every((r, i) => r === inInfo.rots[i]);
    const d = sameGeom && sameRot ? renderDiff(inPdf, outF, tmp, info.pages) : null;
    res.integrity = { pagesIn: inInfo.pages, pagesOut: info.pages, sameSize: sameGeom, rotChanged: !sameRot, rotOut: info.rots, imagesIn: imgs(inPdf), imagesOut: imgs(outF), renderDiff: d ? Math.max(...d.filter((x) => !isNaN(x)), 0) : null };
  } else {
    res.status = "ok"; const j = JSON.parse(readFileSync(outF, "utf8"));
    hypPages = (j.pages ?? []).map((p: any) => (p.words ?? []).map((x: any) => ({ t: x.text, box: [x.x0, x.y0, x.x1, x.y1] as Box })));
    if (j.text && !hypPages.length) hypPages = [j.text.split(/\s+/).map((t: string) => ({ t }))];
    if (j.text) plainPages = [j.text];
  }
  while (hypPages.length < it.pages.length) hypPages.push([]);

  // ground truth per page, in the VISIBLE frame of the output (rot from output pdf; raw results -> input rot)
  const geoMode = it.orderMode === "geometric";
  const refPages: RW[][] = it.pages.map((p, i) => {
    const R = pdfOut ? (rotsOut[i] ?? p.rot) : p.rot;
    const ws = p.words.map((x): RW => ({ t: x[0], box: x.length >= 5 ? M.toVisible([x[1]!, x[2]!, x[3]!, x[4]!], R, p.w, p.h) : undefined }));
    return geoMode ? M.geoOrder(ws) : ws;
  });
  // gtPartial (CORD): GT only covers some lines -> ignore hypothesis words outside the GT region (+1 line height margin)
  if (it.gtPartial) hypPages = hypPages.map((pg, i) => {
    const bs = refPages[i]!.filter((w) => w.box).map((w) => w.box!); if (!bs.length) return pg;
    const lh = M.median(bs.map((b) => b[3] - b[1])); const U: Box = [Math.min(...bs.map((b) => b[0])) - lh, Math.min(...bs.map((b) => b[1])) - lh, Math.max(...bs.map((b) => b[2])) + lh, Math.max(...bs.map((b) => b[3])) + lh];
    return pg.filter((w) => !w.box || ((w.box[0] + w.box[2]) / 2 >= U[0] && (w.box[0] + w.box[2]) / 2 <= U[2] && (w.box[1] + w.box[3]) / 2 >= U[1] && (w.box[1] + w.box[3]) / 2 <= U[3]));
  });
  const hypOrdered = (pg: { t: string; box?: Box }[]) => (geoMode ? M.geoOrder(pg) : pg);
  const refToks = refPages.flatMap((p) => p.flatMap((w) => toks(w.t)));
  const refStr = M.normWs(refPages.map((p) => p.map((w) => w.t).join(" ")).join(" "));
  const score = (hypStr: string) => {
    const hs = M.normWs(hypStr);
    const c = M.cer(refStr, hs), cl = M.cer(M.lenient(refStr), M.lenient(hs));
    const ht = toks(hs), wl = M.wer(refToks, ht);
    return { cer: c, cerL: cl, werL: wl, ...M.orderScores(refToks, ht) };
  };
  const bboxStr = hypPages.map((p) => hypOrdered(p).map((w) => w.t).join(" ")).join(" ");
  const headline = pdfOut && !geoMode ? plainPages!.join(" ") : bboxStr;
  Object.assign(res, score(res.status === "error" ? "" : headline));
  res.headlineText = pdfOut && !geoMode ? "plain" : geoMode || !pdfOut ? "bbox-geometric" : "plain";
  if (pdfOut) { res.variants = {}; for (const [k, v] of Object.entries<string[]>(res._variants)) res.variants[k] = Math.round(score(v.join(" ")).cerL * 1000) / 1000; res.variants.bboxGeo = Math.round(score(bboxStr).cerL * 1000) / 1000; delete res._variants; }
  res.nRefWords = refToks.length; res.nHypWords = toks(bboxStr).length;
  if (res.status === "error") { res.cer = res.cerL = res.werL = 1; res.bagF1 = res.seqF1 = 0; res.orderGap = 0; }
  res.hypPreview = M.normWs(headline).slice(0, 240); res.refPreview = refStr.slice(0, 240);

  // geometry (per page alignment on lenient tokens)
  if (it.geometry !== false && res.status === "ok") {
    const pairs: { ref: Box; hyp: Box }[] = []; let refBoxed = 0;
    refPages.forEach((rp, i) => {
      const hp = hypOrdered(hypPages[i] ?? []).filter((x) => x.box);
      const rt = rp.map((w) => M.lenient(w.t)), ht = hp.map((w) => M.lenient(w.t));
      refBoxed += rp.filter((w) => w.box).length;
      for (const [a, b] of M.alignMatches(rt, ht)) if (rp[a]!.box) pairs.push({ ref: rp[a]!.box!, hyp: hp[b]!.box! });
    });
    const g = M.geometry(pairs); res.geo = g ? { ...g, matchedOfBoxed: g.n / Math.max(1, refBoxed) } : null;
  }
  return res;
}

// ---------- aggregation / output ----------
const metricKeys = ["cer", "cerL", "werL", "bagF1", "seqF1", "orderGap"] as const;
function aggregate(rs: any[], keyFn: (r: any) => string) {
  const g: Record<string, any[]> = {}; for (const r of rs) (g[keyFn(r)] ??= []).push(r);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(g)) {
    const a: any = { n: v.length, errors: v.filter((r) => r.status === "error").length };
    for (const m of metricKeys) { const xs = v.map((r) => (m.startsWith("cer") || m === "werL" ? cap(r[m]) : r[m])); a[m] = M.mean(xs); a[m + "Med"] = M.median(xs); }
    const cov = v.map((r) => r.geo?.medCoverage).filter((x) => x != null); a.medCov = M.mean(cov);
    const dy = v.map((r) => r.geo?.medAbsDyNorm).filter((x) => x != null); a.medDyNorm = M.mean(dy);
    a.msPerPage = M.mean(v.map((r) => r.msPerScanPage).filter((x) => x != null && !isNaN(x)));
    a.rssMB = M.mean(v.map((r) => r.peakChildRssMB).filter((x) => x != null));
    out[k] = a;
  }
  return out;
}
const f = (x: any, d = 3) => (x == null || isNaN(x) ? "  –  " : x.toFixed(d));
function table(title: string, agg: Record<string, any>, old?: Record<string, any>) {
  const L = [`\n### ${title}`, "| group | n | err | CER | CERlen | WERlen | bagF1 | orderGap | cover | dy/h | s/page |", "|---|---|---|---|---|---|---|---|---|---|---|"];
  const dlt = (k: string, key: string, d = 3) => (old?.[k] && old[k][key] != null && agg[k][key] != null ? ` (${agg[k][key] - old[k][key] >= 0 ? "+" : ""}${(agg[k][key] - old[k][key]).toFixed(d)})` : "");
  for (const [k, a] of Object.entries(agg).sort()) L.push(`| ${k} | ${a.n} | ${a.errors} | ${f(a.cer)}${dlt(k, "cer")} | ${f(a.cerL)}${dlt(k, "cerL")} | ${f(a.werL)}${dlt(k, "werL")} | ${f(a.bagF1)}${dlt(k, "bagF1")} | ${f(a.orderGap)} | ${f(a.medCov, 2)} | ${f(a.medDyNorm, 2)} | ${f(a.msPerPage / 1000, 1)} |`);
  console.log(L.join("\n"));
}

async function main() {
  let items = loadManifests();
  if (filter) items = items.filter((i) => (i.id + " " + i.category + " " + i.tier).includes(filter));
  if (flag("--list")) { for (const i of items) console.log(`${i.id}\t${i.tier}\t${i.real ? "real" : "synth"}\t${i.category}\t${i.needs.join(",")}`); return; }
  const tmpRoot = mkdtempSync(join(tmpdir(), "ocrbench-"));
  const lg = runWorker(["--langs"], join(tmpRoot, "l.log"), 120); const have: string[] | null = lg.langs ?? null;
  console.error(`[bench] engine=${engineCmd ?? enginePath} items=${items.length} langs=${have?.join(",") ?? "unknown"} tessdata=${tessdata ?? "default"}`);
  const results: any[] = [], skipped: any[] = [];
  for (const it of items) {
    const miss = have ? it.needs.filter((n) => !have.includes(n)) : [];
    if (miss.length) { skipped.push({ id: it.id, reason: `missing languages: ${miss.join(",")}` }); continue; }
    const tmp = join(tmpRoot, it.id); mkdirSync(tmp);
    const r = await scoreItem(it, tmp); results.push(r); rmSync(tmp, { recursive: true, force: true });
    console.error(`[bench] ${it.id.padEnd(34)} ${it.tier.padEnd(6)} ${r.status} CERlen=${f(r.cerL)} WER=${f(r.werL)} ${(r.engineMs / 1000).toFixed(1)}s${r.error ? " ERR " + r.error.split("\n")[0] : ""}`);
  }
  rmSync(tmpRoot, { recursive: true, force: true });
  const out = {
    meta: { date: new Date().toISOString(), engine: engineCmd ?? enginePath!.replace(HERE + "/", ""), tessdata: tessdata ?? null, items: results.length, skipped, node: process.version, tesseract: sh("tesseract", ["--version"]).stderr.split("\n")[0] || sh("tesseract", ["--version"]).stdout.split("\n")[0] },
    aggregates: { overall: aggregate(results, () => "overall"), category: aggregate(results, (r) => r.category), tier: aggregate(results, (r) => r.tier), real: aggregate(results, (r) => (r.real ? "real" : "synthetic")), tierReal: aggregate(results, (r) => `${r.real ? "real" : "synthetic"}/${r.tier}`) },
    items: results,
  };
  const old = compareFile ? JSON.parse(readFileSync(compareFile, "utf8")) : null;
  for (const [t, k] of [["Overall", "overall"], ["Real vs synthetic", "real"], ["Tier", "tier"], ["Real/synthetic x tier", "tierReal"], ["Category", "category"]] as const) table(t, (out.aggregates as any)[k], old?.aggregates?.[k]);
  console.log("\n### Items (CERlen, worst first)\n| item | tier | real | CERlen | WERlen | bagF1 | cover | dy/h | s/pg | RSS MB |\n|---|---|---|---|---|---|---|---|---|---|");
  const oldById = new Map<string, any>((old?.items ?? []).map((r: any) => [r.id, r]));
  for (const r of [...results].sort((a, b) => b.cerL - a.cerL)) {
    const o = oldById.get(r.id); const d = o ? ` (${r.cerL - o.cerL >= 0 ? "+" : ""}${(r.cerL - o.cerL).toFixed(3)})` : "";
    console.log(`| ${r.id}${r.status === "error" ? " ⚠ERR" : ""} | ${r.tier} | ${r.real ? "R" : "S"} | ${f(cap(r.cerL))}${d} | ${f(cap(r.werL))} | ${f(r.bagF1)} | ${f(r.geo?.medCoverage, 2)} | ${f(r.geo?.medAbsDyNorm, 2)} | ${f(r.msPerScanPage / 1000, 1)} | ${f(r.peakChildRssMB, 0)} |`);
  }
  if (skipped.length) console.log(`\nSkipped: ${skipped.map((s) => s.id + " (" + s.reason + ")").join("; ")}`);
  if (outFile) { writeFileSync(outFile, JSON.stringify(out, null, 1)); console.error(`[bench] wrote ${outFile}`); }
}
main();
