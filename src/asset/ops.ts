import type {
  Alignment,
  AssetOp,
  AssetPage,
  Block,
  EllipseBlock,
  ImageBlock,
  LineBlock,
  OpImage,
  OpResult,
  QrcodeBlock,
  RectangleBlock,
  TextBlock,
  TextStyle,
  VerticalAlignment,
} from "./types.ts";
import { validateImageDataUrl } from "./validate.ts";

export interface OpsFontLookup {
  has(key: string): boolean;
  fallbackKey?: string;
  entries?: ReadonlyArray<{ key: string }>;
}

/** Max decoded bytes per image passed to apply_asset_edits (10 MB). */
export const MAX_OP_IMAGE_BYTES = 10 * 1024 * 1024;
/** Max number of images accepted in a single apply_asset_edits call. */
export const MAX_OP_IMAGES_PER_CALL = 20;
/** Max total decoded bytes across all images in a single apply_asset_edits call (40 MB). */
export const MAX_OP_IMAGES_TOTAL_BYTES = 40 * 1024 * 1024;

/** An OpImage that may carry a pre-validation error from sharp decoding. */
export type DecodedOpImage = OpImage & { error?: string };

const ALIGNMENTS = new Set<Alignment>(["left", "center", "right", "justify"]);
const VERTICAL_ALIGNMENTS = new Set<VerticalAlignment>(["top", "middle", "bottom"]);
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const DEFAULT_FONT_KEY = "NotoSans-Regular";
const MAX_LISTED_BLOCKS = 20;

export function normalizeHexColor(value: string): string | null {
  const match = HEX_COLOR_RE.exec(value);
  if (!match) return null;
  const hex = match[1]!.toLowerCase();
  if (hex.length === 3) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return `#${hex}`;
}

/** Validate an OpImage as JPEG or PNG, enforcing caps and surfacing any decode error. */
export function validateOpImage(
  index: number,
  images: ReadonlyArray<DecodedOpImage>,
): { ok: true; dataUrl: string } | { ok: false; message: string } {
  if (images.length > MAX_OP_IMAGES_PER_CALL) {
    return {
      ok: false,
      message: `Too many images (${images.length}, limit ${MAX_OP_IMAGES_PER_CALL} per call).`,
    };
  }
  if (!Number.isInteger(index) || index < 0 || index >= images.length) {
    return {
      ok: false,
      message:
        images.length === 0
          ? `Image index ${index} out of range (no images provided).`
          : `Image index ${index} out of range (valid: 0-${images.length - 1}).`,
    };
  }
  const entry = images[index];
  if (entry?.error) {
    return { ok: false, message: entry.error };
  }
  const checked = validateImageDataUrl(entry?.dataUrl ?? "", `Image ${index}`, MAX_OP_IMAGE_BYTES);
  if (!checked.ok) {
    return { ok: false, message: checked.message };
  }
  return { ok: true, dataUrl: checked.dataUrl };
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** True when the box overlaps the page at all (partial edge overlap is allowed). */
function overlapsPage(x: number, y: number, width: number, height: number, page: AssetPage): boolean {
  return x + width > 0 && x < page.width && y + height > 0 && y < page.height;
}

function findBlock(pages: AssetPage[], name: string): { pageIndex: number; blockIndex: number; page: AssetPage; block: Block } | null {
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex]!;
    for (let blockIndex = 0; blockIndex < page.blocks.length; blockIndex++) {
      const block = page.blocks[blockIndex]!;
      if (block.name === name) {
        return { pageIndex, blockIndex, page, block };
      }
    }
  }
  return null;
}

function allBlockNames(pages: AssetPage[]): string[] {
  const names: string[] = [];
  for (const page of pages) {
    for (const block of page.blocks) {
      names.push(block.name);
    }
  }
  return names;
}

function unknownBlockMessage(name: string, pages: AssetPage[]): string {
  const names = allBlockNames(pages);
  const pageCount = `${pages.length} page${pages.length === 1 ? "" : "s"}`;
  if (names.length === 0) {
    return `Unknown block "${name}" (document has 0 blocks across ${pageCount}).`;
  }
  const listed =
    names.length <= MAX_LISTED_BLOCKS
      ? names.join(", ")
      : `${names.slice(0, MAX_LISTED_BLOCKS).join(", ")}, ... (${names.length} total)`;
  return `Unknown block "${name}" (${pageCount}; valid blocks: ${listed}).`;
}

function fontListHint(fonts: OpsFontLookup): string {
  if (fonts.entries?.length) {
    return ` (available: ${fonts.entries.map((entry) => entry.key).join(", ")})`;
  }
  return "";
}

function defaultFontKey(fonts: OpsFontLookup): string {
  if (fonts.fallbackKey && fonts.has(fonts.fallbackKey)) return fonts.fallbackKey;
  if (fonts.entries?.length && fonts.has(fonts.entries[0]!.key)) return fonts.entries[0]!.key;
  return DEFAULT_FONT_KEY;
}

const ALLOWED_STYLE_KEYS: Record<Block["type"], ReadonlySet<keyof TextStyle>> = {
  text: new Set([
    "fontName",
    "fontSize",
    "fontColor",
    "lineHeight",
    "alignment",
    "verticalAlignment",
    "characterSpacing",
    "opacity",
    "backgroundColor",
  ]),
  image: new Set(),
  rectangle: new Set(["borderWidth", "borderColor", "color", "radius", "opacity"]),
  ellipse: new Set(["borderWidth", "borderColor", "color", "radius", "opacity"]),
  line: new Set(["color", "opacity"]),
  qrcode: new Set(["backgroundColor", "barColor", "opacity"]),
};

function validateStyle(
  style: TextStyle,
  fonts: OpsFontLookup,
  blockType: Block["type"],
  requireNonEmpty: boolean,
): { ok: true; patch: TextStyle } | { ok: false; message: string } {
  const allowed = ALLOWED_STYLE_KEYS[blockType];
  for (const [key, value] of Object.entries(style)) {
    if (value !== undefined && !allowed.has(key as keyof TextStyle)) {
      return { ok: false, message: `Style property "${key}" does not apply to ${blockType} blocks.` };
    }
  }

  const patch: TextStyle = {};
  let count = 0;

  if (style.fontName !== undefined) {
    if (typeof style.fontName !== "string" || !fonts.has(style.fontName)) {
      return { ok: false, message: `Unknown fontName "${String(style.fontName)}"${fontListHint(fonts)}.` };
    }
    patch.fontName = style.fontName;
    count++;
  }
  if (style.fontSize !== undefined) {
    if (!isFiniteNum(style.fontSize) || style.fontSize < 1 || style.fontSize > 400) {
      return { ok: false, message: `fontSize must be between 1 and 400 pt (got ${String(style.fontSize)}).` };
    }
    patch.fontSize = style.fontSize;
    count++;
  }
  if (style.fontColor !== undefined) {
    const normalized = typeof style.fontColor === "string" ? normalizeHexColor(style.fontColor) : null;
    if (!normalized) {
      return { ok: false, message: `fontColor must be #rrggbb or #rgb (got "${String(style.fontColor)}").` };
    }
    patch.fontColor = normalized;
    count++;
  }
  if (style.lineHeight !== undefined) {
    if (!isFiniteNum(style.lineHeight) || style.lineHeight <= 0 || style.lineHeight > 10) {
      return { ok: false, message: `lineHeight must be > 0 and <= 10 (got ${String(style.lineHeight)}).` };
    }
    patch.lineHeight = style.lineHeight;
    count++;
  }
  if (style.alignment !== undefined) {
    if (!ALIGNMENTS.has(style.alignment)) {
      return { ok: false, message: `alignment must be one of left, center, right, justify (got "${String(style.alignment)}").` };
    }
    patch.alignment = style.alignment;
    count++;
  }
  if (style.verticalAlignment !== undefined) {
    if (!VERTICAL_ALIGNMENTS.has(style.verticalAlignment)) {
      return {
        ok: false,
        message: `verticalAlignment must be one of top, middle, bottom (got "${String(style.verticalAlignment)}").`,
      };
    }
    patch.verticalAlignment = style.verticalAlignment;
    count++;
  }
  if (style.characterSpacing !== undefined) {
    if (!isFiniteNum(style.characterSpacing)) {
      return { ok: false, message: `characterSpacing must be a finite number (got ${String(style.characterSpacing)}).` };
    }
    patch.characterSpacing = style.characterSpacing;
    count++;
  }
  if (style.opacity !== undefined) {
    if (!isFiniteNum(style.opacity) || style.opacity < 0 || style.opacity > 1) {
      return { ok: false, message: `opacity must be between 0 and 1 (got ${String(style.opacity)}).` };
    }
    patch.opacity = style.opacity;
    count++;
  }
  if (style.borderWidth !== undefined) {
    if (!isFiniteNum(style.borderWidth) || style.borderWidth < 0) {
      return { ok: false, message: `borderWidth must be >= 0 mm (got ${String(style.borderWidth)}).` };
    }
    patch.borderWidth = style.borderWidth;
    count++;
  }
  if (style.borderColor !== undefined) {
    if (style.borderColor === "") {
      patch.borderColor = "";
    } else {
      const normalized = typeof style.borderColor === "string" ? normalizeHexColor(style.borderColor) : null;
      if (!normalized) {
        return { ok: false, message: `borderColor must be #rrggbb, #rgb, or "" (got "${String(style.borderColor)}").` };
      }
      patch.borderColor = normalized;
    }
    count++;
  }
  if (style.color !== undefined) {
    if (style.color === "" && (blockType === "rectangle" || blockType === "ellipse")) {
      patch.color = "";
    } else {
      const normalized = typeof style.color === "string" ? normalizeHexColor(style.color) : null;
      if (!normalized) {
        return {
          ok: false,
          message:
            blockType === "line"
              ? `color must be #rrggbb or #rgb (got "${String(style.color)}").`
              : `color must be #rrggbb, #rgb, or "" (got "${String(style.color)}").`,
        };
      }
      patch.color = normalized;
    }
    count++;
  }
  if (style.radius !== undefined) {
    if (!isFiniteNum(style.radius) || style.radius < 0) {
      return { ok: false, message: `radius must be >= 0 mm (got ${String(style.radius)}).` };
    }
    patch.radius = style.radius;
    count++;
  }
  if (style.backgroundColor !== undefined) {
    if (style.backgroundColor === "" && blockType === "text") {
      patch.backgroundColor = "";
    } else {
      const normalized = typeof style.backgroundColor === "string" ? normalizeHexColor(style.backgroundColor) : null;
      if (!normalized) {
        return {
          ok: false,
          message:
            blockType === "text"
              ? `backgroundColor must be #rrggbb, #rgb, or "" (got "${String(style.backgroundColor)}").`
              : `backgroundColor must be #rrggbb or #rgb (got "${String(style.backgroundColor)}").`,
        };
      }
      patch.backgroundColor = normalized;
    }
    count++;
  }
  if (style.barColor !== undefined) {
    const normalized = typeof style.barColor === "string" ? normalizeHexColor(style.barColor) : null;
    if (!normalized) {
      return { ok: false, message: `barColor must be #rrggbb or #rgb (got "${String(style.barColor)}").` };
    }
    patch.barColor = normalized;
    count++;
  }

  if (requireNonEmpty && count === 0) {
    return { ok: false, message: "style must set at least one property." };
  }
  return { ok: true, patch };
}

const BLOCK_PREFIX: Record<Block["type"], string> = {
  text: "t",
  image: "img",
  rectangle: "rect",
  ellipse: "ell",
  line: "line",
  qrcode: "qr",
};

function nextBlockName(pages: AssetPage[], pageNumber: number, type: Block["type"]): string {
  const used = new Set(allBlockNames(pages));
  const prefix = `p${pageNumber}-${BLOCK_PREFIX[type]}`;
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

function applySingleOp(
  pages: AssetPage[],
  op: AssetOp,
  index: number,
  images: ReadonlyArray<DecodedOpImage>,
  fonts: OpsFontLookup,
): OpResult {
  switch (op.op) {
    case "set_text": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (found.block.type !== "text" && found.block.type !== "qrcode") {
        const label = found.block.type === "image" ? "an image" : `a ${found.block.type}`;
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Block "${op.block}" is ${label} block; set_text only applies to text and qrcode blocks.`,
        };
      }
      found.block.content = op.text;
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "set_image": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (found.block.type !== "image") {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Block "${op.block}" is a ${found.block.type} block; set_image only applies to image blocks.`,
        };
      }
      const checked = validateOpImage(op.image, images);
      if (!checked.ok) return { index, op: op.op, block: op.block, ok: false, message: checked.message };
      found.block.content = checked.dataUrl;
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "set_style": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (found.block.type === "image") {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Block "${op.block}" is an image block; set_style does not apply to image blocks.`,
        };
      }
      const checked = validateStyle(op.style, fonts, found.block.type, true);
      if (!checked.ok) return { index, op: op.op, block: op.block, ok: false, message: checked.message };
      Object.assign(found.block, checked.patch);
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "move": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (op.x === undefined && op.y === undefined && op.dx === undefined && op.dy === undefined) {
        return { index, op: op.op, block: op.block, ok: false, message: "move requires at least one of x, y, dx, dy (in mm)." };
      }
      if (
        (op.x !== undefined && !isFiniteNum(op.x)) ||
        (op.y !== undefined && !isFiniteNum(op.y)) ||
        (op.dx !== undefined && !isFiniteNum(op.dx)) ||
        (op.dy !== undefined && !isFiniteNum(op.dy))
      ) {
        return { index, op: op.op, block: op.block, ok: false, message: "move coordinates must be finite numbers." };
      }
      const newX = (op.x ?? found.block.position.x) + (op.dx ?? 0);
      const newY = (op.y ?? found.block.position.y) + (op.dy ?? 0);
      if (!overlapsPage(newX, newY, found.block.width, found.block.height, found.page)) {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Position (${newX.toFixed(1)}, ${newY.toFixed(1)}) puts block "${op.block}" completely outside page ${found.pageIndex + 1} (${found.page.width.toFixed(1)}×${found.page.height.toFixed(1)} mm).`,
        };
      }
      found.block.position = { x: newX, y: newY };
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "resize": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      if (op.width === undefined && op.height === undefined) {
        return { index, op: op.op, block: op.block, ok: false, message: "resize requires at least one of width or height (in mm)." };
      }
      if (op.width !== undefined && (!isFiniteNum(op.width) || op.width <= 0)) {
        return { index, op: op.op, block: op.block, ok: false, message: `width must be > 0 mm (got ${String(op.width)}).` };
      }
      if (op.height !== undefined && (!isFiniteNum(op.height) || op.height <= 0)) {
        return { index, op: op.op, block: op.block, ok: false, message: `height must be > 0 mm (got ${String(op.height)}).` };
      }
      const newWidth = op.width ?? found.block.width;
      const newHeight = op.height ?? found.block.height;
      if (!overlapsPage(found.block.position.x, found.block.position.y, newWidth, newHeight, found.page)) {
        return {
          index,
          op: op.op,
          block: op.block,
          ok: false,
          message: `Size ${newWidth.toFixed(1)}×${newHeight.toFixed(1)} mm leaves block "${op.block}" completely outside page ${found.pageIndex + 1}.`,
        };
      }
      found.block.width = newWidth;
      found.block.height = newHeight;
      return { index, op: op.op, block: op.block, ok: true };
    }

    case "add_block": {
      if (!Number.isInteger(op.page) || op.page < 1 || op.page > pages.length) {
        return {
          index,
          op: op.op,
          block: op.name,
          ok: false,
          message: `Page ${String(op.page)} is out of range (valid: 1-${pages.length}).`,
        };
      }
      const page = pages[op.page - 1]!;
      if (!isFiniteNum(op.x) || !isFiniteNum(op.y)) {
        return { index, op: op.op, block: op.name, ok: false, message: "x and y must be finite numbers (in mm)." };
      }
      if (!isFiniteNum(op.width) || op.width <= 0 || !isFiniteNum(op.height) || op.height <= 0) {
        return { index, op: op.op, block: op.name, ok: false, message: "width and height must be > 0 mm." };
      }
      if (!overlapsPage(op.x, op.y, op.width, op.height, page)) {
        return {
          index,
          op: op.op,
          block: op.name,
          ok: false,
          message: `Block at (${op.x.toFixed(1)}, ${op.y.toFixed(1)}) ${op.width.toFixed(1)}×${op.height.toFixed(1)} mm is completely outside page ${op.page} (${page.width.toFixed(1)}×${page.height.toFixed(1)} mm).`,
        };
      }

      let name: string;
      if (op.name !== undefined) {
        const trimmed = op.name.trim();
        if (!trimmed) {
          return { index, op: op.op, block: op.name, ok: false, message: "Block name must not be empty." };
        }
        if (findBlock(pages, trimmed)) {
          return { index, op: op.op, block: trimmed, ok: false, message: `Block name "${trimmed}" is already in use.` };
        }
        name = trimmed;
      } else {
        name = nextBlockName(pages, op.page, op.type);
      }

      let stylePatch: TextStyle = {};
      if (op.style) {
        const checked = validateStyle(op.style, fonts, op.type, false);
        if (!checked.ok) return { index, op: op.op, block: name, ok: false, message: checked.message };
        stylePatch = checked.patch;
      }

      if (op.type === "text") {
        const block: TextBlock = {
          name,
          type: "text",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content: op.text ?? "",
          fontName: stylePatch.fontName ?? defaultFontKey(fonts),
          fontSize: stylePatch.fontSize ?? 11,
          fontColor: stylePatch.fontColor ?? "#000000",
          lineHeight: stylePatch.lineHeight ?? 1.2,
          alignment: stylePatch.alignment ?? "left",
          verticalAlignment: stylePatch.verticalAlignment ?? "top",
          ...(stylePatch.characterSpacing !== undefined ? { characterSpacing: stylePatch.characterSpacing } : {}),
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
          ...(stylePatch.backgroundColor !== undefined ? { backgroundColor: stylePatch.backgroundColor } : {}),
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "rectangle" || op.type === "ellipse") {
        const block: RectangleBlock | EllipseBlock = {
          name,
          type: op.type,
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          borderWidth: stylePatch.borderWidth ?? 1,
          borderColor: stylePatch.borderColor ?? "#000000",
          color: stylePatch.color ?? "",
          radius: stylePatch.radius ?? 0,
          readOnly: true,
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "line") {
        const block: LineBlock = {
          name,
          type: "line",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          color: stylePatch.color ?? "#000000",
          readOnly: true,
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.type === "qrcode") {
        const block: QrcodeBlock = {
          name,
          type: "qrcode",
          position: { x: op.x, y: op.y },
          width: op.width,
          height: op.height,
          content: op.text ?? "https://pdfme.com/",
          backgroundColor: stylePatch.backgroundColor ?? "#ffffff",
          barColor: stylePatch.barColor ?? "#000000",
          ...(stylePatch.opacity !== undefined ? { opacity: stylePatch.opacity } : {}),
        };
        page.blocks.push(block);
        return { index, op: op.op, block: name, ok: true };
      }

      if (op.image === undefined) {
        return { index, op: op.op, block: name, ok: false, message: "add_block with type \"image\" requires an image index." };
      }
      const checked = validateOpImage(op.image, images);
      if (!checked.ok) return { index, op: op.op, block: name, ok: false, message: checked.message };
      const block: ImageBlock = {
        name,
        type: "image",
        position: { x: op.x, y: op.y },
        width: op.width,
        height: op.height,
        content: checked.dataUrl,
      };
      page.blocks.push(block);
      return { index, op: op.op, block: name, ok: true };
    }

    case "delete_block": {
      const found = findBlock(pages, op.block);
      if (!found) return { index, op: op.op, block: op.block, ok: false, message: unknownBlockMessage(op.block, pages) };
      found.page.blocks.splice(found.blockIndex, 1);
      return { index, op: op.op, block: op.block, ok: true };
    }
  }
}

export function applyOps(
  pages: AssetPage[],
  ops: AssetOp[],
  images: ReadonlyArray<DecodedOpImage>,
  fonts: OpsFontLookup,
): { pages: AssetPage[]; results: OpResult[] } {
  const nextPages = structuredClone(pages);
  const results: OpResult[] = [];
  for (let index = 0; index < ops.length; index++) {
    results.push(applySingleOp(nextPages, ops[index]!, index, images, fonts));
  }
  return { pages: nextPages, results };
}
