import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "pdf-lib";
import { assetStore } from "./store.ts";
import type { TextBlock } from "./types.ts";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixturePath = path.join(rootDir, "test", "fixtures", "maverik-test.pdf");

async function loadFixture(): Promise<Uint8Array> {
  return new Uint8Array(await fs.readFile(fixturePath));
}

async function blankPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([595.28, 841.89]);
  return doc.save();
}

test("createFromPdf imports fixture into design mode with 17 text blocks and 1 image", async () => {
  const bytes = await loadFixture();
  const created = await assetStore.createFromPdf(bytes, "maverik-test.pdf");
  assert.ok(created.doc, `expected designMode true, got reason: ${created.report?.reason}`);
  assert.equal(created.doc.id.length, 20);
  assert.equal(created.doc.version, 1);
  assert.equal(created.doc.origin, "import");
  assert.equal(created.doc.lastEditedBy, "import");
  assert.equal(created.doc.pages.length, 1);

  const blocks = created.doc.pages[0]!.blocks;
  const textBlocks = blocks.filter((b) => b.type === "text");
  const imageBlocks = blocks.filter((b) => b.type === "image");
  assert.equal(textBlocks.length, 17);
  assert.equal(imageBlocks.length, 1);

  const bg = assetStore.getBackground(created.doc.id);
  assert.ok(bg && bg.length > 0);
  assert.equal(Buffer.from(bg.subarray(0, 5)).toString("latin1"), "%PDF-");
});

test("createFromPdf returns doc: null for a blank PDF with no text or images", async () => {
  const bytes = await blankPdfBytes();
  const created = await assetStore.createFromPdf(bytes, "blank.pdf");
  assert.equal(created.doc, null);
  assert.equal(created.report.designMode, false);
  assert.ok(created.report.reason && created.report.reason.length > 0);
});

test("version bumps once per effective change and stays unchanged on no-op", async () => {
  const created = await assetStore.createFromPdf(await loadFixture(), "maverik-test.pdf");
  assert.ok(created.doc);
  const { id, pages } = created.doc;
  const firstText = pages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;

  // No-op saveFromUser: identical pages -> version remains 1.
  const noopUser = assetStore.saveFromUser(id, 1, pages);
  assert.equal(noopUser.ok, true);
  assert.equal(noopUser.doc.version, 1);

  // No-op applyOps: set_text to identical text + an invalid op -> version remains 1.
  const noopOps = assetStore.applyOps(
    id,
    1,
    [
      { op: "set_text", block: firstText.name, text: firstText.content },
      { op: "set_text", block: "does-not-exist", text: "ignored" },
    ],
    [],
  );
  assert.equal(noopOps.ok, true);
  assert.equal(noopOps.doc.version, 1);
  assert.equal(noopOps.results[0]!.ok, true);
  assert.equal(noopOps.results[1]!.ok, false);

  // Real applyOps change -> version bumps to 2, lastEditedBy becomes "agent".
  const agentEdit = assetStore.applyOps(
    id,
    1,
    [{ op: "set_text", block: firstText.name, text: "Updated by agent" }],
    [],
  );
  assert.equal(agentEdit.ok, true);
  assert.equal(agentEdit.doc.version, 2);
  assert.equal(agentEdit.doc.lastEditedBy, "agent");

  // Real saveFromUser change -> version bumps to 3, lastEditedBy becomes "user".
  const userPages = structuredClone(agentEdit.doc.pages);
  (userPages[0]!.blocks.find((b) => b.name === firstText.name) as TextBlock).content = "Updated by user";
  const userEdit = assetStore.saveFromUser(id, 2, userPages);
  assert.equal(userEdit.ok, true);
  assert.equal(userEdit.doc.version, 3);
  assert.equal(userEdit.doc.lastEditedBy, "user");
});

test("stale baseVersion returns conflict for both saveFromUser and applyOps", async () => {
  const created = await assetStore.createFromPdf(await loadFixture(), "maverik-test.pdf");
  assert.ok(created.doc);
  const { id, pages } = created.doc;
  const firstText = pages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;

  const edited = assetStore.applyOps(
    id,
    1,
    [{ op: "set_text", block: firstText.name, text: "Version 2" }],
    [],
  );
  assert.equal(edited.ok, true);
  assert.equal(edited.doc.version, 2);

  const staleOps = assetStore.applyOps(
    id,
    1,
    [{ op: "set_text", block: firstText.name, text: "Stale op" }],
    [],
  );
  assert.equal(staleOps.ok, false);
  assert.equal(staleOps.reason, "conflict");
  assert.equal(staleOps.doc?.version, 2);

  const staleUser = assetStore.saveFromUser(id, 1, pages);
  assert.equal(staleUser.ok, false);
  assert.equal(staleUser.reason, "conflict");
  assert.equal(staleUser.doc?.version, 2);

  // Confirm stored text was untouched by rejected writes.
  const current = assetStore.get(id)!;
  assert.equal((current.pages[0]!.blocks.find((b) => b.name === firstText.name) as TextBlock).content, "Version 2");
});

test("exportPdf embeds source and createFromPdf restores blocks and background losslessly", async () => {
  const created = await assetStore.createFromPdf(await loadFixture(), "maverik-test.pdf");
  assert.ok(created.doc);
  const firstText = created.doc.pages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;

  const edited = assetStore.applyOps(
    created.doc.id,
    1,
    [
      { op: "set_text", block: firstText.name, text: "Präzise schneiden für 100 €" },
      { op: "add_block", page: 1, type: "text", x: 20, y: 270, width: 120, height: 10, text: "Added footnote" },
    ],
    [],
  );
  assert.equal(edited.ok, true);

  const exportedBytes = await assetStore.exportPdf(created.doc.id);
  assert.equal(Buffer.from(exportedBytes.subarray(0, 5)).toString("latin1"), "%PDF-");

  const reopened = await assetStore.createFromPdf(exportedBytes, "reopened.pdf");
  assert.ok(reopened.doc);
  assert.equal(reopened.doc.origin, "embedded-source");
  assert.equal(reopened.doc.version, edited.doc.version);
  assert.deepEqual(reopened.doc.pages, edited.doc.pages);

  const origBg = assetStore.getBackground(created.doc.id)!;
  const restoredBg = assetStore.getBackground(reopened.doc.id)!;
  assert.deepEqual(restoredBg, origBg);
});

test("unknown asset id is handled cleanly across all store methods", async () => {
  const bogus = "nonexistent-asset-id";
  assert.equal(assetStore.get(bogus), undefined);
  assert.equal(assetStore.getBackground(bogus), undefined);
  assert.deepEqual(assetStore.saveFromUser(bogus, 1, []), { ok: false, reason: "unknown" });
  assert.deepEqual(assetStore.applyOps(bogus, 1, [], []), { ok: false, reason: "unknown" });
  await assert.rejects(() => assetStore.exportPdf(bogus), /Unknown asset/);
});
