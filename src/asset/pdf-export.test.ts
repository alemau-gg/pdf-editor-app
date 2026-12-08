import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "@pdfme/pdf-lib";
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
