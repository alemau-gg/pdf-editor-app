import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { MAX_PDF_BYTES, titleFromFileName } from "../store.ts";
import { getFontRegistry } from "./fonts.ts";
import { applyOps as runOps, type DecodedOpImage } from "./ops.ts";
import { exportAssetPdf, readEmbeddedSource } from "./pdf-export.ts";
import { importPdf } from "./pdf-import.ts";
import type { AssetDoc, AssetOp, AssetPage, ImportReport, OpResult } from "./types.ts";
import { validatePages } from "./validate.ts";

const DOC_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Default total byte cap across stored docs (including embedded image data URLs) and backgrounds. */
export const DEFAULT_ASSET_STORE_MAX_BYTES = 512 * 1024 * 1024;

type DocEntry = { value: AssetDoc; expires: number; bytes: number };
type BgEntry = { value: Uint8Array; expires: number };

const docs = new Map<string, DocEntry>();
const backgrounds = new Map<string, BgEntry>();

function maxStoreBytes(): number {
  const raw = process.env.ASSET_STORE_MAX_BYTES;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_ASSET_STORE_MAX_BYTES;
}

function estimateEntryBytes(doc: AssetDoc, background?: Uint8Array): number {
  // Image data URLs live inside `doc.pages`, so JSON byte length captures them directly.
  return Buffer.byteLength(JSON.stringify(doc.pages), "utf8") + (background?.byteLength ?? 0);
}

function pruneAll() {
  const now = Date.now();
  for (const [key, entry] of docs) {
    if (entry.expires < now) {
      docs.delete(key);
      backgrounds.delete(key);
    }
  }
  for (const [key, entry] of backgrounds) {
    if (entry.expires < now || !docs.has(key)) {
      backgrounds.delete(key);
    }
  }
}

function newId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 20);
}

function put(doc: AssetDoc, background?: Uint8Array): AssetDoc {
  const expires = Date.now() + DOC_TTL_MS;
  pruneAll();

  const bg = background ?? backgrounds.get(doc.id)?.value;
  const bytes = estimateEntryBytes(doc, bg);

  // Re-insert so insertion order reflects most recent write for oldest-first eviction.
  docs.delete(doc.id);
  docs.set(doc.id, { value: doc, expires, bytes });
  if (bg) {
    backgrounds.delete(doc.id);
    backgrounds.set(doc.id, { value: bg, expires });
  }

  let totalBytes = 0;
  for (const entry of docs.values()) {
    totalBytes += entry.bytes;
  }

  const cap = maxStoreBytes();
  if (totalBytes > cap) {
    for (const [key, entry] of docs) {
      if (totalBytes <= cap) break;
      if (key === doc.id) continue;
      docs.delete(key);
      backgrounds.delete(key);
      totalBytes -= entry.bytes;
    }
  }

  return structuredClone(doc);
}

export const assetStore = {
  /** Open a PDF: restore the embedded source if present, else run the importer. Returns null when report.designMode is false. */
  async createFromPdf(
    bytes: Uint8Array,
    fileName: string,
    title?: string,
  ): Promise<{ doc: AssetDoc; report?: ImportReport } | { doc: null; report: ImportReport }> {
    if (bytes.length > MAX_PDF_BYTES) {
      throw new Error(`PDF is too large (${Math.round(bytes.length / 1e6)} MB, limit 40 MB)`);
    }

    const embedded = await readEmbeddedSource(bytes);
    if (embedded) {
      const id = newId();
      const version = Number.isSafeInteger(embedded.version) && embedded.version >= 1 ? embedded.version : 1;
      const doc: AssetDoc = {
        id,
        title: title ?? (embedded.title || titleFromFileName(fileName)),
        fileName,
        version,
        updatedAt: new Date().toISOString(),
        lastEditedBy: "import",
        origin: "embedded-source",
        pages: structuredClone(embedded.pages),
      };
      return { doc: put(doc, embedded.background) };
    }

    const { pages, background, report } = await importPdf(bytes);
    if (!report.designMode) {
      return { doc: null, report };
    }

    const id = newId();
    const doc: AssetDoc = {
      id,
      title: title ?? titleFromFileName(fileName),
      fileName,
      version: 1,
      updatedAt: new Date().toISOString(),
      lastEditedBy: "import",
      origin: "import",
      pages: structuredClone(pages),
      importReport: report,
    };
    return { doc: put(doc, background), report };
  },

  get(id: string | undefined): AssetDoc | undefined {
    if (!id) return undefined;
    pruneAll();
    const entry = docs.get(id);
    return entry ? structuredClone(entry.value) : undefined;
  },

  getBackground(id: string | undefined): Uint8Array | undefined {
    if (!id) return undefined;
    pruneAll();
    return backgrounds.get(id)?.value;
  },

  /** Whole-document save from the editor UI. Rejects when baseVersion is not current or pages fail validation. */
  saveFromUser(
    id: string,
    baseVersion: number,
    pages: AssetPage[],
  ):
    | { ok: true; doc: AssetDoc }
    | { ok: false; reason: "unknown" | "conflict" | "invalid"; doc?: AssetDoc; error?: string } {
    pruneAll();
    const existing = docs.get(id)?.value;
    if (!existing) return { ok: false, reason: "unknown" };
    if (existing.version !== baseVersion) {
      return { ok: false, reason: "conflict", doc: structuredClone(existing) };
    }

    const checked = validatePages(pages, {
      pageSizes: existing.pages.map((p) => ({ width: p.width, height: p.height })),
      fonts: getFontRegistry(),
    });
    if (!checked.ok) {
      return { ok: false, reason: "invalid", error: checked.error };
    }

    const nextPages = structuredClone(pages);
    if (isDeepStrictEqual(existing.pages, nextPages)) {
      return { ok: true, doc: put(existing) };
    }

    const updated: AssetDoc = {
      ...existing,
      version: existing.version + 1,
      updatedAt: new Date().toISOString(),
      lastEditedBy: "user",
      pages: nextPages,
    };
    return { ok: true, doc: put(updated) };
  },

  applyOps(
    id: string,
    baseVersion: number,
    ops: AssetOp[],
    images: ReadonlyArray<DecodedOpImage>,
  ): { ok: true; doc: AssetDoc; results: OpResult[] } | { ok: false; reason: "unknown" | "conflict"; doc?: AssetDoc } {
    pruneAll();
    const existing = docs.get(id)?.value;
    if (!existing) return { ok: false, reason: "unknown" };
    if (existing.version !== baseVersion) {
      return { ok: false, reason: "conflict", doc: structuredClone(existing) };
    }

    const { pages: nextPages, results } = runOps(existing.pages, ops, images, getFontRegistry());
    if (isDeepStrictEqual(existing.pages, nextPages)) {
      return { ok: true, doc: put(existing), results };
    }

    const updated: AssetDoc = {
      ...existing,
      version: existing.version + 1,
      updatedAt: new Date().toISOString(),
      lastEditedBy: "agent",
      pages: nextPages,
    };
    return { ok: true, doc: put(updated), results };
  },

  async exportPdf(id: string): Promise<Uint8Array> {
    pruneAll();
    const doc = docs.get(id)?.value;
    const background = backgrounds.get(id)?.value;
    if (!doc || !background) {
      throw new Error(`Unknown asset document ${id}`);
    }
    return exportAssetPdf(doc, background);
  },
};
