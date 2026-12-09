// Engine sandbox: runs ONE engine call in its own process. Sees only: engine spec, input pdf path, output path, lang.
// It never loads the manifest and never sees the original item id/file name (input is copied to a neutral name).
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const a = process.argv.slice(2);
const opt = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const done = (o: object) => { process.stdout.write("\n@@RESULT@@" + JSON.stringify(o) + "\n"); process.exit(0); };

async function main() {
  const engine = opt("--engine"), cmd = opt("--engine-cmd");
  if (a.includes("--langs")) {
    if (engine) { const m = await import(pathToFileURL(resolve(engine)).href); if (m.languages) return done({ langs: await m.languages() }); }
    try { const out = execFileSync("tesseract", ["--list-langs"], { encoding: "utf8" }); return done({ langs: out.split("\n").slice(1).map((s) => s.trim()).filter(Boolean) }); } catch { return done({ langs: null }); }
  }
  const inp = opt("--in")!, out = opt("--out")!, lang = opt("--lang") || undefined;
  const t0 = performance.now();
  try {
    if (cmd) {
      execFileSync("sh", ["-c", cmd.replaceAll("{in}", inp).replaceAll("{out}", out).replaceAll("{lang}", lang ?? "")], { stdio: ["ignore", "ignore", "inherit"], timeout: 900_000 });
      const raw = readFileSync(out); const isPdf = raw.subarray(0, 5).toString() === "%PDF-";
      return done({ ms: performance.now() - t0, kind: isPdf ? "pdf" : "json", rss: process.resourceUsage().maxRSS });
    }
    const m = await import(pathToFileURL(resolve(engine!)).href);
    const res = await m.default(new Uint8Array(readFileSync(inp)), { lang });
    const ms = performance.now() - t0;
    if (res instanceof Uint8Array) { writeFileSync(out, res); return done({ ms, kind: "pdf", rss: process.resourceUsage().maxRSS }); }
    writeFileSync(out, JSON.stringify(res)); return done({ ms, kind: "json", rss: process.resourceUsage().maxRSS });
  } catch (e) { return done({ error: String((e as Error)?.stack ?? e).slice(0, 800), ms: performance.now() - t0 }); }
}
main();
