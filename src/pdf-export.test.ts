import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFArray, PDFDocument, PDFName, PDFRawStream, PDFRef, StandardFonts, decodePDFRawStream, degrees } from "pdf-lib";
import { docToPdf, exportPdf } from "./pdf-export.ts";
import { blankPage, emptyDoc, type PdfDoc, type Rotation } from "./types.ts";

async function makeSourcePdf(rotations: Rotation[] = [0, 90, 180, 270]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  rotations.forEach((rot, idx) => {
    const page = doc.addPage([600, 400]);
    page.drawText(`Page ${idx + 1}`, { x: 40, y: 340, size: 16, font });
    if (rot) page.setRotation(degrees(rot));
  });
  return doc.save();
}

function pageContentText(doc: PDFDocument, pageIndex: number): string {
  const page = doc.getPage(pageIndex);
  const contents = page.node.get(PDFName.of("Contents"));
  const refs: PDFRef[] = [];
  if (contents instanceof PDFRef) {
    refs.push(contents);
  } else if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const item = contents.get(i);
      if (item instanceof PDFRef) refs.push(item);
    }
  }
  const chunks: string[] = [];
  for (const ref of refs) {
    const obj = doc.context.lookup(ref);
    if (obj instanceof PDFRawStream) {
      const decoded = decodePDFRawStream(obj).decode();
      chunks.push(Buffer.from(decoded).toString("latin1"));
    }
  }
  return chunks.join("\n");
}

test("exportPdf is an alias for docToPdf", () => {
  assert.equal(exportPdf, docToPdf);
});

test("docToPdf succeeds without watermark or with empty/whitespace watermark", async () => {
  const baseDoc = emptyDoc("No Watermark");

  const bytesUndefined = await docToPdf(baseDoc);
  const pdfUndefined = await PDFDocument.load(bytesUndefined);
  assert.equal(pdfUndefined.getPageCount(), 1);
  assert.equal(pageContentText(pdfUndefined, 0).trim(), "");

  const docNull: PdfDoc = { ...baseDoc, watermark: null };
  const bytesNull = await exportPdf(docNull);
  const pdfNull = await PDFDocument.load(bytesNull);
  assert.equal(pdfNull.getPageCount(), 1);
  assert.equal(pageContentText(pdfNull, 0).trim(), "");

  const docBlankText: PdfDoc = { ...baseDoc, watermark: { text: "   \n  ", opacity: 0.2, fontSize: 48 } };
  const bytesBlankText = await docToPdf(docBlankText);
  const pdfBlankText = await PDFDocument.load(bytesBlankText);
  assert.equal(pdfBlankText.getPageCount(), 1);
  assert.equal(pageContentText(pdfBlankText, 0).trim(), "");
});

test("docToPdf skips drawing when watermark opacity is 0", async () => {
  const doc: PdfDoc = {
    ...emptyDoc("Zero Opacity"),
    watermark: { text: "HIDDEN", opacity: 0 },
  };
  const bytes = await docToPdf(doc);
  const loaded = await PDFDocument.load(bytes);
  assert.equal(loaded.getPageCount(), 1);
  assert.equal(pageContentText(loaded, 0).trim(), "");
});

test("docToPdf draws watermark with defaults and custom options across blank and rotated source pages", async () => {
  const source = await makeSourcePdf([0, 90, 180, 270]);
  const doc: PdfDoc = {
    title: "Watermarked",
    source: "user",
    updatedAt: new Date().toISOString(),
    pages: [
      { id: "p1", name: "Page 1", sourceIndex: 0, width: 600, height: 400, rotation: 0, background: "#ffffff", components: [] },
      { id: "p2", name: "Page 2", sourceIndex: 1, width: 400, height: 600, rotation: 0, background: "#ffffff", components: [] },
      { id: "p3", name: "Page 3", sourceIndex: 2, width: 600, height: 400, rotation: 0, background: "#ffffff", components: [] },
      { id: "p4", name: "Page 4", sourceIndex: 3, width: 400, height: 600, rotation: 0, background: "#ffffff", components: [] },
      { id: "p5", name: "Page 5", sourceIndex: 0, width: 400, height: 600, rotation: 90, background: "#ffffff", components: [] },
      blankPage(595.28, 841.89, "Blank"),
    ],
    watermark: {
      text: "CONFIDENTIAL",
    },
  };

  const baselineBytes = await docToPdf({ ...doc, watermark: null }, source);
  const watermarkedBytes = await exportPdf(doc, source);

  const loaded = await PDFDocument.load(watermarkedBytes);
  assert.equal(loaded.getPageCount(), 6);
  assert.ok(watermarkedBytes.length > baselineBytes.length, "watermarked PDF should contain additional content");

  // Every page (source, rotated, editor-rotated, and blank) should have a watermark draw call.
  const tms: string[] = [];
  for (let i = 0; i < 6; i++) {
    const stream = pageContentText(loaded, i);
    assert.ok(stream.includes(" Tj") || stream.includes(" TJ"), `page ${i + 1} should draw watermark text`);
    const tmMatch = stream.match(/([^\n]+ Tm)/g);
    assert.ok(tmMatch && tmMatch.length >= 1, `page ${i + 1} should include a text matrix`);
    tms.push(tmMatch[tmMatch.length - 1]!);
  }
  // Rotated pages (0, 90, 180, 270) should produce distinct rotation matrices,
  // while page 2 (intrinsic 90, editor 0) and page 5 (intrinsic 0, editor 90) should match.
  assert.notEqual(tms[0], tms[1]);
  assert.notEqual(tms[1], tms[2]);
  assert.notEqual(tms[2], tms[3]);
  assert.equal(tms[1], tms[4]);
});

test("docToPdf supports custom watermark styling and multiline text", async () => {
  const doc: PdfDoc = {
    ...emptyDoc("Custom Watermark"),
    watermark: {
      text: "DRAFT\nINTERNAL ONLY",
      opacity: 0.45,
      fontSize: 36,
      color: "#dc2626",
      angle: 25,
    },
  };

  const bytes = await docToPdf(doc);
  const loaded = await PDFDocument.load(bytes);
  assert.equal(loaded.getPageCount(), 1);
  const stream = pageContentText(loaded, 0);
  const tjMatches = stream.match(/Tj/g) ?? [];
  assert.equal(tjMatches.length, 2, "two lines should produce two text draw operations");
  // #dc2626 -> (220/255, 38/255, 38/255) ~ (0.8627, 0.1490, 0.1490)
  assert.match(stream, /0\.86\d* 0\.14\d* 0\.14\d* rg/);
});
