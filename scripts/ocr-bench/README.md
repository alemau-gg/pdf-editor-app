# OCR quality benchmark

Engine-agnostic benchmark for "scanned PDF in -> searchable PDF out". Compare any OCR implementation against the same
corpus and metrics; `--compare old.json` shows deltas.

## Run
```
npx pnpm@10 bench:ocr -- [--filter <substr>] [--out results.json] [--compare baseline.json]
                         [--engine engines/other.ts | --engine-cmd 'mytool {in} {out} {lang}']
                         [--tessdata <dir>] [--timeout <sec per item>] [--no-shim] [--list] [--holdout]
```
* `--filter` matches id, category or tier (`--filter hard`, `--filter funsd`).
* `--holdout` runs only the independent hold-out set (see below) instead of the default corpus.
* `--tessdata` (or `TESSDATA_PREFIX`) selects language data. Items needing a language the engine lacks are *skipped*
  and listed. The committed baseline was made with `eng deu osd` (Debian) plus tessdata_fast `fra spa ita`.
* Full run ~10-15 min on 4 CPUs. stdout = markdown tables (overall / real-vs-synthetic / tier / tier x real / category /
  per item); `--out` = full JSON (per-item metrics, previews of ref/hyp text, geometry, integrity, timing, RSS).

## Corpus (`corpus/`)
* `synthetic/` + `synthetic.manifest.json` (committed, ~7.1 MB): 46 image-only PDFs produced by `gen_corpus.py`
  (deterministic, seeded). Easy/medium single-factor items (dpi, 7 pt text, skew, in-image rotation, `/Rotate`, fr/es/it,
  mixed digital+scanned) and **hard composites** (several degradations at once: ruled invoices, two-column paper with figure
  and footnote, magazine on patterned/dark backgrounds, 4-column newspaper with bleed-through, perspective-photographed
  receipt/letter, form with stamp, financial table, rotated two-column page, low contrast 8 pt @100 dpi).
  Ground truth = what the generator drew (text + ink boxes mapped through the same geometric transforms).
  **Short-line column family** (category `shortcols`, 15 items): column-major pages (`cols_patents_2col`, `hard_index_3col`, `cols_glossary_2col`, `hard_directory_3col_head`, `cols_refs_hanging_2col`, `cols_codes_2col_grid`) and row-major counter-examples that must keep reading across (numeric/word tables, key-value forms, and tables with blank cells: `table_sparse_remarks`, `table_checklist_marks`, `table_ledger_alt`, `table_trailing_blanks`). Lists whose shorter column sits on the longer one's row grid (`cols_patents_2col`, `cols_glossary_2col`, `hard_directory_3col_head`, `cols_codes_2col_grid`) are indistinguishable from a table with blank cells and are deliberately read across, so they stay at their old score. The older 31 PDFs are byte-identical; `baseline.json` has no entries for the 15 shortcols items (re-recording is optional).
* `real/` + `real.manifest.json` (**not committed**: licences/size; rebuilt by `python3 fetch_real.py [source...]`, which
  `run.ts` calls automatically if the manifest is missing; needs network, pillow, reportlab, pyarrow):
  tesseract test images (Apache-2.0), FUNSD noisy forms (research/non-commercial), Wikisource/Internet-Archive
  public-domain book/encyclopaedia pages (1 and 2 columns), optionally XFUND (de/fr/es/it forms, MIT-style research
  licence) and CORD-v2 receipts (CC-BY-4.0). Source + licence are recorded per item in the manifest.
* `holdout/` + `holdout.manifest.json` (**not committed**; rebuilt by `python3 fetch_real.py --holdout`, which `run.ts --holdout`
  calls if the manifest is missing): 40 real pages kept apart from the default corpus, for checking that tuning on the default
  set generalises. Never tune against them; use them to confirm a change. Disjoint from `real/` by document or page:
  FUNSD testing forms not in `real/` (8), XFUND de/fr/es/it val docs 3 and 12 (8), CORD-v2 test indices 5, 21, 30, 38, 47, 57 (6),
  Wikisource Popular Science Monthly vol. 1 pp. 99, 148 and vol. 30 pp. 70, 105 (4, pages pinned in `fetch_real.py`), and
  a seeded sample of 14 pages from `getomni-ai/ocr-benchmark` (MIT dataset licence; table, receipt, form, business and
  document formats). Omni ground truth is `true_markdown_output` with markdown stripped: approximate, and the provenance of
  the underlying documents is not checked. Tiers: 25 hard, 12 medium, 3 easy.
* Every item has `tier` (easy/medium/hard) and `real` (true/false).

## Reproducing the original-implementation baseline
`engines/original.ts` runs the pre-change `src/ocr.ts` from `main`. The copy is kept in the gitignored `.orig/`:
```
mkdir -p .orig/src && git show main:src/ocr.ts > .orig/src/ocr.ts && ln -s ../../fonts .orig/fonts
npx pnpm@10 bench:ocr -- --holdout --engine engines/original.ts --out baseline.holdout.json
```
`baseline.holdout.json` was made this way (overall CERlen 0.302, bagF1 0.689 over 40 items; see its `meta`).

## Engine contract
Module default export: `(pdf: Uint8Array, ctx: {lang?: string}) => Promise<Uint8Array | {pages:[{words:[{text,x0,y0,x1,y1}]}], text?: string}>`
* returning PDF bytes: text layer is read with poppler (`pdftotext`, `-bbox`); coordinates are the *visible* frame
  after `/Rotate` (the harness reads the output's `/Rotate`, so an engine may fix orientation via it);
* returning JSON: boxes in pt, top-left origin, in the page's *displayed* frame of the input.
* optional `export async function languages(): Promise<string[]>`.
`--engine-cmd` runs a shell command with `{in} {out} {lang}` and accepts either output kind.
Each call runs in a separate `worker.ts` process that only gets a neutral `in.pdf`, the output path and `lang`
(from the item's declared language; null = engine default). Ground truth, manifest and item ids never reach the engine.
`shims/` (tesseract/pdftoppm wrappers) are put on PATH to record peak child RSS; disable with `--no-shim`.

## Metrics
* **CER / CERlen**: Levenshtein over characters of whitespace-normalised text vs. GT; "len"(ient) = NFKC, case-fold,
  unified quotes/dashes. WER on lenient tokens. Aggregates cap per-item values at 1.0 (raw kept in JSON).
* **Text source**: `bbox-geometric` (words from `pdftotext -bbox`, ordered by rows) for `orderMode: geometric` items
  (forms/receipts have no canonical order); plain `pdftotext` otherwise. JSON also has `-layout`, `-raw`, bbox variants.
* **bagF1** (word multiset F1, order-free), **seqF1** (LCS), **orderGap** = bagF1 - seqF1 (reading-order damage).
* **Geometry** (items with word boxes): tokens aligned by Levenshtein, then for matched words: `cover` = fraction of
  the GT ink box covered by the layer box (median), `dy/h` = median |vertical centre offset| / GT box height, plus IoU, dx.
* **Integrity**: page count/size, `/Rotate` change, image count, 36 dpi render difference (page must look unchanged).
* **s/page**, **peak child RSS**. Engine errors count as CER = 1 and are flagged.

## Limits (honest)
* Wikisource GT is the proofread transcript: approximate (running heads, hyphenation, order of columns), no boxes.
  FUNSD/XFUND have no reading order; scored by a row-clustering approximation. Tokens are as annotated.
* Synthetic pages are rendered by us: even composites overstate real-world variety; no handwriting, no CJK/RTL.
* GT boxes are ink boxes; text-layer boxes come from fonts (ascent/descent), so IoU is capped well below 1 - use cover/dy.
  Boxes of skewed/perspective words are axis-aligned envelopes, hence fatter.
* Rotated stamp words have no GT box. Small corpus (~45 pages): per-category numbers are noisy; deltas < ~0.01 CER are noise.
* Timing is machine-dependent. Tesseract data version affects results (Debian eng data is dated 2019).
* The hold-out set is small (40 pages, 3 easy). Its Omni ground truth is approximate. Its Wikisource pages were chosen by a
  search that was time-limited, then pinned; an Encyclopaedia Britannica search found no usable page and is absent.

## Changelog
* **Synthetic `hard_financial_table` fixed.** It was illegible at 110 dpi: `op_faint(.6, 3)` used MaxFilter, which eroded
  the strokes, and the numeric columns overlapped the rules. Now `op_faint(.8, 0)`, a column layout without overlaps, and header
  rules that no longer cross the "Year ended" caption. Only this item's PDF and manifest entry changed. Its baseline entry was
  re-measured with the original implementation: CERlen 0.930 -> 0.469, bagF1 0.023 -> 0.813 (the old score measured the
  illegible page, not OCR quality). Overall CERlen 0.2347 -> 0.2274, bagF1 0.7622 -> 0.7748.
* Hold-out set added (`--holdout`, `fetch_real.py --holdout`). The default corpus, its metrics and other items are unchanged.
