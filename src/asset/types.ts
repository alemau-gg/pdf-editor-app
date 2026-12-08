/**
 * Asset document: the editable model of the design mode.
 *
 * A block is a pdfme schema (https://pdfme.com) of type "text", "image", "rectangle", "ellipse", "line", or "qrcode".
 * Units follow pdfme: millimetres, origin at the top-left corner of the page,
 * font sizes in points. `name` is the block id and is unique in the document.
 *
 * The background PDF (everything of the original that is not an editable
 * block: vector shapes, colour bars, rules) is stored next to the document,
 * never inside this JSON. It has the same number of pages as `pages`.
 */

export const SOURCE_ATTACHMENT_NAME = "maverik-editor-source.json";
export const SOURCE_FORMAT = "maverik-editor-source";
export const SOURCE_FORMAT_VERSION = 1;

export type Alignment = "left" | "center" | "right" | "justify";
export type VerticalAlignment = "top" | "middle" | "bottom";

export interface BlockBase {
  /** Block id, unique in the document, e.g. "p1-t3" or "p1-img1". */
  name: string;
  position: { x: number; y: number };
  width: number;
  height: number;
  rotate?: number;
  opacity?: number;
  /** Other pdfme schema properties pass through untouched. */
  [key: string]: unknown;
}

export interface TextBlock extends BlockBase {
  type: "text";
  content: string;
  /** Key of a font in the font registry (fonts/fonts.json), e.g. "NotoSans-Bold". */
  fontName: string;
  fontSize: number;
  fontColor: string;
  lineHeight: number;
  alignment: Alignment;
  verticalAlignment: VerticalAlignment;
  characterSpacing?: number;
  backgroundColor?: string;
}

export interface ImageBlock extends BlockBase {
  type: "image";
  /** data URL (image/jpeg or image/png). */
  content: string;
}

export interface RectangleBlock extends BlockBase {
  type: "rectangle";
  borderWidth: number;
  borderColor: string;
  color: string;
  radius?: number;
  readOnly?: boolean;
}

export interface EllipseBlock extends BlockBase {
  type: "ellipse";
  borderWidth: number;
  borderColor: string;
  color: string;
  radius?: number;
  readOnly?: boolean;
}

export interface LineBlock extends BlockBase {
  type: "line";
  color: string;
  readOnly?: boolean;
}

export interface QrcodeBlock extends BlockBase {
  type: "qrcode";
  content: string;
  backgroundColor?: string;
  barColor?: string;
}

export type Block = TextBlock | ImageBlock | RectangleBlock | EllipseBlock | LineBlock | QrcodeBlock;

export interface AssetPage {
  /** Page size in mm. */
  width: number;
  height: number;
  blocks: Block[];
}

export interface FontMapping {
  /** Font name as found in the PDF, subset prefix removed, e.g. "Helvetica-Bold". */
  pdfFont: string;
  /** Registry key it was mapped to. */
  fontKey: string;
  /** false when the fallback rule was used (the typeface will differ from the original). */
  exact: boolean;
}

export interface ImportReport {
  pages: number;
  textBlocks: number;
  images: number;
  fonts: FontMapping[];
  /** Plain sentences for the model and the user, e.g. "Page 2: rotated text left in the background." */
  warnings: string[];
  /** true: the document opens in design mode. false: fall back to the touch-up editor. */
  designMode: boolean;
  /** Why designMode is false. */
  reason?: string;
}

export type AssetOrigin = "import" | "embedded-source";
export type AssetEditor = "import" | "user" | "agent";

export interface AssetDoc {
  id: string;
  title: string;
  fileName?: string;
  /** Starts at 1. +1 for every accepted change, by the user or by the model. */
  version: number;
  updatedAt: string;
  lastEditedBy: AssetEditor;
  origin: AssetOrigin;
  pages: AssetPage[];
  importReport?: ImportReport;
}

/** Content of the `maverik-editor-source.json` attachment inside an exported PDF. */
export interface EmbeddedSource {
  format: typeof SOURCE_FORMAT;
  formatVersion: number;
  title: string;
  version: number;
  pages: AssetPage[];
  /** The background PDF, base64. */
  backgroundPdf: string;
}

// ---- model edits (apply_asset_edits) ----

export interface TextStyle {
  fontName?: string;
  fontSize?: number;
  fontColor?: string;
  lineHeight?: number;
  alignment?: Alignment;
  verticalAlignment?: VerticalAlignment;
  characterSpacing?: number;
  opacity?: number;
  borderWidth?: number;
  borderColor?: string;
  color?: string;
  radius?: number;
  backgroundColor?: string;
  barColor?: string;
}

export type AssetOp =
  | { op: "set_text"; block: string; text: string }
  /** `image` is an index into the `images` list passed with the call. */
  | { op: "set_image"; block: string; image: number }
  | { op: "set_style"; block: string; style: TextStyle }
  /** Absolute position in mm (x, y) and/or a relative shift (dx, dy). */
  | { op: "move"; block: string; x?: number; y?: number; dx?: number; dy?: number }
  | { op: "resize"; block: string; width?: number; height?: number }
  | {
      op: "add_block";
      /** 1-based page number. */
      page: number;
      type: "text" | "image" | "rectangle" | "ellipse" | "line" | "qrcode";
      x: number;
      y: number;
      width: number;
      height: number;
      text?: string;
      style?: TextStyle;
      image?: number;
      name?: string;
    }
  | { op: "delete_block"; block: string };

export interface OpResult {
  index: number;
  op: AssetOp["op"];
  block?: string;
  ok: boolean;
  /** Reason when ok is false. */
  message?: string;
}

/** An image passed with apply_asset_edits, already decoded. */
export interface OpImage {
  dataUrl: string;
  /** Pixel size if known; used to keep the aspect ratio. */
  width?: number;
  height?: number;
}
