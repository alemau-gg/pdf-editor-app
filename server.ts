import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { budgeted, toolMeta, touchupSummary, toolFailure } from "./src/model-protocol.ts";
import { snapshotPdf, snapshotSchema } from "./src/visual-snapshot.ts";
import { checkVersion, VersionConflictError, MissingVersionError } from "./src/versions.ts";
import { diagnoseAssetPage, diagnoseTouchupPage } from "./src/asset/diagnostics.ts";
import { inspectTouchup } from "./src/pdf-text-search.ts";
import { detectScannedPages } from "./src/ocr/scanned.ts";
import type { McpUiResourceCsp, McpUiResourceMeta } from "@modelcontextprotocol/ext-apps";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
// zod v4 API: `.meta({ format: "file" })` is how Langdock detects file inputs.
import { z } from "zod/v4";
import { describeApplyResults, describeAsset, describeOpenAsset, describeTouchupFallback } from "./src/asset/describe.ts";
import { MAX_OP_IMAGE_BYTES, MAX_OP_IMAGES_PER_CALL, MAX_OP_IMAGES_TOTAL_BYTES, type DecodedOpImage } from "./src/asset/ops.ts";
import { assetStore } from "./src/asset/store.ts";
import type { AssetDoc, OpResult } from "./src/asset/types.ts";
import { base64DecodedLength } from "./src/asset/validate.ts";

export { MAX_OP_IMAGE_BYTES, MAX_OP_IMAGES_PER_CALL, MAX_OP_IMAGES_TOTAL_BYTES };
import { isOcrAvailable, ocrPdf } from "./src/ocr.ts";
import { compressPdf, formatBytes } from "./src/pdf-compress.ts";
import { docToPdf, rasterizedPages } from "./src/pdf-export.ts";
import { inspectPdfForms } from "./src/pdf-forms.ts";
import { describeIndices, parseRanges, splitAfter } from "./src/pdf-pages.ts";
import { docStore, validatePdfDoc, MAX_PDF_BYTES, titleFromFileName } from "./src/store.ts";
import { applyTouchupOps, pdfEditOpSchema } from "./src/touchup-ops.ts";
import { type PdfDoc, docSummary, fileSlug } from "./src/types.ts";
const rootDir = path.dirname(fileURLToPath(import.meta.url));
const EDITOR_URI = "ui://pdf-editor/editor.html";
const BASE_URL_MARKER = 'window.__CANVAS_BASE__=""';

export function docFileUri(docId: string): string {
  return `file:///pdf/${docId}.pdf`;
}

export function assetFileUri(docId: string, clean = false): string {
  return clean ? `file:///asset/${docId}-clean.pdf` : `file:///asset/${docId}.pdf`;
}

const docSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  source: z.enum(["sample", "user", "agent"]).optional(),
  updatedAt: z.string().optional(),
  fileName: z.string().optional(),
  hasSource: z.boolean().optional(),
  watermark: z.record(z.string(), z.unknown()).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  headerFooter: z.record(z.string(), z.unknown()).nullable().optional(),
  formValues: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
  flattenForms: z.boolean().optional(),
  pages: z.array(z.record(z.string(), z.unknown())),
});

/**
 * Langdock file input. When a user attaches a PDF in chat and the model
 * references it, Langdock resolves it into this object before the call
 * reaches us (docs: "File Input in MCP Tools").
 */
const fileSchema = z
  .object({
    fileName: z.string(),
    mimeType: z.string(),
    base64: z.string(),
    size: z.number().optional(),
  })
  .describe("The PDF the user attached in chat. Always use this for attachments (reference the attached file here).")
  .meta({ format: "file" });

const imageFileSchema = z
  .object({
    fileName: z.string(),
    mimeType: z.string(),
    base64: z.string(),
    size: z.number().optional(),
  })
  .describe("An image attached in chat (JPEG or PNG only).")
  .meta({ format: "file" });

type FileInput = z.infer<typeof fileSchema>;

const docIdSchema = z
  .string()
  .describe("Document id returned by open_pdf_editor or open_asset_editor (shown in its result as `docId`).");

const assetDocIdSchema = z.string().describe("Asset id returned by open_asset_editor (shown in its result as `docId`).");

const textStyleSchema = z
  .object({
    rotate: z.number().optional(),
    fontName: z
      .string()
      .optional()
      .describe("Font key from the server font registry, e.g. NotoSans-Regular or NotoSans-Bold (text/date/time)."),
    fontSize: z.number().optional().describe("Font size in pt (1–400, text/date/time)."),
    fontColor: z.string().optional().describe("Hex colour as #rrggbb or #rgb (text/date/time)."),
    lineHeight: z.number().optional().describe("Line height multiplier (> 0, text)."),
    alignment: z.enum(["left", "center", "right", "justify"]).optional().describe("Horizontal alignment (text/date/time)."),
    verticalAlignment: z.enum(["top", "middle", "bottom"]).optional().describe("Vertical text alignment (text)."),
    characterSpacing: z.number().optional().describe("Extra letter spacing in pt (text/date/time)."),
    opacity: z.number().optional().describe("Opacity between 0 and 1 (all styled blocks)."),
    borderWidth: z.number().optional().describe("Border width in mm >= 0 (rectangle/ellipse)."),
    borderColor: z.string().optional().describe("Border hex colour #rrggbb/#rgb or empty string for none (rectangle/ellipse)."),
    color: z
      .string()
      .optional()
      .describe(
        "Fill hex colour #rrggbb/#rgb or empty string for transparent (rectangle/ellipse), line colour (line), or check colour (checkbox/radioGroup).",
      ),
    radius: z.number().optional().describe("Corner radius in mm >= 0 (rectangle/ellipse)."),
    backgroundColor: z
      .string()
      .optional()
      .describe("Background hex colour #rrggbb/#rgb (barcodes, or text/date/time with empty string allowed)."),
    barColor: z.string().optional().describe("Barcode bar hex colour #rrggbb or #rgb (qrcode and linear barcodes)."),
    textColor: z.string().optional().describe("Human-readable text hex colour #rrggbb or #rgb (linear barcodes)."),
    includetext: z.boolean().optional().describe("Whether to display human-readable text under linear barcodes."),
    group: z.string().optional().describe("Radio group name (radioGroup)."),
    format: z.string().optional().describe("Date/time display format string, e.g. yyyy/MM/dd or HH:mm (date/time)."),
    locale: z.string().optional().describe("Locale code, e.g. en or de (date/time)."),
    link: z.string().optional().describe("Clickable URI (http:, https:, or mailto:) or empty string to clear."),
  })
  .describe("Style and metadata fields to update on a block.");

const tableBoxDimensionSchema = z.union([
  z.number(),
  z.object({
    top: z.number().optional(),
    right: z.number().optional(),
    bottom: z.number().optional(),
    left: z.number().optional(),
  }),
]);

const tableCellStylePatchSchema = z.object({
  fontName: z.string().optional(),
  alignment: z.enum(["left", "center", "right", "justify"]).optional(),
  verticalAlignment: z.enum(["top", "middle", "bottom"]).optional(),
  fontSize: z.number().optional(),
  lineHeight: z.number().optional(),
  characterSpacing: z.number().optional(),
  fontColor: z.string().optional(),
  backgroundColor: z.string().optional(),
  borderColor: z.string().optional(),
  borderWidth: tableBoxDimensionSchema.optional(),
  padding: tableBoxDimensionSchema.optional(),
});

const tableBodyStylePatchSchema = tableCellStylePatchSchema.extend({
  alternateBackgroundColor: z.string().optional(),
});

const tableColumnStylesSchema = z.object({
  alignment: z.record(z.string(), z.enum(["left", "center", "right", "justify"])).optional(),
  verticalAlignment: z.record(z.string(), z.enum(["top", "middle", "bottom"])).optional(),
  cellType: z.record(z.string(), z.enum(["text", "image"])).optional(),
  imageHeightMode: z.record(z.string(), z.enum(["fixed", "auto"])).optional(),
  imageHeight: z.record(z.string(), z.number()).optional(),
});

const tablePatchSchema = z.object({
  head: z.array(z.string()).optional().describe("Table header row labels."),
  body: z.array(z.array(z.string())).optional().describe("Table body rows (2D string array)."),
  showHead: z.boolean().optional(),
  repeatHead: z.boolean().optional(),
  headWidthPercentages: z.array(z.number()).optional().describe("Column width percentages summing to 100."),
  tableStyles: z
    .object({
      borderColor: z.string().optional(),
      borderWidth: z.number().optional(),
    })
    .optional(),
  headStyles: tableCellStylePatchSchema.optional(),
  bodyStyles: tableBodyStylePatchSchema.optional(),
  columnStyles: tableColumnStylesSchema.optional(),
});

const assetBlockTypeEnum = z.enum([
  "text",
  "image",
  "rectangle",
  "ellipse",
  "line",
  "qrcode",
  "code128",
  "ean13",
  "code39",
  "upca",
  "pdf417",
  "table",
  "checkbox",
  "radioGroup",
  "date",
  "time",
  "svg",
]);

const versionFields = {
  baseVersion: z.number().int().optional(),
  expectedVersion: z.number().int().optional(),
  expectedRevision: z.number().int().optional(),
};
const batchFields = {
  ...versionFields,
  dryRun: z.boolean().optional(),
  atomic: z.boolean().optional(),
  preview: z.boolean().optional(),
  previewPage: z.number().int().positive().optional(),
};
const inspection = {
  docId: docIdSchema,
  mode: z.enum(["outline", "full"]).optional(),
  pages: z.array(z.number().int().positive()).optional(),
  query: z.string().optional(),
};
const autoFit = z.enum(["none", "expand_height", "shrink_font"]).optional();
const place = z
  .object({
    relativeTo: z.string(),
    position: z.enum(["below", "above", "left_of", "right_of"]),
    gapMm: z.number().nonnegative().optional(),
    align: z.enum(["start", "center", "end", "left", "right", "top", "bottom"]).optional(),
  })
  .optional();
const row = z.number().int().positive().describe("1-based body row, excluding header");
const assetOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("replace_text"),
    block: z.string().optional(),
    page: z.number().int().positive().optional(),
    find: z.string().min(1),
    replace: z.string(),
    regex: z.boolean().optional(),
    all: z.boolean().optional(),
    autoFit,
  }),
  z.object({ op: z.literal("update_table_cell"), block: z.string(), row, column: z.number().int().positive(), value: z.string() }),
  z.object({ op: z.literal("add_table_row"), block: z.string(), row: row.optional(), values: z.array(z.string()) }),
  z.object({ op: z.literal("delete_table_row"), block: z.string(), row }),
  z.object({
    op: z.literal("duplicate_block"),
    block: z.string(),
    name: z.string().optional(),
    targetPage: z.number().int().positive().optional(),
    dx: z.number().optional(),
    dy: z.number().optional(),
  }),
  z.object({
    op: z.literal("set_text"),
    autoFit,
    block: z.string().describe("Block name from get_asset (text, barcode, checkbox, radioGroup, date, time, or svg)."),
    text: z.string().describe('New content for the block (use "true"/"false" for checkbox/radioGroup, SVG markup for svg).'),
  }),
  z.object({
    op: z.literal("set_image"),
    block: z.string().describe("Image block name from get_asset, e.g. p1-img1."),
    image: z.number().int().min(0).describe("0-based index into `images` (JPEG or PNG only). Keeps the block's box."),
  }),
  z.object({
    op: z.literal("set_style"),
    block: z.string().describe("Block name from get_asset."),
    style: textStyleSchema,
  }),
  z.object({
    op: z.literal("set_table"),
    block: z.string().describe("Table block name from get_asset."),
    ...tablePatchSchema.shape,
  }),
  z.object({
    op: z.literal("set_link"),
    block: z.string().describe("Block name from get_asset."),
    link: z.string().describe("Clickable URI (http:, https:, or mailto:) or empty string to remove."),
  }),
  z.object({
    op: z.literal("move"),
    place,
    block: z.string().describe("Block name from get_asset."),
    x: z.number().optional().describe("Absolute left coordinate in mm from the page's left edge."),
    y: z.number().optional().describe("Absolute top coordinate in mm from the page's top edge."),
    dx: z.number().optional().describe("Relative horizontal shift in mm (positive = right)."),
    dy: z.number().optional().describe("Relative vertical shift in mm (positive = down)."),
  }),
  z.object({
    op: z.literal("resize"),
    block: z.string().describe("Block name from get_asset."),
    width: z.number().optional().describe("New width in mm (> 0)."),
    height: z.number().optional().describe("New height in mm (> 0)."),
  }),
  z.object({
    op: z.literal("add_block"),
    autoFit,
    place,
    page: z.number().int().describe("1-based page number."),
    type: assetBlockTypeEnum.describe(
      "Block type: text, image, rectangle, ellipse, line, qrcode, code128, ean13, code39, upca, pdf417, table, checkbox, radioGroup, date, time, or svg.",
    ),
    x: z.number().optional().describe("Left coordinate in mm from the page's left edge."),
    y: z.number().optional().describe("Top coordinate in mm from the page's top edge."),
    width: z.number().describe("Width in mm (> 0)."),
    height: z.number().describe("Height in mm (> 0)."),
    text: z.string().optional().describe("Initial content (for text, barcodes, checkbox, radioGroup, date, time, or svg)."),
    style: textStyleSchema.optional().describe("Optional style overrides matching the block type."),
    image: z.number().int().min(0).optional().describe("0-based index into `images` (required for type 'image', JPEG/PNG only)."),
    name: z.string().optional().describe("Optional unique block name; auto-generated as p{page}-{prefix}{n} if omitted."),
    group: z.string().optional().describe("Radio group name (for type 'radioGroup')."),
    format: z.string().optional().describe("Date/time display format (for type 'date' or 'time')."),
    link: z.string().optional().describe("Optional clickable URI (http:, https:, or mailto:)."),
    table: tablePatchSchema.optional().describe("Initial table structure and styling (for type 'table')."),
  }),
  z.object({
    op: z.literal("delete_block"),
    block: z.string().describe("Block name from get_asset to remove."),
  }),
  z.object({
    op: z.literal("add_page"),
    afterPage: z.number().int().optional().describe("1-based page after which to insert (0 = before page 1; defaults to end)."),
    width: z.number().optional().describe("New page width in mm (> 0; defaults to adjacent page or 210 mm)."),
    height: z.number().optional().describe("New page height in mm (> 0; defaults to adjacent page or 297 mm)."),
  }),
  z.object({
    op: z.literal("duplicate_page"),
    page: z.number().int().describe("1-based page number to duplicate."),
  }),
  z.object({
    op: z.literal("delete_page"),
    page: z.number().int().describe("1-based page number to delete (cannot delete the only page)."),
  }),
  z.object({
    op: z.literal("move_page"),
    page: z.number().int().describe("1-based source page number."),
    toPage: z.number().int().describe("1-based destination page number."),
  }),
  z.object({
    op: z.literal("align"),
    blocks: z.array(z.string()).describe("At least 2 distinct block names on the same page to align."),
    alignment: z.enum(["left", "center", "right", "top", "middle", "bottom"]).describe("Alignment edge or axis."),
  }),
  z.object({
    op: z.literal("distribute"),
    blocks: z.array(z.string()).describe("At least 3 distinct block names on the same page to distribute evenly."),
    axis: z.enum(["horizontal", "vertical"]).describe("Distribution axis."),
  }),
  z.object({
    op: z.literal("reorder_block"),
    block: z.string().describe("Block name from get_asset to reorder in z-order."),
    order: z.enum(["front", "back", "forward", "backward"]).describe("Z-order movement within its page."),
  }),
]);

function decodePdfFile(file: FileInput): Uint8Array {
  const cleaned = file.base64.replace(/\s+/g, "");
  if (base64DecodedLength(cleaned) > MAX_PDF_BYTES) {
    throw new Error(`${file.fileName} is too large (limit 40 MB)`);
  }
  const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
  if (bytes.length > MAX_PDF_BYTES) {
    throw new Error(`${file.fileName} is too large (limit 40 MB)`);
  }
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  if (!head.includes("%PDF-")) {
    throw new Error(`${file.fileName} does not look like a PDF (${file.mimeType}). Attach a .pdf file.`);
  }
  return bytes;
}

function sniffImageMime(bytes: Uint8Array, fallbackMime: string): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  return fallbackMime || "application/octet-stream";
}

async function decodeImageFile(file: FileInput, index: number): Promise<DecodedOpImage> {
  const label = file.fileName ? `Image ${index} ("${file.fileName}")` : `Image ${index}`;
  const cleanBase64 = file.base64.replace(/\s+/g, "");
  if (!cleanBase64) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }

  const estimatedBytes = base64DecodedLength(cleanBase64);
  if (estimatedBytes <= 0) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }
  if (estimatedBytes > MAX_OP_IMAGE_BYTES) {
    const actualMb = Math.round((estimatedBytes / (1024 * 1024)) * 10) / 10;
    const limitMb = Math.round((MAX_OP_IMAGE_BYTES / (1024 * 1024)) * 10) / 10;
    return { dataUrl: "", error: `${label} is too large (${actualMb} MB, limit ${limitMb} MB).` };
  }

  const buf = Buffer.from(cleanBase64, "base64");
  if (buf.length === 0) {
    return { dataUrl: "", error: `${label} has empty image data.` };
  }
  if (buf.length > MAX_OP_IMAGE_BYTES) {
    const actualMb = Math.round((buf.length / (1024 * 1024)) * 10) / 10;
    const limitMb = Math.round((MAX_OP_IMAGE_BYTES / (1024 * 1024)) * 10) / 10;
    return { dataUrl: "", error: `${label} is too large (${actualMb} MB, limit ${limitMb} MB).` };
  }

  const mime = sniffImageMime(buf, file.mimeType);
  if (mime !== "image/png" && mime !== "image/jpeg") {
    return {
      dataUrl: "",
      error: `${label} must be a valid JPEG or PNG image (got ${mime}).`,
    };
  }

  const expectedFormat = mime === "image/png" ? "png" : "jpeg";
  try {
    const meta = await sharp(buf, { failOn: "error" }).metadata();
    if (meta.format !== expectedFormat || !meta.width || !meta.height) {
      return {
        dataUrl: "",
        error: `${label} is not a valid ${expectedFormat.toUpperCase()} image.`,
      };
    }
    // Decode full pixel stream so truncated or corrupt image bodies are rejected before storing.
    await sharp(buf, { failOn: "error" }).stats();
    return {
      dataUrl: `data:${mime};base64,${cleanBase64}`,
      width: meta.width,
      height: meta.height,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      dataUrl: "",
      error: `${label} is corrupt or truncated and could not be decoded as ${expectedFormat.toUpperCase()} (${detail}).`,
    };
  }
}

function docResult(doc: PdfDoc, extra?: string) {
  const header = extra ? `${extra}\n\n` : "";
  const pages = doc.pages
    .map(
      (page, index) =>
        `${index + 1}. ${page.name} (${Math.round(page.width)}×${Math.round(page.height)} pt, ${page.components.length} edits)`,
    )
    .join("\n");
  return {
    content: [{ type: "text" as const, text: `${header}docId: ${doc.id} | version: ${doc.version}\n${docSummary(doc)}\n${pages}` }],
    structuredContent: touchupSummary(doc),
  };
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function unknownDoc(docId: string) {
  return errorResult(
    `No document with id "${docId}" (never created, or expired after 7 days). Call open_asset_editor or open_pdf_editor to start a new one.`,
  );
}

function unknownAsset(docId: string) {
  return errorResult(
    `No design-mode asset with id "${docId}" (never created, or expired after 7 days). Call open_asset_editor first.`,
  );
}

function fileLink(doc: PdfDoc, description: string) {
  return {
    type: "resource_link" as const,
    uri: docFileUri(doc.id!),
    name: `${fileSlug(doc.title)}.pdf`,
    mimeType: "application/pdf",
    description,
  };
}

function assetFileLink(doc: AssetDoc, description: string, clean = false) {
  return {
    type: "resource_link" as const,
    uri: assetFileUri(doc.id, clean),
    name: `${fileSlug(doc.title)}${clean ? "-clean" : ""}.pdf`,
    mimeType: "application/pdf",
    description,
  };
}

function assetExportResult(asset: AssetDoc, baseUrl: string, description: string, clean = false) {
  const fileName = `${fileSlug(asset.title)}${clean ? "-clean" : ""}.pdf`;
  return {
    content: [
      {
        type: "text" as const,
        text: `Exported "${asset.title}" as ${fileName} (version ${asset.version}${clean ? ", clean shareable copy without embedded source" : ""}). Read the linked resource to attach the PDF.`,
      },
      assetFileLink(asset, description, clean),
    ],
    structuredContent: {
      docId: asset.id,
      version: asset.version,
      clean,
      downloadUrl: baseUrl ? `${baseUrl}/api/assets/${asset.id}/export.pdf${clean ? "?clean=1" : ""}` : undefined,
    },
  };
}

/** A doc from either a docId (touch-up or design-mode asset) or an attached file. */
async function resolveDoc(
  input: { docId?: string; file?: FileInput },
  title?: string,
): Promise<PdfDoc | { error: ReturnType<typeof errorResult> }> {
  if (input.docId) {
    const doc = docStore.get(input.docId);
    if (doc) return doc;
    const asset = assetStore.get(input.docId);
    if (asset) {
      const bytes = await assetStore.exportPdf(asset.id);
      return docStore.createFromPdf(bytes, asset.fileName ?? `${fileSlug(asset.title)}.pdf`, "agent", title ?? asset.title);
    }
    return { error: unknownDoc(input.docId) };
  }
  if (input.file) return docStore.createFromPdf(decodePdfFile(input.file), input.file.fileName, "agent", title);
  return { error: errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.") };
}

function isError<T>(value: T | { error: ReturnType<typeof errorResult> }): value is { error: ReturnType<typeof errorResult> } {
  return typeof value === "object" && value !== null && "error" in value && !("pages" in value);
}

function isSafeAssetBaseUrl(value: string): boolean {
  if (!value || /["'<>\s]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function serializeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export async function readEditorHtml(baseUrl: string, options?: { injectBaseGlobal?: boolean }): Promise<string> {
  let html = await fs.readFile(path.join(rootDir, "dist", "mcp-app.html"), "utf8");
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const safeBase = cleanBase && isSafeAssetBaseUrl(cleanBase) ? cleanBase : "";
  if (safeBase) {
    // Rewrite bundled asset references (./assets/... or /assets/...) to the
    // server's public URL so the HTML works inside opaque-origin host iframes.
    html = html.replace(
      /(src|href)=(["'])(?:\.)?\/assets\//g,
      (_match, attr: string, quote: string) => `${attr}=${quote}${safeBase}/assets/`,
    );
  }
  if (options?.injectBaseGlobal !== false) {
    // The app runs inside the host's sandbox origin, so it needs to know where
    // this server lives to fetch the PDF and open download links.
    const serialized = serializeScriptJson(safeBase ? baseUrl : "");
    html = html.replace(BASE_URL_MARKER, () => `window.__CANVAS_BASE__=${serialized}`);
  }
  return html;
}

// Preserve indexed validation failures rather than letting one malformed item
// abort the entire tool call at SDK argument parsing time.
function operation<T extends z.ZodType>(schema: T) {
  return schema.or(
    z.unknown().transform((raw) => {
      const parsed = schema.safeParse(raw);
      const issue = parsed.error?.issues[0];
      return { op: "invalid" as const, message: `${issue?.path.join(".") || "op"}: ${issue?.message ?? "Invalid operation"}` };
    }),
  );
}
function expected(input: { baseVersion?: number; expectedVersion?: number; expectedRevision?: number }) {
  return input.baseVersion ?? input.expectedVersion ?? input.expectedRevision;
}
async function batchResult(
  doc: PdfDoc | AssetDoc,
  baseVersion: number,
  results: { ok: boolean; message?: string; index: number }[],
  input: { atomic?: boolean; dryRun?: boolean; preview?: boolean; previewPage?: number },
  source?: Uint8Array,
): Promise<CallToolResult> {
  const failed = results.filter((r) => !r.ok);
  const rejected = !!failed.length && input.atomic !== false;
  const design = "origin" in doc;
  const hint = failed.length ? `Check ${design ? "get_asset" : "read_pdf"} and correct rejected operations.` : undefined;
  const summary = rejected
    ? "Batch rejected. Nothing saved."
    : input.dryRun
      ? "Simulation only. Nothing saved."
      : `Accepted ${results.length - failed.length}/${results.length} edits. Version ${doc.version}.`;
  const content: CallToolResult["content"] = [
    { type: "text", text: [summary, ...failed.map((r) => `op[${r.index}]: ${r.message}`), hint].filter(Boolean).join("\n") },
  ];
  if (design && !rejected && !input.dryRun)
    content[0] = { type: "text", text: describeApplyResults(doc, results as OpResult[], doc.version !== baseVersion) };
  const diagnostics = design
    ? doc.pages.flatMap((p, i) => diagnoseAssetPage(p, i + 1))
    : doc.pages.flatMap((p, i) => diagnoseTouchupPage(p, i + 1));
  const bounds = design
    ? {
        mode: "design",
        unit: "mm",
        origin: "top-left",
        pages: doc.pages.map((p, i) => ({
          page: i + 1,
          blocks: p.blocks.map((b) => ({ name: b.name, ...b.position, w: b.width, h: b.height })),
        })),
      }
    : touchupSummary(doc);
  let preview;
  if (input.preview && !rejected) {
    try {
      const image = await snapshotPdf(doc, source, { docId: doc.id!, page: input.previewPage ?? 1 });
      content.push(image.content[1]);
      preview = image.structuredContent;
    } catch (error) {
      content.push({ type: "text", text: `Preview unavailable: ${String(error)}` });
    }
  }
  return {
    isError: rejected,
    content,
    structuredContent: {
      docId: doc.id,
      version: doc.version,
      changed: doc.version !== baseVersion,
      dryRun: !!input.dryRun,
      results,
      hint,
      diagnostics,
      preview,
      ...bounds,
    },
  };
}

export function createServer(baseUrl = ""): McpServer {
  const server = new McpServer(
    { name: "langdock-pdf-editor", version: "0.2.0" },
    {
      instructions: [
        "PDF editor with two modes:",
        "1. Design mode (open_asset_editor): use for editing the content and layout of generated PDF assets (text blocks, tables, barcodes, checkboxes/radios, dates/times, SVGs, shapes, links, typography, moving/resizing/aligning/distributing, replacing images, and adding/duplicating/deleting/reordering pages). It imports the PDF into editable blocks (or restores the editable source embedded in a previously exported PDF) and opens a visual editor where the user and you edit the same live document. If a PDF cannot be imported cleanly (including scanned-image PDFs), open_asset_editor falls back to touch-up mode automatically.",
        "2. Touch-up mode (open_pdf_editor): use for annotating, drawing arrows/freehand pen, signing, redacting/whiting out, highlighting, filling AcroForm fields, adding watermarks/headers/footers/metadata, cropping, or reordering/rotating/deleting pages of arbitrary PDFs. Programmatic touch-up edits can also be applied via apply_pdf_edits(docId, baseVersion, ops, images?) after read_pdf(docId), and interactive AcroForm fields can be inspected via get_pdf_forms.",
        "3. OCR (ocr_pdf): converts scanned-image PDFs into searchable PDFs with an invisible text layer (and optional auto-rotation).",
        "Read-before-write rule for design mode: always call get_asset(docId) first to read exact block names, mm geometry, text, and current version, then call apply_asset_edits(docId, baseVersion, ops, images?). On a version conflict (the user edited the document in the UI), call get_asset again and retry with the new version. Never guess block names or baseVersion.",
        "When the user asks for the finished file or a download, call export_asset (design mode) or export_pdf (works for both modes) and read the returned resource link to attach the PDF.",
        "For file operations use split_pdf, merge_pdfs, compress_pdf, ocr_pdf, and get_pdf_forms; each accepts attached files, touch-up docIds, or design-mode asset docIds.",
        "Pass attached PDFs directly in `file` without reading the file first. Do not call save_doc; the editor UI does that.",
      ].join(" "),
    },
  );

  server.registerTool(
    "read_pdf",
    {
      ...toolMeta("Read PDF layout and version", "read"),
      description:
        "Inspect PDF text, dimensions and staged edits in displayed points, or a Design outline in mm. Read before editing.",
      inputSchema: { ...inspection, includeText: z.boolean().optional(), maxTextLinesPerPage: z.number().int().min(0).optional() },
    },
    budgeted(async (input) => {
      const doc = docStore.get(input.docId);
      if (doc) {
        const structuredContent = await inspectTouchup(doc, docStore.getSource(doc.id), input);
        return {
          structuredContent,
          content: [
            { type: "text", text: `${docSummary(doc)} · version ${doc.version} · top-left pt · source text, before staged edits.` },
          ],
        };
      }
      const asset = assetStore.get(input.docId);
      if (!asset) return unknownDoc(input.docId);
      const { text, structured } = describeAsset(asset, { ...input, mode: input.mode ?? "outline" });
      return { content: [{ type: "text", text }], structuredContent: structured };
    }),
  );
  server.registerTool(
    "snapshot_pdf",
    {
      ...toolMeta("Preview PDF page", "read"),
      description: "Render one page, region or object in native page units. Use blockNames for Design or componentIds for Touch-up.",
      inputSchema: snapshotSchema.shape,
    },
    budgeted(async (input) => {
      const doc = docStore.get(input.docId) ?? assetStore.get(input.docId);
      if (!doc) return unknownDoc(input.docId);
      return snapshotPdf(doc, "origin" in doc ? assetStore.getBackground(doc.id) : docStore.getSource(doc.id), input);
    }),
  );
  server.registerTool(
    "undo_pdf",
    {
      ...toolMeta("Undo PDF changes", "write"),
      description: "Restore a previous version as a new version. Provide baseVersion and either steps (default 1) or targetVersion.",
      inputSchema: {
        docId: docIdSchema,
        ...versionFields,
        steps: z.number().int().positive().optional(),
        targetVersion: z.number().int().positive().optional(),
      },
    },
    budgeted(async (input) => {
      const doc = docStore.get(input.docId) ?? assetStore.get(input.docId);
      if (!doc) return unknownDoc(input.docId);
      const design = "origin" in doc;
      try {
        const version = expected(input);
        if (version === undefined) throw new MissingVersionError(doc.version);
        const restored = (design ? assetStore : docStore).rollback(input.docId, version, input);
        return {
          content: [{ type: "text", text: `Restored version ${restored.restoredFromVersion} as version ${restored.doc.version}.` }],
          structuredContent: {
            docId: doc.id,
            mode: design ? "design" : "touchup",
            version: restored.doc.version,
            restoredFromVersion: restored.restoredFromVersion,
          },
        };
      } catch (error) {
        return toolFailure(error, design ? "get_asset" : "read_pdf");
      }
    }),
  );
  registerAppTool(
    server,
    "load_doc",
    { ...toolMeta("Load document (internal)", "read"), inputSchema: { docId: docIdSchema }, _meta: { ui: { visibility: ["app"] } } },
    async ({ docId }) => {
      const doc = docStore.get(docId);
      return doc ? { content: [], structuredContent: { doc, version: doc.version } } : unknownDoc(docId);
    },
  );
  registerAppTool(
    server,
    "load_asset",
    {
      ...toolMeta("Load design asset (internal)", "read"),
      inputSchema: { docId: docIdSchema, includeBackground: z.boolean().optional() },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ docId, includeBackground }) => {
      const doc = assetStore.get(docId);
      if (!doc) return unknownDoc(docId);
      const bg = includeBackground === false ? undefined : assetStore.getBackground(docId);
      return {
        content: [],
        structuredContent: {
          doc,
          version: doc.version,
          ...(bg ? { backgroundBase64: Buffer.from(bg).toString("base64") } : {}),
        },
      };
    },
  );
  registerAppTool(
    server,
    "load_doc_file",
    { ...toolMeta("Load source PDF (internal)", "read"), inputSchema: { docId: docIdSchema }, _meta: { ui: { visibility: ["app"] } } },
    async ({ docId }) => {
      const doc = docStore.get(docId);
      if (!doc) return unknownDoc(docId);
      const source = docStore.getSource(docId);
      if (!source) return errorResult("This document has no source PDF.");
      return {
        content: [],
        structuredContent: {
          docId,
          mimeType: "application/pdf",
          base64: Buffer.from(source).toString("base64"),
          byteLength: source.byteLength,
        },
      };
    },
  );

  registerAppTool(
    server,
    "open_asset_editor",
    {
      ...toolMeta("Open asset editor (design mode)", "create"),
      description: [
        "Open a PDF asset in design mode so text blocks and images can be edited directly by the user and via apply_asset_edits.",
        "Pass exactly one of `file` (the attached PDF) or `docId` (an existing asset or document id to reopen). Do not read the PDF first.",
        "If the PDF was previously exported from this editor, its embedded editable source is restored losslessly. If the PDF cannot be imported into design mode, this automatically falls back to touch-up mode and reports the reason.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: z.string().optional().describe("Existing asset or touch-up document id to reopen."),
        title: z.string().optional().describe("Document title. Defaults to the file name."),
      },
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    budgeted(async (input) => {
      try {
        const hasFile = !!input.file;
        const hasDocId = !!input.docId;
        if (hasFile === hasDocId) {
          return errorResult("Pass exactly one of `file` or `docId`.");
        }

        if (input.docId) {
          const asset = assetStore.get(input.docId);
          if (asset) {
            return {
              content: [{ type: "text" as const, text: describeOpenAsset(asset, asset.importReport, true) }],
              structuredContent: {
                docId: asset.id,
                mode: "design" as const,
                version: asset.version,
                ...(asset.importReport ? { report: asset.importReport } : {}),
              },
            };
          }
          const overlayDoc = docStore.get(input.docId);
          if (overlayDoc) {
            return docResult(overlayDoc, "Reopened in touch-up mode.");
          }
          return unknownDoc(input.docId);
        }

        const file = input.file!;
        const bytes = decodePdfFile(file);
        const imported = await assetStore.createFromPdf(bytes, file.fileName, input.title);
        if (imported.doc) {
          return {
            content: [{ type: "text" as const, text: describeOpenAsset(imported.doc, imported.report) }],
            structuredContent: {
              docId: imported.doc.id,
              mode: "design" as const,
              version: imported.doc.version,
              ...(imported.report ? { report: imported.report } : {}),
            },
          };
        }

        const fallbackDoc = await docStore.createFromPdf(bytes, file.fileName, "agent", input.title);
        const { scannedPages } = await detectScannedPages(bytes).catch(() => ({ scannedPages: [] }));
        return {
          content: [
            {
              type: "text" as const,
              text: describeTouchupFallback(fallbackDoc.id!, fallbackDoc.title, fallbackDoc.pages.length, imported.report),
            },
          ],
          structuredContent: {
            docId: fallbackDoc.id,
            mode: "touchup" as const,
            version: fallbackDoc.version,
            scannedPages,
            ...(scannedPages.length ? { recommendedNextTool: "ocr_pdf" } : {}),
            report: imported.report,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "get_asset",
    {
      ...toolMeta("Get asset blocks and version", "read"),
      description: [
        "Read the current version, lastEditedBy, and every editable block of a design-mode asset (names, mm coordinates/sizes, typography, full text, image mime/byte size).",
        "Always call this before apply_asset_edits so you have exact block names and the latest baseVersion.",
      ].join(" "),
      inputSchema: {
        ...inspection,
        blockTypes: z.array(z.string()).optional(),
        blockNames: z.array(z.string()).optional(),
        includeDiagnostics: z.boolean().optional(),
        includeFonts: z.boolean().optional(),
      },
    },
    budgeted(async (options) => {
      const { docId } = options;
      const doc = assetStore.get(docId);
      if (!doc) {
        if (docStore.get(docId)) {
          return errorResult(
            `Document "${docId}" is open in touch-up mode, not design mode; get_asset only works on design-mode assets.`,
          );
        }
        return unknownAsset(docId);
      }
      const { text, structured } = describeAsset(doc, options);
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: structured,
      };
    }),
  );

  server.registerTool(
    "apply_asset_edits",
    {
      ...toolMeta("Apply edits to a design-mode asset", "write"),
      description: [
        "Apply one or more structured edits to a design-mode asset. Call get_asset first to obtain block names and `baseVersion`.",
        "Units: positions and sizes (x, y, dx, dy, width, height) are in millimetres (top-left origin); fontSize and characterSpacing are in points (1–400 pt).",
        "Supported ops: replace_text, duplicate_block, add_table_row, delete_table_row, update_table_cell, set_text (text, qrcode, code128, ean13, code39, upca, pdf417, checkbox, radioGroup, date, time, svg), set_image (image blocks, JPEG/PNG only), set_style (matching block properties + link), set_table (table head/body/styles/columns), set_link (http/https/mailto URI or empty string), move, resize, add_block (all 17 types), delete_block, add_page, duplicate_page, delete_page, move_page, align, distribute, reorder_block.",
        "Rules: prefer a registered font key; hex colours must be #rrggbb or #rgb; width/height must be > 0; blocks may partially overlap page edges but cannot be completely outside their page.",
        "Atomic by default. dryRun simulates; preview adds an image. On a version conflict, call get_asset and retry with the new version.",
      ].join(" "),
      inputSchema: {
        docId: assetDocIdSchema,
        ...batchFields,
        ops: z.array(operation(assetOpSchema)).min(1).describe("Ordered list of edits to apply."),
        images: z
          .array(imageFileSchema)
          .optional()
          .describe("Optional JPEG or PNG images referenced by 0-based index from set_image or add_block (type 'image') ops."),
      },
    },
    budgeted(async (input) => {
      try {
        const rawImages = input.images ?? [];
        if (rawImages.length > MAX_OP_IMAGES_PER_CALL) {
          return errorResult(`Too many images (${rawImages.length}, limit ${MAX_OP_IMAGES_PER_CALL} per call).`);
        }
        let totalImageBytes = 0;
        for (const file of rawImages) {
          totalImageBytes += base64DecodedLength(file.base64.replace(/\s+/g, ""));
        }
        if (totalImageBytes > MAX_OP_IMAGES_TOTAL_BYTES) {
          const actualMb = Math.round((totalImageBytes / (1024 * 1024)) * 10) / 10;
          const limitMb = Math.round((MAX_OP_IMAGES_TOTAL_BYTES / (1024 * 1024)) * 10) / 10;
          return errorResult(`Total size of images is too large (${actualMb} MB, limit ${limitMb} MB per call).`);
        }

        const decodedImages: DecodedOpImage[] = [];
        for (let idx = 0; idx < rawImages.length; idx++) {
          decodedImages.push(await decodeImageFile(rawImages[idx]!, idx));
        }

        const current = assetStore.get(input.docId);
        if (!current)
          return docStore.get(input.docId)
            ? errorResult("Document is in touch-up mode; use apply_pdf_edits.")
            : unknownAsset(input.docId);
        const version = expected(input);
        checkVersion(current, version, !input.dryRun);
        const result = await assetStore.applyEdits(input.docId, current.version, input.ops, decodedImages, input);
        if (!result.ok) {
          if (!result.doc) return unknownAsset(input.docId);
          throw new VersionConflictError(result.doc.version, result.doc);
        }
        return batchResult(
          result.doc,
          current.version,
          result.results,
          result.rejected ? { ...input, atomic: true } : input,
          result.background ?? assetStore.getBackground(input.docId),
        );
      } catch (error) {
        return toolFailure(error, "get_asset");
      }
    }),
  );

  server.registerTool(
    "export_asset",
    {
      ...toolMeta("Export design-mode asset PDF", "read"),
      description: [
        "Export a design-mode asset to a PDF file (with real embedded fonts and the editable source attached so reopening it restores blocks exactly, unless clean=true).",
        "Use when the user asks for the finished file or a download. Read the returned resource link to attach the PDF.",
      ].join(" "),
      inputSchema: {
        docId: assetDocIdSchema,
        clean: z
          .boolean()
          .optional()
          .describe("Set true for a smaller shareable PDF without the embedded editable source JSON (default false)."),
      },
    },
    budgeted(async ({ docId, clean }) => {
      const doc = assetStore.get(docId);
      if (!doc) return unknownAsset(docId);
      const isClean = Boolean(clean);
      return assetExportResult(
        doc,
        baseUrl,
        isClean
          ? "Read this resource to attach the clean exported asset PDF (-clean, without embedded source)"
          : "Read this resource to attach the exported asset PDF",
        isClean,
      );
    }),
  );

  registerAppTool(
    server,
    "open_pdf_editor",
    {
      ...toolMeta("Open PDF editor (touch-up mode)", "create"),
      description: [
        "Open the interactive touch-up PDF editor for annotate, sign, highlight, whiteout, and page operations (reorder, rotate, delete, add pages). Use open_asset_editor instead when editing the content of generated assets.",
        "If the user attached a PDF, pass it in `file` directly; do not read the file first.",
        "Pass `docId` to reopen a touch-up document from earlier in the conversation. With no input, opens a blank A4 page.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        title: z.string().optional().describe("Document title. Defaults to the file name."),
      },
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    budgeted(async (input) => {
      try {
        if (input.docId) {
          const existing = docStore.get(input.docId);
          if (!existing) return unknownDoc(input.docId);
          return docResult(existing, "Reopened the editor.");
        }
        if (input.file) {
          const doc = await docStore.createFromPdf(decodePdfFile(input.file), input.file.fileName, "agent", input.title);
          return docResult(
            doc,
            `Opened ${input.file.fileName} in the editor. The user edits it directly; you do not need to do anything else.`,
          );
        }
        return docResult(docStore.createBlank(input.title), "Opened a blank document.");
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  let origin: string | undefined;
  const effectiveBaseUrl = baseUrl || process.env.PUBLIC_URL?.trim() || "";
  try {
    const parsed = new URL(effectiveBaseUrl);
    if (parsed.origin && parsed.origin !== "null") origin = parsed.origin;
  } catch {
    // baseUrl / PUBLIC_URL may be empty or invalid in non-HTTP contexts; omit server origin from CSP.
  }
  const editorCsp: McpUiResourceCsp = {
    resourceDomains: [...(origin ? [origin] : []), "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
    ...(origin ? { connectDomains: [origin] } : {}),
  };
  const editorUiMeta: { ui: McpUiResourceMeta } = { ui: { csp: editorCsp } };

  registerAppResource(server, EDITOR_URI, EDITOR_URI, { mimeType: RESOURCE_MIME_TYPE, _meta: editorUiMeta }, async () => ({
    contents: [{ uri: EDITOR_URI, mimeType: RESOURCE_MIME_TYPE, text: await readEditorHtml(baseUrl), _meta: editorUiMeta }],
  }));

  server.registerTool(
    "export_pdf",
    {
      ...toolMeta("Export edited PDF", "read"),
      description: [
        "Return the edited document as a PDF file (accepts either a touch-up docId or a design-mode asset docId). Use only when the user asks for the file or a download.",
        "The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: {
        docId: docIdSchema,
        clean: z
          .boolean()
          .optional()
          .describe("For design-mode assets, set true to omit the embedded editable source JSON (default false)."),
      },
    },
    budgeted(async ({ docId, clean }) => {
      const doc = docStore.get(docId);
      if (doc) {
        const id = docStore.snapshot(doc);
        return {
          content: [
            { type: "text" as const, text: `${docSummary(doc)}. Read the linked resource to attach the PDF.` },
            fileLink(doc, "Read this resource to attach the edited PDF as a downloadable file"),
          ],
          structuredContent: {
            docId: doc.id,
            version: doc.version,
            rasterizedPages: rasterizedPages(doc),
            downloadUrl: baseUrl ? `${baseUrl}/download/${id}` : undefined,
          },
        };
      }
      const asset = assetStore.get(docId);
      if (asset) {
        const isClean = Boolean(clean);
        return assetExportResult(
          asset,
          baseUrl,
          isClean
            ? "Read this resource to attach the clean edited PDF (-clean, without embedded source) as a downloadable file"
            : "Read this resource to attach the edited PDF as a downloadable file",
          isClean,
        );
      }
      return unknownDoc(docId);
    }),
  );

  server.registerTool(
    "split_pdf",
    {
      ...toolMeta("Split PDF", "create"),
      description: [
        'Split a PDF into separate files. Give `afterPage` to cut it in two (pages 1..afterPage and the rest), or `ranges` like ["1-3", "4-"] for any number of parts.',
        "Takes the attached PDF in `file` or a `docId` from open_pdf_editor or open_asset_editor (edits are kept). Each part is returned as a resource link; read them to hand the user the files.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        afterPage: z.number().int().min(1).optional().describe("Split into two: the first part ends with this page (1-based)."),
        ranges: z
          .array(z.string())
          .optional()
          .describe('One entry per output file, 1-based inclusive: "1-3", "4", "5-" (to the end), or "1,3-4".'),
      },
    },
    budgeted(async (input) => {
      try {
        const doc = await resolveDoc(input);
        if (isError(doc)) return doc.error;
        const count = doc.pages.length;
        const groups = input.ranges?.length
          ? parseRanges(input.ranges, count)
          : input.afterPage
            ? splitAfter(input.afterPage, count)
            : null;
        if (!groups) return errorResult(`Give \`afterPage\` (1-${count - 1}) or \`ranges\`. The document has ${count} pages.`);
        const parts: PdfDoc[] = [];
        for (const [index, group] of groups.entries()) {
          parts.push(await docStore.createFromPages(doc, group, `${doc.title} - Part ${index + 1}`, "agent"));
        }
        const lines = parts.map(
          (part, index) =>
            `${index + 1}. ${part.title} · pages ${describeIndices(groups[index]!)} of the original · docId: ${part.id}`,
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Split ${doc.title} (${count} pages) into ${parts.length} files. Read the linked resources to attach them.\n${lines.join("\n")}`,
            },
            ...parts.map((part, index) => fileLink(part, `Part ${index + 1}: pages ${describeIndices(groups[index]!)}`)),
          ],
          structuredContent: {
            sourceDocId: doc.id,
            parts: parts.map((part, index) => ({ docId: part.id, title: part.title, pages: describeIndices(groups[index]!) })),
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  registerAppTool(
    server,
    "merge_pdfs",
    {
      ...toolMeta("Merge PDFs", "create"),
      description: [
        "Combine several PDFs into one, in the given order, and open the result in the editor.",
        "Pass the attached PDFs in `files` and/or earlier documents in `docIds` (touch-up or design-mode asset ids; their edits are kept). At least two inputs in total.",
        "Call export_pdf with the returned docId when the user wants the merged file.",
      ].join(" "),
      inputSchema: {
        files: z.array(fileSchema).optional().describe("The PDFs the user attached, in the order they should appear."),
        docIds: z.array(docIdSchema).optional().describe("Documents from earlier in the conversation, appended after `files`."),
        title: z.string().optional().describe("Title of the merged document."),
      },
      _meta: { ui: { resourceUri: EDITOR_URI } },
    },
    budgeted(async (input) => {
      try {
        const inputs: Array<
          { kind: "file"; file: FileInput } | { kind: "doc"; doc: PdfDoc } | { kind: "asset"; asset: AssetDoc; bytes: Uint8Array }
        > = [];
        for (const file of input.files ?? []) inputs.push({ kind: "file", file });
        for (const docId of input.docIds ?? []) {
          const doc = docStore.get(docId);
          if (doc) {
            inputs.push({ kind: "doc", doc });
            continue;
          }
          const asset = assetStore.get(docId);
          if (asset) {
            inputs.push({ kind: "asset", asset, bytes: await assetStore.exportPdf(asset.id) });
            continue;
          }
          return unknownDoc(docId);
        }
        if (inputs.length < 2) return errorResult("Merging needs at least two PDFs (attached files and/or docIds).");

        const first = inputs[0]!;
        const firstTitle =
          first.kind === "file" ? titleFromFileName(first.file.fileName) : first.kind === "doc" ? first.doc.title : first.asset.title;
        const title = input.title ?? `${firstTitle} (merged)`;
        let merged: PdfDoc;
        if (first.kind === "file") {
          merged = await docStore.createFromPdf(decodePdfFile(first.file), first.file.fileName, "agent", title);
        } else if (first.kind === "asset") {
          merged = await docStore.createFromPdf(
            first.bytes,
            first.asset.fileName ?? `${fileSlug(first.asset.title)}.pdf`,
            "agent",
            title,
          );
        } else {
          merged = await docStore.createFromPages(
            first.doc,
            first.doc.pages.map((_, index) => index),
            title,
            "agent",
          );
        }
        for (const next of inputs.slice(1)) {
          const bytes =
            next.kind === "file"
              ? decodePdfFile(next.file)
              : next.kind === "asset"
                ? next.bytes
                : await docToPdf(next.doc, docStore.getSource(next.doc.id));
          merged = await docStore.appendPdf(merged.id!, bytes);
        }
        const names = inputs
          .map((item) => (item.kind === "file" ? item.file.fileName : item.kind === "doc" ? item.doc.title : item.asset.title))
          .join(", ");
        return docResult(
          merged,
          `Merged ${inputs.length} PDFs (${names}) into one ${merged.pages.length}-page document and opened it in the editor.`,
        );
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "compress_pdf",
    {
      ...toolMeta("Compress PDF", "create"),
      description: [
        "Reduce a PDF's file size by downsampling and re-encoding its images and dropping unused data. Text and vectors are untouched.",
        "Takes the attached PDF in `file` or a `docId` (touch-up or design-mode asset; edits are flattened into the result). Returns the compressed file as a new document with a resource link; read it to hand the user the file.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        level: z
          .enum(["light", "medium", "strong"])
          .optional()
          .describe("light: images up to 2400 px, quality 85. medium (default): 1600 px, quality 72. strong: 1000 px, quality 55."),
      },
    },
    budgeted(async (input) => {
      try {
        let source: Uint8Array;
        let sourceTitle: string;
        let sourceDocId: string | undefined;

        const directAsset = input.docId && !docStore.get(input.docId) ? assetStore.get(input.docId) : undefined;
        if (directAsset) {
          // Export directly without storing a temporary touch-up copy in docStore.
          source = await assetStore.exportPdf(directAsset.id);
          sourceTitle = directAsset.title;
          sourceDocId = directAsset.id;
        } else {
          const doc = await resolveDoc(input);
          if (isError(doc)) return doc.error;
          source = await docToPdf(doc, docStore.getSource(doc.id));
          sourceTitle = doc.title;
          sourceDocId = doc.id;
        }

        const result = await compressPdf(source, input.level ?? "medium");
        const compressed = await docStore.createFromPdf(
          result.bytes,
          `${fileSlug(sourceTitle)}-compressed.pdf`,
          "agent",
          `${sourceTitle} (compressed)`,
        );
        const saved = result.before - result.after;
        const percent = Math.round((saved / result.before) * 100);
        const summary =
          percent >= 1
            ? `Compressed ${sourceTitle}: ${formatBytes(result.before)} → ${formatBytes(result.after)} (${percent}% smaller, ${result.images} image${result.images === 1 ? "" : "s"} re-encoded, level ${input.level ?? "medium"}).`
            : `${sourceTitle} is already as small as this can make it (${formatBytes(result.before)}); ${result.images ? "" : "it has no images worth re-encoding. "}Returning the file unchanged.`;
        const note = result.imagesSkipped ? " Image re-encoding was unavailable on the server; only unused data was removed." : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `${summary}${note}\ndocId: ${compressed.id}. Read the linked resource to attach the file.`,
            },
            fileLink(compressed, "The compressed PDF"),
          ],
          structuredContent: { docId: compressed.id, sourceDocId, before: result.before, after: result.after, images: result.images },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "ocr_pdf",
    {
      ...toolMeta("OCR scanned PDF", "create"),
      description: [
        "Run OCR (PP-OCR neural models, with Tesseract as fallback) on a scanned PDF (or selected pages) to add an invisible searchable text layer while keeping page visuals untouched. Large documents are processed within a time budget: pages not finished are listed in the warnings, re-run with `pages` for those.",
        "Takes the attached PDF in `file` or an existing `docId` (touch-up or design-mode asset). Returns a new searchable touch-up document with a resource link.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
        pages: z
          .array(z.number().int().min(1))
          .optional()
          .describe("1-based page numbers to OCR. Defaults to scanned pages only (unless force=true)."),
        lang: z
          .string()
          .optional()
          .describe(
            "Tesseract language code(s), e.g. 'eng', 'deu', or 'eng+deu'. Only used by the Tesseract fallback engine; the default PP-OCR engine is multilingual (Latin scripts) and ignores it.",
          ),
        dpi: z
          .number()
          .int()
          .min(72)
          .max(600)
          .optional()
          .describe(
            "Rasterization DPI (72–600). Defaults to the scan's own resolution, clamped to 150–300 (200 for pages without an image).",
          ),
        force: z.boolean().optional().describe("Set true to OCR pages that already have digital text."),
        autoRotate: z.boolean().optional().describe("Set true to detect and rotate sideways/upside-down scanned pages."),
        title: z.string().optional().describe("Title for the searchable output PDF."),
      },
    },
    budgeted(async (input) => {
      try {
        const avail = await isOcrAvailable();
        if (!avail.available) {
          return errorResult("OCR is unavailable on this server (missing pdftoppm, or neither the PP-OCR models nor tesseract).");
        }

        let sourceBytes: Uint8Array;
        let sourceTitle: string;
        if (input.docId) {
          const touchupDoc = docStore.get(input.docId);
          if (touchupDoc) {
            sourceBytes = await docToPdf(touchupDoc, docStore.getSource(touchupDoc.id));
            sourceTitle = touchupDoc.title;
          } else {
            const asset = assetStore.get(input.docId);
            if (!asset) return unknownDoc(input.docId);
            sourceBytes = await assetStore.exportPdf(asset.id);
            sourceTitle = asset.title;
          }
        } else if (input.file) {
          sourceBytes = decodePdfFile(input.file);
          sourceTitle = titleFromFileName(input.file.fileName);
        } else {
          return errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.");
        }

        const ocrRes = await ocrPdf(sourceBytes, {
          pages: input.pages,
          lang: input.lang,
          dpi: input.dpi,
          force: input.force,
          autoRotate: input.autoRotate,
        });

        const outTitle = input.title?.trim() || `${sourceTitle} (OCR)`;
        const ocrDoc = await docStore.createFromPdf(ocrRes.bytes, `${fileSlug(outTitle)}.pdf`, "agent", outTitle);
        const warningNote = ocrRes.warnings.length ? `\nWarnings: ${ocrRes.warnings.join(" ")}` : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `OCR completed for "${sourceTitle}" (language: ${ocrRes.language}): processed ${ocrRes.pagesProcessed.length} page(s) [${ocrRes.pagesProcessed.join(", ") || "none"}], skipped ${ocrRes.pagesSkipped.length} page(s), ${ocrRes.totalWords} words (avg confidence ${ocrRes.averageConfidence.toFixed(1)}%).${ocrRes.pagesNotProcessed ? ` NOT processed: page(s) ${ocrRes.pagesNotProcessed.join(", ")} (call ocr_pdf again with \`pages\` for those).` : ""}\ndocId: ${ocrDoc.id}. Read the linked resource to attach the searchable PDF.${warningNote}`,
            },
            fileLink(ocrDoc, "The OCR-processed searchable PDF"),
          ],
          structuredContent: {
            docId: ocrDoc.id,
            mode: "touchup" as const,
            version: ocrDoc.version,
            pagesProcessed: ocrRes.pagesProcessed,
            pagesSkipped: ocrRes.pagesSkipped,
            totalWords: ocrRes.totalWords,
            averageConfidence: ocrRes.averageConfidence,
            language: ocrRes.language,
            engine: ocrRes.engine,
            ...(ocrRes.pagesNotProcessed ? { pagesNotProcessed: ocrRes.pagesNotProcessed } : {}),
            warnings: ocrRes.warnings,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "get_pdf_forms",
    {
      ...toolMeta("Inspect PDF AcroForm fields", "read"),
      description: [
        "List interactive AcroForm fields (name, type, current value, options, readOnly, widget rectangles) in a PDF.",
        "Takes either `file` (attached PDF) or `docId` (touch-up or design-mode asset). For touch-up docs, also returns any staged formValues and flattenForms setting.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        docId: docIdSchema.optional(),
      },
    },
    budgeted(async (input) => {
      try {
        let bytes: Uint8Array;
        let touchupDoc: PdfDoc | undefined;
        if (input.docId) {
          touchupDoc = docStore.get(input.docId);
          if (touchupDoc) {
            bytes = docStore.getSource(touchupDoc.id) ?? (await docToPdf(touchupDoc, undefined));
          } else {
            const asset = assetStore.get(input.docId);
            if (!asset) return unknownDoc(input.docId);
            bytes = await assetStore.exportPdf(asset.id);
          }
        } else if (input.file) {
          bytes = decodePdfFile(input.file);
        } else {
          return errorResult("Pass either `docId` (from open_asset_editor or open_pdf_editor) or the attached PDF in `file`.");
        }

        const fields = await inspectPdfForms(bytes);
        const lines = fields.length
          ? fields.map((f) => {
              const opts = f.options?.length ? ` options=[${f.options.join(", ")}]` : "";
              const ro = f.readOnly ? " [readOnly]" : "";
              return `- ${f.name} (${f.type}): ${JSON.stringify(f.value)}${opts}${ro}`;
            })
          : ["No interactive AcroForm fields found."];

        return {
          content: [{ type: "text" as const, text: `Found ${fields.length} form field(s):\n${lines.join("\n")}` }],
          structuredContent: {
            ...(input.docId ? { docId: input.docId } : {}),
            fields,
            ...(touchupDoc
              ? {
                  formValues: touchupDoc.formValues ?? {},
                  flattenForms: !!touchupDoc.flattenForms,
                }
              : {}),
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  server.registerTool(
    "apply_pdf_edits",
    {
      ...toolMeta("Apply edits to a touch-up PDF document", "write"),
      description: [
        "Apply one or more touch-up edits to a document opened in touch-up mode: watermarks, metadata, headers/footers/page numbers, AcroForm values & flattening, page rotate/crop/delete/move/add, and annotation/signature/whiteout/highlight/stamp/arrow/pen/barcode/QR/link components.",
        "Requires baseVersion from read_pdf unless dryRun. Atomic by default. Requires a touch-up `docId` (from open_pdf_editor, ocr_pdf, merge_pdfs, or touch-up fallback of open_asset_editor). For design-mode assets, use apply_asset_edits instead.",
      ].join(" "),
      inputSchema: {
        docId: docIdSchema,
        ...batchFields,
        ops: z.array(operation(pdfEditOpSchema)).min(1).describe("Ordered list of touch-up edits to apply."),
        images: z
          .array(imageFileSchema)
          .optional()
          .describe("Optional JPEG or PNG images referenced by 0-based index from add_component (type 'image') or update_component."),
      },
    },
    budgeted(async (input) => {
      try {
        const rawImages = input.images ?? [];
        if (rawImages.length > MAX_OP_IMAGES_PER_CALL) {
          return errorResult(`Too many images (${rawImages.length}, limit ${MAX_OP_IMAGES_PER_CALL} per call).`);
        }
        let totalImageBytes = 0;
        for (const file of rawImages) {
          totalImageBytes += base64DecodedLength(file.base64.replace(/\s+/g, ""));
        }
        if (totalImageBytes > MAX_OP_IMAGES_TOTAL_BYTES) {
          const actualMb = Math.round((totalImageBytes / (1024 * 1024)) * 10) / 10;
          const limitMb = Math.round((MAX_OP_IMAGES_TOTAL_BYTES / (1024 * 1024)) * 10) / 10;
          return errorResult(`Total size of images is too large (${actualMb} MB, limit ${limitMb} MB per call).`);
        }

        const decodedImages: DecodedOpImage[] = [];
        for (let idx = 0; idx < rawImages.length; idx++) {
          decodedImages.push(await decodeImageFile(rawImages[idx]!, idx));
        }

        const existing = docStore.get(input.docId);
        if (!existing) {
          if (assetStore.get(input.docId)) {
            return errorResult(
              `Document "${input.docId}" is open in design mode, not touch-up mode; use apply_asset_edits instead of apply_pdf_edits.`,
            );
          }
          return unknownDoc(input.docId);
        }

        const version = expected(input);
        checkVersion(existing, version, !input.dryRun);
        const source = docStore.getSource(input.docId);
        const { nextDoc, results } = await applyTouchupOps(existing, input.ops, decodedImages, source);
        const failed = input.atomic !== false && results.some((r) => !r.ok);
        if (!failed) {
          try {
            validatePdfDoc(nextDoc);
          } catch (error) {
            const last = [...results].reverse().find((r) => r.ok);
            if (last) {
              last.ok = false;
              last.message = String(error);
            }
            return batchResult(existing, existing.version, results, { ...input, atomic: true }, source);
          }
        }
        const saved = failed
          ? existing
          : input.dryRun
            ? nextDoc
            : docStore.save(nextDoc, "agent", { expectedVersion: version, requireVersion: true });
        return batchResult(saved, existing.version, results, input, source);
      } catch (error) {
        return toolFailure(error);
      }
    }),
  );

  // Per-doc download resource (touch-up mode). Langdock turns resources/read
  // contents into an attachment; the last path segment becomes the filename.
  server.registerResource(
    "pdf-file",
    new ResourceTemplate("file:///pdf/{docId}.pdf", { list: undefined }),
    { title: "Edited PDF file", description: "The document with this id as a PDF.", mimeType: "application/pdf" },
    async (uri, { docId }) => {
      const doc = docStore.get(String(docId));
      if (!doc) throw new Error(`Unknown document ${String(docId)}`);
      const bytes = await docToPdf(doc, docStore.getSource(doc.id));
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Clean per-asset download resource (design mode, no embedded editable source).
  // Registered before asset-file; asset-file also strips trailing -clean as a fallback.
  server.registerResource(
    "asset-clean-file",
    new ResourceTemplate("file:///asset/{docId}-clean.pdf", { list: undefined }),
    {
      title: "Clean exported asset PDF",
      description: "Shareable design-mode asset PDF without embedded editable source.",
      mimeType: "application/pdf",
    },
    async (uri, { docId }) => {
      const bytes = await assetStore.exportPdf(String(docId), { includeSource: false });
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Per-asset download resource (design mode). Includes the embedded source
  // attachment so re-opening the exported PDF restores blocks losslessly.
  server.registerResource(
    "asset-file",
    new ResourceTemplate("file:///asset/{docId}.pdf", { list: undefined }),
    { title: "Exported asset PDF", description: "The design-mode asset with this id as a PDF.", mimeType: "application/pdf" },
    async (uri, { docId }) => {
      const rawId = String(docId);
      const isClean = rawId.endsWith("-clean");
      const id = isClean ? rawId.slice(0, -"-clean".length) : rawId;
      const bytes = await assetStore.exportPdf(id, { includeSource: !isClean });
      return { contents: [{ uri: uri.href, mimeType: "application/pdf", blob: Buffer.from(bytes).toString("base64") }] };
    },
  );

  // Called by the editor UI after edits. Hidden from the model.
  registerAppTool(
    server,
    "save_doc",
    {
      ...toolMeta("Save document (internal)", "write"),
      description: "Internal: the editor UI persists its edits with this. Do not call it yourself.",
      inputSchema: { doc: docSchema, ...versionFields, clientId: z.string().optional() },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ doc, ...opts }) => {
      try {
        return docResult(
          docStore.save(doc as PdfDoc, "user", { expectedVersion: expected(opts), clientId: opts.clientId, requireVersion: true }),
          "Saved.",
        );
      } catch (error) {
        const failure = toolFailure(error);
        if (error instanceof VersionConflictError) failure.structuredContent = { ...failure.structuredContent, doc: error.doc };
        return failure;
      }
    },
  );

  return server;
}
