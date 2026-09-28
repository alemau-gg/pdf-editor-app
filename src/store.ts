import { randomUUID } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { extractPages, mergePdfs, pdfPageCount } from "./pdf-pages.ts";
import type { DocSource, Page, PdfDoc } from "./types.ts";
import { blankPage, emptyDoc, uid } from "./types.ts";

/**
 * Document storage keyed by doc id.
 *
 * Langdock (and other MCP hosts) call this server statelessly and send no
 * per-conversation identity, so the only safe scope is the doc id that the
 * opening tool call mints and returns. There is deliberately no "current doc".
 *
 * The original PDF bytes live next to the JSON, never inside it: the editor
 * fetches them once for rendering and the export reads them for the copy.
 */

const DOC_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SNAPSHOT_TTL_MS = 15 * 60 * 1000;
export const MAX_PDF_BYTES = 40 * 1024 * 1024;

type Entry<T> = { value: T; expires: number };

const docs = new Map<string, Entry<PdfDoc>>();
const sources = new Map<string, Entry<Uint8Array>>();
const snapshots = new Map<string, Entry<{ doc: PdfDoc; source: Uint8Array | null }>>();

function prune<T>(map: Map<string, Entry<T>>) {
  const now = Date.now();
  for (const [key, entry] of map) {
    if (entry.expires < now) map.delete(key);
  }
}

function newId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 20);
}

function normalize(doc: PdfDoc, id: string, source: DocSource, hasSource: boolean): PdfDoc {
  if (!doc.pages?.length) throw new Error("Document needs at least one page");
  return {
    ...doc,
    id,
    source,
    hasSource,
    updatedAt: new Date().toISOString(),
    pages: doc.pages.map((page, index) => ({
      ...page,
      name: page.name || `Page ${index + 1}`,
      sourceIndex: hasSource && typeof page.sourceIndex === "number" ? page.sourceIndex : -1,
      rotation: page.rotation ?? 0,
      background: page.background || "#ffffff",
      components: page.components ?? [],
    })),
  };
}

function put(doc: PdfDoc): PdfDoc {
  prune(docs);
  docs.set(doc.id!, { value: doc, expires: Date.now() + DOC_TTL_MS });
  return doc;
}

/** Page list of a PDF (displayed sizes, so /Rotate 90 pages come out landscape). */
export async function pagesFromPdf(bytes: Uint8Array): Promise<Page[]> {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  return pdf.getPages().map((page, index) => {
    const box = page.getCropBox();
    const rotation = ((Math.round(page.getRotation().angle / 90) * 90) % 360 + 360) % 360;
    const swap = rotation === 90 || rotation === 270;
    return {
      ...blankPage(swap ? box.height : box.width, swap ? box.width : box.height, `Page ${index + 1}`),
      sourceIndex: index,
    };
  });
}

export const docStore = {
  get(id: string | undefined): PdfDoc | undefined {
    if (!id) return undefined;
    prune(docs);
    return docs.get(id)?.value;
  },

  /** Original PDF for a doc, if it was created from one. */
  getSource(id: string | undefined): Uint8Array | undefined {
    if (!id) return undefined;
    prune(sources);
    return sources.get(id)?.value;
  },

  create(doc: PdfDoc, source: DocSource): PdfDoc {
    return put(normalize(doc, newId(), source, false));
  },

  createBlank(title = "Untitled document"): PdfDoc {
    return this.create(emptyDoc(title), "user");
  },

  /** New doc from a PDF: one page per page, edits empty, bytes kept aside. */
  async createFromPdf(bytes: Uint8Array, fileName: string, source: DocSource, title?: string): Promise<PdfDoc> {
    if (bytes.length > MAX_PDF_BYTES) throw new Error(`PDF is too large (${Math.round(bytes.length / 1e6)} MB, limit 40 MB)`);
    const pages = await pagesFromPdf(bytes);
    const id = newId();
    const doc = normalize(
      { ...emptyDoc(title ?? titleFromFileName(fileName)), fileName, pages },
      id,
      source,
      true,
    );
    prune(sources);
    sources.set(id, { value: bytes, expires: Date.now() + DOC_TTL_MS });
    return put(doc);
  },

  /**
   * New doc from a subset of `doc`'s pages (0-based indices into doc.pages,
   * in the given order). Edits stay editable: the original pages those
   * pages refer to are pulled into a new source PDF and re-indexed.
   */
  async createFromPages(doc: PdfDoc, indices: number[], title: string, source: DocSource = "user"): Promise<PdfDoc> {
    const picked = indices.map((index) => doc.pages[index]).filter((page): page is Page => !!page);
    if (!picked.length) throw new Error("No pages selected");
    const bytes = this.getSource(doc.id);
    const used = [...new Set(picked.map((page) => page.sourceIndex).filter((index) => index >= 0))];
    const remap = new Map(used.map((sourceIndex, position) => [sourceIndex, position]));
    const pages = picked.map((page) => ({
      ...structuredClone(page),
      id: uid("page"),
      sourceIndex: bytes && remap.has(page.sourceIndex) ? remap.get(page.sourceIndex)! : -1,
    }));
    const id = newId();
    const hasSource = !!bytes && used.length > 0;
    if (hasSource) {
      prune(sources);
      sources.set(id, { value: await extractPages(bytes!, used, title), expires: Date.now() + DOC_TTL_MS });
    }
    const fileName = doc.fileName ? doc.fileName.replace(/(\.pdf)?$/i, ` - ${title}.pdf`) : `${title}.pdf`;
    return put(normalize({ ...emptyDoc(title), fileName, pages }, id, source, hasSource));
  },

  /**
   * Append every page of another PDF to an existing doc. Its edits are kept
   * (the original pages keep their indices; the new ones follow).
   */
  async appendPdf(id: string, bytes: Uint8Array): Promise<PdfDoc> {
    const doc = this.get(id);
    if (!doc) throw new Error(`Unknown document ${id}`);
    if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF is too large (limit 40 MB)");
    const existing = this.getSource(id);
    const offset = existing ? await pdfPageCount(existing) : 0;
    const merged = existing ? await mergePdfs([existing, bytes]) : bytes;
    if (merged.length > MAX_PDF_BYTES) throw new Error("Merged PDF would exceed 40 MB");
    const appended = (await pagesFromPdf(bytes)).map((page, index) => ({
      ...page,
      name: `Page ${doc.pages.length + index + 1}`,
      sourceIndex: page.sourceIndex + offset,
    }));
    prune(sources);
    sources.set(id, { value: merged, expires: Date.now() + DOC_TTL_MS });
    return put(normalize({ ...doc, pages: [...doc.pages, ...appended] }, id, doc.source, true));
  },

  /**
   * Overwrite an existing doc. Unknown ids (expired or made up) create a new
   * doc so a client never writes into someone else's. The source bytes are
   * never part of a save; they stay with the id.
   */
  save(doc: PdfDoc, source: DocSource = "user"): PdfDoc {
    const existing = this.get(doc.id);
    if (!existing) return this.create(doc, source);
    // Touch the bytes so they outlive the doc they belong to.
    const bytes = sources.get(existing.id!);
    if (bytes) bytes.expires = Date.now() + DOC_TTL_MS;
    return put(normalize({ ...doc, fileName: doc.fileName ?? existing.fileName }, existing.id!, source, !!bytes));
  },

  /** Immutable copy for a one-off download link. */
  snapshot(doc: PdfDoc): string {
    prune(snapshots);
    const id = randomUUID();
    const source = this.getSource(doc.id) ?? null;
    snapshots.set(id, { value: { doc: structuredClone(doc), source }, expires: Date.now() + SNAPSHOT_TTL_MS });
    return id;
  },

  readSnapshot(id: string): { doc: PdfDoc; source: Uint8Array | null } | undefined {
    prune(snapshots);
    return snapshots.get(id)?.value;
  },
};

export function titleFromFileName(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || "Imported PDF";
}
