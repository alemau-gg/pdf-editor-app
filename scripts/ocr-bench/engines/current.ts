// Adapter for the CURRENT implementation (src/ocr.ts). Engine contract: see ../README.md
import { ocrPdf, isOcrAvailable } from "../../../src/ocr.ts";

export default async function engine(pdf: Uint8Array, ctx: { lang?: string }): Promise<Uint8Array> {
  const r = await ocrPdf(pdf, ctx.lang ? { lang: ctx.lang } : {});
  return r.bytes;
}
/** Optional: languages the engine can handle (used to skip items). */
export async function languages(): Promise<string[]> {
  return (await isOcrAvailable()).languages;
}
