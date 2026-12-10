import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cors from "cors";
import express from "express";
import type { Request, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getFontRegistry } from "./src/asset/fonts.ts";
import { assetStore, type PageMutationAction } from "./src/asset/store.ts";
import type { AssetPage } from "./src/asset/types.ts";
import { detectScannedPages, isOcrAvailable, ocrPdf } from "./src/ocr.ts";
import { compressPdf, formatBytes } from "./src/pdf-compress.ts";
import type { CompressLevel } from "./src/pdf-compress.ts";
import { docToPdf, type ExportPdfOptions } from "./src/pdf-export.ts";
import { inspectPdfForms } from "./src/pdf-forms.ts";
import { describeIndices, parseRanges, pdfPageCount, splitAfter } from "./src/pdf-pages.ts";
import { docStore, MAX_PDF_BYTES } from "./src/store.ts";
import type { PdfDoc } from "./src/types.ts";
import { fileSlug } from "./src/types.ts";
import { createServer, readEditorHtml } from "./server.ts";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 8789);

async function sendEditor(req: Request, res: Response) {
  try {
    const html = await readEditorHtml(publicBaseUrl(req), { injectBaseGlobal: false });
    res.type("html").send(html);
  } catch (error) {
    fail(res, error, 500);
  }
}

function publicBaseUrl(req: Request): string {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  const proto = String(req.headers["x-forwarded-proto"] ?? req.protocol).split(",")[0]!.trim();
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? `localhost:${port}`).split(",")[0]!.trim();
  return `${proto}://${host}`;
}

function requireMcpAuth(req: Request, res: Response, next: () => void) {
  const token = process.env.MCP_AUTH_TOKEN;
  if (!token) {
    next();
    return;
  }
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

function fail(res: Response, error: unknown, status = 400) {
  res.status(status).json({ error: error instanceof Error ? error.message : "Invalid document" });
}

const SNAPSHOT_OPTIONS_TTL_MS = 15 * 60 * 1000;
const snapshotOptions = new Map<string, { options: ExportPdfOptions; expires: number }>();

function pruneSnapshotOptions() {
  const now = Date.now();
  for (const [key, entry] of snapshotOptions) {
    if (entry.expires < now) snapshotOptions.delete(key);
  }
}


export async function isUnmodifiedFromSource(doc: PdfDoc, source: Uint8Array | undefined): Promise<boolean> {
  if (!source?.length) return false;
  if (doc.watermark?.text?.trim()) return false;
  if (doc.headerFooter) {
    const hf = doc.headerFooter;
    if (
      hf.pageNumbers ||
      hf.headerLeft?.trim() ||
      hf.headerCenter?.trim() ||
      hf.headerRight?.trim() ||
      hf.footerLeft?.trim() ||
      hf.footerCenter?.trim() ||
      hf.footerRight?.trim()
    ) {
      return false;
    }
  }
  if (
    doc.metadata &&
    (doc.metadata.title?.trim() ||
      doc.metadata.author?.trim() ||
      doc.metadata.subject?.trim() ||
      doc.metadata.keywords?.trim())
  ) {
    return false;
  }
  if (doc.flattenForms) return false;
  if (doc.formValues && Object.keys(doc.formValues).length > 0) return false;
  for (let index = 0; index < doc.pages.length; index++) {
    const page = doc.pages[index]!;
    if (page.sourceIndex !== index) return false;
    if ((page.rotation ?? 0) !== 0) return false;
    if (page.cropBox) return false;
    if (page.components && page.components.length > 0) return false;
  }
  return (await pdfPageCount(source)) === doc.pages.length;
}

export function createApp(options?: { requireEditorHtml?: boolean }): express.Express {
  if (options?.requireEditorHtml) {
    const editorHtml = path.join(rootDir, "dist", "mcp-app.html");
    if (!fs.existsSync(editorHtml)) throw new Error("Missing dist/mcp-app.html. Run `pnpm build` first.");
  }

  const app = express();
  app.use(cors());
  // Base64 PDFs come through here in standalone mode.
  app.use(express.json({ limit: "60mb" }));

  app.get("/health", (_req, res) => {
    res.type("text/plain").send("ok\n");
  });

  // ---- Design-mode asset API ----

  app.post("/api/assets", async (req, res) => {
    try {
      const base64 = typeof req.body?.base64 === "string" ? req.body.base64 : "";
      if (!base64) throw new Error("Missing base64 PDF payload");
      const bytes = new Uint8Array(Buffer.from(base64, "base64"));
      if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
      if (!Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF-")) {
        throw new Error("That file is not a PDF");
      }
      const fileName = typeof req.body?.fileName === "string" && req.body.fileName ? req.body.fileName : "document.pdf";
      const title = typeof req.body?.title === "string" ? req.body.title : undefined;
      const imported = await assetStore.createFromPdf(bytes, fileName, title);
      if (imported.doc) {
        res.json({ mode: "design", doc: imported.doc, ...(imported.report ? { report: imported.report } : {}) });
        return;
      }
      res.json({ mode: "touchup", report: imported.report });
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/api/assets/:id", (req, res) => {
    const doc = assetStore.get(String(req.params.id));
    if (!doc) {
      res.status(404).json({ error: "Unknown asset" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ doc });
  });

  app.get("/api/assets/:id/version", (req, res) => {
    const doc = assetStore.get(String(req.params.id));
    if (!doc) {
      res.status(404).json({ error: "Unknown asset" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ version: doc.version, lastEditedBy: doc.lastEditedBy });
  });

  app.get("/api/assets/:id/background.pdf", (req, res) => {
    const bytes = assetStore.getBackground(String(req.params.id));
    if (!bytes) {
      res.status(404).type("text/plain").send("No background PDF for this asset\n");
      return;
    }
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.type("application/pdf").send(Buffer.from(bytes));
  });

  app.put("/api/assets/:id", (req, res) => {
    const baseVersion = req.body?.baseVersion;
    const pages = req.body?.pages as AssetPage[] | undefined;
    if (typeof baseVersion !== "number" || !Number.isInteger(baseVersion) || !Array.isArray(pages)) {
      res.status(400).json({ error: "Expected baseVersion (integer) and pages (array)" });
      return;
    }
    const result = assetStore.saveFromUser(String(req.params.id), baseVersion, pages);
    if (!result.ok) {
      if (result.reason === "unknown") {
        res.status(404).json({ error: "Unknown asset" });
        return;
      }
      if (result.reason === "invalid") {
        res.status(400).json({ error: result.error ?? "Invalid asset pages" });
        return;
      }
      res.status(409).json({ error: "conflict", doc: result.doc });
      return;
    }
    res.json({ doc: result.doc });
  });

  app.post("/api/assets/:id/pages", async (req, res) => {
    const baseVersion = req.body?.baseVersion;
    const action = req.body?.action;
    const pageIndex = req.body?.pageIndex;
    const toIndex = req.body?.toIndex;
    if (typeof baseVersion !== "number" || !Number.isInteger(baseVersion) || typeof action !== "string") {
      res.status(400).json({ ok: false, error: "Expected baseVersion (integer) and action" });
      return;
    }
    if (pageIndex !== undefined && (typeof pageIndex !== "number" || !Number.isInteger(pageIndex))) {
      res.status(400).json({ ok: false, error: "pageIndex must be an integer" });
      return;
    }
    if (toIndex !== undefined && (typeof toIndex !== "number" || !Number.isInteger(toIndex))) {
      res.status(400).json({ ok: false, error: "toIndex must be an integer" });
      return;
    }
    try {
      const result = await assetStore.mutatePages(String(req.params.id), {
        baseVersion,
        action: action as PageMutationAction,
        pageIndex,
        toIndex,
      });
      if (!result.ok) {
        if (result.reason === "unknown") {
          res.status(404).json({ ok: false, error: "Unknown asset" });
          return;
        }
        if (result.reason === "conflict") {
          res.status(409).json({ ok: false, error: "version_conflict", doc: result.doc });
          return;
        }
        res.status(400).json({ ok: false, error: result.error });
        return;
      }
      res.status(200).json({ ok: true, doc: result.doc });
    } catch (error) {
      res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "Page mutation failed" });
    }
  });

  app.get("/api/assets/:id/export.pdf", async (req, res) => {
    const id = String(req.params.id);
    const doc = assetStore.get(id);
    const background = assetStore.getBackground(id);
    if (!doc || !background) {
      res.status(404).type("text/plain").send("Unknown asset\n");
      return;
    }
    try {
      const clean = req.query.clean === "1" || req.query.clean === "true";
      const bytes = await assetStore.exportPdf(id, { includeSource: !clean });
      res.setHeader("Content-Disposition", `attachment; filename="${fileSlug(doc.title)}${clean ? "-clean" : ""}.pdf"`);
      res.setHeader("Cache-Control", "no-store");
      res.type("application/pdf").send(Buffer.from(bytes));
    } catch (error) {
      console.error("Asset export failed:", error);
      res.status(500).type("text/plain").send("Could not export the asset PDF. Please try again.\n");
    }
  });

  // ---- Font registry API ----

  app.get("/api/fonts", (_req, res) => {
    try {
      const registry = getFontRegistry();
      res.json({
        fonts: registry.entries.map((entry) => ({
          key: entry.key,
          url: `/fonts/${encodeURIComponent(entry.file)}`,
          fallback: !!entry.fallback,
        })),
      });
    } catch (error) {
      fail(res, error, 500);
    }
  });

  app.get("/fonts/:file", (req, res) => {
    try {
      const registry = getFontRegistry();
      const requested = String(req.params.file);
      // Only serve font files explicitly listed in the registry (never resolve arbitrary paths).
      const entry = registry.entries.find((item) => item.file === requested);
      if (!entry) {
        res.status(404).type("text/plain").send("Unknown font\n");
        return;
      }
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.type("font/ttf").send(Buffer.from(registry.bytes(entry.key)));
    } catch (error) {
      fail(res, error, 500);
    }
  });

  // ---- Standalone touch-up editor API ----
  // (the MCP path goes through tools). Everything is keyed by doc id; there is no server-wide current doc.
  app.post("/api/docs", async (req, res) => {
    try {
      const base64 = typeof req.body?.pdfBase64 === "string" ? req.body.pdfBase64 : "";
      if (base64) {
        const bytes = new Uint8Array(Buffer.from(base64, "base64"));
        if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
        const fileName = typeof req.body?.fileName === "string" ? req.body.fileName : "document.pdf";
        res.json(await docStore.createFromPdf(bytes, fileName, "user"));
        return;
      }
      res.json(docStore.createBlank(typeof req.body?.title === "string" ? req.body.title : undefined));
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/api/docs/:id", (req, res) => {
    const doc = docStore.get(String(req.params.id));
    if (!doc) {
      res.status(404).json({ error: "Unknown document" });
      return;
    }
    res.json(doc);
  });

  // The original PDF, for the editor to render pages from.
  app.get("/api/docs/:id/file", (req, res) => {
    const bytes = docStore.getSource(String(req.params.id));
    if (!bytes) {
      res.status(404).type("text/plain").send("No PDF for this document\n");
      return;
    }
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.type("application/pdf").send(Buffer.from(bytes));
  });

  app.put("/api/docs/:id", (req, res) => {
    try {
      res.json(docStore.save({ ...req.body, id: String(req.params.id) }));
    } catch (error) {
      fail(res, error);
    }
  });

  // The editor's document-level actions. Each starts from the doc as the
  // client has it on screen (`doc` in the body) so unsaved edits count.
  const bodyDoc = (req: Request): PdfDoc | undefined => {
    const doc = req.body?.doc as PdfDoc | undefined;
    if (!doc?.pages?.length) return undefined;
    return docStore.save({ ...doc, id: String(req.params.id) });
  };
  const downloadLink = (req: Request, doc: PdfDoc) => `${publicBaseUrl(req)}/download/${docStore.snapshot(doc)}`;

  app.post("/api/docs/:id/split", async (req, res) => {
    try {
      const doc = bodyDoc(req) ?? docStore.get(String(req.params.id));
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const count = doc.pages.length;
      const groups = Array.isArray(req.body?.ranges)
        ? parseRanges(req.body.ranges.map(String), count)
        : splitAfter(Number(req.body?.afterPage), count);
      const parts = [];
      for (const [index, group] of groups.entries()) {
        const part = await docStore.createFromPages(doc, group, `${doc.title} - Part ${index + 1}`);
        parts.push({ id: part.id, title: part.title, pages: describeIndices(group), pageCount: part.pages.length, downloadUrl: downloadLink(req, part) });
      }
      res.json({ parts });
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/api/docs/:id/merge", async (req, res) => {
    try {
      const doc = bodyDoc(req) ?? docStore.get(String(req.params.id));
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const base64 = typeof req.body?.pdfBase64 === "string" ? req.body.pdfBase64 : "";
      if (!base64) throw new Error("Missing pdfBase64");
      const bytes = new Uint8Array(Buffer.from(base64, "base64"));
      if (!Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF-")) throw new Error("That file is not a PDF");
      res.json(await docStore.appendPdf(doc.id!, bytes));
    } catch (error) {
      fail(res, error);
    }
  });

  app.post("/api/docs/:id/compress", async (req, res) => {
    try {
      const doc = bodyDoc(req) ?? docStore.get(String(req.params.id));
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const level = (["light", "medium", "strong"].includes(req.body?.level) ? req.body.level : "medium") as CompressLevel;
      const source = docStore.getSource(doc.id);
      const inputBytes = (await isUnmodifiedFromSource(doc, source)) ? source! : await docToPdf(doc, source);
      const result = await compressPdf(inputBytes, level);
      const savedEnough = result.after < result.before * 0.99;
      const compressed = savedEnough
        ? await docStore.createFromPdf(result.bytes, `${fileSlug(doc.title)}-compressed.pdf`, "user", `${doc.title} (compressed)`)
        : doc;
      res.json({
        doc: compressed,
        before: result.before,
        after: result.after,
        images: result.images,
        imagesSkipped: !!result.imagesSkipped,
        summary: savedEnough
          ? `${formatBytes(result.before)} → ${formatBytes(result.after)} (${Math.round(((result.before - result.after) / result.before) * 100)}% smaller)`
          : `Already compact (${formatBytes(result.before)}), nothing to gain`,
        downloadUrl: downloadLink(req, compressed),
      });
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/api/docs/:id/scanned", async (req, res) => {
    try {
      const id = String(req.params.id);
      const doc = docStore.get(id);
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const avail = await isOcrAvailable();
      const source = docStore.getSource(id);
      const scanResult = source
        ? await detectScannedPages(source)
        : {
            totalPages: doc.pages.length,
            scannedPages: [] as number[],
            digitalPages: Array.from({ length: doc.pages.length }, (_, i) => i + 1),
          };
      res.json({
        available: avail.available,
        tesseractVersion: avail.tesseractVersion,
        languages: avail.languages,
        ...scanResult,
      });
    } catch (error) {
      fail(res, error, 500);
    }
  });

  app.post("/api/docs/:id/ocr", async (req, res) => {
    try {
      const id = String(req.params.id);
      const existing = docStore.get(id);
      if (!existing) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const avail = await isOcrAvailable();
      if (!avail.available) {
        res.status(503).json({ error: "OCR is unavailable on this server (missing pdftoppm, or neither the PP-OCR models nor tesseract)" });
        return;
      }
      const doc = bodyDoc(req) ?? existing;
      const source = docStore.getSource(doc.id);
      const bytes = source ?? (await docToPdf(doc, null));
      const ocrRes = await ocrPdf(bytes, {
        pages: req.body?.pages,
        lang: typeof req.body?.lang === "string" ? req.body.lang : undefined,
        dpi: req.body?.dpi !== undefined ? Number(req.body.dpi) : undefined,
        force: req.body?.force !== undefined ? Boolean(req.body.force) : undefined,
        autoRotate: req.body?.autoRotate !== undefined ? Boolean(req.body.autoRotate) : undefined,
      });
      const ocrDoc = await docStore.createFromPdf(
        ocrRes.bytes,
        doc.fileName ?? "document.pdf",
        "user",
        `${doc.title} (OCR)`,
      );
      res.json({
        doc: ocrDoc,
        pagesProcessed: ocrRes.pagesProcessed,
        pagesSkipped: ocrRes.pagesSkipped,
        totalWords: ocrRes.totalWords,
        averageConfidence: ocrRes.averageConfidence,
        language: ocrRes.language,
        engine: ocrRes.engine,
        ...(ocrRes.pagesNotProcessed ? { pagesNotProcessed: ocrRes.pagesNotProcessed } : {}),
        warnings: ocrRes.warnings,
        downloadUrl: downloadLink(req, ocrDoc),
      });
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/api/docs/:id/forms", async (req, res) => {
    try {
      const id = String(req.params.id);
      const doc = docStore.get(id);
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const source = docStore.getSource(id);
      const fields = source ? await inspectPdfForms(source) : [];
      res.json({
        fields,
        formValues: doc.formValues ?? {},
        flattenForms: !!doc.flattenForms,
      });
    } catch (error) {
      fail(res, error, 500);
    }
  });

  app.post("/api/docs/:id/extract", async (req, res) => {
    try {
      const id = String(req.params.id);
      const existing = docStore.get(id);
      if (!existing && !req.body?.doc?.pages?.length) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }
      const doc = bodyDoc(req) ?? existing;
      if (!doc) {
        res.status(404).json({ error: "Unknown document" });
        return;
      }

      let indices: number[];
      if (Array.isArray(req.body?.pages)) {
        if (req.body.pages.length === 0) throw new Error("pages must not be empty");
        indices = req.body.pages.map((p: unknown) => {
          if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > doc.pages.length) {
            throw new Error(`Invalid page number ${String(p)} (expected 1-${doc.pages.length})`);
          }
          return p - 1;
        });
      } else if (Array.isArray(req.body?.ranges) && req.body.ranges.length > 0) {
        indices = parseRanges(req.body.ranges.map(String), doc.pages.length).flat();
      } else {
        throw new Error("Expected pages (1-based integer array) or ranges");
      }

      const title =
        typeof req.body?.title === "string" && req.body.title.trim()
          ? req.body.title.trim()
          : `${doc.title} (extracted)`;
      const extracted = await docStore.createFromPages(doc, indices, title, "user");
      res.json({
        doc: extracted,
        downloadUrl: downloadLink(req, extracted),
      });
    } catch (error) {
      fail(res, error);
    }
  });

  // Download of an exact snapshot: the editor posts the doc it has on screen,
  // gets a short-lived id back, and opens /download/:id in a new tab. Needed
  // because the MCP host sandbox blocks <a download> inside the iframe.
  app.post("/api/snapshots", (req, res) => {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      const isWrapped = Boolean(body && typeof body === "object" && "doc" in body && body.doc && typeof body.doc === "object");
      const doc = (isWrapped ? body!.doc : body) as PdfDoc | undefined;
      if (!doc?.pages?.length) throw new Error("Document needs at least one page");

      let redactedPagePngs: Map<number, Uint8Array> | undefined;
      const rawRedacted = body?.redactedPagePngs;
      if (rawRedacted !== undefined && rawRedacted !== null) {
        if (typeof rawRedacted !== "object" || Array.isArray(rawRedacted)) {
          throw new Error("redactedPagePngs must be an object mapping 0-based page indices to base64 strings");
        }
        redactedPagePngs = new Map<number, Uint8Array>();
        for (const [key, value] of Object.entries(rawRedacted as Record<string, unknown>)) {
          if (!/^(0|[1-9]\d*)$/.test(key)) {
            throw new Error(`Invalid redactedPagePngs page index "${key}"`);
          }
          const pageIndex = Number(key);
          if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) {
            throw new Error(`Invalid redactedPagePngs page index "${key}"`);
          }
          if (typeof value !== "string") {
            throw new Error(`redactedPagePngs[${key}] must be a base64 string`);
          }
          const cleaned = value.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
          if (!cleaned) {
            throw new Error(`redactedPagePngs[${key}] must not be empty`);
          }
          const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));
          if (bytes.length === 0) {
            throw new Error(`redactedPagePngs[${key}] decoded to empty bytes`);
          }
          redactedPagePngs.set(pageIndex, bytes);
        }
      }

      const flatten = Boolean(body?.flatten);
      const id = docStore.snapshot(doc);
      if (redactedPagePngs || flatten) {
        pruneSnapshotOptions();
        snapshotOptions.set(id, {
          options: {
            ...(redactedPagePngs ? { redactedPagePngs } : {}),
            ...(flatten ? { flatten: true } : {}),
          },
          expires: Date.now() + SNAPSHOT_OPTIONS_TTL_MS,
        });
      }
      res.json({ id, url: `${publicBaseUrl(req)}/download/${id}` });
    } catch (error) {
      fail(res, error);
    }
  });

  app.get("/download/:id", async (req, res) => {
    const snapshotId = String(req.params.id);
    const snapshot = docStore.readSnapshot(snapshotId);
    if (!snapshot) {
      res.status(404).type("text/plain").send("This download link has expired. Press Download in the editor again.\n");
      return;
    }
    pruneSnapshotOptions();
    const cachedOptions = snapshotOptions.get(snapshotId)?.options;
    try {
      const bytes = await docToPdf(snapshot.doc, snapshot.source, cachedOptions);
      res.setHeader("Content-Disposition", `attachment; filename="${fileSlug(snapshot.doc.title)}.pdf"`);
      res.setHeader("Cache-Control", "no-store");
      res.type("application/pdf").send(Buffer.from(bytes));
    } catch (error) {
      console.error("Export failed:", error);
      res.status(500).type("text/plain").send("Could not build the PDF. Please try again.\n");
    }
  });

  app.get("/", sendEditor);
  app.get("/editor", sendEditor);
  app.use("/assets", express.static(path.join(rootDir, "dist", "assets"), { maxAge: "1y", immutable: true }));
  app.use(express.static(path.join(rootDir, "dist")));

  app.all("/mcp", requireMcpAuth, async (req, res) => {
    const server = createServer(publicBaseUrl(req));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP error:", error);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  return app;
}

async function start() {
  const app = createApp({ requireEditorHtml: true });
  app.listen(port, "0.0.0.0", () => {
    console.log(`PDF editor on http://0.0.0.0:${port}`);
    console.log(`Editor: http://localhost:${port}/editor`);
    console.log(`MCP:    http://localhost:${port}/mcp`);
  });
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}
if (isEntrypoint()) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
