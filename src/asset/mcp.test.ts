import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { createApp } from "../../main.ts";
import { createServer } from "../../server.ts";
import type { DescribedAsset, DescribedImageBlock, DescribedLineBlock, DescribedQrcodeBlock, DescribedShapeBlock, DescribedTextBlock } from "./describe.ts";
import { readEmbeddedSource } from "./pdf-export.ts";
import type { AssetDoc, TextBlock } from "./types.ts";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixturePath = path.join(rootDir, "test", "fixtures", "maverik-test.pdf");

const LONG_BASE64_RE = /[A-Za-z0-9+/]{201,}/;

interface ToolCallResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string; uri?: string; mimeType?: string; name?: string; description?: string }>;
  structuredContent?: Record<string, unknown>;
}

function assertNoLongBase64(label: string, result: ToolCallResult) {
  for (const item of result.content ?? []) {
    if (item.type === "text" && item.text) {
      assert.doesNotMatch(item.text, LONG_BASE64_RE, `${label}: text contained >200-char base64 run`);
    }
  }
  if (result.structuredContent !== undefined) {
    const serialized = JSON.stringify(result.structuredContent);
    assert.doesNotMatch(serialized, LONG_BASE64_RE, `${label}: structuredContent contained >200-char base64 run`);
  }
}

function firstText(result: ToolCallResult): string {
  return (result.content ?? [])
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text!)
    .join("\n");
}

function fileArg(bytes: Uint8Array, fileName: string) {
  return {
    fileName,
    mimeType: "application/pdf",
    base64: Buffer.from(bytes).toString("base64"),
    size: bytes.length,
  };
}

async function blankPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([595.28, 841.89]);
  return doc.save();
}

async function twoPageTextPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 2; i++) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawText(`Page ${i} sample text`, { x: 50, y: 760, size: 16, font });
  }
  return doc.save();
}

async function connectTestClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServer("http://test.local");
  const client = new Client({ name: "mcp-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test("MCP tools/list exposes all 9 model-visible tools plus save_doc", async () => {
  const { client, close } = await connectTestClient();
  try {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    const expected = [
      "apply_asset_edits",
      "compress_pdf",
      "export_asset",
      "export_pdf",
      "get_asset",
      "merge_pdfs",
      "open_asset_editor",
      "open_pdf_editor",
      "save_doc",
      "split_pdf",
    ];
    assert.deepEqual(names, expected);
  } finally {
    await close();
  }
});

test("MCP full design-mode lifecycle: open -> get -> apply -> conflict -> export -> lossless reopen", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const { client, close } = await connectTestClient();
  try {
    // 1. Open fixture in design mode
    const opened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "maverik-test.pdf") },
    })) as ToolCallResult;
    assert.ok(!opened.isError, firstText(opened));
    assertNoLongBase64("open_asset_editor", opened);
    assert.equal(opened.structuredContent?.mode, "design");
    assert.equal(opened.structuredContent?.version, 1);
    const docId = String(opened.structuredContent?.docId);
    assert.ok(docId.length > 0);

    // 2. Read blocks with get_asset
    const initialGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!initialGet.isError, firstText(initialGet));
    assertNoLongBase64("get_asset (initial)", initialGet);
    const initialDesc = initialGet.structuredContent as unknown as DescribedAsset;
    assert.equal(initialDesc.version, 1);
    assert.equal(initialDesc.pages.length, 1);

    const blocks = initialDesc.pages[0]!.blocks;
    const textBlocks = blocks.filter((b): b is DescribedTextBlock => b.type === "text");
    const imageBlocks = blocks.filter((b): b is DescribedImageBlock => b.type === "image");
    assert.equal(textBlocks.length, 17);
    assert.equal(imageBlocks.length, 1);
    assert.ok(imageBlocks[0]!.image.bytes > 0);
    assert.match(imageBlocks[0]!.image.mime, /^image\/(jpeg|png)$/);

    const headline = textBlocks[0]!;
    const styledTarget = textBlocks[1]!;
    const deleteTarget = textBlocks[2]!;
    const imgBlock = imageBlocks[0]!;
    const origImgY = imgBlock.y;

    // 3. Apply mixed valid ops + 1 invalid op
    const applied = (await client.callTool({
      name: "apply_asset_edits",
      arguments: {
        docId,
        baseVersion: 1,
        ops: [
          { op: "set_text", block: headline.name, text: "Präzise schneiden für 100 €" },
          { op: "move", block: imgBlock.name, dy: 20 },
          {
            op: "set_style",
            block: styledTarget.name,
            style: { fontColor: "#04c", fontSize: 13, alignment: "center" },
          },
          {
            op: "add_block",
            page: 1,
            type: "text",
            x: 20,
            y: 265,
            width: 140,
            height: 10,
            text: "Added footer line",
          },
          { op: "delete_block", block: deleteTarget.name },
          { op: "set_text", block: "nonexistent-block", text: "should fail" },
        ],
      },
    })) as ToolCallResult;
    assert.ok(!applied.isError, firstText(applied));
    assertNoLongBase64("apply_asset_edits", applied);
    assert.equal(applied.structuredContent?.version, 2);
    const results = applied.structuredContent?.results as Array<{ ok: boolean; op: string; block?: string }>;
    assert.equal(results.length, 6);
    assert.deepEqual(
      results.map((r) => r.ok),
      [true, true, true, true, true, false],
    );
    const applyText = firstText(applied);
    assert.match(applyText, /version: 2/);
    assert.match(applyText, /applied/);
    assert.match(applyText, /rejected:/);
    assert.match(applyText, /open editor/i);

    // 4. Stale baseVersion must fail with conflict error
    const stale = (await client.callTool({
      name: "apply_asset_edits",
      arguments: {
        docId,
        baseVersion: 1,
        ops: [{ op: "set_text", block: headline.name, text: "Stale write" }],
      },
    })) as ToolCallResult;
    assert.equal(stale.isError, true);
    assertNoLongBase64("apply_asset_edits (stale)", stale);
    assert.match(firstText(stale), /version 2/);
    assert.match(firstText(stale), /get_asset/);

    // 5. Capture edited state via get_asset
    const editedGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!editedGet.isError, firstText(editedGet));
    assertNoLongBase64("get_asset (edited)", editedGet);
    const editedDesc = editedGet.structuredContent as unknown as DescribedAsset;
    const editedHeadline = editedDesc.pages[0]!.blocks.find((b) => b.name === headline.name) as DescribedTextBlock;
    assert.equal(editedHeadline.text, "Präzise schneiden für 100 €");
    const editedImg = editedDesc.pages[0]!.blocks.find((b) => b.name === imgBlock.name) as DescribedImageBlock;
    assert.equal(editedImg.y, Math.round((origImgY + 20) * 10) / 10);
    const editedStyled = editedDesc.pages[0]!.blocks.find((b) => b.name === styledTarget.name) as DescribedTextBlock;
    assert.equal(editedStyled.fontColor, "#0044cc");
    assert.equal(editedStyled.fontSize, 13);
    assert.equal(editedStyled.alignment, "center");
    assert.equal(
      editedDesc.pages[0]!.blocks.find((b) => b.name === deleteTarget.name),
      undefined,
    );

    // 6. Export asset and read resource_link
    const exported = (await client.callTool({
      name: "export_asset",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!exported.isError, firstText(exported));
    assertNoLongBase64("export_asset", exported);
    const link = (exported.content ?? []).find((c) => c.type === "resource_link");
    assert.ok(link?.uri, "expected resource_link in export_asset");
    assert.equal(link!.uri, `file:///asset/${docId}.pdf`);

    const readRes = await client.readResource({ uri: link!.uri });
    const firstContent = readRes.contents[0] as { blob?: string; mimeType?: string };
    assert.equal(firstContent.mimeType, "application/pdf");
    assert.ok(firstContent.blob, "expected base64 blob from resources/read");
    const exportedPdfBytes = new Uint8Array(Buffer.from(firstContent.blob!, "base64"));
    assert.equal(Buffer.from(exportedPdfBytes.subarray(0, 4)).toString("latin1"), "%PDF");

    // 7. Reopen exported PDF via open_asset_editor -> lossless restore
    const reopened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(exportedPdfBytes, "maverik-edited.pdf") },
    })) as ToolCallResult;
    assert.ok(!reopened.isError, firstText(reopened));
    assertNoLongBase64("open_asset_editor (reopen)", reopened);
    assert.equal(reopened.structuredContent?.mode, "design");
    assert.match(firstText(reopened), /restored the editable source saved in this PDF/i);

    const reopenedId = String(reopened.structuredContent?.docId);
    const reopenedGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId: reopenedId },
    })) as ToolCallResult;
    assert.ok(!reopenedGet.isError, firstText(reopenedGet));
    assertNoLongBase64("get_asset (reopened)", reopenedGet);
    const reopenedDesc = reopenedGet.structuredContent as unknown as DescribedAsset;

    assert.equal(reopenedDesc.title, editedDesc.title);
    assert.deepEqual(reopenedDesc.pages, editedDesc.pages);
  } finally {
    await close();
  }
});

test("MCP open_asset_editor falls back to touchup mode on a PDF with no text or images", async () => {
  const blankBytes = await blankPdfBytes();
  const { client, close } = await connectTestClient();
  try {
    const res = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(blankBytes, "blank.pdf") },
    })) as ToolCallResult;
    assert.ok(!res.isError, firstText(res));
    assertNoLongBase64("open_asset_editor (blank fallback)", res);
    assert.equal(res.structuredContent?.mode, "touchup");
    assert.ok(res.structuredContent?.docId);
    assert.match(firstText(res), /touch-up/i);
  } finally {
    await close();
  }
});

test("MCP existing PDF tools still work with files and also accept asset docIds", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const twoPageBytes = await twoPageTextPdfBytes();
  const { client, close } = await connectTestClient();
  try {
    // Open a touch-up doc
    const touchup = (await client.callTool({
      name: "open_pdf_editor",
      arguments: { file: fileArg(fixtureBytes, "maverik-test.pdf") },
    })) as ToolCallResult;
    assert.ok(!touchup.isError, firstText(touchup));
    assertNoLongBase64("open_pdf_editor", touchup);
    assert.equal(touchup.structuredContent?.mode, "touchup");
    const touchupId = String(touchup.structuredContent?.docId);

    // Open design-mode assets (1-page fixture + 2-page PDF)
    const asset1 = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "maverik-test.pdf") },
    })) as ToolCallResult;
    assert.equal(asset1.structuredContent?.mode, "design");
    const asset1Id = String(asset1.structuredContent?.docId);

    const asset2 = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(twoPageBytes, "two-pages.pdf") },
    })) as ToolCallResult;
    assert.equal(asset2.structuredContent?.mode, "design");
    const asset2Id = String(asset2.structuredContent?.docId);

    // export_pdf with touchup docId and asset docId
    for (const [label, id] of [
      ["export_pdf (touchup)", touchupId],
      ["export_pdf (asset)", asset1Id],
    ] as const) {
      const exp = (await client.callTool({ name: "export_pdf", arguments: { docId: id } })) as ToolCallResult;
      assert.ok(!exp.isError, firstText(exp));
      assertNoLongBase64(label, exp);
      const link = (exp.content ?? []).find((c) => c.type === "resource_link");
      assert.ok(link?.uri);
      const read = await client.readResource({ uri: link!.uri });
      const blob = (read.contents[0] as { blob?: string }).blob!;
      assert.equal(Buffer.from(blob, "base64").subarray(0, 4).toString("latin1"), "%PDF");
    }

    // split_pdf with file and with 2-page asset docId
    const splitFile = (await client.callTool({
      name: "split_pdf",
      arguments: { file: fileArg(twoPageBytes, "two-pages.pdf"), afterPage: 1 },
    })) as ToolCallResult;
    assert.ok(!splitFile.isError, firstText(splitFile));
    assertNoLongBase64("split_pdf (file)", splitFile);
    assert.equal((splitFile.structuredContent?.parts as unknown[]).length, 2);

    const splitAsset = (await client.callTool({
      name: "split_pdf",
      arguments: { docId: asset2Id, afterPage: 1 },
    })) as ToolCallResult;
    assert.ok(!splitAsset.isError, firstText(splitAsset));
    assertNoLongBase64("split_pdf (asset)", splitAsset);
    assert.equal((splitAsset.structuredContent?.parts as unknown[]).length, 2);

    // compress_pdf with file and with asset docId
    const compFile = (await client.callTool({
      name: "compress_pdf",
      arguments: { file: fileArg(fixtureBytes, "maverik-test.pdf"), level: "medium" },
    })) as ToolCallResult;
    assert.ok(!compFile.isError, firstText(compFile));
    assertNoLongBase64("compress_pdf (file)", compFile);

    const compAsset = (await client.callTool({
      name: "compress_pdf",
      arguments: { docId: asset1Id, level: "medium" },
    })) as ToolCallResult;
    assert.ok(!compAsset.isError, firstText(compAsset));
    assertNoLongBase64("compress_pdf (asset)", compAsset);

    // merge_pdfs with files and with [assetDocId, touchupDocId]
    const mergeFiles = (await client.callTool({
      name: "merge_pdfs",
      arguments: { files: [fileArg(fixtureBytes, "a.pdf"), fileArg(twoPageBytes, "b.pdf")] },
    })) as ToolCallResult;
    assert.ok(!mergeFiles.isError, firstText(mergeFiles));
    assertNoLongBase64("merge_pdfs (files)", mergeFiles);
    assert.equal((mergeFiles.structuredContent?.doc as { pages: unknown[] }).pages.length, 3);

    const mergeIds = (await client.callTool({
      name: "merge_pdfs",
      arguments: { docIds: [asset1Id, touchupId] },
    })) as ToolCallResult;
    assert.ok(!mergeIds.isError, firstText(mergeIds));
    assertNoLongBase64("merge_pdfs (asset + touchup)", mergeIds);
    assert.equal((mergeIds.structuredContent?.doc as { pages: unknown[] }).pages.length, 2);
  } finally {
    await close();
  }
});

test("HTTP asset and font routes handle happy paths, 404, 409 conflict, and font path traversal", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const blankBytes = await blankPdfBytes();
  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // POST /api/assets -> design mode
    const postDesign = await fetch(`${baseUrl}/api/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "maverik-test.pdf", base64: Buffer.from(fixtureBytes).toString("base64") }),
    });
    assert.equal(postDesign.status, 200);
    const created = (await postDesign.json()) as { mode: string; doc: AssetDoc };
    assert.equal(created.mode, "design");
    const id = created.doc.id;
    assert.equal(created.doc.version, 1);

    // POST /api/assets -> touchup fallback
    const postTouchup = await fetch(`${baseUrl}/api/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "blank.pdf", base64: Buffer.from(blankBytes).toString("base64") }),
    });
    assert.equal(postTouchup.status, 200);
    const touchupBody = (await postTouchup.json()) as { mode: string; report: { designMode: boolean } };
    assert.equal(touchupBody.mode, "touchup");
    assert.equal(touchupBody.report.designMode, false);

    // GET /api/assets/:id (200 & 404)
    const getAsset = await fetch(`${baseUrl}/api/assets/${id}`);
    assert.equal(getAsset.status, 200);
    const getAssetBody = (await getAsset.json()) as { doc: AssetDoc };
    assert.equal(getAssetBody.doc.id, id);

    assert.equal((await fetch(`${baseUrl}/api/assets/does-not-exist`)).status, 404);

    // GET /api/assets/:id/version (200 & 404)
    const getVer = await fetch(`${baseUrl}/api/assets/${id}/version`);
    assert.equal(getVer.status, 200);
    assert.deepEqual(await getVer.json(), { version: 1, lastEditedBy: "import" });
    assert.equal((await fetch(`${baseUrl}/api/assets/does-not-exist/version`)).status, 404);

    // GET /api/assets/:id/background.pdf (200 & 404)
    const getBg = await fetch(`${baseUrl}/api/assets/${id}/background.pdf`);
    assert.equal(getBg.status, 200);
    const bgBuf = new Uint8Array(await getBg.arrayBuffer());
    assert.equal(Buffer.from(bgBuf.subarray(0, 5)).toString("latin1"), "%PDF-");
    assert.equal((await fetch(`${baseUrl}/api/assets/does-not-exist/background.pdf`)).status, 404);

    // PUT /api/assets/:id (200, 409 conflict, 404)
    const editedPages = structuredClone(created.doc.pages);
    const firstText = editedPages[0]!.blocks.find((b): b is TextBlock => b.type === "text")!;
    firstText.content = "Edited over HTTP";

    const putOk = await fetch(`${baseUrl}/api/assets/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, pages: editedPages }),
    });
    assert.equal(putOk.status, 200);
    const putOkBody = (await putOk.json()) as { doc: AssetDoc };
    assert.equal(putOkBody.doc.version, 2);
    assert.equal(putOkBody.doc.lastEditedBy, "user");

    const putConflict = await fetch(`${baseUrl}/api/assets/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, pages: editedPages }),
    });
    assert.equal(putConflict.status, 409);
    const conflictBody = (await putConflict.json()) as { error: string; doc: AssetDoc };
    assert.equal(conflictBody.error, "conflict");
    assert.equal(conflictBody.doc.version, 2);

    const putUnknown = await fetch(`${baseUrl}/api/assets/does-not-exist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, pages: editedPages }),
    });
    assert.equal(putUnknown.status, 404);

    // GET /api/assets/:id/export.pdf (200, ?clean=1, & 404)
    const getExport = await fetch(`${baseUrl}/api/assets/${id}/export.pdf`);
    assert.equal(getExport.status, 200);
    assert.match(getExport.headers.get("content-disposition") ?? "", /attachment; filename=".*\.pdf"/);
    const expBuf = new Uint8Array(await getExport.arrayBuffer());
    assert.equal(Buffer.from(expBuf.subarray(0, 5)).toString("latin1"), "%PDF-");
    assert.ok(await readEmbeddedSource(expBuf), "default HTTP export should embed source JSON");

    const getCleanExport = await fetch(`${baseUrl}/api/assets/${id}/export.pdf?clean=1`);
    assert.equal(getCleanExport.status, 200);
    assert.match(getCleanExport.headers.get("content-disposition") ?? "", /attachment; filename=".*-clean\.pdf"/);
    const cleanExpBuf = new Uint8Array(await getCleanExport.arrayBuffer());
    assert.equal(Buffer.from(cleanExpBuf.subarray(0, 5)).toString("latin1"), "%PDF-");
    assert.equal(await readEmbeddedSource(cleanExpBuf), null, "?clean=1 HTTP export must omit embedded source");

    assert.equal((await fetch(`${baseUrl}/api/assets/does-not-exist/export.pdf`)).status, 404);

    // GET /api/fonts and GET /fonts/:file (valid + traversal rejection)
    const fontsRes = await fetch(`${baseUrl}/api/fonts`);
    assert.equal(fontsRes.status, 200);
    const fontsBody = (await fontsRes.json()) as { fonts: Array<{ key: string; url: string; fallback: boolean }> };
    assert.ok(fontsBody.fonts.length >= 2);
    assert.ok(fontsBody.fonts.some((f) => f.fallback));

    const firstFont = fontsBody.fonts[0]!;
    assert.match(firstFont.url, /^\/fonts\/.+\.ttf$/);
    const fontFileRes = await fetch(`${baseUrl}${firstFont.url}`);
    assert.equal(fontFileRes.status, 200);
    assert.match(fontFileRes.headers.get("cache-control") ?? "", /max-age=/);
    const fontBytes = new Uint8Array(await fontFileRes.arrayBuffer());
    assert.ok(fontBytes.length > 1000);

    // Reject files not in registry, including config files and path traversal
    assert.equal((await fetch(`${baseUrl}/fonts/fonts.json`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/fonts/OFL.txt`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/fonts/nonexistent.ttf`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/fonts/..%2Fpackage.json`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/fonts/%2e%2e%2fpackage.json`)).status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("MCP UI resource and /editor serve compact HTML referencing server-hosted /assets", async () => {
  const { client, close } = await connectTestClient();
  try {
    const listed = await client.listResources();
    const editorResource = listed.resources.find((r) => r.uri === "ui://pdf-editor/editor.html") as
      | { uri: string; _meta?: { ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[] } } } }
      | undefined;
    assert.ok(editorResource, "expected editor resource in resources/list");
    assert.deepEqual(editorResource._meta?.ui?.csp?.resourceDomains, [
      "http://test.local",
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
    assert.deepEqual(editorResource._meta?.ui?.csp?.connectDomains, ["http://test.local"]);

    const readRes = await client.readResource({ uri: "ui://pdf-editor/editor.html" });
    const content = readRes.contents[0] as {
      text?: string;
      mimeType?: string;
      _meta?: { ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[] } } };
    };
    assert.deepEqual(content._meta?.ui?.csp?.resourceDomains, [
      "http://test.local",
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
    assert.deepEqual(content._meta?.ui?.csp?.connectDomains, ["http://test.local"]);

    const html = content.text ?? "";
    assert.ok(html.length > 0 && html.length < 50_000, `expected compact HTML (<50KB), got ${html.length} bytes`);
    assert.ok(html.includes(`window.__CANVAS_BASE__="http://test.local"`), "expected injected __CANVAS_BASE__");
    assert.match(html, /src="http:\/\/test\.local\/assets\/mcp-app-[^"]+\.js"/);
    assert.match(html, /href="http:\/\/test\.local\/assets\/style-[^"]+\.css"/);
    assert.doesNotMatch(html, /(?:src|href)=["']\.?\/assets\//);
  } finally {
    await close();
  }

  const app = createApp({ requireEditorHtml: true });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const editorRes = await fetch(`${baseUrl}/editor`);
    assert.equal(editorRes.status, 200);
    const editorHtml = await editorRes.text();
    assert.ok(editorHtml.includes(`window.__CANVAS_BASE__=""`), "expected untouched __CANVAS_BASE__ marker on /editor");
    const scriptMatch = editorHtml.match(/src="([^"]+\/assets\/mcp-app-[^"]+\.js)"/);
    assert.ok(scriptMatch, "expected rewritten script URL in /editor");
    assert.ok(scriptMatch[1]!.startsWith(`${baseUrl}/assets/`));

    const jsRes = await fetch(scriptMatch[1]!);
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers.get("access-control-allow-origin"), "*");
    assert.match(jsRes.headers.get("cache-control") ?? "", /immutable/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("MCP export_asset and export_pdf with clean: true omit embedded source while default retains it", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const { client, close } = await connectTestClient();
  try {
    const opened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "maverik-test.pdf"), title: "Brochure" },
    })) as ToolCallResult;
    assert.ok(!opened.isError, firstText(opened));
    const docId = String(opened.structuredContent?.docId);

    // Default export_asset (clean omitted) retains embedded source
    const defaultExp = (await client.callTool({
      name: "export_asset",
      arguments: { docId },
    })) as ToolCallResult;
    assert.ok(!defaultExp.isError, firstText(defaultExp));
    assert.equal(defaultExp.structuredContent?.clean, false);
    assert.equal(defaultExp.structuredContent?.downloadUrl, `http://test.local/api/assets/${docId}/export.pdf`);
    const defaultLink = (defaultExp.content ?? []).find((c) => c.type === "resource_link");
    assert.equal(defaultLink?.uri, `file:///asset/${docId}.pdf`);
    assert.equal(defaultLink?.name, "brochure.pdf");
    const defaultRead = await client.readResource({ uri: defaultLink!.uri! });
    const defaultBytes = new Uint8Array(Buffer.from((defaultRead.contents[0] as { blob: string }).blob, "base64"));
    assert.ok(await readEmbeddedSource(defaultBytes), "default export_asset must attach maverik-editor-source.json");

    // Clean export_asset (clean: true) appends -clean and omits embedded source
    const cleanExp = (await client.callTool({
      name: "export_asset",
      arguments: { docId, clean: true },
    })) as ToolCallResult;
    assert.ok(!cleanExp.isError, firstText(cleanExp));
    assertNoLongBase64("export_asset (clean)", cleanExp);
    assert.equal(cleanExp.structuredContent?.clean, true);
    assert.equal(cleanExp.structuredContent?.downloadUrl, `http://test.local/api/assets/${docId}/export.pdf?clean=1`);
    assert.match(firstText(cleanExp), /brochure-clean\.pdf/);
    const cleanLink = (cleanExp.content ?? []).find((c) => c.type === "resource_link");
    assert.equal(cleanLink?.uri, `file:///asset/${docId}-clean.pdf`);
    assert.equal(cleanLink?.name, "brochure-clean.pdf");
    assert.match(cleanLink?.description ?? "", /-clean/);

    const cleanRead = await client.readResource({ uri: cleanLink!.uri! });
    const cleanContent = cleanRead.contents[0] as { blob?: string; mimeType?: string };
    assert.equal(cleanContent.mimeType, "application/pdf");
    const cleanBytes = new Uint8Array(Buffer.from(cleanContent.blob!, "base64"));
    assert.equal(Buffer.from(cleanBytes.subarray(0, 4)).toString("latin1"), "%PDF");
    assert.equal(await readEmbeddedSource(cleanBytes), null, "clean export_asset must omit embedded source");

    // export_pdf with clean: true on an asset also omits embedded source
    const cleanPdfExp = (await client.callTool({
      name: "export_pdf",
      arguments: { docId, clean: true },
    })) as ToolCallResult;
    assert.ok(!cleanPdfExp.isError, firstText(cleanPdfExp));
    const cleanPdfLink = (cleanPdfExp.content ?? []).find((c) => c.type === "resource_link");
    assert.equal(cleanPdfLink?.uri, `file:///asset/${docId}-clean.pdf`);
    assert.equal(cleanPdfLink?.name, "brochure-clean.pdf");
    const cleanPdfRead = await client.readResource({ uri: cleanPdfLink!.uri! });
    const cleanPdfBytes = new Uint8Array(Buffer.from((cleanPdfRead.contents[0] as { blob: string }).blob, "base64"));
    assert.equal(await readEmbeddedSource(cleanPdfBytes), null);
  } finally {
    await close();
  }
});

test("MCP apply_asset_edits supports shape and qrcode blocks end-to-end", async () => {
  const fixtureBytes = new Uint8Array(await fs.readFile(fixturePath));
  const { client, close } = await connectTestClient();
  try {
    const opened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(fixtureBytes, "maverik-test.pdf") },
    })) as ToolCallResult;
    assert.ok(!opened.isError, firstText(opened));
    const docId = String(opened.structuredContent?.docId);

    // Add rectangle, ellipse, line, and qrcode blocks, then style/edit/resize/move them
    const applied = (await client.callTool({
      name: "apply_asset_edits",
      arguments: {
        docId,
        baseVersion: 1,
        ops: [
          {
            op: "add_block",
            page: 1,
            type: "rectangle",
            name: "badge-box",
            x: 15,
            y: 230,
            width: 60,
            height: 20,
            style: { borderWidth: 1, borderColor: "#04c", color: "#eef", radius: 2 },
          },
          {
            op: "add_block",
            page: 1,
            type: "ellipse",
            name: "dot-mark",
            x: 85,
            y: 230,
            width: 20,
            height: 20,
            style: { borderWidth: 1.5, borderColor: "#c00", color: "#fee" },
          },
          {
            op: "add_block",
            page: 1,
            type: "line",
            name: "divider",
            x: 15,
            y: 255,
            width: 150,
            height: 1,
            style: { color: "#333" },
          },
          {
            op: "add_block",
            page: 1,
            type: "qrcode",
            name: "promo-qr",
            x: 150,
            y: 225,
            width: 30,
            height: 30,
            text: "https://langdock.com/initial",
            style: { backgroundColor: "#fff", barColor: "#000" },
          },
          { op: "set_text", block: "promo-qr", text: "https://langdock.com/updated" },
          { op: "set_style", block: "promo-qr", style: { barColor: "#0033a0", opacity: 0.9 } },
          { op: "set_style", block: "badge-box", style: { color: "#ddeeff", borderWidth: 2 } },
          { op: "move", block: "badge-box", dx: 5, dy: -5 },
          { op: "resize", block: "promo-qr", width: 35, height: 35 },
          { op: "delete_block", block: "dot-mark" },
        ],
      },
    })) as ToolCallResult;
    assert.ok(!applied.isError, firstText(applied));
    assertNoLongBase64("apply_asset_edits (shapes+qr)", applied);
    assert.equal(applied.structuredContent?.version, 2);
    const opResults = applied.structuredContent?.results as Array<{ ok: boolean; op: string }>;
    assert.ok(opResults.every((r) => r.ok), JSON.stringify(opResults));

    // Read back via get_asset and verify all shape & qr properties
    const getRes = (await client.callTool({ name: "get_asset", arguments: { docId } })) as ToolCallResult;
    assert.ok(!getRes.isError, firstText(getRes));
    const desc = getRes.structuredContent as unknown as DescribedAsset;
    const blocks = desc.pages[0]!.blocks;

    const rect = blocks.find((b) => b.name === "badge-box") as DescribedShapeBlock;
    assert.equal(rect.type, "rectangle");
    assert.equal(rect.x, 20);
    assert.equal(rect.y, 225);
    assert.equal(rect.borderWidth, 2);
    assert.equal(rect.borderColor, "#0044cc");
    assert.equal(rect.color, "#ddeeff");

    const line = blocks.find((b) => b.name === "divider") as DescribedLineBlock;
    assert.equal(line.type, "line");
    assert.equal(line.color, "#333333");

    const qr = blocks.find((b) => b.name === "promo-qr") as DescribedQrcodeBlock;
    assert.equal(qr.type, "qrcode");
    assert.equal(qr.width, 35);
    assert.equal(qr.height, 35);
    assert.equal(qr.content, "https://langdock.com/updated");
    assert.equal(qr.barColor, "#0033a0");
    assert.equal(qr.opacity, 0.9);

    assert.equal(blocks.find((b) => b.name === "dot-mark"), undefined);

    // Export and reopen losslessly -> shape/line/qrcode blocks persist
    const exp = (await client.callTool({ name: "export_asset", arguments: { docId } })) as ToolCallResult;
    const link = (exp.content ?? []).find((c) => c.type === "resource_link");
    const read = await client.readResource({ uri: link!.uri! });
    const pdfBytes = new Uint8Array(Buffer.from((read.contents[0] as { blob: string }).blob, "base64"));

    const reopened = (await client.callTool({
      name: "open_asset_editor",
      arguments: { file: fileArg(pdfBytes, "with-shapes.pdf") },
    })) as ToolCallResult;
    assert.ok(!reopened.isError, firstText(reopened));
    const reopenedGet = (await client.callTool({
      name: "get_asset",
      arguments: { docId: String(reopened.structuredContent?.docId) },
    })) as ToolCallResult;
    const reopenedDesc = reopenedGet.structuredContent as unknown as DescribedAsset;
    assert.deepEqual(reopenedDesc.pages, desc.pages);
  } finally {
    await close();
  }
});
