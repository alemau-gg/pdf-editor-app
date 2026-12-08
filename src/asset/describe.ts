import type { AssetDoc, Block, ImportReport, OpResult } from "./types.ts";

export interface DescribedTextBlock {
  name: string;
  type: "text";
  x: number;
  y: number;
  width: number;
  height: number;
  fontName: string;
  fontSize: number;
  fontColor: string;
  lineHeight: number;
  alignment: string;
  verticalAlignment: string;
  characterSpacing?: number;
  opacity?: number;
  rotate?: number;
  text: string;
}

export interface DescribedImageBlock {
  name: string;
  type: "image";
  x: number;
  y: number;
  width: number;
  height: number;
  opacity?: number;
  rotate?: number;
  image: { mime: string; bytes: number };
}

export type DescribedBlock = DescribedTextBlock | DescribedImageBlock;

export interface DescribedPage {
  page: number;
  width: number;
  height: number;
  blocks: DescribedBlock[];
}

export interface DescribedAsset {
  [key: string]: unknown;
  docId: string;
  title: string;
  version: number;
  updatedAt: string;
  lastEditedBy: AssetDoc["lastEditedBy"];
  origin: AssetDoc["origin"];
  pages: DescribedPage[];
}

const DATA_URL_HEADER_RE = /^data:([^;,]+);base64,(.*)$/is;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function fmt1(value: number): string {
  return round1(value).toFixed(1);
}

/** Extract mime type and decoded byte count from an image data URL without returning base64. */
export function inspectImageDataUrl(dataUrl: string): { mime: string; bytes: number } {
  const match = DATA_URL_HEADER_RE.exec(dataUrl);
  if (!match) return { mime: "application/octet-stream", bytes: 0 };
  const mime = match[1]!.toLowerCase();
  const payload = match[2]!.replace(/\s+/g, "");
  return { mime, bytes: Buffer.byteLength(payload, "base64") };
}

function describeBlock(block: Block): { line: string; structured: DescribedBlock } {
  const x = round1(block.position.x);
  const y = round1(block.position.y);
  const width = round1(block.width);
  const height = round1(block.height);
  const geom = `(${fmt1(x)}, ${fmt1(y)}) ${fmt1(width)}×${fmt1(height)} mm`;

  if (block.type === "text") {
    const extras: string[] = [];
    if (block.characterSpacing !== undefined && block.characterSpacing !== 0) {
      extras.push(`cs=${block.characterSpacing}`);
    }
    if (block.opacity !== undefined && block.opacity !== 1) {
      extras.push(`opacity=${block.opacity}`);
    }
    if (block.rotate !== undefined && block.rotate !== 0) {
      extras.push(`rot=${block.rotate}°`);
    }
    const extraStr = extras.length ? ` ${extras.join(" ")}` : "";
    const line = `- ${block.name} [text] ${geom} | ${block.fontName} ${block.fontSize}pt ${block.fontColor} ${block.alignment}/${block.verticalAlignment} lh=${block.lineHeight}${extraStr} | ${JSON.stringify(block.content)}`;
    const structured: DescribedTextBlock = {
      name: block.name,
      type: "text",
      x,
      y,
      width,
      height,
      fontName: block.fontName,
      fontSize: block.fontSize,
      fontColor: block.fontColor,
      lineHeight: block.lineHeight,
      alignment: block.alignment,
      verticalAlignment: block.verticalAlignment,
      ...(block.characterSpacing !== undefined ? { characterSpacing: block.characterSpacing } : {}),
      ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
      ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
      text: block.content,
    };
    return { line, structured };
  }

  const image = inspectImageDataUrl(block.content);
  const line = `- ${block.name} [image] ${geom} | ${image.mime}, ${image.bytes} bytes`;
  const structured: DescribedImageBlock = {
    name: block.name,
    type: "image",
    x,
    y,
    width,
    height,
    ...(block.opacity !== undefined ? { opacity: block.opacity } : {}),
    ...(block.rotate !== undefined ? { rotate: block.rotate } : {}),
    image,
  };
  return { line, structured };
}

/** Complete, compact description of an asset for `get_asset` (never includes base64). */
export function describeAsset(doc: AssetDoc): { text: string; structured: DescribedAsset } {
  const lines: string[] = [
    `docId: ${doc.id} | title: ${doc.title} | version: ${doc.version} | lastEditedBy: ${doc.lastEditedBy}`,
  ];
  const pages: DescribedPage[] = [];

  for (let index = 0; index < doc.pages.length; index++) {
    const page = doc.pages[index]!;
    const pageNum = index + 1;
    lines.push(`Page ${pageNum} (${fmt1(page.width)}×${fmt1(page.height)} mm):`);
    const blocks: DescribedBlock[] = [];
    if (page.blocks.length === 0) {
      lines.push("- (no editable blocks)");
    } else {
      for (const block of page.blocks) {
        const described = describeBlock(block);
        lines.push(described.line);
        blocks.push(described.structured);
      }
    }
    pages.push({
      page: pageNum,
      width: round1(page.width),
      height: round1(page.height),
      blocks,
    });
  }

  return {
    text: lines.join("\n"),
    structured: {
      docId: doc.id,
      title: doc.title,
      version: doc.version,
      updatedAt: doc.updatedAt,
      lastEditedBy: doc.lastEditedBy,
      origin: doc.origin,
      pages,
    },
  };
}

/** Short summary for `open_asset_editor` in design mode. */
export function describeOpenAsset(doc: AssetDoc, report?: ImportReport, reopened = false): string {
  const lines: string[] = [];
  if (reopened) {
    lines.push(`Reopened "${doc.title}" in design mode.`);
  } else if (doc.origin === "embedded-source") {
    lines.push(`Opened "${doc.title}" in design mode (restored the editable source saved in this PDF).`);
  } else {
    lines.push(`Opened "${doc.title}" in design mode.`);
  }
  lines.push(`docId: ${doc.id} | mode: design | version: ${doc.version}`);

  for (let index = 0; index < doc.pages.length; index++) {
    const page = doc.pages[index]!;
    let textCount = 0;
    let imageCount = 0;
    for (const block of page.blocks) {
      if (block.type === "text") textCount++;
      else imageCount++;
    }
    lines.push(
      `Page ${index + 1} (${fmt1(page.width)}×${fmt1(page.height)} mm): ${textCount} text block${textCount === 1 ? "" : "s"}, ${imageCount} image${imageCount === 1 ? "" : "s"}`,
    );
  }

  if (report?.fonts.length) {
    const mappings = report.fonts.map((f) =>
      f.exact ? `${f.pdfFont} → ${f.fontKey} (exact)` : `${f.pdfFont} → ${f.fontKey} (fallback)`,
    );
    lines.push(`Fonts: ${mappings.join("; ")}`);
  }

  if (report?.warnings.length) {
    lines.push(`Warnings: ${report.warnings.join(" | ")}`);
  }

  lines.push("Call get_asset to read blocks and current version before calling apply_asset_edits.");
  return lines.join("\n");
}

/** Short summary when `open_asset_editor` falls back to touch-up mode. */
export function describeTouchupFallback(docId: string, title: string, pageCount: number, report: ImportReport): string {
  const lines = [
    `Opened "${title}" in touch-up mode (${pageCount} page${pageCount === 1 ? "" : "s"}).`,
    `docId: ${docId} | mode: touchup`,
    `Fallback reason: ${report.reason ?? "PDF could not be imported into design mode."}`,
  ];
  if (report.warnings.length) {
    lines.push(`Warnings: ${report.warnings.join(" | ")}`);
  }
  return lines.join("\n");
}

/** Per-op report for `apply_asset_edits`. */
export function describeApplyResults(doc: AssetDoc, results: OpResult[], changed: boolean): string {
  const applied = results.filter((r) => r.ok).length;
  const rejected = results.length - applied;
  const lines: string[] = [`version: ${doc.version} (${applied} applied, ${rejected} rejected)`];
  for (const r of results) {
    const target = r.block ? ` ${r.block}` : "";
    lines.push(
      r.ok
        ? `${r.index}. ${r.op}${target}: applied`
        : `${r.index}. ${r.op}${target}: rejected: ${r.message ?? "invalid op"}`,
    );
  }
  lines.push(
    changed
      ? "The user sees the change live in the open editor."
      : "No effective changes were made; the open editor is unchanged.",
  );
  return lines.join("\n");
}
