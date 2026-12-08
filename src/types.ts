/**
 * Data model of a PDF being edited.
 *
 * All geometry is in PDF points (1/72 in), top-left origin, in the page's
 * *displayed* orientation (intrinsic /Rotate plus the user's rotation). The
 * original PDF is kept untouched; edits are layers drawn on top at export.
 */

export type ComponentType = "text" | "image" | "rect";
export type TextAlign = "left" | "center" | "right";
export type ObjectFit = "cover" | "contain" | "fill";
export type DocSource = "sample" | "user" | "agent";
export type Rotation = 0 | 90 | 180 | 270;

export type Component = {
  id: string;
  type: ComponentType;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  text?: string;
  /** pt */
  fontSize?: number;
  fontWeight?: number;
  fontFamily?: string;
  color?: string;
  textAlign?: TextAlign;
  lineHeight?: number;
  src?: string;
  objectFit?: ObjectFit;
  background?: string;
  borderRadius?: number;
  border?: string;
  padding?: number;
  /** Highlighter: multiply with the page underneath so text stays legible. */
  blend?: "multiply";
  /** Marks a rect that hides part of the original page (whiteout), a
   *  highlighter rect, or an image that is a signature. */
  role?: "whiteout" | "highlight" | "signature";
  /** Text layer from "Edit text": the original line it rewrites. */
  replaces?: string;
  /** Whiteout from "Edit text": id of the text layer it sits under. */
  coverFor?: string;
};

export type Page = {
  id: string;
  name: string;
  /** 0-based page in the original PDF; -1 for a page added in the editor. */
  sourceIndex: number;
  /** Displayed size in pt (already swapped for 90°/270° intrinsic rotation). */
  width: number;
  height: number;
  /** Extra rotation applied in the editor, on top of the PDF's own. */
  rotation: Rotation;
  background: string;
  components: Component[];
};

export type WatermarkConfig = {
  text: string;
  opacity?: number;
  fontSize?: number;
  color?: string;
  angle?: number;
};

export type PdfDoc = {
  /** Server-assigned. Every tool call and save is scoped to this id. */
  id?: string;
  title: string;
  pages: Page[];
  source: DocSource;
  updatedAt: string;
  /** Original file name, for the download. */
  fileName?: string;
  /** Whether the server holds an original PDF for this doc (pages with a
   *  sourceIndex refer to it). The bytes travel separately, never in JSON. */
  hasSource?: boolean;
  /** Optional diagonal watermark drawn across every page on export. */
  watermark?: WatermarkConfig | null;
};

/** Page sizes for new pages, pt. */
export const PAGE_SIZES = {
  A4: { width: 595.28, height: 841.89 },
  Letter: { width: 612, height: 792 },
} as const;

export function uid(prefix = "id"): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function defaultComponent(type: ComponentType | "highlight" | "whiteout", x: number, y: number): Component {
  const base = { id: uid(type), x, y, opacity: 1 };
  if (type === "text") {
    return {
      ...base,
      type: "text",
      name: "Text",
      width: 220,
      height: 32,
      text: "Double-click to edit",
      fontSize: 12,
      fontWeight: 400,
      fontFamily: "Helvetica, Arial, sans-serif",
      color: "#111111",
      textAlign: "left",
      lineHeight: 1.25,
    };
  }
  if (type === "image") {
    return { ...base, type: "image", name: "Image", width: 200, height: 140, src: "", objectFit: "contain" };
  }
  if (type === "highlight") {
    return {
      ...base,
      type: "rect",
      name: "Highlight",
      role: "highlight",
      width: 160,
      height: 16,
      background: "#ffe066",
      blend: "multiply",
    };
  }
  if (type === "whiteout") {
    return { ...base, type: "rect", name: "Whiteout", role: "whiteout", width: 160, height: 20, background: "#ffffff" };
  }
  return {
    ...base,
    type: "rect",
    name: "Rectangle",
    width: 160,
    height: 100,
    background: "rgba(68, 105, 252, 0.12)",
    border: "1.5px solid #4469fc",
    borderRadius: 4,
  };
}

export function blankPage(width: number = PAGE_SIZES.A4.width, height: number = PAGE_SIZES.A4.height, name = "Page"): Page {
  return { id: uid("page"), name, sourceIndex: -1, width, height, rotation: 0, background: "#ffffff", components: [] };
}

export function emptyDoc(title = "Untitled document"): PdfDoc {
  return { title, pages: [blankPage(undefined, undefined, "Page 1")], source: "user", updatedAt: new Date().toISOString() };
}

export function clampComponent(component: Component, page: Page): Component {
  const width = Math.max(4, Math.min(component.width, page.width));
  const height = Math.max(4, Math.min(component.height, page.height));
  return {
    ...component,
    width,
    height,
    x: Math.max(0, Math.min(component.x, page.width - width)),
    y: Math.max(0, Math.min(component.y, page.height - height)),
    opacity: Math.max(0, Math.min(component.opacity, 1)),
  };
}

/** Displayed size after a further rotation. */
export function rotatedSize(page: Page, by: 90 | -90): { width: number; height: number; rotation: Rotation } {
  const rotation = (((page.rotation + by) % 360) + 360) % 360 as Rotation;
  return { width: page.height, height: page.width, rotation };
}

export function docSummary(doc: PdfDoc): string {
  const layers = doc.pages.reduce((sum, page) => sum + page.components.length, 0);
  return `${doc.title} · ${doc.pages.length} page${doc.pages.length === 1 ? "" : "s"} · ${layers} edit${layers === 1 ? "" : "s"}`;
}

export function fileSlug(title: string): string {
  return (
    (title || "document")
      .toLowerCase()
      .replace(/\.pdf$/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "document"
  );
}
