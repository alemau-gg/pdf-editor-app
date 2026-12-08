import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getFontRegistry, loadFontRegistry } from "./fonts.ts";

test("getFontRegistry resolves exact, subset-prefixed, standard, and unknown PDF font names", () => {
  const reg = getFontRegistry();
  assert.equal(reg.fallbackKey, "NotoSans-Regular");
  assert.equal(reg.has("NotoSans-Regular"), true);
  assert.equal(reg.has("NotoSans-Bold"), true);
  assert.equal(reg.has("DoesNotExist"), false);

  assert.deepEqual(reg.resolve("NotoSans-Regular"), { fontKey: "NotoSans-Regular", exact: true });
  assert.deepEqual(reg.resolve("NotoSans-Bold"), { fontKey: "NotoSans-Bold", exact: true });
  assert.deepEqual(reg.resolve("ABCDEF+NotoSans-Bold"), { fontKey: "NotoSans-Bold", exact: true });
  assert.deepEqual(reg.resolve("BAAAAA+NotoSans-Regular"), { fontKey: "NotoSans-Regular", exact: true });

  for (const name of ["Helvetica", "Arial", "ArialMT", "XYZABC+ArialMT"]) {
    assert.deepEqual(reg.resolve(name), { fontKey: "NotoSans-Regular", exact: false }, name);
  }
  for (const name of ["Helvetica-Bold", "Arial-BoldMT", "Arial,Bold", "ABCDEF+Helvetica-Bold", "Inter-SemiBold", "Roboto-Black", "MyFontHeavy"]) {
    assert.deepEqual(reg.resolve(name), { fontKey: "NotoSans-Bold", exact: false }, name);
  }
  assert.deepEqual(reg.resolve("Times-Roman"), { fontKey: "NotoSans-Regular", exact: false });
  assert.deepEqual(reg.resolve("UnknownCustomFont"), { fontKey: "NotoSans-Regular", exact: false });
});

test("pdfmeFonts has exactly one fallback and bytes/metrics work for known keys", () => {
  const reg = getFontRegistry();
  const fonts = reg.pdfmeFonts();
  const fallbacks = Object.entries(fonts).filter(([, spec]) => spec.fallback === true);
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0][0], "NotoSans-Regular");

  const regularBytes = reg.bytes("NotoSans-Regular");
  assert.ok(regularBytes.length > 100_000);
  assert.throws(() => reg.bytes("MissingFont"), /Unknown font key/);

  const m = reg.metrics("NotoSans-Regular");
  assert.ok(m.ascent > 0.8 && m.ascent < 1.3, `unexpected ascent: ${m.ascent}`);
  assert.ok(m.descent > 0.1 && m.descent < 0.6, `unexpected descent: ${m.descent}`);
  assert.throws(() => reg.metrics("MissingFont"), /Unknown font key/);
});

test("adding a font to a temporary copy of fonts.json is picked up without code changes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-editor-fonts-"));
  try {
    const reg = getFontRegistry();
    fs.writeFileSync(path.join(tmpDir, "NotoSans-Regular.ttf"), reg.bytes("NotoSans-Regular"));
    fs.writeFileSync(path.join(tmpDir, "NotoSans-Bold.ttf"), reg.bytes("NotoSans-Bold"));
    fs.writeFileSync(path.join(tmpDir, "Brand-Regular.ttf"), reg.bytes("NotoSans-Regular"));
    fs.writeFileSync(path.join(tmpDir, "Brand-Bold.ttf"), reg.bytes("NotoSans-Bold"));

    const config = {
      fonts: [
        { key: "Brand-Regular", file: "Brand-Regular.ttf", fallback: true },
        { key: "Brand-Bold", file: "Brand-Bold.ttf" },
        { key: "NotoSans-Regular", file: "NotoSans-Regular.ttf" },
        { key: "NotoSans-Bold", file: "NotoSans-Bold.ttf" },
      ],
      rules: [
        { match: "BrandPS-Regular", fontKey: "Brand-Regular", exact: true },
        { pattern: "bold|black|heavy|semibold", flags: "i", fontKey: "Brand-Bold", exact: false },
      ],
    };
    fs.writeFileSync(path.join(tmpDir, "fonts.json"), JSON.stringify(config, null, 2));

    const custom = loadFontRegistry(tmpDir);
    assert.equal(custom.fallbackKey, "Brand-Regular");
    assert.equal(custom.has("Brand-Regular"), true);
    assert.equal(custom.has("Brand-Bold"), true);
    assert.deepEqual(custom.resolve("Brand-Regular"), { fontKey: "Brand-Regular", exact: true });
    assert.deepEqual(custom.resolve("ABCDEF+Brand-Bold"), { fontKey: "Brand-Bold", exact: true });
    assert.deepEqual(custom.resolve("BrandPS-Regular"), { fontKey: "Brand-Regular", exact: true });
    assert.deepEqual(custom.resolve("Unknown-Bold"), { fontKey: "Brand-Bold", exact: false });
    assert.deepEqual(custom.resolve("Unknown"), { fontKey: "Brand-Regular", exact: false });

    const pdfme = custom.pdfmeFonts();
    assert.equal(Object.values(pdfme).filter((f) => f.fallback === true).length, 1);
    assert.equal(pdfme["Brand-Regular"].fallback, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
