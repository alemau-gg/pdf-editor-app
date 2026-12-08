import {
  BlendMode,
  PDFDocument,
  PDFFont,
  PDFPage,
  StandardFonts,
  clip,
  degrees,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
} from "pdf-lib";
import type { Component, Page, PdfDoc, Rotation, WatermarkConfig } from "./types.ts";

/**
 * Turn a doc back into a PDF. Runs in the browser (Download) and in Node (the
 * MCP export tool) off the same code: pdf-lib is pure JS.
 *
 * The original pages are copied as-is (vectors, fonts, links stay intact);
 * the edits are drawn on top. Pages can be reordered, rotated, dropped, or
 * added blank.
 */
export async function docToPdf(doc: PdfDoc, source?: Uint8Array | null): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  out.setTitle(doc.title);
  out.setProducer("Langdock PDF editor");
  const src = source?.length ? await PDFDocument.load(source, { ignoreEncryption: true, updateMetadata: false }) : null;
  const fonts = new FontCache(out);

  for (const page of doc.pages) {
    let target: PDFPage;
    let total: Rotation = 0;
    if (src && page.sourceIndex >= 0 && page.sourceIndex < src.getPageCount()) {
      const [copied] = await out.copyPages(src, [page.sourceIndex]);
      target = out.addPage(copied!);
      const intrinsic = normalizeRotation(copied!.getRotation().angle);
      total = normalizeRotation(intrinsic + page.rotation);
      target.setRotation(degrees(total));
    } else {
      // Blank pages are created in their displayed orientation; nothing to rotate.
      target = out.addPage([page.width, page.height]);
      const bg = parseColor(page.background);
      if (bg && (bg.r < 0.999 || bg.g < 0.999 || bg.b < 0.999)) {
        target.drawRectangle({ x: 0, y: 0, width: page.width, height: page.height, color: rgb(bg.r, bg.g, bg.b) });
      }
    }
    const box = target.getCropBox();
    const space = new DisplaySpace(total, box.x, box.y, box.x + box.width, box.y + box.height);
    for (const component of page.components) {
      await drawComponent(target, component, space, fonts, out, page);
    }
    if (doc.watermark?.text?.trim()) {
      await drawWatermark(target, doc.watermark, space, fonts);
    }
  }
  return out.save({ useObjectStreams: true });
}

export const exportPdf = docToPdf;

async function drawWatermark(
  page: PDFPage,
  watermark: WatermarkConfig,
  space: DisplaySpace,
  fonts: FontCache,
) {
  const rawText = watermark.text?.trim();
  if (!rawText) return;

  const font = await fonts.get(700);
  const sanitized = sanitize(rawText, font).trim();
  if (!sanitized) return;

  const lines = sanitized.split("\n");
  const rawSize = watermark.fontSize ?? 48;
  const fontSize = Math.max(6, Math.min(300, Number.isFinite(rawSize) ? rawSize : 48));
  const rawOpacity = watermark.opacity ?? 0.18;
  const opacity = Math.max(0, Math.min(1, Number.isFinite(rawOpacity) ? rawOpacity : 0.18));
  if (opacity <= 0) return;

  const color = parseColor(watermark.color ?? "#64748b") ?? { r: 100 / 255, g: 116 / 255, b: 139 / 255, a: 1 };
  const displayAngle = Number.isFinite(watermark.angle) ? watermark.angle! : -35;
  const pdfAngle = space.rotation - displayAngle;
  const rad = (pdfAngle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const box = page.getCropBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  const capHeight = font.heightAtSize(fontSize, { descender: false }) || fontSize * 0.72;
  const lineHeight = fontSize * 1.2;
  const totalHeight = capHeight + (lines.length - 1) * lineHeight;
  const rotate = degrees(pdfAngle);

  lines.forEach((line, index) => {
    if (!line) return;
    const lineWidth = font.widthOfTextAtSize(line, fontSize);
    const localX = -lineWidth / 2;
    const localY = totalHeight / 2 - capHeight - index * lineHeight;
    const x = cx + localX * cos - localY * sin;
    const y = cy + localX * sin + localY * cos;
    page.drawText(line, {
      x,
      y,
      size: fontSize,
      font,
      rotate,
      color: rgb(color.r, color.g, color.b),
      opacity: color.a * opacity,
    });
  });
}

function normalizeRotation(angle: number): Rotation {
  const r = ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
  return r as Rotation;
}

/**
 * Maps the editor's top-left display coordinates (which already include the
 * page's rotation, as pdf.js renders it) into PDF user space, and gives the
 * rotation each drawing needs so it reads upright on screen.
 */
class DisplaySpace {
  constructor(
    readonly rotation: Rotation,
    private readonly x0: number,
    private readonly y0: number,
    private readonly x1: number,
    private readonly y1: number,
  ) {}

  point(dx: number, dy: number): { x: number; y: number } {
    switch (this.rotation) {
      case 90:
        return { x: this.x0 + dy, y: this.y0 + dx };
      case 180:
        return { x: this.x1 - dx, y: this.y0 + dy };
      case 270:
        return { x: this.x1 - dy, y: this.y1 - dx };
      default:
        return { x: this.x0 + dx, y: this.y1 - dy };
    }
  }

  /** pdf-lib anchors drawings at their bottom-left and rotates around it. */
  anchor(x: number, y: number, _w: number, h: number): { x: number; y: number } {
    return this.point(x, y + h);
  }

  /** Axis-aligned PDF bounds of a display box (for clipping). */
  bounds(x: number, y: number, w: number, h: number): { x: number; y: number; width: number; height: number } {
    const corners = [this.point(x, y), this.point(x + w, y), this.point(x, y + h), this.point(x + w, y + h)];
    const xs = corners.map((c) => c.x);
    const ys = corners.map((c) => c.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
  }
}

class FontCache {
  private regular?: PDFFont;
  private bold?: PDFFont;
  constructor(private readonly doc: PDFDocument) {}
  async get(weight: number): Promise<PDFFont> {
    if (weight >= 600) {
      this.bold ??= await this.doc.embedFont(StandardFonts.HelveticaBold);
      return this.bold;
    }
    this.regular ??= await this.doc.embedFont(StandardFonts.Helvetica);
    return this.regular;
  }
}

async function drawComponent(
  page: PDFPage,
  component: Component,
  space: DisplaySpace,
  fonts: FontCache,
  doc: PDFDocument,
  source: Page,
) {
  const rotate = degrees(space.rotation);
  const { x, y, width, height } = component;
  if (component.type === "rect") {
    const fill = component.background ? parseColor(component.background) : null;
    const border = component.border ? parseBorder(component.border) : null;
    if (!fill && !border) return;
    const anchor = space.anchor(x, y, width, height);
    page.drawRectangle({
      x: anchor.x,
      y: anchor.y,
      width,
      height,
      rotate,
      color: fill ? rgb(fill.r, fill.g, fill.b) : undefined,
      opacity: fill ? fill.a * component.opacity : undefined,
      borderColor: border ? rgb(border.color.r, border.color.g, border.color.b) : undefined,
      borderWidth: border?.width,
      borderOpacity: border ? border.color.a * component.opacity : undefined,
      blendMode: component.blend === "multiply" ? BlendMode.Multiply : undefined,
    });
    return;
  }

  if (component.type === "image") {
    const image = await embedImage(doc, component.src ?? "");
    if (!image) return;
    const fit = component.objectFit ?? "contain";
    let dw = width;
    let dh = height;
    if (fit !== "fill") {
      const scale =
        fit === "cover" ? Math.max(width / image.width, height / image.height) : Math.min(width / image.width, height / image.height);
      dw = image.width * scale;
      dh = image.height * scale;
    }
    const dx = x + (width - dw) / 2;
    const dy = y + (height - dh) / 2;
    const anchor = space.anchor(dx, dy, dw, dh);
    const clipped = fit === "cover";
    if (clipped) {
      const b = space.bounds(x, y, width, height);
      page.pushOperators(pushGraphicsState(), rectangle(b.x, b.y, b.width, b.height), clip(), endPath());
    }
    page.drawImage(image, { x: anchor.x, y: anchor.y, width: dw, height: dh, rotate, opacity: component.opacity });
    if (clipped) page.pushOperators(popGraphicsState());
    return;
  }

  // Text: wrap to the box like the editor does, Helvetica for Helvetica.
  const size = component.fontSize ?? 12;
  const font = await fonts.get(component.fontWeight ?? 400);
  const lineHeight = (component.lineHeight ?? 1.25) * size;
  const pad = component.padding ?? 0;
  const color = parseColor(component.color ?? "#111111") ?? { r: 0.07, g: 0.07, b: 0.07, a: 1 };
  const lines = wrap(sanitize(component.text ?? "", font), font, size, Math.max(1, width - 2 * pad));
  // Baseline sits at half-leading + ascent inside each line box; 0.93em is
  // where Helvetica/Arial land in browsers at the editor's line-height.
  lines.forEach((line, index) => {
    const lineWidth = font.widthOfTextAtSize(line, size);
    let lx = x + pad;
    if (component.textAlign === "center") lx = x + (width - lineWidth) / 2;
    else if (component.textAlign === "right") lx = x + width - pad - lineWidth;
    const by = y + pad + index * lineHeight + (lineHeight - size) / 2 + size * 0.78;
    if (by - size > source.height + 1) return;
    const p = space.point(lx, by);
    page.drawText(line, {
      x: p.x,
      y: p.y,
      size,
      font,
      rotate,
      color: rgb(color.r, color.g, color.b),
      opacity: color.a * component.opacity,
    });
  });
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/(\s+)/).filter((w) => w.length);
    let line = "";
    for (const word of words) {
      const candidate = line + word;
      if (line && font.widthOfTextAtSize(candidate.trimEnd(), size) > maxWidth && word.trim()) {
        out.push(line.trimEnd());
        line = word.trimStart();
      } else {
        line = candidate;
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

/** Standard fonts are WinAnsi only; swap what they cannot encode. */
function sanitize(text: string, font: PDFFont): string {
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ")) {
    if (ch === "\n") {
      out += ch;
      continue;
    }
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += ch === "\u00a0" ? " " : "?";
    }
  }
  return out;
}

async function embedImage(doc: PDFDocument, src: string) {
  const match = src.match(/^data:image\/(png|jpeg|jpg);base64,(.+)$/i);
  if (!match) return null;
  const bytes = base64ToBytes(match[2]!);
  try {
    return match[1]!.toLowerCase() === "png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } catch {
    return null;
  }
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(base64, "base64"));
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type Rgba = { r: number; g: number; b: number; a: number };

export function parseColor(value: string): Rgba | null {
  const v = value.trim().toLowerCase();
  if (v === "transparent" || v === "none" || !v) return null;
  let m = v.match(/^#([0-9a-f]{3,4})$/);
  if (m) {
    const [r, g, b, a] = m[1]!.split("").map((c) => Number.parseInt(c + c, 16) / 255);
    return { r: r!, g: g!, b: b!, a: a ?? 1 };
  }
  m = v.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/);
  if (m) {
    const n = Number.parseInt(m[1]!, 16);
    return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: m[2] ? Number.parseInt(m[2], 16) / 255 : 1 };
  }
  m = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (m) {
    return { r: Number(m[1]) / 255, g: Number(m[2]) / 255, b: Number(m[3]) / 255, a: m[4] == null ? 1 : Number(m[4]) };
  }
  if (v === "white") return { r: 1, g: 1, b: 1, a: 1 };
  if (v === "black") return { r: 0, g: 0, b: 0, a: 1 };
  return null;
}

function parseBorder(value: string): { width: number; color: Rgba } | null {
  const width = Number.parseFloat(value);
  const colorText = value.match(/(#[0-9a-f]{3,8}|rgba?\([^)]*\))/i)?.[1];
  const color = colorText ? parseColor(colorText) : null;
  if (!Number.isFinite(width) || width <= 0 || !color) return null;
  return { width, color };
}
