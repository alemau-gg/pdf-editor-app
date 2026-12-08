import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOps, normalizeHexColor } from "./ops.ts";
import type { AssetOp, AssetPage, EllipseBlock, ImageBlock, LineBlock, OpImage, QrcodeBlock, RectangleBlock, TextBlock } from "./types.ts";

// Minimal valid 1x1 PNG and minimal JPEG SOI+APP0 header bytes for unit tests.
const VALID_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex",
);
const VALID_PNG_URL = `data:image/png;base64,${VALID_PNG_BYTES.toString("base64")}`;
const VALID_JPEG_URL = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64")}`;

const FONTS = {
  fallbackKey: "NotoSans-Regular",
  entries: [{ key: "NotoSans-Regular" }, { key: "NotoSans-Bold" }],
  has: (key: string) => key === "NotoSans-Regular" || key === "NotoSans-Bold",
};

function makePages(): AssetPage[] {
  const t1: TextBlock = {
    name: "p1-t1",
    type: "text",
    position: { x: 20, y: 20 },
    width: 100,
    height: 15,
    content: "Original headline",
    fontName: "NotoSans-Bold",
    fontSize: 18,
    fontColor: "#112233",
    lineHeight: 1.2,
    alignment: "left",
    verticalAlignment: "top",
  };
  const img1: ImageBlock = {
    name: "p1-img1",
    type: "image",
    position: { x: 20, y: 60 },
    width: 80,
    height: 50,
    content: VALID_JPEG_URL,
  };
  return [
    { width: 210, height: 297, blocks: [t1, img1] },
    { width: 210, height: 297, blocks: [] },
  ];
}

test("normalizeHexColor accepts #rrggbb and #rgb and rejects invalid values", () => {
  assert.equal(normalizeHexColor("#AbC"), "#aabbcc");
  assert.equal(normalizeHexColor("#00FF88"), "#00ff88");
  assert.equal(normalizeHexColor("red"), null);
  assert.equal(normalizeHexColor("#1234"), null);
  assert.equal(normalizeHexColor("#12345678"), null);
  assert.equal(normalizeHexColor("112233"), null);
});

test("applyOps never mutates its input pages", () => {
  const original = makePages();
  const snapshot = structuredClone(original);
  const ops: AssetOp[] = [
    { op: "set_text", block: "p1-t1", text: "Updated" },
    { op: "move", block: "p1-img1", dx: 10, dy: 15 },
    { op: "add_block", page: 2, type: "text", x: 10, y: 10, width: 80, height: 10, text: "Page 2" },
    { op: "delete_block", block: "p1-img1" },
  ];
  const { pages, results } = applyOps(original, ops, [], FONTS);
  assert.ok(results.every((r) => r.ok));
  assert.deepEqual(original, snapshot);
  assert.notEqual(pages, original);
});

test("set_text succeeds on text blocks and rejects image or unknown blocks", () => {
  const { pages, results } = applyOps(
    makePages(),
    [
      { op: "set_text", block: "p1-t1", text: "Präzise schneiden für 100 €" },
      { op: "set_text", block: "p1-img1", text: "nope" },
      { op: "set_text", block: "missing", text: "nope" },
    ],
    [],
    FONTS,
  );
  assert.equal(results.length, 3);
  assert.equal(results[0]!.ok, true);
  assert.equal(results[1]!.ok, false);
  assert.match(results[1]!.message!, /image block/i);
  assert.equal(results[2]!.ok, false);
  assert.match(results[2]!.message!, /p1-t1/);
  assert.match(results[2]!.message!, /2 pages/);
  assert.equal((pages[0]!.blocks[0] as TextBlock).content, "Präzise schneiden für 100 €");
});

test("set_image replaces image content while preserving box and rejects bad images or text blocks", () => {
  const images: OpImage[] = [
    { dataUrl: VALID_PNG_URL },
    { dataUrl: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4" },
    { dataUrl: `data:image/png;base64,${Buffer.from("not-a-png-header").toString("base64")}` },
  ];
  const { pages, results } = applyOps(
    makePages(),
    [
      { op: "set_image", block: "p1-img1", image: 0 },
      { op: "set_image", block: "p1-t1", image: 0 },
      { op: "set_image", block: "p1-img1", image: 1 },
      { op: "set_image", block: "p1-img1", image: 2 },
      { op: "set_image", block: "p1-img1", image: 99 },
    ],
    images,
    FONTS,
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, false, false, false, false],
  );
  const img = pages[0]!.blocks[1] as ImageBlock;
  assert.equal(img.content, VALID_PNG_URL);
  assert.deepEqual(img.position, { x: 20, y: 60 });
  assert.equal(img.width, 80);
  assert.equal(img.height, 50);
  assert.match(results[1]!.message!, /text block/i);
  assert.match(results[2]!.message!, /jpeg.*png/i);
  assert.match(results[3]!.message!, /PNG bytes/i);
  assert.match(results[4]!.message!, /out of range/i);
});

test("set_style validates fontName, fontSize, fontColor, alignment, opacity and rejects image blocks", () => {
  const { pages, results } = applyOps(
    makePages(),
    [
      {
        op: "set_style",
        block: "p1-t1",
        style: {
          fontName: "NotoSans-Regular",
          fontSize: 24,
          fontColor: "#F0A",
          lineHeight: 1.4,
          alignment: "center",
          verticalAlignment: "middle",
          characterSpacing: 0.5,
          opacity: 0.9,
        },
      },
      { op: "set_style", block: "p1-t1", style: { fontName: "ComicSans" } },
      { op: "set_style", block: "p1-t1", style: { fontSize: 0.5 } },
      { op: "set_style", block: "p1-t1", style: { fontSize: 401 } },
      { op: "set_style", block: "p1-t1", style: { fontColor: "blue" } },
      { op: "set_style", block: "p1-t1", style: { opacity: 1.5 } },
      { op: "set_style", block: "p1-img1", style: { fontSize: 12 } },
      { op: "set_style", block: "p1-t1", style: {} },
    ],
    [],
    FONTS,
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, false, false, false, false, false, false, false],
  );
  const block = pages[0]!.blocks[0] as TextBlock;
  assert.equal(block.fontName, "NotoSans-Regular");
  assert.equal(block.fontSize, 24);
  assert.equal(block.fontColor, "#ff00aa");
  assert.equal(block.lineHeight, 1.4);
  assert.equal(block.alignment, "center");
  assert.equal(block.verticalAlignment, "middle");
  assert.equal(block.characterSpacing, 0.5);
  assert.equal(block.opacity, 0.9);
  assert.match(results[1]!.message!, /NotoSans-Regular/);
  assert.match(results[1]!.message!, /NotoSans-Bold/);
});

test("move supports absolute, relative, combined, partial edge overlap, and rejects completely outside page", () => {
  const { pages, results } = applyOps(
    makePages(),
    [
      { op: "move", block: "p1-t1", x: 10, dy: 5 },
      { op: "move", block: "p1-img1", x: -40 }, // width 80 -> right edge 40 > 0, partial overlap allowed
      { op: "move", block: "p1-img1", x: -80 }, // right edge 0 -> completely outside
      { op: "move", block: "p1-img1", x: 210 }, // left edge 210 -> completely outside
      { op: "move", block: "p1-img1", y: 297 }, // top edge 297 -> completely outside
      { op: "move", block: "p1-img1" }, // no coordinate given
    ],
    [],
    FONTS,
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, true, false, false, false, false],
  );
  assert.deepEqual(pages[0]!.blocks[0]!.position, { x: 10, y: 25 });
  assert.deepEqual(pages[0]!.blocks[1]!.position, { x: -40, y: 60 });
});

test("resize updates positive dimensions and rejects <= 0 or missing values", () => {
  const { pages, results } = applyOps(
    makePages(),
    [
      { op: "resize", block: "p1-t1", width: 140, height: 22 },
      { op: "resize", block: "p1-t1", width: 0 },
      { op: "resize", block: "p1-t1", height: -5 },
      { op: "resize", block: "p1-t1" },
    ],
    [],
    FONTS,
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, false, false, false],
  );
  assert.equal(pages[0]!.blocks[0]!.width, 140);
  assert.equal(pages[0]!.blocks[0]!.height, 22);
});

test("add_block generates unique names, applies defaults and overrides, and validates bounds/names/images", () => {
  const { pages, results } = applyOps(
    makePages(),
    [
      // Auto-generated text name on page 1 -> skips existing p1-t1 -> p1-t2
      { op: "add_block", page: 1, type: "text", x: 15, y: 150, width: 120, height: 12, text: "Auto named" },
      // Auto-generated image name on page 1 -> skips existing p1-img1 -> p1-img2
      { op: "add_block", page: 1, type: "image", x: 15, y: 180, width: 40, height: 30, image: 0 },
      // Explicit free name on page 2 with custom style
      {
        op: "add_block",
        page: 2,
        type: "text",
        name: "footer-note",
        x: 15,
        y: 260,
        width: 180,
        height: 10,
        text: "Custom",
        style: { fontName: "NotoSans-Bold", fontSize: 9, fontColor: "#666" },
      },
      // Duplicate name rejected
      { op: "add_block", page: 2, type: "text", name: "footer-note", x: 15, y: 20, width: 50, height: 10, text: "Dup" },
      // Invalid page rejected
      { op: "add_block", page: 3, type: "text", x: 10, y: 10, width: 50, height: 10, text: "OOB page" },
      // Outside page rejected
      { op: "add_block", page: 1, type: "text", x: 300, y: 10, width: 50, height: 10, text: "Outside" },
      // Image block without image index rejected
      { op: "add_block", page: 1, type: "image", x: 10, y: 10, width: 50, height: 50 },
    ],
    [{ dataUrl: VALID_PNG_URL }],
    FONTS,
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, true, true, false, false, false, false],
  );
  assert.equal(results[0]!.block, "p1-t2");
  assert.equal(results[1]!.block, "p1-img2");
  assert.equal(results[2]!.block, "footer-note");

  const addedText = pages[0]!.blocks.find((b) => b.name === "p1-t2") as TextBlock;
  assert.equal(addedText.fontName, "NotoSans-Regular");
  assert.equal(addedText.fontSize, 11);
  assert.equal(addedText.fontColor, "#000000");
  assert.equal(addedText.lineHeight, 1.2);
  assert.equal(addedText.alignment, "left");
  assert.equal(addedText.verticalAlignment, "top");
  assert.equal(addedText.content, "Auto named");

  const customText = pages[1]!.blocks.find((b) => b.name === "footer-note") as TextBlock;
  assert.equal(customText.fontName, "NotoSans-Bold");
  assert.equal(customText.fontSize, 9);
  assert.equal(customText.fontColor, "#666666");
});

test("delete_block removes existing block and rejects unknown block", () => {
  const { pages, results } = applyOps(
    makePages(),
    [
      { op: "delete_block", block: "p1-img1" },
      { op: "delete_block", block: "p1-img1" }, // already deleted
    ],
    [],
    FONTS,
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, false],
  );
  assert.equal(pages[0]!.blocks.length, 1);
  assert.equal(pages[0]!.blocks[0]!.name, "p1-t1");
});

test("applyOps works with minimal { has } font lookup as specified in contract", () => {
  const { pages, results } = applyOps(
    makePages(),
    [
      { op: "set_style", block: "p1-t1", style: { fontName: "NotoSans-Regular" } },
      { op: "set_style", block: "p1-t1", style: { fontName: "UnknownFont" } },
    ],
    [],
    { has: (k) => k === "NotoSans-Regular" },
  );
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, false],
  );
  assert.equal((pages[0]!.blocks[0] as TextBlock).fontName, "NotoSans-Regular");
});

test("add_block creates rectangle, ellipse, line, and qrcode blocks with defaults and custom styles", () => {
  const { pages, results } = applyOps(
    makePages(),
    [
      { op: "add_block", page: 1, type: "rectangle", x: 10, y: 120, width: 60, height: 30 },
      {
        op: "add_block",
        page: 1,
        type: "rectangle",
        x: 80,
        y: 120,
        width: 50,
        height: 25,
        style: { borderWidth: 2, borderColor: "#04C", color: "#eee", radius: 4, opacity: 0.8 },
      },
      {
        op: "add_block",
        page: 1,
        type: "ellipse",
        x: 15,
        y: 160,
        width: 40,
        height: 40,
        style: { borderWidth: 1.5, borderColor: "#112233", color: "", opacity: 0.5 },
      },
      {
        op: "add_block",
        page: 1,
        type: "line",
        x: 15,
        y: 210,
        width: 120,
        height: 1,
        style: { color: "#F00", opacity: 0.75 },
      },
      { op: "add_block", page: 1, type: "qrcode", x: 140, y: 160, width: 35, height: 35 },
      {
        op: "add_block",
        page: 2,
        type: "qrcode",
        name: "custom-qr",
        x: 20,
        y: 20,
        width: 40,
        height: 40,
        text: "https://langdock.com",
        style: { backgroundColor: "#fff", barColor: "#123", opacity: 0.95 },
      },
    ],
    [],
    FONTS,
  );

  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  assert.deepEqual(
    results.map((r) => r.block),
    ["p1-rect1", "p1-rect2", "p1-ell1", "p1-line1", "p1-qr1", "custom-qr"],
  );

  const rect1 = pages[0]!.blocks.find((b) => b.name === "p1-rect1") as RectangleBlock;
  assert.equal(rect1.type, "rectangle");
  assert.equal(rect1.borderWidth, 1);
  assert.equal(rect1.borderColor, "#000000");
  assert.equal(rect1.color, "");
  assert.equal(rect1.radius, 0);
  assert.equal(rect1.readOnly, true);

  const rect2 = pages[0]!.blocks.find((b) => b.name === "p1-rect2") as RectangleBlock;
  assert.equal(rect2.borderWidth, 2);
  assert.equal(rect2.borderColor, "#0044cc");
  assert.equal(rect2.color, "#eeeeee");
  assert.equal(rect2.radius, 4);
  assert.equal(rect2.opacity, 0.8);

  const ell1 = pages[0]!.blocks.find((b) => b.name === "p1-ell1") as EllipseBlock;
  assert.equal(ell1.type, "ellipse");
  assert.equal(ell1.borderWidth, 1.5);
  assert.equal(ell1.borderColor, "#112233");
  assert.equal(ell1.color, "");
  assert.equal(ell1.opacity, 0.5);

  const line1 = pages[0]!.blocks.find((b) => b.name === "p1-line1") as LineBlock;
  assert.equal(line1.type, "line");
  assert.equal(line1.color, "#ff0000");
  assert.equal(line1.opacity, 0.75);
  assert.equal(line1.readOnly, true);

  const qr1 = pages[0]!.blocks.find((b) => b.name === "p1-qr1") as QrcodeBlock;
  assert.equal(qr1.type, "qrcode");
  assert.equal(qr1.content, "https://pdfme.com/");
  assert.equal(qr1.backgroundColor, "#ffffff");
  assert.equal(qr1.barColor, "#000000");

  const customQr = pages[1]!.blocks.find((b) => b.name === "custom-qr") as QrcodeBlock;
  assert.equal(customQr.content, "https://langdock.com");
  assert.equal(customQr.backgroundColor, "#ffffff");
  assert.equal(customQr.barColor, "#112233");
  assert.equal(customQr.opacity, 0.95);
});

test("move, resize, set_style, set_text, and delete_block work on rectangle, ellipse, line, and qrcode blocks", () => {
  const seed = applyOps(
    makePages(),
    [
      { op: "add_block", page: 1, type: "rectangle", name: "r1", x: 10, y: 120, width: 50, height: 20 },
      { op: "add_block", page: 1, type: "ellipse", name: "e1", x: 70, y: 120, width: 30, height: 30 },
      { op: "add_block", page: 1, type: "line", name: "l1", x: 10, y: 160, width: 100, height: 1 },
      { op: "add_block", page: 1, type: "qrcode", name: "q1", x: 120, y: 120, width: 25, height: 25, text: "v1" },
    ],
    [],
    FONTS,
  ).pages;

  const { pages, results } = applyOps(
    seed,
    [
      { op: "move", block: "r1", dx: 5, dy: -10 },
      { op: "move", block: "e1", x: 80, y: 130 },
      { op: "move", block: "l1", dx: 10 },
      { op: "move", block: "q1", y: 150 },
      { op: "resize", block: "r1", width: 70, height: 35 },
      { op: "resize", block: "e1", width: 45 },
      { op: "resize", block: "l1", width: 150, height: 2 },
      { op: "resize", block: "q1", width: 32, height: 32 },
      {
        op: "set_style",
        block: "r1",
        style: { borderWidth: 0, borderColor: "", color: "#abc", radius: 3, opacity: 0.6 },
      },
      {
        op: "set_style",
        block: "e1",
        style: { borderWidth: 2.5, borderColor: "#222", color: "#fed", opacity: 0.9 },
      },
      { op: "set_style", block: "l1", style: { color: "#08f", opacity: 0.4 } },
      { op: "set_style", block: "q1", style: { backgroundColor: "#faf", barColor: "#012", opacity: 0.85 } },
      { op: "set_text", block: "q1", text: "https://example.org/updated" },
      { op: "delete_block", block: "l1" },
    ],
    [],
    FONTS,
  );

  assert.ok(results.every((r) => r.ok), JSON.stringify(results));

  const r1 = pages[0]!.blocks.find((b) => b.name === "r1") as RectangleBlock;
  assert.deepEqual(r1.position, { x: 15, y: 110 });
  assert.equal(r1.width, 70);
  assert.equal(r1.height, 35);
  assert.equal(r1.borderWidth, 0);
  assert.equal(r1.borderColor, "");
  assert.equal(r1.color, "#aabbcc");
  assert.equal(r1.radius, 3);
  assert.equal(r1.opacity, 0.6);

  const e1 = pages[0]!.blocks.find((b) => b.name === "e1") as EllipseBlock;
  assert.deepEqual(e1.position, { x: 80, y: 130 });
  assert.equal(e1.width, 45);
  assert.equal(e1.height, 30);
  assert.equal(e1.borderWidth, 2.5);
  assert.equal(e1.borderColor, "#222222");
  assert.equal(e1.color, "#ffeedd");
  assert.equal(e1.opacity, 0.9);

  assert.equal(pages[0]!.blocks.find((b) => b.name === "l1"), undefined);

  const q1 = pages[0]!.blocks.find((b) => b.name === "q1") as QrcodeBlock;
  assert.deepEqual(q1.position, { x: 120, y: 150 });
  assert.equal(q1.width, 32);
  assert.equal(q1.height, 32);
  assert.equal(q1.backgroundColor, "#ffaaff");
  assert.equal(q1.barColor, "#001122");
  assert.equal(q1.opacity, 0.85);
  assert.equal(q1.content, "https://example.org/updated");

  // Deleting an already-deleted shape block fails cleanly
  const afterDelete = applyOps(pages, [{ op: "delete_block", block: "l1" }], [], FONTS);
  assert.equal(afterDelete.results[0]!.ok, false);
  assert.match(afterDelete.results[0]!.message!, /Unknown block "l1"/);
});

test("validation rejects mismatched style properties, invalid values, and wrong op types on shapes/qrcode", () => {
  const seed = applyOps(
    makePages(),
    [
      { op: "add_block", page: 1, type: "rectangle", name: "r1", x: 10, y: 120, width: 50, height: 20 },
      { op: "add_block", page: 1, type: "ellipse", name: "e1", x: 70, y: 120, width: 30, height: 30 },
      { op: "add_block", page: 1, type: "line", name: "l1", x: 10, y: 160, width: 100, height: 1 },
      { op: "add_block", page: 1, type: "qrcode", name: "q1", x: 120, y: 120, width: 25, height: 25 },
    ],
    [{ dataUrl: VALID_PNG_URL }],
    FONTS,
  ).pages;

  const { results } = applyOps(
    seed,
    [
      // Wrong block type for set_text / set_image
      { op: "set_text", block: "r1", text: "nope" },
      { op: "set_text", block: "e1", text: "nope" },
      { op: "set_text", block: "l1", text: "nope" },
      { op: "set_image", block: "r1", image: 0 },
      { op: "set_image", block: "q1", image: 0 },
      // Style property mismatches across block types
      { op: "set_style", block: "r1", style: { fontSize: 12 } },
      { op: "set_style", block: "e1", style: { barColor: "#000" } },
      { op: "set_style", block: "l1", style: { borderWidth: 2 } },
      { op: "set_style", block: "q1", style: { color: "#111" } },
      { op: "set_style", block: "p1-t1", style: { borderColor: "#000" } },
      // Invalid style values
      { op: "set_style", block: "r1", style: { borderWidth: -1 } },
      { op: "set_style", block: "r1", style: { radius: -2 } },
      { op: "set_style", block: "r1", style: { borderColor: "not-hex" } },
      { op: "set_style", block: "e1", style: { color: "rgb(0,0,0)" } },
      { op: "set_style", block: "l1", style: { color: "" } },
      { op: "set_style", block: "q1", style: { backgroundColor: "" } },
      { op: "set_style", block: "q1", style: { barColor: "#12345" } },
      // Invalid add_block style / bounds for shape & qrcode
      { op: "add_block", page: 1, type: "line", x: 10, y: 10, width: 40, height: 1, style: { borderWidth: 1 } },
      { op: "add_block", page: 1, type: "qrcode", x: 300, y: 10, width: 30, height: 30 },
      { op: "add_block", page: 1, type: "rectangle", x: 10, y: 10, width: 0, height: 10 },
      // Move / resize rejections on shapes/qrcode
      { op: "move", block: "r1", x: 250 },
      { op: "resize", block: "q1", height: 0 },
    ],
    [{ dataUrl: VALID_PNG_URL }],
    FONTS,
  );

  assert.equal(results.length, 22);
  for (const r of results) {
    assert.equal(r.ok, false, `expected op ${r.index} (${r.op}) to fail, but it succeeded`);
    assert.ok(r.message && r.message.length > 0);
  }
});
