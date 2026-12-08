const IMAGE_DATA_URL_RE = /^data:(image\/(?:jpeg|jpg|png));base64,([A-Za-z0-9+/=\r\n]+)$/i;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

/** Tolerance in mm when comparing submitted page sizes against stored/background page sizes. */
export const PAGE_SIZE_TOLERANCE_MM = 0.5;

export interface ValidatePagesExpect {
  pageSizes: ReadonlyArray<{ width: number; height: number }>;
  fonts: { has(key: string): boolean };
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasMagicBytes(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

/** Exact decoded byte count for a whitespace-stripped base64 string. */
export function base64DecodedLength(cleanBase64: string): number {
  if (!cleanBase64.length) return 0;
  let padding = 0;
  if (cleanBase64.endsWith("==")) padding = 2;
  else if (cleanBase64.endsWith("=")) padding = 1;
  return Math.floor((cleanBase64.length * 3) / 4) - padding;
}

/**
 * Validate a PNG or JPEG base64 data URL (header, non-empty payload, optional size cap,
 * and PNG/JPEG magic bytes). Returns the canonicalised data URL on success.
 */
export function validateImageDataUrl(
  raw: string,
  label = "Image",
  maxBytes?: number,
): { ok: true; dataUrl: string; byteLength: number } | { ok: false; message: string } {
  const match = IMAGE_DATA_URL_RE.exec(raw);
  if (!match) {
    return {
      ok: false,
      message: `${label} must be a base64 data URL of type image/jpeg or image/png.`,
    };
  }
  const rawMime = match[1]!.toLowerCase();
  const payload = match[2]!.replace(/\s+/g, "");
  if (!payload) {
    return { ok: false, message: `${label} has empty image data.` };
  }
  const byteLength = base64DecodedLength(payload);
  if (byteLength <= 0) {
    return { ok: false, message: `${label} has empty image data.` };
  }
  if (maxBytes !== undefined && byteLength > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    const actualMb = Math.round((byteLength / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      message: `${label} is too large (${actualMb} MB, limit ${limitMb} MB).`,
    };
  }
  // Decode only the header bytes needed to verify PNG (8 B) or JPEG (3 B) magic.
  const headerBytes = new Uint8Array(Buffer.from(payload.slice(0, 16), "base64"));
  const mime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  if (mime === "image/png" && !hasMagicBytes(headerBytes, PNG_MAGIC)) {
    return { ok: false, message: `${label} claims image/png but does not have valid PNG bytes.` };
  }
  if (mime === "image/jpeg" && !hasMagicBytes(headerBytes, JPEG_MAGIC)) {
    return { ok: false, message: `${label} claims image/jpeg but does not have valid JPEG bytes.` };
  }
  return { ok: true, dataUrl: `data:${mime};base64,${payload}`, byteLength };
}

/**
 * Validate untrusted `pages` (from PUT /api/assets/:id or an embedded PDF source)
 * before storing or restoring them.
 */
export function validatePages(
  pages: unknown,
  expect: ValidatePagesExpect,
): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(pages)) {
    return { ok: false, error: "pages must be an array." };
  }
  if (expect.pageSizes.length === 0) {
    return { ok: false, error: "Document must have at least one page." };
  }
  if (pages.length !== expect.pageSizes.length) {
    return {
      ok: false,
      error: `Expected ${expect.pageSizes.length} page${expect.pageSizes.length === 1 ? "" : "s"}, got ${pages.length}.`,
    };
  }

  const seenNames = new Set<string>();

  for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
    const pageNum = pageIdx + 1;
    const rawPage = pages[pageIdx];
    if (!rawPage || typeof rawPage !== "object" || Array.isArray(rawPage)) {
      return { ok: false, error: `Page ${pageNum} must be an object.` };
    }
    const page = rawPage as Record<string, unknown>;
    const expectedSize = expect.pageSizes[pageIdx]!;

    if (!isFiniteNum(page.width) || page.width <= 0 || !isFiniteNum(page.height) || page.height <= 0) {
      return { ok: false, error: `Page ${pageNum} width and height must be positive finite numbers.` };
    }
    if (
      Math.abs(page.width - expectedSize.width) > PAGE_SIZE_TOLERANCE_MM ||
      Math.abs(page.height - expectedSize.height) > PAGE_SIZE_TOLERANCE_MM
    ) {
      return {
        ok: false,
        error: `Page ${pageNum} size (${page.width}×${page.height} mm) does not match expected size (${expectedSize.width.toFixed(2)}×${expectedSize.height.toFixed(2)} mm).`,
      };
    }

    if (!Array.isArray(page.blocks)) {
      return { ok: false, error: `Page ${pageNum} blocks must be an array.` };
    }

    for (let blockIdx = 0; blockIdx < page.blocks.length; blockIdx++) {
      const rawBlock = page.blocks[blockIdx];
      if (!rawBlock || typeof rawBlock !== "object" || Array.isArray(rawBlock)) {
        return { ok: false, error: `Page ${pageNum}, block ${blockIdx + 1} must be an object.` };
      }
      const block = rawBlock as Record<string, unknown>;

      if (typeof block.name !== "string" || block.name.trim().length === 0) {
        return { ok: false, error: `Page ${pageNum}, block ${blockIdx + 1} must have a non-empty string name.` };
      }
      if (seenNames.has(block.name)) {
        return { ok: false, error: `Duplicate block name "${block.name}".` };
      }
      seenNames.add(block.name);

      if (
        block.type !== "text" &&
        block.type !== "image" &&
        block.type !== "rectangle" &&
        block.type !== "ellipse" &&
        block.type !== "line" &&
        block.type !== "qrcode"
      ) {
        return {
          ok: false,
          error: `Block "${block.name}" has invalid type "${String(block.type)}" (must be "text", "image", "rectangle", "ellipse", "line", or "qrcode").`,
        };
      }

      const pos = block.position;
      if (!pos || typeof pos !== "object" || Array.isArray(pos)) {
        return { ok: false, error: `Block "${block.name}" must have a position { x, y }.` };
      }
      const posObj = pos as Record<string, unknown>;
      if (!isFiniteNum(posObj.x) || !isFiniteNum(posObj.y)) {
        return { ok: false, error: `Block "${block.name}" position.x and position.y must be finite numbers.` };
      }
      if (!isFiniteNum(block.width) || block.width <= 0 || !isFiniteNum(block.height) || block.height <= 0) {
        return { ok: false, error: `Block "${block.name}" width and height must be positive finite numbers.` };
      }
      if (block.rotate !== undefined && !isFiniteNum(block.rotate)) {
        return { ok: false, error: `Block "${block.name}" rotate must be a finite number.` };
      }
      if (block.opacity !== undefined && (!isFiniteNum(block.opacity) || block.opacity < 0 || block.opacity > 1)) {
        return { ok: false, error: `Block "${block.name}" opacity must be between 0 and 1.` };
      }

      if (block.type === "text") {
        if (typeof block.content !== "string") {
          return { ok: false, error: `Text block "${block.name}" content must be a string.` };
        }
        if (!isFiniteNum(block.fontSize) || block.fontSize <= 0) {
          return { ok: false, error: `Text block "${block.name}" fontSize must be a positive finite number.` };
        }
        if (block.lineHeight !== undefined && (!isFiniteNum(block.lineHeight) || block.lineHeight <= 0)) {
          return { ok: false, error: `Text block "${block.name}" lineHeight must be a positive finite number.` };
        }
        if (block.characterSpacing !== undefined && !isFiniteNum(block.characterSpacing)) {
          return { ok: false, error: `Text block "${block.name}" characterSpacing must be a finite number.` };
        }
        if (block.fontName !== undefined && block.fontName !== "") {
          if (typeof block.fontName !== "string") {
            return { ok: false, error: `Text block "${block.name}" fontName must be a string.` };
          }
          if (!expect.fonts.has(block.fontName)) {
            return { ok: false, error: `Text block "${block.name}" uses unknown fontName "${block.fontName}".` };
          }
        }
      } else if (block.type === "image") {
        if (typeof block.content !== "string") {
          return { ok: false, error: `Image block "${block.name}" content must be a string.` };
        }
        if (block.content !== "") {
          const imgCheck = validateImageDataUrl(block.content, `Image block "${block.name}"`);
          if (!imgCheck.ok) {
            return { ok: false, error: imgCheck.message };
          }
        }
      } else if (block.type === "rectangle" || block.type === "ellipse") {
        if (block.borderWidth !== undefined && (!isFiniteNum(block.borderWidth) || block.borderWidth < 0)) {
          return { ok: false, error: `Shape block "${block.name}" borderWidth must be a non-negative finite number.` };
        }
        if (block.radius !== undefined && (!isFiniteNum(block.radius) || block.radius < 0)) {
          return { ok: false, error: `Shape block "${block.name}" radius must be a non-negative finite number.` };
        }
        if (block.borderColor !== undefined && typeof block.borderColor !== "string") {
          return { ok: false, error: `Shape block "${block.name}" borderColor must be a string.` };
        }
        if (block.color !== undefined && typeof block.color !== "string") {
          return { ok: false, error: `Shape block "${block.name}" color must be a string.` };
        }
      } else if (block.type === "line") {
        if (block.color !== undefined && typeof block.color !== "string") {
          return { ok: false, error: `Line block "${block.name}" color must be a string.` };
        }
      } else if (block.type === "qrcode") {
        if (typeof block.content !== "string") {
          return { ok: false, error: `QR code block "${block.name}" content must be a string.` };
        }
        if (block.backgroundColor !== undefined && typeof block.backgroundColor !== "string") {
          return { ok: false, error: `QR code block "${block.name}" backgroundColor must be a string.` };
        }
        if (block.barColor !== undefined && typeof block.barColor !== "string") {
          return { ok: false, error: `QR code block "${block.name}" barColor must be a string.` };
        }
      }
    }
  }

  return { ok: true };
}
