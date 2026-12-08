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
import {
  MAX_OP_IMAGE_BYTES,
  MAX_OP_IMAGES_PER_CALL,
  MAX_OP_IMAGES_TOTAL_BYTES,
  type DecodedOpImage,
} from "./src/asset/ops.ts";
import { assetStore } from "./src/asset/store.ts";
import type { AssetDoc, AssetOp } from "./src/asset/types.ts";
import { base64DecodedLength } from "./src/asset/validate.ts";

export { MAX_OP_IMAGE_BYTES, MAX_OP_IMAGES_PER_CALL, MAX_OP_IMAGES_TOTAL_BYTES };
import { compressPdf, formatBytes } from "./src/pdf-compress.ts";
import { docToPdf } from "./src/pdf-export.ts";
import { describeIndices, parseRanges, splitAfter } from "./src/pdf-pages.ts";
import { docStore, titleFromFileName } from "./src/store.ts";
import type { PdfDoc } from "./src/types.ts";
import { docSummary, fileSlug } from "./src/types.ts";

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
    fontName: z.string().optional().describe("Font key from the server font registry, e.g. NotoSans-Regular or NotoSans-Bold (text)."),
    fontSize: z.number().optional().describe("Font size in pt (1–400, text)."),
    fontColor: z.string().optional().describe("Hex colour as #rrggbb or #rgb (text)."),
    lineHeight: z.number().optional().describe("Line height multiplier (> 0, text)."),
    alignment: z.enum(["left", "center", "right", "justify"]).optional().describe("Horizontal text alignment (text)."),
    verticalAlignment: z.enum(["top", "middle", "bottom"]).optional().describe("Vertical text alignment (text)."),
    characterSpacing: z.number().optional().describe("Extra letter spacing in pt (text)."),
    opacity: z.number().optional().describe("Opacity between 0 and 1 (all styled blocks)."),
    borderWidth: z.number().optional().describe("Border width in mm >= 0 (rectangle/ellipse)."),
    borderColor: z.string().optional().describe("Border hex colour #rrggbb/#rgb or empty string for none (rectangle/ellipse)."),
    color: z.string().optional().describe("Fill hex colour #rrggbb/#rgb or empty string for transparent (rectangle/ellipse), or line hex colour (line)."),
    radius: z.number().optional().describe("Corner radius in mm >= 0 (rectangle/ellipse)."),
    backgroundColor: z.string().optional().describe("Background hex colour #rrggbb/#rgb (qrcode, or text with empty string allowed)."),
    barColor: z.string().optional().describe("QR bar hex colour #rrggbb or #rgb (qrcode)."),
  })
  .describe("Style fields to update (text, rectangle, ellipse, line, or qrcode).");

const assetOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("set_text"),
    block: z.string().describe("Text or qrcode block name from get_asset, e.g. p1-t1 or p1-qr1."),
    text: z.string().describe("New full text or QR payload content for the block."),
  }),
  z.object({
    op: z.literal("set_image"),
    block: z.string().describe("Image block name from get_asset, e.g. p1-img1."),
    image: z.number().int().min(0).describe("0-based index into `images` (JPEG or PNG only). Keeps the block's box."),
  }),
  z.object({
    op: z.literal("set_style"),
    block: z.string().describe("Block name from get_asset (text, rectangle, ellipse, line, or qrcode)."),
    style: textStyleSchema,
  }),
  z.object({
    op: z.literal("move"),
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
    page: z.number().int().describe("1-based page number."),
    type: z.enum(["text", "image", "rectangle", "ellipse", "line", "qrcode"]).describe("Block type: text, image, rectangle, ellipse, line, or qrcode."),
    x: z.number().describe("Left coordinate in mm from the page's left edge."),
    y: z.number().describe("Top coordinate in mm from the page's top edge."),
    width: z.number().describe("Width in mm (> 0)."),
    height: z.number().describe("Height in mm (> 0)."),
    text: z.string().optional().describe("Initial content (for type 'text' or 'qrcode')."),
    style: textStyleSchema.optional().describe("Optional style overrides for text, rectangle, ellipse, line, or qrcode."),
    image: z.number().int().min(0).optional().describe("0-based index into `images` (required for type 'image', JPEG/PNG only)."),
    name: z.string().optional().describe("Optional unique block name; auto-generated as p{page}-{prefix}{n} if omitted."),
  }),
  z.object({
    op: z.literal("delete_block"),
    block: z.string().describe("Block name from get_asset to remove."),
  }),
]);

function decodePdfFile(file: FileInput): Uint8Array {
  const bytes = new Uint8Array(Buffer.from(file.base64, "base64"));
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
    .map((page, index) => `${index + 1}. ${page.name} (${Math.round(page.width)}×${Math.round(page.height)} pt, ${page.components.length} edits)`)
    .join("\n");
  return {
    content: [{ type: "text" as const, text: `${header}docId: ${doc.id}\n${docSummary(doc)}\n${pages}` }],
    structuredContent: { docId: doc.id, mode: "touchup" as const, doc },
  };
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function unknownDoc(docId: string) {
  return errorResult(`No document with id "${docId}" (never created, or expired after 7 days). Call open_asset_editor or open_pdf_editor to start a new one.`);
}

function unknownAsset(docId: string) {
  return errorResult(`No design-mode asset with id "${docId}" (never created, or expired after 7 days). Call open_asset_editor first.`);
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
async function resolveDoc(input: { docId?: string; file?: FileInput }, title?: string): Promise<PdfDoc | { error: ReturnType<typeof errorResult> }> {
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

export async function readEditorHtml(baseUrl: string, options?: { injectBaseGlobal?: boolean }): Promise<string> {
  let html = await fs.readFile(path.join(rootDir, "dist", "mcp-app.html"), "utf8");
  const cleanBase = baseUrl.replace(/\/+$/, "");
  if (cleanBase) {
    // Rewrite bundled asset references (./assets/... or /assets/...) to the
    // server's public URL so the HTML works inside opaque-origin host iframes.
    html = html.replace(/(src|href)=(["'])(?:\.)?\/assets\//g, `$1=$2${cleanBase}/assets/`);
  }
  if (options?.injectBaseGlobal !== false) {
    // The app runs inside the host's sandbox origin, so it needs to know where
    // this server lives to fetch the PDF and open download links.
    html = html.replace(BASE_URL_MARKER, `window.__CANVAS_BASE__=${JSON.stringify(baseUrl)}`);
  }
  return html;
}

export function createServer(baseUrl = ""): McpServer {
  const server = new McpServer(
    { name: "langdock-pdf-editor", version: "0.2.0" },
    {
      instructions: [
        "PDF editor with two modes:",
        "1. Design mode (open_asset_editor): use for editing the content and layout of generated PDF assets (text blocks, typography, moving/resizing, replacing images). It imports the PDF into editable blocks (or restores the editable source embedded in a previously exported PDF) and opens a visual editor where the user and you edit the same live document. If a PDF cannot be imported cleanly, open_asset_editor falls back to touch-up mode automatically.",
        "2. Touch-up mode (open_pdf_editor): use for annotating, signing, redacting/whiting out, highlighting, or reordering/rotating/deleting pages of arbitrary PDFs.",
        "Read-before-write rule for design mode: always call get_asset(docId) first to read exact block names, mm geometry, text, and current version, then call apply_asset_edits(docId, baseVersion, ops, images?). On a version conflict (the user edited the document in the UI), call get_asset again and retry with the new version. Never guess block names or baseVersion.",
        "When the user asks for the finished file or a download, call export_asset (design mode) or export_pdf (works for both modes) and read the returned resource link to attach the PDF.",
        "For file operations use split_pdf, merge_pdfs, and compress_pdf; each accepts attached files, touch-up docIds, or design-mode asset docIds.",
        "Pass attached PDFs directly in `file` without reading the file first. Do not call save_doc; the editor UI does that.",
      ].join(" "),
    },
  );

  registerAppTool(
    server,
    "open_asset_editor",
    {
      title: "Open asset editor (design mode)",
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
    async (input) => {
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
        return {
          content: [{ type: "text" as const, text: describeTouchupFallback(fallbackDoc.id!, fallbackDoc.title, fallbackDoc.pages.length, imported.report) }],
          structuredContent: {
            docId: fallbackDoc.id,
            mode: "touchup" as const,
            doc: fallbackDoc,
            report: imported.report,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "get_asset",
    {
      title: "Get asset blocks and version",
      description: [
        "Read the current version, lastEditedBy, and every editable block of a design-mode asset (names, mm coordinates/sizes, typography, full text, image mime/byte size).",
        "Always call this before apply_asset_edits so you have exact block names and the latest baseVersion.",
      ].join(" "),
      inputSchema: { docId: assetDocIdSchema },
    },
    async ({ docId }) => {
      const doc = assetStore.get(docId);
      if (!doc) {
        if (docStore.get(docId)) {
          return errorResult(`Document "${docId}" is open in touch-up mode, not design mode; get_asset only works on design-mode assets.`);
        }
        return unknownAsset(docId);
      }
      const { text, structured } = describeAsset(doc);
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: structured,
      };
    },
  );

  server.registerTool(
    "apply_asset_edits",
    {
      title: "Apply edits to a design-mode asset",
      description: [
        "Apply one or more structured edits to a design-mode asset. Call get_asset first to obtain block names and `baseVersion`.",
        "Units: positions and sizes (x, y, dx, dy, width, height) are in millimetres (top-left origin); fontSize and characterSpacing are in points (1–400 pt).",
        "Rules: set_text applies to text and qrcode blocks; set_style applies to text, rectangle, ellipse, line, and qrcode blocks (with properties matching the block type); set_image applies only to image blocks (keeps box, JPEG/PNG only); fontName must be a registered font key; hex colours must be #rrggbb or #rgb; width/height must be > 0; blocks may partially overlap page edges but cannot be completely outside their page.",
        "Valid ops in the batch apply even if another op is rejected; the open editor updates live. On a version conflict, call get_asset and retry with the new version.",
      ].join(" "),
      inputSchema: {
        docId: assetDocIdSchema,
        baseVersion: z.number().int().min(1).describe("Current version from get_asset or the previous apply_asset_edits result."),
        ops: z.array(assetOpSchema).min(1).describe("Ordered list of edits to apply."),
        images: z
          .array(imageFileSchema)
          .optional()
          .describe("Optional JPEG or PNG images referenced by 0-based index from set_image or add_block (type 'image') ops."),
      },
    },
    async (input) => {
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

        const result = assetStore.applyOps(input.docId, input.baseVersion, input.ops as AssetOp[], decodedImages);
        if (!result.ok) {
          if (result.reason === "unknown") {
            if (docStore.get(input.docId)) {
              return errorResult(`Document "${input.docId}" is open in touch-up mode, not design mode; apply_asset_edits only works on design-mode assets.`);
            }
            return unknownAsset(input.docId);
          }
          return errorResult(`document changed (now version ${result.doc!.version}); call get_asset and retry`);
        }

        const changed = result.doc.version !== input.baseVersion;
        return {
          content: [{ type: "text" as const, text: describeApplyResults(result.doc, result.results, changed) }],
          structuredContent: {
            docId: result.doc.id,
            version: result.doc.version,
            changed,
            results: result.results,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "export_asset",
    {
      title: "Export design-mode asset PDF",
      description: [
        "Export a design-mode asset to a PDF file (with real embedded fonts and the editable source attached so reopening it restores blocks exactly, unless clean=true).",
        "Use when the user asks for the finished file or a download. Read the returned resource link to attach the PDF.",
      ].join(" "),
      inputSchema: {
        docId: assetDocIdSchema,
        clean: z.boolean().optional().describe("Set true for a smaller shareable PDF without the embedded editable source JSON (default false)."),
      },
    },
    async ({ docId, clean }) => {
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
    },
  );

  registerAppTool(
    server,
    "open_pdf_editor",
    {
      title: "Open PDF editor (touch-up mode)",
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
    async (input) => {
      try {
        if (input.docId) {
          const existing = docStore.get(input.docId);
          if (!existing) return unknownDoc(input.docId);
          return docResult(existing, "Reopened the editor.");
        }
        if (input.file) {
          const doc = await docStore.createFromPdf(decodePdfFile(input.file), input.file.fileName, "agent", input.title);
          return docResult(doc, `Opened ${input.file.fileName} in the editor. The user edits it directly; you do not need to do anything else.`);
        }
        return docResult(docStore.createBlank(input.title), "Opened a blank document.");
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  let origin: string | undefined;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.origin && parsed.origin !== "null") origin = parsed.origin;
  } catch {
    // baseUrl may be empty or invalid in non-HTTP contexts; omit server origin from CSP.
  }
  const editorCsp: McpUiResourceCsp = {
    resourceDomains: [...(origin ? [origin] : []), "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
    ...(origin ? { connectDomains: [origin] } : {}),
  };
  const editorUiMeta: { ui: McpUiResourceMeta } = { ui: { csp: editorCsp } };

  registerAppResource(
    server,
    EDITOR_URI,
    EDITOR_URI,
    { mimeType: RESOURCE_MIME_TYPE, _meta: editorUiMeta },
    async () => ({
      contents: [{ uri: EDITOR_URI, mimeType: RESOURCE_MIME_TYPE, text: await readEditorHtml(baseUrl), _meta: editorUiMeta }],
    }),
  );

  server.registerTool(
    "export_pdf",
    {
      title: "Export edited PDF",
      description: [
        "Return the edited document as a PDF file (accepts either a touch-up docId or a design-mode asset docId). Use only when the user asks for the file or a download.",
        "The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: {
        docId: docIdSchema,
        clean: z.boolean().optional().describe("For design-mode assets, set true to omit the embedded editable source JSON (default false)."),
      },
    },
    async ({ docId, clean }) => {
      const doc = docStore.get(docId);
      if (doc) {
        const id = docStore.snapshot(doc);
        return {
          content: [
            { type: "text" as const, text: `${docSummary(doc)}. Read the linked resource to attach the PDF.` },
            fileLink(doc, "Read this resource to attach the edited PDF as a downloadable file"),
          ],
          structuredContent: { docId: doc.id, downloadUrl: baseUrl ? `${baseUrl}/download/${id}` : undefined },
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
    },
  );

  server.registerTool(
    "split_pdf",
    {
      title: "Split PDF",
      description: [
        "Split a PDF into separate files. Give `afterPage` to cut it in two (pages 1..afterPage and the rest), or `ranges` like [\"1-3\", \"4-\"] for any number of parts.",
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
    async (input) => {
      try {
        const doc = await resolveDoc(input);
        if (isError(doc)) return doc.error;
        const count = doc.pages.length;
        const groups = input.ranges?.length ? parseRanges(input.ranges, count) : input.afterPage ? splitAfter(input.afterPage, count) : null;
        if (!groups) return errorResult(`Give \`afterPage\` (1-${count - 1}) or \`ranges\`. The document has ${count} pages.`);
        const parts: PdfDoc[] = [];
        for (const [index, group] of groups.entries()) {
          parts.push(await docStore.createFromPages(doc, group, `${doc.title} - Part ${index + 1}`, "agent"));
        }
        const lines = parts.map((part, index) => `${index + 1}. ${part.title} · pages ${describeIndices(groups[index]!)} of the original · docId: ${part.id}`);
        return {
          content: [
            { type: "text" as const, text: `Split ${doc.title} (${count} pages) into ${parts.length} files. Read the linked resources to attach them.\n${lines.join("\n")}` },
            ...parts.map((part, index) => fileLink(part, `Part ${index + 1}: pages ${describeIndices(groups[index]!)}`)),
          ],
          structuredContent: { sourceDocId: doc.id, parts: parts.map((part, index) => ({ docId: part.id, title: part.title, pages: describeIndices(groups[index]!) })) },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerAppTool(
    server,
    "merge_pdfs",
    {
      title: "Merge PDFs",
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
    async (input) => {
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
          first.kind === "file"
            ? titleFromFileName(first.file.fileName)
            : first.kind === "doc"
              ? first.doc.title
              : first.asset.title;
        const title = input.title ?? `${firstTitle} (merged)`;
        let merged: PdfDoc;
        if (first.kind === "file") {
          merged = await docStore.createFromPdf(decodePdfFile(first.file), first.file.fileName, "agent", title);
        } else if (first.kind === "asset") {
          merged = await docStore.createFromPdf(first.bytes, first.asset.fileName ?? `${fileSlug(first.asset.title)}.pdf`, "agent", title);
        } else {
          merged = await docStore.createFromPages(first.doc, first.doc.pages.map((_, index) => index), title, "agent");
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
        return docResult(merged, `Merged ${inputs.length} PDFs (${names}) into one ${merged.pages.length}-page document and opened it in the editor.`);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "compress_pdf",
    {
      title: "Compress PDF",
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
    async (input) => {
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
        const compressed = await docStore.createFromPdf(result.bytes, `${fileSlug(sourceTitle)}-compressed.pdf`, "agent", `${sourceTitle} (compressed)`);
        const saved = result.before - result.after;
        const percent = Math.round((saved / result.before) * 100);
        const summary =
          percent >= 1
            ? `Compressed ${sourceTitle}: ${formatBytes(result.before)} → ${formatBytes(result.after)} (${percent}% smaller, ${result.images} image${result.images === 1 ? "" : "s"} re-encoded, level ${input.level ?? "medium"}).`
            : `${sourceTitle} is already as small as this can make it (${formatBytes(result.before)}); ${result.images ? "" : "it has no images worth re-encoding. "}Returning the file unchanged.`;
        const note = result.imagesSkipped ? " Image re-encoding was unavailable on the server; only unused data was removed." : "";
        return {
          content: [
            { type: "text" as const, text: `${summary}${note}\ndocId: ${compressed.id}. Read the linked resource to attach the file.` },
            fileLink(compressed, "The compressed PDF"),
          ],
          structuredContent: { docId: compressed.id, sourceDocId, before: result.before, after: result.after, images: result.images },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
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
    { title: "Clean exported asset PDF", description: "Shareable design-mode asset PDF without embedded editable source.", mimeType: "application/pdf" },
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
      title: "Save document (internal)",
      description: "Internal: the editor UI persists its edits with this. Do not call it yourself.",
      inputSchema: { doc: docSchema },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ doc }) => docResult(docStore.save(doc as PdfDoc, "user"), "Saved."),
  );

  return server;
}
