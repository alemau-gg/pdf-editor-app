import * as pdfjs from "pdfjs-dist";
import * as pdfjsWorker from "pdfjs-dist/build/pdf.worker.mjs";
import type { Rotation } from "./types.ts";

// The app is one self-contained HTML file inside the host's sandboxed iframe
// (opaque origin): no same-origin URL to load a real Worker from. pdf.js runs
// its worker code on the main thread when it finds the module here.
(globalThis as unknown as { pdfjsWorker?: unknown }).pdfjsWorker = pdfjsWorker;

// pdf.js 6 uses the ES2026 Map/WeakMap "upsert" methods; polyfill for
// browsers (and host webviews) that do not ship them yet.
for (const proto of [Map.prototype, WeakMap.prototype] as unknown as Array<Record<string, unknown>>) {
  if (typeof proto.getOrInsert !== "function") {
    proto.getOrInsert = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (!this.has(key)) this.set(key, value);
      return this.get(key);
    };
  }
  if (typeof proto.getOrInsertComputed !== "function") {
    proto.getOrInsertComputed = function (this: Map<unknown, unknown>, key: unknown, compute: (key: unknown) => unknown) {
      if (!this.has(key)) this.set(key, compute(key));
      return this.get(key);
    };
  }
}

export type TextItem = {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** pt */
  fontSize: number;
  bold: boolean;
};

export type PageBitmap = { url: string; width: number; height: number; scale: number };

const MAX_SIDE = 2600;

/** A loaded original PDF: renders pages and reads their text, in display pt. */
export class PdfSource {
  private readonly bitmaps = new Map<string, Promise<PageBitmap>>();
  private readonly text = new Map<string, Promise<TextItem[]>>();

  private constructor(private readonly doc: pdfjs.PDFDocumentProxy) {}

  static async load(bytes: Uint8Array): Promise<PdfSource> {
    const doc = await pdfjs.getDocument({ data: bytes }).promise;
    return new PdfSource(doc);
  }

  get pageCount(): number {
    return this.doc.numPages;
  }

  /** Rendered page (cached per page + rotation) as a PNG data URL. */
  render(sourceIndex: number, rotation: Rotation): Promise<PageBitmap> {
    const key = `${sourceIndex}:${rotation}`;
    let pending = this.bitmaps.get(key);
    if (!pending) {
      pending = this.renderPage(sourceIndex, rotation);
      this.bitmaps.set(key, pending);
    }
    return pending;
  }

  private async renderPage(sourceIndex: number, rotation: Rotation): Promise<PageBitmap> {
    const page = await this.doc.getPage(sourceIndex + 1);
    const base = page.getViewport({ scale: 1, rotation: page.rotate + rotation });
    const scale = Math.min(2, MAX_SIDE / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale, rotation: page.rotate + rotation });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, canvas, viewport }).promise;
    return { url: canvas.toDataURL("image/png"), width: base.width, height: base.height, scale };
  }

  /** Text runs of a page, merged into lines, in display coordinates. */
  textItems(sourceIndex: number, rotation: Rotation): Promise<TextItem[]> {
    const key = `${sourceIndex}:${rotation}`;
    let pending = this.text.get(key);
    if (!pending) {
      pending = this.readText(sourceIndex, rotation);
      this.text.set(key, pending);
    }
    return pending;
  }

  private async readText(sourceIndex: number, rotation: Rotation): Promise<TextItem[]> {
    const page = await this.doc.getPage(sourceIndex + 1);
    const viewport = page.getViewport({ scale: 1, rotation: page.rotate + rotation });
    const content = await page.getTextContent();
    const items: TextItem[] = [];
    for (const raw of content.items) {
      if (!("str" in raw) || !raw.str.trim()) continue;
      const [a, b, c, d, e, f] = raw.transform as [number, number, number, number, number, number];
      const w = raw.width;
      const h = raw.height || Math.hypot(c, d);
      if (w <= 0 || h <= 0) continue;
      const style = content.styles[raw.fontName];
      const ascent = style?.ascent || 0.8;
      const descent = style?.descent || -0.2;
      const lx = Math.hypot(a, b) || 1;
      const ly = Math.hypot(c, d) || 1;
      const ux = [a / lx, b / lx];
      const uy = [c / ly, d / ly];
      // Glyph box in user space: along the baseline for the width, and from
      // descent to ascent for the height. Then into the rotated viewport.
      const corners = [
        [e + uy[0]! * descent * h, f + uy[1]! * descent * h],
        [e + ux[0]! * w + uy[0]! * descent * h, f + ux[1]! * w + uy[1]! * descent * h],
        [e + uy[0]! * ascent * h, f + uy[1]! * ascent * h],
        [e + ux[0]! * w + uy[0]! * ascent * h, f + ux[1]! * w + uy[1]! * ascent * h],
      ].map(([px, py]) => {
        // pdf.js 6 transforms in place.
        const point: [number, number] = [px!, py!];
        pdfjs.Util.applyTransform(point, viewport.transform);
        return point;
      });
      const xs = corners.map((p) => p[0]);
      const ys = corners.map((p) => p[1]);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      items.push({
        text: raw.str,
        x,
        y,
        width: Math.max(...xs) - x,
        height: Math.max(...ys) - y,
        fontSize: h,
        bold: /bold|black|heavy|semibold|demi/i.test(`${style?.fontFamily ?? ""} ${raw.fontName}`),
      });
    }
    return mergeLines(items);
  }
}

/** pdf.js splits text into fragments; the editor wants one item per line. */
function mergeLines(items: TextItem[]): TextItem[] {
  const sorted = [...items].sort((p, q) => p.y - q.y || p.x - q.x);
  const lines: TextItem[] = [];
  for (const item of sorted) {
    const last = lines[lines.length - 1];
    if (last) {
      const sameLine = Math.abs(item.y + item.height / 2 - (last.y + last.height / 2)) < Math.min(item.height, last.height) * 0.5;
      const gap = item.x - (last.x + last.width);
      if (sameLine && gap > -item.height * 0.3 && gap < item.height * 0.9) {
        const space = gap > item.height * 0.12 && !last.text.endsWith(" ") && !item.text.startsWith(" ") ? " " : "";
        const right = Math.max(last.x + last.width, item.x + item.width);
        const top = Math.min(last.y, item.y);
        const bottom = Math.max(last.y + last.height, item.y + item.height);
        last.text += space + item.text;
        last.width = right - last.x;
        last.y = top;
        last.height = bottom - top;
        last.fontSize = Math.max(last.fontSize, item.fontSize);
        last.bold = last.bold || item.bold;
        continue;
      }
    }
    lines.push({ ...item });
  }
  return lines.map((line) => ({ ...line, text: line.text.replace(/\s+/g, " ").trim() })).filter((line) => line.text);
}

/** Rasterise any image the browser can decode into PNG (SVG, WebP, GIF…). */
export async function toPngDataUrl(file: File | Blob, maxSide = 2000): Promise<string> {
  if (file.type === "image/png" || file.type === "image/jpeg") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Could not decode image"));
      img.src = url;
    });
    const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight, 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}
