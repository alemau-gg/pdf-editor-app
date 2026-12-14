import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import sharp from "sharp";
import { createServer } from "../server.ts";
import { createApp } from "../main.ts";
import { assetStore } from "./asset/store.ts";
import { docStore, VersionConflictError, MissingVersionError } from "./store.ts";
import { defaultComponent, blankPage } from "./types.ts";
import { rotatePage } from "./touchup-ops.ts";
import { budgetToolResult } from "./model-protocol.ts";
import { findTextMatches, extractTextLines } from "./pdf-text-search.ts";
import { docToPdf } from "./pdf-export.ts";
import { diagnoseTouchupPage, diagnoseAssetPage } from "./asset/diagnostics.ts";
import { describeAsset } from "./asset/describe.ts";

const server = createServer();
const client = new Client({ name: "interaction-test", version: "1" });
before(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
});
after(async () => {
  await Promise.all([client.close(), server.close()]);
});
async function call(name: string, args: Record<string, unknown>, error = false): Promise<Record<string, any>> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text?: string; data?: string }[];
  assert.equal(!!res.isError, error, content[0]?.text);
  const data = res.structuredContent as Record<string, any>;
  if (!name.endsWith("_doc"))
    assert.ok(Buffer.byteLength(JSON.stringify([data, content.filter((c) => c.type === "text")])) < 48000);
  return { ...data, image: content.find((c) => c.type === "image")?.data };
}
async function sample(rotated = false) {
  const src = await PDFDocument.create();
  const page = src.addPage([400, 500]);
  page.drawText("Invoice number 12345 for December", {
    x: 40,
    y: 400,
    size: 14,
    font: await src.embedFont(StandardFonts.Helvetica),
  });
  if (rotated) {
    page.setRotation(degrees(90));
    page.setCropBox(15, 20, 350, 440);
  }
  src.addPage([400, 500]);
  return await src.save();
}
async function design() {
  const result = await assetStore.createFromPdf(
    new Uint8Array(await readFile("test/fixtures/maverik-test.pdf")),
    "demo.pdf",
  );
  assert.ok(result.doc);
  return result.doc;
}
test("Touch-up copies, version checks, no-op, notifications and 20 revisions", () => {
  const doc = docStore.createBlank();
  const id = doc.id!;
  const edits: number[] = [];
  const off = docStore.subscribe(id, (e) => {
    edits.push(e.version);
  });
  assert.equal(docStore.save(doc, "user", { expectedVersion: 1 }).version, 1);
  assert.throws(() => docStore.save(doc, "user", { requireVersion: true }), MissingVersionError);
  docStore.get(id)!.pages.pop();
  assert.equal(docStore.get(id)!.pages.length, 1);
  for (let i = 1; i <= 21; i++)
    docStore.save({ ...doc, title: `edit ${i}` }, "user", { expectedVersion: i, clientId: "window-A" });
  assert.equal(edits.length, 21);
  off();
  assert.equal(docStore.get(id)!.lastEditedClientId, "window-A");
  assert.throws(() => docStore.save(doc, "agent", { expectedVersion: 1 }), VersionConflictError);
  assert.throws(() => docStore.rollback(id, 22, { targetVersion: 1 }));
  const undo = docStore.rollback(id, 22, { steps: 20 });
  assert.equal(undo.doc.version, 23);
  assert.equal(undo.doc.title, "edit 1");
  assert.equal(edits.length, 21);
});
test("Design rollback restores background, versions and retained snapshots", async () => {
  const { id } = await design();
  const first = assetStore.getBackground(id);
  const events: string[] = [];
  const off = assetStore.subscribe(id, (e) => events.push(e.clientId ?? e.source));
  await assetStore.mutatePages(id, { action: "add", baseVersion: 1, clientId: "window-B" });
  await call("undo_pdf", { docId: id, expectedRevision: 2 });
  assert.equal(assetStore.getBackground(id), first);
  assert.deepEqual(events, ["window-B", "agent"]);
  off();
  const text = assetStore.get(id)!.pages[0].blocks.find((b) => b.type === "text")!;
  for (let i = 3; i < 24; i++)
    assetStore.applyOps(id, i, [{ op: "set_text", block: text.name, text: `Line ${i}` }], []);
  assert.throws(() => assetStore.rollback(id, 24, { targetVersion: 3 }));
  const u = assetStore.rollback(id, 24, { steps: 20 });
  assert.equal(u.restoredFromVersion, 4);
  assert.equal(u.doc.version, 25);
});
test("Touch-up HTTP and app save require a matching baseVersion, return current document on conflict", async () => {
  const app = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => app.once("listening", resolve));
  try {
    const addr = app.address();
    assert.ok(addr && typeof addr === "object");
    const doc = docStore.createBlank();
    doc.title = "new";
    const put = (body: object) =>
      fetch(`http://127.0.0.1:${addr.port}/api/docs/${doc.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    assert.equal((await put({ doc })).status, 400);
    assert.equal((await put({ doc, expectedVersion: 1, clientId: "clientA" })).status, 200);
    const stale = await put({ doc, baseVersion: 1 });
    assert.equal(stale.status, 409);
    const conflict = await stale.json();
    assert.equal(conflict.currentVersion, 2);
    assert.equal(conflict.doc.lastEditedClientId, "clientA");
    assert.equal((await call("save_doc", { doc }, true)).code, "missing_version");
    assert.equal((await call("save_doc", { doc, baseVersion: 1 }, true)).doc.version, 2);
    doc.title = "saved via MCP";
    const saved = await call("save_doc", { doc, expectedVersion: 2, clientId: "clientB" });
    assert.equal(saved.version, 3);
    assert.equal(docStore.get(doc.id!)?.lastEditedClientId, "clientB");
    assert.equal((await call("save_doc", { doc, expectedVersion: 2 }, true)).code, "version_conflict");
  } finally {
    app.close();
  }
});
test("Tool annotations, app-only hydration, no image or pen echo, strict UTF-8 budget", async () => {
  const { tools } = await client.listTools();
  assert.ok(tools.every((t) => t.annotations?.openWorldHint === false));
  assert.equal(tools.find((t) => t.name === "read_pdf")?.annotations?.readOnlyHint, true);
  const doc = docStore.createBlank();
  const src =
    "data:image/png;base64," +
    (
      await sharp({ create: { width: 12, height: 12, channels: 3, background: "red" } })
        .png()
        .toBuffer()
    ).toString("base64");
  doc.pages[0].components.push(
    { ...defaultComponent("image", 0, 0), src, role: "signature" },
    { ...defaultComponent("pen", 20, 20), points: Array.from({ length: 5000 }, (_, i) => ({ x: i, y: 20 })) },
  );
  docStore.save(doc);
  const open = await call("open_pdf_editor", { docId: doc.id });
  assert.ok(!JSON.stringify(open).includes("base64"));
  assert.equal(open.pages[0].components[1].pointCount, 5000);
  assert.ok(open.pages[0].components[0].imageBytes > 0);
  assert.equal((await call("load_doc", { docId: doc.id })).doc.pages[0].components[0].src, src);
  const large = budgetToolResult({
    content: [{ type: "text", text: "🦉".repeat(50000) }],
    structuredContent: { docId: doc.id, pages: Array(200).fill({ text: "x".repeat(1200) }) },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 48000);
  assert.equal(large.structuredContent?.docId, doc.id);
});
test("read_pdf: source glyph bounds with intrinsic rotation/crop, user crop, scan and component ids", async () => {
  const bytes = await sample(true);
  const matches = await findTextMatches(bytes, 1, "[0-9]+", { regex: true });
  assert.equal(matches.length, 1);
  assert.ok(Math.abs(matches[0].h - 38.92) < 0.1);
  assert.ok(matches[0].x > 360);
  const doc = await docStore.createFromPdf(bytes, "test.pdf", "user");
  const c = defaultComponent("text", 30, 50);
  doc.pages[0].components.push(c);
  docStore.save(doc);
  const r = await call("read_pdf", { docId: doc.id });
  assert.equal(r.unit, "pt");
  assert.equal(r.version, 2);
  assert.deepEqual(r.scannedPages, [2]);
  assert.equal(r.pages[0].components[0].id, c.id);
  assert.match(r.pages[0].textLines[0].text, /Invoice/);
  doc.pages[0].cropBox = { x: 0, y: 0, width: 70, height: 70 };
  assert.deepEqual(await extractTextLines(bytes, doc.pages[0]), []);
});
test("Atomic rollback, dry run with live preview, aliases and optimistic conflict in both modes", async () => {
  for (const isAsset of [false, true]) {
    const doc = isAsset ? await design() : docStore.createBlank();
    const docId = doc.id!;
    const store = isAsset ? assetStore : docStore;
    const name = isAsset ? "apply_asset_edits" : "apply_pdf_edits";
    const add = {
      op: isAsset ? "add_block" : "add_component",
      type: "text",
      page: 1,
      x: 12,
      y: 12,
      width: 100,
      height: 20,
      text: "New",
    };
    const bad = isAsset ? { op: "delete_block", block: "missing" } : { op: "delete_component", id: "missing" };
    const rejected = await call(name, { docId, baseVersion: 1, ops: [add, bad] }, true);
    assert.equal(rejected.results[1].ok, false);
    assert.deepEqual(store.get(docId), doc);
    const malformed = await call(name, { docId, baseVersion: 1, ops: [add, { op: "wrong_op" }] }, true);
    assert.equal(malformed.code, "invalid_args");
    assert.equal(malformed.opIndex, 1);
    assert.deepEqual(store.get(docId), doc);
    const dry = await call(name, { docId, ops: [add], dryRun: true, preview: true });
    assert.ok(dry.image);
    assert.equal(dry.changed, false);
    assert.deepEqual(store.get(docId), doc);
    assert.equal((await call(name, { docId, ops: [add] }, true)).code, "missing_version");
    const commit = await call(name, { docId, expectedVersion: 1, ops: [add] });
    assert.equal(commit.version, 2);
    assert.ok(commit.diagnostics);
    assert.equal((await call(name, { docId, baseVersion: 1, ops: [add] }, true)).code, "version_conflict");
    assert.equal((await call("undo_pdf", { docId, baseVersion: 2 })).version, 3);
    assert.deepEqual(store.get(docId)?.pages, doc.pages);
  }
});
test("Visual rewrites keep text searchable, security redactions remove it; anchored highlights and links", async () => {
  const bytes = await sample();
  const { id: docId } = await docStore.createFromPdf(bytes, "example.pdf", "user");
  const edit = await call("apply_pdf_edits", {
    docId,
    baseVersion: 1,
    ops: [
      { op: "rewrite_text", query: "12345", text: "54321", page: 1 },
      { op: "highlight_text", query: "Invoice", page: 1 },
      { op: "link_text", query: "December", page: 1, link: "https://example.org" },
    ],
  });
  const [cover, text, highlight, link] = edit.pages[0].components;
  assert.equal(cover.coverFor, text.id);
  assert.equal(text.replaces, "12345");
  assert.equal(highlight.role, "highlight");
  assert.equal(link.link, "https://example.org");
  const rasterizedPages: number[] = [];
  const visual = await docToPdf(docStore.get(docId)!, bytes, { rasterizedPages });
  assert.deepEqual(rasterizedPages, []);
  assert.ok((await extractTextLines(visual, 1)).some((l) => l.text.includes("12345")));
  await call("apply_pdf_edits", {
    docId,
    baseVersion: 2,
    ops: [
      { op: "redact_text", query: "Invoice", page: 1 },
      { op: "duplicate_component", id: link.id, dx: 10 },
      { op: "reorder_component", id: highlight.id, order: "front" },
    ],
  });
  assert.deepEqual((await call("export_pdf", { docId })).rasterizedPages, [1]);
  const redacted = await docToPdf(docStore.get(docId)!, bytes, { rasterizedPages });
  assert.deepEqual(rasterizedPages, [1]);
  assert.deepEqual(await extractTextLines(redacted, 1), []);
});
test("Arrow endpoints, local pen points and crop rotate and roundtrip", () => {
  const p = blankPage(300, 400);
  p.cropBox = { x: 10, y: 20, width: 200, height: 300 };
  const a = { ...defaultComponent("arrow", 40, 50), points: undefined, x2: 80, y2: 100 };
  const pen = { ...defaultComponent("pen", 20, 20), points: [{ x: 3, y: 8 }] };
  p.components.push(a, pen);
  const before = structuredClone(p);
  rotatePage(p, 90);
  assert.equal(p.components[0].x2, 300);
  assert.equal(p.components[0].y2, 80);
  assert.deepEqual(p.components[1].points, [{ x: 32, y: 3 }]);
  assert.deepEqual(p.cropBox, { x: 80, y: 10, width: 300, height: 200 });
  rotatePage(p, -90);
  assert.deepEqual(p, before);
});
test("Design: filters, outline, font resolution, replace, auto-fit, placement, table and duplicate", async () => {
  const doc = await design();
  const docId = doc.id;
  const result = await call("apply_asset_edits", {
    docId,
    baseVersion: 1,
    ops: [
      {
        op: "add_block",
        name: "heading",
        type: "text",
        x: 10,
        y: 10,
        width: 45,
        height: 2,
        page: 1,
        text: "Hello 2025",
        autoFit: "expand_height",
      },
      { op: "set_style", block: "heading", style: { fontName: "Inter Bold", rotate: 15 } },
      {
        op: "replace_text",
        page: 1,
        block: "heading",
        find: "20[0-9]+",
        replace: "2026",
        regex: true,
        autoFit: "expand_height",
      },
      {
        op: "add_block",
        type: "table",
        page: 1,
        name: "grid",
        width: 90,
        height: 60,
        place: { relativeTo: "heading", position: "below", gapMm: 5 },
        table: { body: [["1", "2", "3"]] },
      },
      { op: "update_table_cell", block: "grid", row: 1, column: 2, value: "Two" },
      { op: "add_table_row", block: "grid", values: ["4", "5", "6"] },
      { op: "delete_table_row", block: "grid", row: 2 },
      { op: "duplicate_block", block: "heading", name: "copy", dy: 30 },
      { op: "set_text", block: "copy", text: "Very long content ".repeat(4), autoFit: "shrink_font" },
      { op: "move", block: "copy", place: { relativeTo: "grid", position: "right_of", gapMm: 1 } },
    ],
  });
  assert.equal(result.version, 2);
  const read = await call("get_asset", { docId, blockNames: ["heading", "grid", "copy"], includeFonts: true });
  const [h, g, c] = read.pages[0].blocks;
  assert.equal(h.text, "Hello 2026");
  assert.equal(h.rotate, 15);
  assert.equal(h.fontName, "Inter-Bold");
  assert.ok(h.height > 2);
  assert.ok(c.fontSize < h.fontSize);
  assert.equal(g.body[0][1], "Two");
  assert.equal(g.body.length, 1);
  assert.equal(c.x, g.x + g.width + 1);
  assert.ok(Math.abs(g.y - h.y - h.height - 5) < 0.11);
  assert.ok(read.availableFonts.includes(h.fontName));
  assert.equal(read.unit, "mm");
  assert.ok(read.diagnostics);
  assert.ok(read.importWarnings);
  assert.ok(read.designTokens);
  assert.equal((await call("read_pdf", { docId })).mode, "design");
  assert.equal(
    (await call("get_asset", { docId, query: "Hello 2026", blockTypes: ["text"] })).pages[0].blocks.length,
    1,
  );
  assert.equal(describeAsset({ ...doc, pages: Array(6).fill(doc.pages[0]) }).structured.detail, "outline");
});
test("Diagnostics use large-text WCAG threshold, ignore paired layers and detect bounds, overlap, overflow", async () => {
  const p = blankPage();
  const c = { ...defaultComponent("text", 40, 40), color: "#888888" };
  p.components.push({ ...defaultComponent("whiteout", 40, 40), coverFor: c.id }, c);
  assert.deepEqual(
    diagnoseTouchupPage(p).map((d) => d.kind),
    ["low_contrast"],
  );
  c.fontSize = 18;
  assert.equal(diagnoseTouchupPage(p).length, 0);
  const page = (await design()).pages[0];
  const text = page.blocks.find((b) => b.type === "text")!;
  text.height = 0.1;
  text.position.x = -1;
  page.blocks.push({ ...text, name: "overlap" });
  const kinds = diagnoseAssetPage(page).map((d) => d.kind);
  for (const k of ["out_of_bounds", "overlap", "overflow"] as const) assert.ok(kinds.includes(k));
});
test("Live Design and Touch-up snapshots: full, region, block overlays and adaptive budget", async () => {
  const asset = await design();
  const touch = await docStore.createFromPdf(await sample(), "page.pdf", "user");
  const text = defaultComponent("text", 25, 25);
  touch.pages[0].components.push(text);
  docStore.save(touch);
  for (const [docId, selection] of [
    [asset.id, { blockNames: [asset.pages[0].blocks[0].name] }],
    [touch.id, { componentIds: [text.id] }],
  ] as const) {
    for (const opts of [
      { mode: "full" },
      { mode: "block", ...selection, overlay: "blocks", padding: 2 },
      { mode: "region", region: { x: 0, y: 0, w: 100, h: 120 }, overlay: "grid", maxImageBytes: 4000 },
    ]) {
      const r = await call("snapshot_pdf", { docId, page: 1, ...opts });
      const bytes = Buffer.from(r.image!, "base64");
      assert.equal(bytes.length, r.imageBytes);
      assert.ok(bytes.length <= (opts.maxImageBytes ?? 180000));
      assert.ok(r.diagnostics);
      const info = await sharp(bytes).metadata();
      assert.equal("image/" + info.format, r.mimeType);
      assert.equal(info.width, r.width);
      if (opts.mode === "region") assert.equal(r.clip.w, 100);
      console.log("snapshot", r.mode, opts.mode, r.mimeType, bytes.length);
    }
  }
});

test("Merge rechecks against concurrent saves and rollback restores source bytes", async () => {
  const doc = docStore.createBlank();
  const bytes = await sample();
  const id = doc.id!;
  const pending = docStore.appendPdf(id, bytes, { expectedVersion: 1 });
  docStore.save({ ...doc, title: "mine" }, "user", { expectedVersion: 1 });
  await assert.rejects(pending, VersionConflictError);
  assert.equal(docStore.getSource(id), undefined);
  await docStore.appendPdf(id, bytes, { expectedVersion: 2 });
  const undo = docStore.rollback(id, 3);
  assert.equal(undo.doc.hasSource, false);
  assert.equal(docStore.getSource(id), undefined);
  docStore.rollback(id, 4);
  assert.deepEqual(docStore.getSource(id), bytes);
});

test("Visual cover plus explicit redaction on a new page flattens staged text", async () => {
  const doc = docStore.createBlank();
  const c = { ...defaultComponent("text", 20, 20), text: "Private" };
  doc.pages[0].components.push(c, { ...defaultComponent("whiteout", 20, 20), coverFor: c.id, redact: true });
  const rasterizedPages: number[] = [];
  const bytes = await docToPdf(doc, undefined, { rasterizedPages });
  assert.deepEqual(rasterizedPages, [1]);
  assert.deepEqual(await extractTextLines(bytes, 1), []);
});
