// Adapter for the ORIGINAL implementation (pre-change src/ocr.ts from main). Engine contract: see ../README.md
// Setup: mkdir -p .orig/src && git show main:src/ocr.ts > .orig/src/ocr.ts   (.orig/ is gitignored; see README)
import { ocrPdf, isOcrAvailable } from "../.orig/src/ocr.ts";

export default async function engine(pdf: Uint8Array, ctx: { lang?: string }): Promise<Uint8Array> {
  const r = await ocrPdf(pdf, ctx.lang ? { lang: ctx.lang } : {});
  return r.bytes;
}
export async function languages(): Promise<string[]> {
  return (await isOcrAvailable()).languages;
}
