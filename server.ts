import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
// zod v4 API: `.meta({ format: "file" })` is how Langdock detects file inputs.
import { z } from "zod/v4";
import { docToPdf } from "./src/pdf-export.ts";
import { docStore } from "./src/store.ts";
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
        "PDF editor: an interactive editor the user works in directly, without prompting you for each change. They can rewrite lines of text, add text, images, highlights, rectangles and whiteouts, and reorder, rotate, delete or add pages.",
        "Use open_pdf_editor whenever the user wants to edit, annotate, or fix a PDF. If they attached a PDF, pass it in the `file` parameter directly; never read the file first.",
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
          {
            type: "resource_link" as const,
            uri: docFileUri(doc.id!),
            name: `${fileSlug(doc.title)}.pdf`,
            mimeType: "application/pdf",
            description: "Read this resource to attach the edited PDF as a downloadable file",
          },
        ],
        structuredContent: { docId: doc.id, downloadUrl: baseUrl ? `${baseUrl}/download/${id}` : undefined },
      };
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
