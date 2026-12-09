import assert from "node:assert/strict";
import test from "node:test";
import { estimateSkew, orderLines } from "./reading-order.ts";
import type { OcrLine, Quad } from "./types.ts";

function line(text: string, x: number, y: number, w: number, h = 20, angle = 0): OcrLine {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const p = (dx: number, dy: number): [number, number] => [x + dx * c - dy * s, y + dx * s + dy * c];
  const quad: Quad = [p(0, 0), p(w, 0), p(w, h), p(0, h)];
  const words = text.split(" ").map((t) => ({ text: t, conf: 0.9, quad }));
  return { text, conf: 0.9, quad, words };
}

const texts = (lines: OcrLine[]) => lines.map((l) => l.text);

test("two text columns are read one after the other, below a full-width header", () => {
  const lines: OcrLine[] = [line("Title of the whole page header", 50, 20, 500)];
  for (let i = 0; i < 4; i++) {
    lines.push(line(`left ${i} aa bb cc`, 50, 100 + i * 30, 220));
    lines.push(line(`right ${i} aa bb cc`, 330, 100 + i * 30, 220));
  }
  const out = texts(orderLines(lines));
  assert.equal(out[0], "Title of the whole page header");
  assert.deepEqual(out.slice(1, 5), ["left 0 aa bb cc", "left 1 aa bb cc", "left 2 aa bb cc", "left 3 aa bb cc"]);
  assert.deepEqual(out.slice(5), ["right 0 aa bb cc", "right 1 aa bb cc", "right 2 aa bb cc", "right 3 aa bb cc"]);
});

test("table-like cells (short, few words) are read across, row by row", () => {
  const lines: OcrLine[] = [];
  for (let r = 0; r < 4; r++) {
    lines.push(line(`item${r}`, 50, 100 + r * 30, 80));
    lines.push(line(`${r}.00`, 400, 100 + r * 30, 60));
  }
  const out = texts(orderLines(lines));
  assert.deepEqual(out, ["item0", "0.00", "item1", "1.00", "item2", "2.00", "item3", "3.00"]);
});

test("label/value pairs stay together even when the value column is long text", () => {
  const lines = [
    line("Name", 50, 100, 60),
    line("John Smith lives here", 300, 100, 200),
    line("Address", 50, 130, 80),
    line("Main Street 12 Springfield", 300, 130, 200),
  ];
  assert.deepEqual(texts(orderLines(lines)), ["Name", "John Smith lives here", "Address", "Main Street 12 Springfield"]);
});

test("a skewed page is ordered in its deskewed frame", () => {
  const a = (5 * Math.PI) / 180;
  const lines: OcrLine[] = [];
  for (let i = 0; i < 5; i++) {
    // lines stacked perpendicular to the baseline direction
    lines.push(line(`row ${i} one two three`, 50 - Math.sin(a) * i * 40, 80 + Math.cos(a) * i * 40, 400, 20, a));
  }
  const shuffled = [lines[3]!, lines[0]!, lines[4]!, lines[2]!, lines[1]!];
  assert.deepEqual(
    texts(orderLines(shuffled)),
    [0, 1, 2, 3, 4].map((i) => `row ${i} one two three`),
  );
  assert.ok(Math.abs(estimateSkew(lines) - a) < 1e-6);
});

test("zero and one line are returned unchanged", () => {
  assert.deepEqual(orderLines([]), []);
  const one = line("only", 0, 0, 40);
  assert.deepEqual(texts(orderLines([one])), ["only"]);
});
