import { execFile } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PDFDocument,
  PDFFont,
  PDFPage,
  TextRenderingMode,
  beginText,
  degrees,
  endText,
  popGraphicsState,
  pushGraphicsState,
  setFontAndSize,
  setTextMatrix,
  setTextRenderingMode,
  showText,
} from "@pdfme/pdf-lib";
import * as fontkit from "fontkit";

const execFileAsync = promisify(execFile);

export const MAX_OCR_PAGES = 25;
export const MAX_SCAN_INSPECT_PAGES = 200;
const MAX_CONCURRENT_OCR_JOBS = 2;
const MAX_OCR_QUEUE_DEPTH = 10;
const OCR_QUEUE_TIMEOUT_MS = 60_000;
const MAX_PGM_FILE_BYTES = 64 * 1024 * 1024;
const MAX_PGM_PIXELS = 64_000_000;
const SUBPROCESS_TIMEOUT_MS = 15_000;
const AVAILABILITY_TIMEOUT_MS = 5_000;
const DEFAULT_DPI = 200;
const RETRY_DPI = 300;
const DEFAULT_MIN_DIGITAL_CHARS = 20;
const MIN_WORD_CONFIDENCE = 20;
const LANG_REGEX = /^[a-z]{3}(?:_[a-z]+)?(?:\+[a-z]{3}(?:_[a-z]+)?)*$/;

export type OcrAvailability = {
  available: boolean;
  tesseractVersion?: string;
  pdftoppm?: boolean;
  languages: string[];
};

export type DetectScannedPagesOptions = {
  minDigitalChars?: number;
};

export type DetectScannedPagesResult = {
  totalPages: number;
  scannedPages: number[];
  digitalPages: number[];
};

export type OcrOptions = {
  pages?: number[];
  lang?: string;
  dpi?: number;
  force?: boolean;
  autoRotate?: boolean;
};

export type OcrResult = {
  bytes: Uint8Array;
  pagesProcessed: number[];
  pagesSkipped: number[];
  totalWords: number;
  averageConfidence: number;
  warnings: string[];
  language: string;
};

type Rotation = 0 | 90 | 180 | 270;

type TsvWord = {
  left: number;
  top: number;
  width: number;
  height: number;
  conf: number;
  text: string;
};

type TsvLine = {
  key: string;
  left: number;
  top: number;
  width: number;
  height: number;
  words: TsvWord[];
};

type ParsedTsv = {
  lines: TsvLine[];
  words: TsvWord[];
  avgConfidence: number;
};

type TextSegment = {
  text: string;
  left: number;
  width: number;
  lineTop: number;
  lineHeight: number;
};

type PdfjsModule = {
  getDocument(params: {
    data: Uint8Array;
    verbosity?: number;
    isEvalSupported?: boolean;
    standardFontDataUrl?: string;
    cMapUrl?: string;
  }): {
    promise: Promise<{
      numPages: number;
      getPage(pageNumber: number): Promise<{
        getTextContent(): Promise<{
          items: Array<{ str?: string }>;
        }>;
      }>;
    }>;
    destroy(): Promise<void>;
  };
};

// Process-level concurrency semaphore (max 2 concurrent OCR jobs).
let activeJobs = 0;
const waitQueue: Array<{ resolve: () => void; timer: ReturnType<typeof setTimeout> }> = [];

async function acquireJobSlot(): Promise<() => void> {
  if (activeJobs < MAX_CONCURRENT_OCR_JOBS) {
    activeJobs++;
  } else {
    if (waitQueue.length >= MAX_OCR_QUEUE_DEPTH) {
      throw new Error("OCR queue is full; try again shortly");
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const idx = waitQueue.indexOf(entry);
          if (idx !== -1) waitQueue.splice(idx, 1);
          reject(new Error("OCR queue wait timed out"));
        }, OCR_QUEUE_TIMEOUT_MS),
      };
      waitQueue.push(entry);
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waitQueue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    } else {
      activeJobs--;
    }
  };
}

let cachedPdfjs: Promise<PdfjsModule> | null = null;
let cachedStandardFontUrl: string | undefined;
let cachedCMapUrl: string | undefined;
let cachedFontBytes: Promise<Uint8Array> | null = null;

async function getPdfjs(): Promise<{
  pdfjs: PdfjsModule;
  standardFontDataUrl?: string;
  cMapUrl?: string;
}> {
  if (!cachedPdfjs) {
    cachedPdfjs = import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as Promise<PdfjsModule>;
    try {
      const req = createRequire(import.meta.url);
      const pkgDir = path.dirname(req.resolve("pdfjs-dist/package.json"));
      const stdDir = path.join(pkgDir, "standard_fonts");
      if (existsSync(stdDir)) cachedStandardFontUrl = `${stdDir}/`;
      const cmapDir = path.join(pkgDir, "cmaps");
      if (existsSync(cmapDir)) cachedCMapUrl = `${cmapDir}/`;
    } catch {
      // Optional asset paths; pdf.js still handles embedded fonts without them.
    }
  }
  return {
    pdfjs: await cachedPdfjs,
    standardFontDataUrl: cachedStandardFontUrl,
    cMapUrl: cachedCMapUrl,
  };
}

async function loadNotoSansBytes(): Promise<Uint8Array> {
  if (!cachedFontBytes) {
    cachedFontBytes = (async () => {
      const moduleDir = path.dirname(fileURLToPath(import.meta.url));
      const candidates = [
        path.resolve(moduleDir, "../fonts/NotoSans-Regular.ttf"),
        path.resolve(process.cwd(), "fonts/NotoSans-Regular.ttf"),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return new Uint8Array(await fsp.readFile(candidate));
        }
      }
      throw new Error("Could not locate fonts/NotoSans-Regular.ttf for OCR text embedding");
    })();
  }
  return cachedFontBytes;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function normalizeRotation(angle: number): Rotation {
  const r = (((Math.round(angle / 90) * 90) % 360) + 360) % 360;
  return r as Rotation;
}

async function runBinary(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(cmd, args, {
    timeout: opts.timeoutMs ?? SUBPROCESS_TIMEOUT_MS,
    env: opts.env ?? process.env,
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
    encoding: "utf8",
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export async function isOcrAvailable(): Promise<OcrAvailability> {
  const [tessResult, ppmResult] = await Promise.allSettled([
    runBinary("tesseract", ["--version"], { timeoutMs: AVAILABILITY_TIMEOUT_MS }),
    runBinary("pdftoppm", ["-v"], { timeoutMs: AVAILABILITY_TIMEOUT_MS }),
  ]);

  const pdftoppmOk = ppmResult.status === "fulfilled";
  if (tessResult.status !== "fulfilled") {
    return { available: false, pdftoppm: pdftoppmOk, languages: [] };
  }

  const versionOutput = `${tessResult.value.stdout}\n${tessResult.value.stderr}`;
  const tesseractVersion = versionOutput.match(/tesseract\s+v?([^\s\r\n]+)/i)?.[1];

  let languages: string[] = [];
  try {
    const langsOut = await runBinary("tesseract", ["--list-langs"], {
      timeoutMs: AVAILABILITY_TIMEOUT_MS,
    });
    const combined = `${langsOut.stdout}\n${langsOut.stderr}`;
    languages = combined
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("List of available languages") && line !== "osd");
  } catch {
    languages = [];
  }

  return {
    available: Boolean(pdftoppmOk && tesseractVersion),
    tesseractVersion,
    pdftoppm: pdftoppmOk,
    languages,
  };
}

export async function detectScannedPages(
  bytes: Uint8Array,
  opts?: DetectScannedPagesOptions,
): Promise<DetectScannedPagesResult> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("Input PDF bytes must be a non-empty Uint8Array");
  }
  const minDigitalChars = opts?.minDigitalChars ?? DEFAULT_MIN_DIGITAL_CHARS;
  if (!Number.isFinite(minDigitalChars) || minDigitalChars < 0) {
    throw new Error(`Invalid minDigitalChars: ${minDigitalChars}`);
  }

  const { pdfjs, standardFontDataUrl, cMapUrl } = await getPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: bytes.slice(),
    verbosity: 0,
    isEvalSupported: false,
    ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    ...(cMapUrl ? { cMapUrl } : {}),
  });

  try {
    const doc = await loadingTask.promise;
    const totalPages = doc.numPages;
    const inspectPages = Math.min(totalPages, MAX_SCAN_INSPECT_PAGES);
    const scannedPages: number[] = [];
    const digitalPages: number[] = [];

    for (let pageNum = 1; pageNum <= inspectPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      let charCount = 0;
      for (const item of content.items) {
        if (typeof item.str === "string" && item.str.length > 0) {
          charCount += item.str.replace(/\s+/g, "").length;
        }
      }
      if (charCount < minDigitalChars) {
        scannedPages.push(pageNum);
      } else {
        digitalPages.push(pageNum);
      }
    }

    return { totalPages, scannedPages, digitalPages };
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

function resolveLanguage(requested: string | undefined, installedLanguages: string[]): string {
  const installed = new Set(installedLanguages);
  if (installed.size === 0) {
    throw new Error("No Tesseract OCR languages are installed");
  }

  if (requested === undefined) {
    if (installed.has("eng") && installed.has("deu")) return "eng+deu";
    if (installed.has("eng")) return "eng";
    return installedLanguages[0]!;
  }

  const trimmed = requested.trim();
  if (!trimmed || !LANG_REGEX.test(trimmed)) {
    throw new Error(`Invalid OCR language specification: "${requested}"`);
  }

  const parts = trimmed.split("+");
  const deduped: string[] = [];
  for (const part of parts) {
    if (!installed.has(part)) {
      throw new Error(
        `OCR language "${part}" is not installed. Available languages: ${installedLanguages.join(", ")}`,
      );
    }
    if (!deduped.includes(part)) deduped.push(part);
  }
  return deduped.join("+");
}

function parsePgmHeader(buf: Buffer): {
  width: number;
  height: number;
  maxval: number;
  dataOffset: number;
} {
  let pos = 0;
  const tokens: string[] = [];

  const isWs = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

  while (tokens.length < 4 && pos < buf.length) {
    while (pos < buf.length) {
      const b = buf[pos]!;
      if (isWs(b)) {
        pos++;
      } else if (b === 0x23 /* '#' */) {
        while (pos < buf.length && buf[pos] !== 0x0a) pos++;
      } else {
        break;
      }
    }
    if (pos >= buf.length) break;
    const start = pos;
    while (pos < buf.length && !isWs(buf[pos]!) && buf[pos] !== 0x23) {
      pos++;
    }
    tokens.push(buf.subarray(start, pos).toString("ascii"));
  }

  if (tokens.length < 4 || tokens[0] !== "P5") {
    throw new Error(`Unsupported or corrupt PGM image (magic=${tokens[0] ?? "missing"})`);
  }

  const width = Number.parseInt(tokens[1]!, 10);
  const height = Number.parseInt(tokens[2]!, 10);
  const maxval = Number.parseInt(tokens[3]!, 10);

  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid PGM dimensions: ${tokens[1]}x${tokens[2]}`);
  }
  if (width * height > MAX_PGM_PIXELS) {
    throw new Error(`PGM dimensions exceed maximum pixel limit (${width}x${height})`);
  }
  if (!Number.isInteger(maxval) || maxval <= 0 || maxval > 255) {
    throw new Error(`Unsupported PGM maxval: ${tokens[3]}`);
  }
  if (pos >= buf.length || !isWs(buf[pos]!)) {
    throw new Error("Malformed PGM header terminator");
  }
  const dataOffset = pos + 1;
  if (buf.length < dataOffset + width * height) {
    throw new Error(
      `Truncated PGM data: expected ${dataOffset + width * height} bytes, got ${buf.length}`,
    );
  }

  return { width, height, maxval, dataOffset };
}

function rotatePgmBuffer(
  buf: Buffer,
  rot: 90 | 180 | 270,
): { buffer: Buffer; width: number; height: number } {
  const { width, height, maxval, dataOffset } = parsePgmHeader(buf);
  const newWidth = rot === 180 ? width : height;
  const newHeight = rot === 180 ? height : width;
  if (newWidth * newHeight > MAX_PGM_PIXELS) {
    throw new Error(`PGM dimensions exceed maximum pixel limit (${newWidth}x${newHeight})`);
  }
  const header = Buffer.from(`P5\n${newWidth} ${newHeight}\n${maxval}\n`, "ascii");
  const out = Buffer.allocUnsafe(header.length + newWidth * newHeight);
  header.copy(out, 0);

  const src = buf;
  const dstOffset = header.length;

  if (rot === 90) {
    for (let ny = 0; ny < newHeight; ny++) {
      const dstRow = dstOffset + ny * newWidth;
      for (let nx = 0; nx < newWidth; nx++) {
        out[dstRow + nx] = src[dataOffset + (height - 1 - nx) * width + ny]!;
      }
    }
  } else if (rot === 180) {
    for (let ny = 0; ny < newHeight; ny++) {
      const dstRow = dstOffset + ny * newWidth;
      const srcRow = dataOffset + (height - 1 - ny) * width;
      for (let nx = 0; nx < newWidth; nx++) {
        out[dstRow + nx] = src[srcRow + (width - 1 - nx)]!;
      }
    }
  } else {
    for (let ny = 0; ny < newHeight; ny++) {
      const dstRow = dstOffset + ny * newWidth;
      const srcCol = width - 1 - ny;
      for (let nx = 0; nx < newWidth; nx++) {
        out[dstRow + nx] = src[dataOffset + nx * width + srcCol]!;
      }
    }
  }

  return { buffer: out, width: newWidth, height: newHeight };
}

function parseTsv(tsv: string): ParsedTsv {
  const linesMap = new Map<string, TsvLine>();
  const words: TsvWord[] = [];

  const rows = tsv.split(/\r?\n/);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (!row || (i === 0 && row.startsWith("level\t"))) continue;
    const cols = row.split("\t");
    if (cols.length < 12) continue;

    const level = Number(cols[0]);
    const blockNum = cols[2];
    const parNum = cols[3];
    const lineNum = cols[4];
    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const width = Number(cols[8]);
    const height = Number(cols[9]);
    const conf = Number(cols[10]);

    if (
      !Number.isFinite(level) ||
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height)
    ) {
      continue;
    }

    const key = `${blockNum}:${parNum}:${lineNum}`;
    if (level === 4) {
      if (!linesMap.has(key)) {
        linesMap.set(key, { key, left, top, width, height, words: [] });
      }
      continue;
    }

    if (level === 5) {
      const text = cols.slice(11).join("\t").trim();
      if (!text || !Number.isFinite(conf) || conf < MIN_WORD_CONFIDENCE) continue;

      const word: TsvWord = { left, top, width, height, conf, text };
      words.push(word);

      let line = linesMap.get(key);
      if (!line) {
        line = { key, left, top, width, height, words: [] };
        linesMap.set(key, line);
      }
      line.words.push(word);
    }
  }

  const lines = [...linesMap.values()].filter((l) => l.words.length > 0);
  const avgConfidence =
    words.length > 0 ? words.reduce((sum, w) => sum + w.conf, 0) / words.length : 0;

  return { lines, words, avgConfidence };
}

function splitLineIntoSegments(line: TsvLine): TextSegment[] {
  const sorted = [...line.words].sort((a, b) => a.left - b.left);
  if (sorted.length === 0) return [];

  const lineHeight =
    line.height > 0 ? line.height : Math.max(...sorted.map((w) => w.height), 8);
  const gapThreshold = 1.5 * Math.max(lineHeight, 8);

  const groups: TsvWord[][] = [[sorted[0]!]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const next = sorted[i]!;
    const currentGroup = groups[groups.length - 1]!;
    const gap = next.left - (prev.left + prev.width);
    if (gap > gapThreshold) {
      groups.push([next]);
    } else {
      currentGroup.push(next);
    }
  }

  return groups.map((group) => {
    const segLeft = group[0]!.left;
    const segRight = Math.max(...group.map((w) => w.left + w.width));
    return {
      text: group.map((w) => w.text).join(" "),
      left: segLeft,
      width: Math.max(1, segRight - segLeft),
      lineTop: line.top,
      lineHeight,
    };
  });
}

async function runTesseractTsv(pgmPath: string, lang: string): Promise<ParsedTsv> {
  const { stdout } = await runBinary(
    "tesseract",
    [pgmPath, "stdout", "-l", lang, "--psm", "3", "tsv"],
    {
      timeoutMs: SUBPROCESS_TIMEOUT_MS,
      env: { ...process.env, OMP_THREAD_LIMIT: "1" },
    },
  );
  return parseTsv(stdout);
}

async function detectOsdRotation(
  pgmPath: string,
): Promise<{ rotate: 0 | 90 | 180 | 270; confidence: number } | null> {
  try {
    const { stdout, stderr } = await runBinary(
      "tesseract",
      [pgmPath, "stdout", "--psm", "0"],
      {
        timeoutMs: SUBPROCESS_TIMEOUT_MS,
        env: { ...process.env, OMP_THREAD_LIMIT: "1" },
      },
    );
    const out = `${stdout}\n${stderr}`;
    const rotMatch = out.match(/Rotate:\s*(\d+)/i);
    const confMatch = out.match(/Orientation confidence:\s*([\d.]+)/i);
    if (!rotMatch || !confMatch) return null;

    const rawRot = Number.parseInt(rotMatch[1]!, 10);
    const confidence = Number.parseFloat(confMatch[1]!);
    if (!Number.isFinite(confidence)) return null;

    if (rawRot === 0 || rawRot === 90 || rawRot === 180 || rawRot === 270) {
      return { rotate: rawRot, confidence };
    }
    return null;
  } catch {
    return null;
  }
}

async function rasterizePageToPgm(
  inputPdfPath: string,
  outPrefix: string,
  pageNum: number,
  dpi: number,
): Promise<{ pgmPath: string; buffer: Buffer; width: number; height: number }> {
  await runBinary(
    "pdftoppm",
    [
      "-gray",
      "-cropbox",
      "-r",
      String(dpi),
      "-f",
      String(pageNum),
      "-l",
      String(pageNum),
      "-singlefile",
      inputPdfPath,
      outPrefix,
    ],
    { timeoutMs: SUBPROCESS_TIMEOUT_MS },
  );
  const pgmPath = `${outPrefix}.pgm`;
  const stat = await fsp.stat(pgmPath);
  if (stat.size > MAX_PGM_FILE_BYTES) {
    throw new Error(`Rasterized PGM exceeds maximum file size (${stat.size} > ${MAX_PGM_FILE_BYTES})`);
  }
  const buffer = await fsp.readFile(pgmPath);
  const { width, height } = parsePgmHeader(buffer);
  return { pgmPath, buffer, width, height };
}

function sanitizeForFont(text: string, font: PDFFont, encodableCache: Map<string, boolean>): string {
  const normalized = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  let out = "";
  for (const ch of normalized) {
    let ok = encodableCache.get(ch);
    if (ok === undefined) {
      try {
        font.encodeText(ch);
        ok = true;
      } catch {
        ok = false;
      }
      encodableCache.set(ch, ok);
    }
    out += ok ? ch : " ";
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

function drawInvisibleOcrText(
  pdfPage: PDFPage,
  font: PDFFont,
  parsed: ParsedTsv,
  imgWidth: number,
  imgHeight: number,
  encodableCache: Map<string, boolean>,
): void {
  const segments = parsed.lines.flatMap(splitLineIntoSegments);
  if (segments.length === 0) return;

  const box = pdfPage.getCropBox();
  const x0 = box.x;
  const y0 = box.y;
  const x1 = box.x + box.width;
  const y1 = box.y + box.height;
  const rot = normalizeRotation(pdfPage.getRotation().angle);

  const displayW = rot === 90 || rot === 270 ? box.height : box.width;
  const displayH = rot === 90 || rot === 270 ? box.width : box.height;
  const sx = displayW / Math.max(1, imgWidth);
  const sy = displayH / Math.max(1, imgHeight);

  const fontKey = pdfPage.node.newFontDictionary(font.name, font.ref);
  const ops = [
    pushGraphicsState(),
    beginText(),
    setTextRenderingMode(TextRenderingMode.Invisible),
  ];

  let emitted = 0;
  for (const seg of segments) {
    const safeText = sanitizeForFont(seg.text, font, encodableCache);
    if (!safeText) continue;

    const fontSize = clamp(seg.lineHeight * sy * 0.85, 4, 72);
    const baselinePx = seg.lineTop + seg.lineHeight * 0.82;
    const dx = seg.left * sx;
    const dy = baselinePx * sy;
    const segWidthPt = seg.width * sx;
    const textWidthPt = font.widthOfTextAtSize(safeText, fontSize);
    const hScale = clamp(segWidthPt / Math.max(textWidthPt, 0.1), 0.25, 4.0);

    let a: number;
    let b: number;
    let c: number;
    let d: number;
    let px: number;
    let py: number;
    if (rot === 90) {
      a = 0;
      b = hScale;
      c = -1;
      d = 0;
      px = x0 + dy;
      py = y0 + dx;
    } else if (rot === 180) {
      a = -hScale;
      b = 0;
      c = 0;
      d = -1;
      px = x1 - dx;
      py = y0 + dy;
    } else if (rot === 270) {
      a = 0;
      b = -hScale;
      c = 1;
      d = 0;
      px = x1 - dy;
      py = y1 - dx;
    } else {
      a = hScale;
      b = 0;
      c = 0;
      d = 1;
      px = x0 + dx;
      py = y1 - dy;
    }

    ops.push(
      setFontAndSize(fontKey, fontSize),
      setTextMatrix(a, b, c, d, px, py),
      showText(font.encodeText(safeText)),
    );
    emitted++;
  }

  if (emitted === 0) return;
  ops.push(endText(), popGraphicsState());
  pdfPage.pushOperators(...ops);
}

function hasMostlyVerticalLines(parsed: ParsedTsv): boolean {
  const multiWordLines = parsed.lines.filter((line) => line.words.length >= 2);
  if (multiWordLines.length === 0) return false;
  const verticalCount = multiWordLines.filter((line) => line.height > line.width * 1.2).length;
  return verticalCount > multiWordLines.length / 2;
}

function isBetterPass(candidate: ParsedTsv, baseline: ParsedTsv): boolean {
  if (candidate.words.length === 0) return false;
  if (baseline.words.length === 0) return true;
  if (candidate.words.length > baseline.words.length) {
    return candidate.words.length * candidate.avgConfidence >= baseline.words.length * baseline.avgConfidence * 0.9;
  }
  if (candidate.words.length === baseline.words.length) {
    return candidate.avgConfidence > baseline.avgConfidence;
  }
  return candidate.avgConfidence > baseline.avgConfidence + 10 && candidate.words.length >= baseline.words.length * 0.85;
}

export async function ocrPdf(bytes: Uint8Array, opts?: OcrOptions): Promise<OcrResult> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("Input PDF bytes must be a non-empty Uint8Array");
  }

  const dpi = opts?.dpi ?? DEFAULT_DPI;
  if (!Number.isFinite(dpi) || dpi < 72 || dpi > 600) {
    throw new Error(`Invalid OCR DPI "${opts?.dpi}". Expected a number between 72 and 600.`);
  }

  const availability = await isOcrAvailable();
  if (!availability.available) {
    throw new Error(
      "Local OCR is unavailable: both `tesseract` and `pdftoppm` must be installed on the server.",
    );
  }

  const language = resolveLanguage(opts?.lang, availability.languages);
  const force = Boolean(opts?.force);
  const autoRotate = opts?.autoRotate !== false;

  const detection = await detectScannedPages(bytes);
  const digitalSet = new Set(detection.digitalPages);

  let candidatePages: number[];
  if (opts?.pages !== undefined) {
    if (!Array.isArray(opts.pages) || opts.pages.length === 0) {
      throw new Error("`pages` must be a non-empty array of 1-based page numbers");
    }
    const seen = new Set<number>();
    for (const p of opts.pages) {
      if (!Number.isInteger(p) || p < 1 || p > detection.totalPages) {
        throw new Error(`Invalid page number ${p}. Document has ${detection.totalPages} page(s).`);
      }
      seen.add(p);
    }
    candidatePages = [...seen].sort((a, b) => a - b);
    if (candidatePages.length > MAX_OCR_PAGES) {
      throw new Error(
        `OCR is capped at ${MAX_OCR_PAGES} pages per call (requested ${candidatePages.length}). Pass a \`pages\` subset of at most ${MAX_OCR_PAGES} pages.`,
      );
    }
  } else {
    const wouldProcess = force ? detection.totalPages : detection.scannedPages.length;
    if (wouldProcess > MAX_OCR_PAGES) {
      throw new Error(
        `Document has ${wouldProcess} pages requiring OCR, which exceeds the ${MAX_OCR_PAGES}-page per-call limit. Pass a \`pages\` subset of at most ${MAX_OCR_PAGES} pages.`,
      );
    }
    candidatePages = Array.from({ length: detection.totalPages }, (_, i) => i + 1);
  }

  const pagesToOcr: number[] = [];
  const pagesSkipped: number[] = [];
  for (const pageNum of candidatePages) {
    if (!force && digitalSet.has(pageNum)) {
      pagesSkipped.push(pageNum);
    } else {
      pagesToOcr.push(pageNum);
    }
  }

  if (pagesToOcr.length === 0) {
    return {
      bytes: bytes.slice(),
      pagesProcessed: [],
      pagesSkipped,
      totalWords: 0,
      averageConfidence: 0,
      warnings: [],
      language,
    };
  }

  const releaseSlot = await acquireJobSlot();
  let tempDir: string | null = null;

  try {
    tempDir = await fsp.mkdtemp(path.join(tmpdir(), "pdf-ocr-"));
    const inputPdfPath = path.join(tempDir, "input.pdf");
    await fsp.writeFile(inputPdfPath, bytes);

    const pdfDoc = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
    pdfDoc.registerFontkit(fontkit as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);

    let embeddedFont: PDFFont | null = null;
    const encodableCache = new Map<string, boolean>();
    const ensureFont = async (): Promise<PDFFont> => {
      if (!embeddedFont) {
        const fontBytes = await loadNotoSansBytes();
        embeddedFont = await pdfDoc.embedFont(fontBytes, { subset: true });
      }
      return embeddedFont;
    };

    const pagesProcessed: number[] = [];
    const warnings: string[] = [];
    let totalWords = 0;
    let weightedConfSum = 0;

    for (const pageNum of pagesToOcr) {
      const pdfPage = pdfDoc.getPage(pageNum - 1);
      const basePrefix = path.join(tempDir, `page-${pageNum}-${dpi}`);
      let raster = await rasterizePageToPgm(inputPdfPath, basePrefix, pageNum, dpi);
      let activePgmPath = raster.pgmPath;
      let activeWidth = raster.width;
      let activeHeight = raster.height;
      let appliedOsdRotation: 0 | 90 | 180 | 270 = 0;

      let bestPass = await runTesseractTsv(activePgmPath, language);

      if (autoRotate && (bestPass.words.length < 5 || bestPass.avgConfidence < 45 || hasMostlyVerticalLines(bestPass))) {
        const osd = await detectOsdRotation(activePgmPath);
        if (osd && osd.rotate !== 0 && osd.confidence >= 2.0) {
          const rotated = rotatePgmBuffer(raster.buffer, osd.rotate);
          const rotPgmPath = path.join(tempDir, `page-${pageNum}-${dpi}-rot${osd.rotate}.pgm`);
          await fsp.writeFile(rotPgmPath, rotated.buffer);
          const rotatedPass = await runTesseractTsv(rotPgmPath, language);

          const existingRot = normalizeRotation(pdfPage.getRotation().angle);
          pdfPage.setRotation(degrees(normalizeRotation(existingRot + osd.rotate)));
          appliedOsdRotation = osd.rotate;
          activePgmPath = rotPgmPath;
          activeWidth = rotated.width;
          activeHeight = rotated.height;
          bestPass = rotatedPass;
        }
      }

      if (dpi < RETRY_DPI && bestPass.words.length >= 3 && bestPass.avgConfidence < 65) {
        const hiPrefix = path.join(tempDir, `page-${pageNum}-${RETRY_DPI}`);
        const hiRaster = await rasterizePageToPgm(inputPdfPath, hiPrefix, pageNum, RETRY_DPI);
        let hiPgmPath = hiRaster.pgmPath;
        let hiWidth = hiRaster.width;
        let hiHeight = hiRaster.height;

        if (appliedOsdRotation !== 0) {
          const hiRotated = rotatePgmBuffer(hiRaster.buffer, appliedOsdRotation);
          hiPgmPath = path.join(tempDir, `page-${pageNum}-${RETRY_DPI}-rot${appliedOsdRotation}.pgm`);
          await fsp.writeFile(hiPgmPath, hiRotated.buffer);
          hiWidth = hiRotated.width;
          hiHeight = hiRotated.height;
        }

        const hiPass = await runTesseractTsv(hiPgmPath, language);
        if (isBetterPass(hiPass, bestPass)) {
          bestPass = hiPass;
          activeWidth = hiWidth;
          activeHeight = hiHeight;
        }
      }

      if (bestPass.words.length > 0) {
        const font = await ensureFont();
        drawInvisibleOcrText(pdfPage, font, bestPass, activeWidth, activeHeight, encodableCache);
        totalWords += bestPass.words.length;
        weightedConfSum += bestPass.avgConfidence * bestPass.words.length;
      } else {
        warnings.push(`Page ${pageNum}: no text recognized`);
      }

      pagesProcessed.push(pageNum);
    }

    const outBytes = await pdfDoc.save({ useObjectStreams: true });
    const averageConfidence = totalWords > 0 ? Math.round((weightedConfSum / totalWords) * 100) / 100 : 0;

    return {
      bytes: outBytes,
      pagesProcessed,
      pagesSkipped,
      totalWords,
      averageConfidence,
      warnings,
      language,
    };
  } finally {
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    releaseSlot();
  }
}
