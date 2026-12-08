import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDict, PDFDocument, PDFName } from "@pdfme/pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { exportAssetPdf, readEmbeddedSource } from "./pdf-export.ts";
import { importPdf } from "./pdf-import.ts";
import type { AssetPage, TextBlock } from "./types.ts";

const FIXTURE_PATH = fileURLToPath(new URL("../../test/fixtures/maverik-test.pdf", import.meta.url));

async function extractTextWithPdfjs(bytes: Uint8Array): Promise<string> {
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  try {
    const parts: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      parts.push(tc.items.map((it) => ("str" in it ? it.str : "")).join(""));
    }
    return parts.join("\n");
  } finally {
    await task.destroy();
  }
}

test("exportAssetPdf embeds editable source that readEmbeddedSource restores losslessly", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 15, y: 20 },
          width: 180,
          height: 15,
          content: "Präzise schneiden für 100 € – groß & süß",
          fontName: "NotoSans-Bold",
          fontSize: 18,
          fontColor: "#0033a0",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
        },
      ],
    },
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p2-t1",
          type: "text",
          position: { x: 15, y: 25 },
          width: 160,
          height: 10,
          content: "Zweite Seite: ä ö ü ß €",
          fontName: "NotoSans-Regular",
          fontSize: 11,
          fontColor: "#1a1a1a",
          lineHeight: 1.3,
          alignment: "left",
          verticalAlignment: "top",
        },
      ],
    },
  ];

  const exported = await exportAssetPdf({ title: "Roundtrip Doc", version: 3, pages }, background);
  const restored = await readEmbeddedSource(exported);

  assert.ok(restored);
  assert.equal(restored.title, "Roundtrip Doc");
  assert.equal(restored.version, 3);
  assert.deepEqual(restored.pages, pages);
  assert.equal(Buffer.compare(restored.background, background), 0);

  // Extract text via pdf.js and verify umlauts, Euro sign, and Eszett survived subset embedding.
  const extracted = await extractTextWithPdfjs(exported);
  assert.ok(extracted.includes("Präzise schneiden für 100 €"), `extracted text was: ${extracted}`);
  assert.ok(extracted.includes("ß"));
  assert.ok(extracted.includes("ä ö ü ß €"));
});

test("readEmbeddedSource returns null for PDFs without attachment and for invalid bytes", async () => {
  const fixtureBytes = new Uint8Array(fs.readFileSync(FIXTURE_PATH));
  assert.equal(await readEmbeddedSource(fixtureBytes), null);
  assert.equal(await readEmbeddedSource(new TextEncoder().encode("not a pdf")), null);
});

test("exportAssetPdf falls back gracefully for blocks with an unknown fontName without mutating input", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 20, y: 20 },
          width: 150,
          height: 12,
          content: "Fallback font check: ä ü € ß",
          fontName: "NonExistent-CustomFont",
          fontSize: 12,
          fontColor: "#000000",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
        },
      ],
    },
  ];

  const exported = await exportAssetPdf({ title: "Fallback Test", version: 1, pages }, background);
  assert.equal((pages[0].blocks[0] as TextBlock).fontName, "NonExistent-CustomFont");

  const extracted = await extractTextWithPdfjs(exported);
  assert.ok(extracted.includes("Fallback font check: ä ü € ß"), `extracted text was: ${extracted}`);
});

test("lossless reopen: import -> export without edits -> readEmbeddedSource equals first import", async () => {
  const fixtureBytes = new Uint8Array(fs.readFileSync(FIXTURE_PATH));
  const imported = await importPdf(fixtureBytes);
  assert.equal(imported.report.designMode, true);

  const exported = await exportAssetPdf(
    { title: "MaVeriK Test", version: 1, pages: imported.pages },
    imported.background,
  );
  const reopened = await readEmbeddedSource(exported);

  assert.ok(reopened);
  assert.equal(reopened.title, "MaVeriK Test");
  assert.equal(reopened.version, 1);
  assert.deepEqual(reopened.pages, imported.pages);
  assert.equal(Buffer.compare(reopened.background, imported.background), 0);
});

test("exportAssetPdf exports rectangle, ellipse, line, and qrcode blocks and round-trips losslessly", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 15, y: 15 },
          width: 120,
          height: 12,
          content: "Shapes and QR test",
          fontName: "NotoSans-Bold",
          fontSize: 14,
          fontColor: "#111111",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
        },
        {
          name: "p1-rect1",
          type: "rectangle",
          position: { x: 15, y: 40 },
          width: 60,
          height: 25,
          borderWidth: 1.5,
          borderColor: "#0033a0",
          color: "#eef3ff",
          radius: 3,
          readOnly: true,
        },
        {
          name: "p1-ell1",
          type: "ellipse",
          position: { x: 90, y: 40 },
          width: 35,
          height: 25,
          borderWidth: 1,
          borderColor: "#cc0044",
          color: "#ffeef4",
          radius: 0,
          readOnly: true,
          opacity: 0.9,
        },
        {
          name: "p1-line1",
          type: "line",
          position: { x: 15, y: 75 },
          width: 160,
          height: 1.5,
          color: "#222222",
          readOnly: true,
        },
        {
          name: "p1-qr1",
          type: "qrcode",
          position: { x: 15, y: 90 },
          width: 35,
          height: 35,
          content: "https://langdock.com/maverik",
          backgroundColor: "#ffffff",
          barColor: "#0033a0",
        },
      ],
    },
  ];

  const exported = await exportAssetPdf({ title: "Shapes & QR", version: 2, pages }, background);
  assert.equal(Buffer.from(exported.subarray(0, 5)).toString("latin1"), "%PDF-");

  const restored = await readEmbeddedSource(exported);
  assert.ok(restored);
  assert.equal(restored.title, "Shapes & QR");
  assert.equal(restored.version, 2);
  assert.deepEqual(restored.pages, pages);
  assert.equal(Buffer.compare(restored.background, background), 0);

  const extracted = await extractTextWithPdfjs(exported);
  assert.ok(extracted.includes("Shapes and QR test"), `extracted text was: ${extracted}`);
});

test("exportAssetPdf with includeSource: false produces a valid PDF without maverik-editor-source.json", async () => {
  const bgDoc = await PDFDocument.create();
  bgDoc.addPage([595.28, 841.89]);
  const background = await bgDoc.save();

  const pages: AssetPage[] = [
    {
      width: 210,
      height: 297,
      blocks: [
        {
          name: "p1-t1",
          type: "text",
          position: { x: 15, y: 20 },
          width: 160,
          height: 15,
          content: "Clean export copy",
          fontName: "NotoSans-Regular",
          fontSize: 14,
          fontColor: "#000000",
          lineHeight: 1.2,
          alignment: "left",
          verticalAlignment: "top",
        },
        {
          name: "p1-rect1",
          type: "rectangle",
          position: { x: 15, y: 45 },
          width: 80,
          height: 20,
          borderWidth: 1,
          borderColor: "#000000",
          color: "#f5f5f5",
          radius: 2,
          readOnly: true,
        },
      ],
    },
  ];

  const withSource = await exportAssetPdf({ title: "Clean Check", version: 1, pages }, background);
  const clean = await exportAssetPdf({ title: "Clean Check", version: 1, pages }, background, { includeSource: false });

  assert.equal(Buffer.from(clean.subarray(0, 5)).toString("latin1"), "%PDF-");
  assert.ok(clean.length < withSource.length, `expected clean (${clean.length}) < withSource (${withSource.length})`);
  assert.ok(await readEmbeddedSource(withSource));
  assert.equal(await readEmbeddedSource(clean), null);

  const pdfDoc = await PDFDocument.load(clean);
  const namesDict = pdfDoc.catalog.lookupMaybe(PDFName.of("Names"), PDFDict);
  assert.equal(namesDict?.lookupMaybe(PDFName.of("EmbeddedFiles"), PDFDict), undefined);

  const extracted = await extractTextWithPdfjs(clean);
  assert.ok(extracted.includes("Clean export copy"), `extracted text was: ${extracted}`);
});
