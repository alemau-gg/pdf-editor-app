import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
// zod v4 API: `.meta({ format: "file" })` is how Langdock detects file inputs.
import { z } from "zod/v4";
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

type FileInput = z.infer<typeof fileSchema>;

const docIdSchema = z.string().describe("Document id returned by open_pdf_editor (shown in its result as `docId`).");

function decodePdfFile(file: FileInput): Uint8Array {
  const bytes = new Uint8Array(Buffer.from(file.base64, "base64"));
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  if (!head.includes("%PDF-")) {
    throw new Error(`${file.fileName} does not look like a PDF (${file.mimeType}). Attach a .pdf file.`);
  }
  return bytes;
}

function docResult(doc: PdfDoc, extra?: string) {
  const header = extra ? `${extra}\n\n` : "";
  const pages = doc.pages
    .map((page, index) => `${index + 1}. ${page.name} (${Math.round(page.width)}×${Math.round(page.height)} pt, ${page.components.length} edits)`)
    .join("\n");
  return {
    content: [{ type: "text" as const, text: `${header}docId: ${doc.id}\n${docSummary(doc)}\n${pages}` }],
    structuredContent: { docId: doc.id, doc },
  };
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function unknownDoc(docId: string) {
  return errorResult(`No document with id "${docId}" (never created, or expired after 7 days). Call open_pdf_editor to start a new one.`);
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

/** A doc from either a docId or an attached file; whichever the model passed. */
async function resolveDoc(input: { docId?: string; file?: FileInput }, title?: string): Promise<PdfDoc | { error: ReturnType<typeof errorResult> }> {
  if (input.docId) {
    const doc = docStore.get(input.docId);
    return doc ?? { error: unknownDoc(input.docId) };
  }
  if (input.file) return docStore.createFromPdf(decodePdfFile(input.file), input.file.fileName, "agent", title);
  return { error: errorResult("Pass either `docId` (from open_pdf_editor) or the attached PDF in `file`.") };
}

function isError<T>(value: T | { error: ReturnType<typeof errorResult> }): value is { error: ReturnType<typeof errorResult> } {
  return typeof value === "object" && value !== null && "error" in value && !("pages" in value);
}

async function readEditorHtml(baseUrl: string): Promise<string> {
  const html = await fs.readFile(path.join(rootDir, "dist", "mcp-app.html"), "utf8");
  // The app runs inside the host's sandbox origin, so it needs to know where
  // this server lives to fetch the PDF and open download links.
  return html.replace(BASE_URL_MARKER, `window.__CANVAS_BASE__=${JSON.stringify(baseUrl)}`);
}

export function createServer(baseUrl = ""): McpServer {
  const server = new McpServer(
    { name: "langdock-pdf-editor", version: "0.1.0" },
    {
      instructions: [
        "PDF editor: an interactive editor the user works in directly, without prompting you for each change. They can rewrite lines of text, add text, images, highlights, rectangles, whiteouts and signatures (drawn or typed), and reorder, rotate, delete or add pages.",
        "Use open_pdf_editor whenever the user wants to edit, annotate, sign, or fix a PDF. If they attached a PDF, pass it in the `file` parameter directly; never read the file first.",
        "For file operations use the dedicated tools: split_pdf (one PDF into several by page ranges), merge_pdfs (several PDFs into one, opens in the editor), compress_pdf (smaller file). Each accepts attached files or docIds.",
        "The editor persists its own edits. Only call export_pdf when the user asks for the file or a download; it needs the docId from open_pdf_editor.",
        "Do not call save_doc; the editor UI does that.",
      ].join(" "),
    },
  );

  registerAppTool(
    server,
    "open_pdf_editor",
    {
      title: "Open PDF editor",
      description: [
        "Open the interactive PDF editor for the user. This is the only tool needed to start or continue editing; do not read or inspect the file first.",
        "If the user attached a PDF, pass it in `file` (the editor opens with every page rendered and editable).",
        "Pass `docId` to reopen a document from earlier in the conversation. With no input, opens a blank A4 page.",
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

  registerAppResource(server, EDITOR_URI, EDITOR_URI, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{ uri: EDITOR_URI, mimeType: RESOURCE_MIME_TYPE, text: await readEditorHtml(baseUrl) }],
  }));

  server.registerTool(
    "export_pdf",
    {
      title: "Export edited PDF",
      description: [
        "Return the edited document as a PDF file. Use only when the user asks for the file or a download.",
        "The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: { docId: docIdSchema },
    },
    async ({ docId }) => {
      const doc = docStore.get(docId);
      if (!doc) return unknownDoc(docId);
      const id = docStore.snapshot(doc);
      return {
        content: [
          { type: "text" as const, text: `${docSummary(doc)}. Read the linked resource to attach the PDF.` },
          fileLink(doc, "Read this resource to attach the edited PDF as a downloadable file"),
        ],
        structuredContent: { docId: doc.id, downloadUrl: baseUrl ? `${baseUrl}/download/${id}` : undefined },
      };
    },
  );

  server.registerTool(
    "split_pdf",
    {
      title: "Split PDF",
      description: [
        "Split a PDF into separate files. Give `afterPage` to cut it in two (pages 1..afterPage and the rest), or `ranges` like [\"1-3\", \"4-\"] for any number of parts.",
        "Takes the attached PDF in `file` or a `docId` from open_pdf_editor (edits made in the editor are kept). Each part is returned as a resource link; read them to hand the user the files.",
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
        "Pass the attached PDFs in `files` and/or earlier documents in `docIds` (their edits are kept). At least two inputs in total.",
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
        const inputs: Array<{ kind: "file"; file: FileInput } | { kind: "doc"; doc: PdfDoc }> = [];
        for (const file of input.files ?? []) inputs.push({ kind: "file", file });
        for (const docId of input.docIds ?? []) {
          const doc = docStore.get(docId);
          if (!doc) return unknownDoc(docId);
          inputs.push({ kind: "doc", doc });
        }
        if (inputs.length < 2) return errorResult("Merging needs at least two PDFs (attached files and/or docIds).");

        const first = inputs[0]!;
        const title = input.title ?? `${first.kind === "file" ? titleFromFileName(first.file.fileName) : first.doc.title} (merged)`;
        let merged: PdfDoc;
        if (first.kind === "file") {
          merged = await docStore.createFromPdf(decodePdfFile(first.file), first.file.fileName, "agent", title);
        } else {
          merged = await docStore.createFromPages(first.doc, first.doc.pages.map((_, index) => index), title, "agent");
        }
        for (const next of inputs.slice(1)) {
          const bytes = next.kind === "file" ? decodePdfFile(next.file) : await docToPdf(next.doc, docStore.getSource(next.doc.id));
          merged = await docStore.appendPdf(merged.id!, bytes);
        }
        const names = inputs.map((item) => (item.kind === "file" ? item.file.fileName : item.doc.title)).join(", ");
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
        "Takes the attached PDF in `file` or a `docId` (edits are flattened into the result). Returns the compressed file as a new document with a resource link; read it to hand the user the file.",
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
        const doc = await resolveDoc(input);
        if (isError(doc)) return doc.error;
        const source = await docToPdf(doc, docStore.getSource(doc.id));
        const result = await compressPdf(source, input.level ?? "medium");
        const compressed = await docStore.createFromPdf(result.bytes, `${fileSlug(doc.title)}-compressed.pdf`, "agent", `${doc.title} (compressed)`);
        const saved = result.before - result.after;
        const percent = Math.round((saved / result.before) * 100);
        const summary =
          percent >= 1
            ? `Compressed ${doc.title}: ${formatBytes(result.before)} → ${formatBytes(result.after)} (${percent}% smaller, ${result.images} image${result.images === 1 ? "" : "s"} re-encoded, level ${input.level ?? "medium"}).`
            : `${doc.title} is already as small as this can make it (${formatBytes(result.before)}); ${result.images ? "" : "it has no images worth re-encoding. "}Returning the file unchanged.`;
        const note = result.imagesSkipped ? " Image re-encoding was unavailable on the server; only unused data was removed." : "";
        return {
          content: [
            { type: "text" as const, text: `${summary}${note}\ndocId: ${compressed.id}. Read the linked resource to attach the file.` },
            fileLink(compressed, "The compressed PDF"),
          ],
          structuredContent: { docId: compressed.id, sourceDocId: doc.id, before: result.before, after: result.after, images: result.images },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  // Per-doc download resource. Langdock turns resources/read contents into an
  // attachment; the last path segment becomes the filename.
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
