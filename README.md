# Langdock PDF editor (MCP App)

Sister app of the slide canvas: same chrome, same behaviour, for PDFs. The
user attaches a PDF in chat, the agent opens it, and the file shows as an
editable document inside the conversation.

## Two modes

- **Design mode** (`open_asset_editor`): the PDF is imported on the server
  into editable text and image blocks over a background PDF. The blocks open
  in a pdfme Designer. The model and the user edit the same document.
- **Touch-up mode** (`open_pdf_editor`): the overlay editor described below
  (annotate, sign, page operations). It is also the automatic fallback when
  `open_asset_editor` gets a PDF the importer cannot handle (result has
  `mode: "touchup"` and the reason).


## Touch-up mode: what you can do

- **Edit text** (E): click a line of the original and rewrite it. The line is
  covered with a page-coloured rectangle and an editable text layer with the
  same words, size and weight sits on top.
- Add **text**, **images**, **rectangles**, **highlights** (multiply blend),
  **whiteouts**
- **Sign** (S): draw a signature or type your name in a cursive face (Dancing
  Script, Caveat, Great Vibes), black or blue ink. Placed as a transparent
  image layer; the last signature is remembered for one-click reuse.
- Move, resize, nudge, duplicate, reorder layers; undo/redo
- Pages: reorder, rotate, duplicate, delete, add blank
- Document (properties panel with no layer selected):
  **Split after this page** (two downloads, edits kept in each part),
  **Merge PDF…** (append another PDF's pages to this document),
  **Compress** (light / medium / strong; opens the smaller copy)
- Download: the original pages are copied as-is (vectors, fonts, links stay
  intact) and the edits are drawn on top with pdf-lib

## Stack

- `pdfjs-dist` renders pages and reads text positions in the browser
  (main-thread worker, because the app runs inside the host's sandboxed iframe)
- `pdf-lib` writes the result, in the browser-independent `src/pdf-export.ts`
  that the MCP tool and the Download button share; `src/pdf-pages.ts` does
  the page copying for merge and split
- `sharp` (server only, `src/pdf-compress.ts`) downsamples and re-encodes
  the images inside a PDF for compression; the pages are then copied into a
  fresh document so unreferenced objects fall away
- Design mode: `pdfjs-dist` (Node, legacy build) for the importer,
  `@pdfme/ui` for the Designer, `@pdfme/generator` and `@pdfme/schemas` for
  export, `fontkit` for font metrics. `@pdfme/converter` is replaced by a
  small shim (`src/pdfme-converter-shim.ts`) that renders the background
  with pdf.js
- Express + `@modelcontextprotocol/sdk` + `ext-apps`, Vite single-file build

## Tools

| Tool | UI tool | For |
| --- | --- | --- |
| `open_asset_editor` | yes | Design mode. `file` or `docId` (asset or overlay doc id), optional `title`. Falls back to touch-up mode if the import is not possible |
| `open_pdf_editor` | yes | Touch-up mode. `file`, `docId` to reopen, or nothing for a blank A4 |
| `merge_pdfs` | yes | `files` (attached PDFs) and/or `docIds`, in order. Opens the merged doc in the touch-up editor; edits of merged docs are kept |
| `save_doc` | yes (app only) | Internal, called by the touch-up UI. The model must not call it |
| `get_asset` | no | Read a design-mode asset: version, and per page every block with geometry in mm, font, size, colour, alignment and full text. Images: type and size only |
| `apply_asset_edits` | no | Change an asset with an `ops` list and `baseVersion`; optional `images` for image ops |
| `export_asset` | no | Resource link to the exported PDF (`file:///asset/{docId}.pdf`) |
| `export_pdf` | no | Resource link to the edited PDF (`file:///pdf/{docId}.pdf`). Also takes an asset `docId` |
| `split_pdf` | no | `file` or `docId`, plus `afterPage` (two parts) or `ranges` like `["1-3", "4-"]`. One resource link per part; each part is also a doc |
| `compress_pdf` | no | `file` or `docId`, `level` light / medium / strong. Returns the smaller file as a new doc with a resource link |

`export_pdf`, `split_pdf`, `compress_pdf` and `merge_pdfs` also accept an
asset `docId`: the asset is exported to PDF first, then handled as a file.

Everything is scoped by `docId`; there is no server-wide current document.
Docs and assets expire after 7 days (in memory).

Compression re-encodes 8-bit RGB / gray images (Flate or JPEG) to JPEG at a
pixel cap: light 2400 px / q85, medium 1600 px / q72, strong 1000 px / q55.
Stencil masks, indexed / CMYK images, and images with a `Decode` array are
left alone; images with a soft mask are re-encoded but not resized. Text and
vectors are never touched. Form fields and outlines do not survive the page
copy (same as every export from this editor).

## Design mode

1. **Open.** `open_asset_editor` first looks for an embedded source in the
   PDF (`maverik-editor-source.json`, written by our own export). If found,
   the exact blocks and background are restored.
2. **Import.** Otherwise the pdf.js importer runs on the server. It reads text
   and image positions, builds one pdfme block per text line group and per
   image, and writes a background PDF: the original with that text and those
   images removed. Vector shapes, rules and colour bars stay in the
   background. Block names are `p{page}-t{n}` and `p{page}-img{n}`, 1-based,
   in reading order. Units are mm. Text blocks are widened into the free space
   on their right when that does not change the original line breaks.
3. **Fallback.** If the PDF is encrypted, has no text or image to import, has
   rotated pages, or text and operators cannot be aligned, the import reports
   `designMode: false` with a reason and the touch-up editor opens instead.
4. **Edit (model).** `get_asset` returns the blocks and the current `version`.
   `apply_asset_edits` takes that version as `baseVersion` and a list of ops:
   `set_text`, `set_image`, `set_style`, `move`, `resize`, `add_block`,
   `delete_block`. An op that fails is skipped and reported; the others
   apply. If `baseVersion` is not current, the call fails with "document
   changed (now version N)"; call `get_asset` and retry. Always read before
   writing.
5. **Edit (user).** The Designer autosaves 800 ms after the last change with
   `PUT /api/assets/:id` and its `baseVersion`. It polls
   `GET /api/assets/:id/version` every 1.5 s and loads the new document when
   the model changed it. On a conflict the server version wins and the
   pending local edit is dropped. After a save the model gets a short diff as
   model context (text up to 200 characters; never image data).
6. **Export.** `export_asset` and the Download button render the blocks over
   the background with `@pdfme/generator`. The fonts are embedded as subsets
   and `maverik-editor-source.json` is attached. Opening that PDF again
   restores the same blocks and background.

Every accepted change raises `version` by 1. A change with no effective
difference does not.

## Fonts

Fonts live in `fonts/`. `fonts/fonts.json` lists the static `.ttf` font files
(one is the fallback) and the rules that map font names found in a PDF to a
registry key.

Shipped out of the box (47 faces across 19 families, all SIL OFL 1.1 in
`fonts/OFL.txt`):

- **Sans-serif:** `NotoSans` (`NotoSans-Regular` fallback, Bold, Italic,
  BoldItalic), `Inter`, `Roboto`, `OpenSans`, `Lato`, `Montserrat`, `Poppins`,
  `SourceSans3`, `IBMPlexSans`, `DMSans`, `FiraSans`, `WorkSans`, and `Carlito`
  (metric-compatible with Calibri)
- **Serif:** `NotoSerif`, `LiberationSerif` (metric-compatible with Times New
  Roman), `Merriweather`, `PlayfairDisplay`
- **Monospace:** `LiberationMono` (metric-compatible with Courier),
  `JetBrainsMono`

Standard PDF/Office names (`Helvetica`, `Arial`, `Calibri`, `Times-Roman`,
`TimesNewRoman`, `Courier`) and family weight/style variants resolve to the
closest shipped face; unmapped names fall back to `NotoSans-Regular` (or
`NotoSans-Bold` / `NotoSans-Italic` / `NotoSans-BoldItalic`). Mappings that are
not exact are listed as warnings in the import report. An unknown `fontName`
in a block is exported with the fallback.

**Customer custom/brand fonts:** Customers are expected to upload/bundle their
own custom or corporate brand `.ttf` fonts into `fonts/` and register them in
`fonts/fonts.json` in their own deployment wherever needed (proprietary or
licensed fonts are not redistributed in this repository). Keep exactly one
`"fallback": true` and restart the server — no code change is required. Steps
and a commented example: [fonts/README.md](fonts/README.md). Only registry
fonts can be chosen in the Designer.

## HTTP routes

Design mode (no auth, like `/api/docs`):

| Route | Returns |
| --- | --- |
| `POST /api/assets` | Body `{ fileName, base64, title? }`. Standalone import: `{ mode: "design", doc }` or `{ mode: "touchup", report }` |
| `GET /api/assets/:id` | `{ doc }` or 404 |
| `GET /api/assets/:id/version` | `{ version, lastEditedBy }` or 404 |
| `GET /api/assets/:id/background.pdf` | Background PDF bytes |
| `PUT /api/assets/:id` | Body `{ baseVersion, pages }`. 200 `{ doc }`; 400 `{ error }` if the pages fail validation (page count and size, unique block names, finite geometry, registry font, PNG/JPEG data URL); 409 `{ error: "conflict", doc }` with the server document; 404 |
| `GET /api/assets/:id/export.pdf` | Exported PDF as attachment |
| `GET /api/fonts` | `{ fonts: [{ key, url, fallback }] }` |
| `GET /fonts/:file` | TTF bytes, only for files in the registry; `max-age=3600` |

`/editor?asset=<id>` opens design mode for that asset in the standalone page.

## OCR

`ocr_pdf` (and `POST /api/docs/:id/ocr`) makes scanned pages searchable by
adding an invisible text layer. Result fields include `engine` (`ppocr` or
`tesseract`) and `pagesNotProcessed`.

Pipeline, per page:

1. Raster with `pdftoppm -cropbox`. DPI is the given `dpi`, else the page's
   native image resolution clamped to 150-300, else 200. Raster cap 36 MP.
2. Auto-levels for faint pages (ink quantile 0.02%, smaller than a short
   word's ink share, so sparse pages are not mistaken for blank).
3. DB text detector (long side up to 1536; re-run enlarged when the median
   box is under 22 px high).
4. Orientation from box geometry plus a textline classifier vote; single
   lines are flipped 180 degrees when the classifier is over 90% sure.
5. Recogniser (height 48, batch 6), greedy CTC restricted to characters the
   embedded NotoSans can draw. Lines with mean character probability under
   0.5 are dropped.
6. XY-cut reading order. A column split needs at least 3 lines with a median
   of at least 3 words on both sides. Short-line lists (indexes, reference
   lists) are also split when both sides hold the same kind of entry and the
   shorter side has rows lying between the other side's rows; if the rows
   share one grid the page is read across, as tables, forms and receipts
   must be. A lone heading or footer line is cut off before any column split.
7. Invisible text. A line is cut into runs at gaps wider than 1.5 line
   heights and wherever the words' baselines spread by more than 0.25 of the
   font size, so a run sits on its own words' baseline: a search highlight
   lands on its word however skewed the scan is, and straight text stays one
   run per segment. Runs are axis-aligned (direction snapped to the page
   axis), with a horizontal scale fit only, font size 0.8 x box height and
   baseline at 0.79 (measured on the benchmark's non-holdout synthetic items).
   `/Rotate` becomes the existing value plus the detected one.

Tesseract is the fallback when the models or the ONNX runtime are missing, or
the primary engine fails on a page; warnings name the engine. `lang` applies
to Tesseract only.

Models (Apache-2.0, RapidOCR ONNX conversions, sources and sha256 in
`src/ocr/models.manifest.json`): PP-OCRv6 det small, PP-OCRv6 rec small,
PP-LCNet x0.25 textline orientation. 32 MB total. They are gitignored under
`models/ocr/`; `pnpm ocr:models [--check]` fetches or verifies them, and the
Dockerfile runs it at build time.

| Env | Default | Meaning |
| --- | --- | --- |
| `OCR_WORKERS` | min(2, cpus), max 8 | Worker processes |
| `OCR_THREADS` | floor(cpus / workers) | ONNX threads per worker |
| `OCR_DEADLINE_SEC` | 150 | Time budget per call; unfinished pages go to `pagesNotProcessed` with a warning to re-run with `pages` |
| `OCR_PAGE_TIMEOUT_SEC` | 60 | Per-page timeout |
| `OCR_WORKER_IDLE_SEC` | 10 | Idle workers exit |
| `OCR_WORKER_MAX_RSS_MB` | 1200 | Worker is recycled above this |
| `OCR_MODELS_DIR` | `models/ocr` | Model directory |
| `OCR_MODELS_MIRROR` | | Alternative download base for `pnpm ocr:models` |
| `OCR_TEXT_PLACEMENT` | `stair` | `stair`: runs follow the ink's baseline (see below); `flat`: one run per line on its mean baseline |

Skewed scans: `stair` keeps highlights on the text, and pdf.js and
`pdftotext -raw` read it correctly (they follow the content stream; other
content-stream extractors are expected to, but were not measured). Extractors
that rebuild lines from page geometry (`pdftotext` default and `-layout`,
pdfminer) see lines as skewed as the scan and, from about 2 degrees on A4
(more than one line of drift across the width), interleave neighbouring lines.
`flat` reverses the trade: `pdftotext` reads skewed scans cleanly, but
highlights miss by half the line's drift at its ends (a whole line height at
2 degrees). Pick `flat` only if skewed scans are consumed by such extractors.
Measured on a skew sweep (text page, 200 dpi):

| Skew | `pdftotext` CER stair / flat | pdf.js CER, both | Highlights off their line, stair / flat |
| --- | --- | --- | --- |
| 1 deg | 0.00 / 0.00 | 0.00 | 0% / 1% |
| 2 deg | 0.41 / 0.00 | 0.00 | 1% / 23% |
| 3 deg | 0.52 / 0.00 | 0.00 | 0% / 42% |
| 7 deg | 0.67 / 0.00 | 0.00 | 0% / 69% |

`averageConfidence` is the recogniser's own character probability, averaged
over the recognised lines. It is not calibrated as an accuracy estimate: it is
close to 100 on almost every page, including pages with visible errors such as
merged words. Do not use it to decide whether a page needs review.

Measured on 4 CPUs, Node 24: about 60 pages/min with 2 workers (45 with one),
roughly 3.4 CPU-seconds per page. Peak process-tree RSS is about 1.6 GB for 2
workers (parent about 0.5 GB, each worker 0.3-0.6 GB). Models are about 54 MB
per worker session.

Limits: at most 25 pages per call (`MAX_OCR_PAGES`) and the time budget above;
no handwriting; non-Latin scripts are not output; faint tiny print is
unreliable; complex multi-column newspaper order, and skewed pages read by
geometry-based extractors (see `OCR_TEXT_PLACEMENT`), are weaker. `pdftotext -raw` can drop the space between two runs of one line.

## Run

```sh
pnpm install
pnpm build
pnpm start          # http://localhost:8789/editor, MCP at /mcp
pnpm dev            # watch build + server
pnpm test           # unit and MCP tests, no server needed
```

Scripts:

| Script | Needs | What it does |
| --- | --- | --- |
| `pnpm build` | | Vite single-file build into `dist/mcp-app.html` |
| `pnpm test` | | `tsx --test` over `src/*.test.ts`, `src/asset/*.test.ts`, `src/ocr/*.test.ts` and `src/ocr/ppocr/*.test.ts` |
| `pnpm ocr:models [--check]` | network | Fetches or verifies the OCR models |
| `pnpm smoke:mcp [baseUrl]` | running server (default `http://localhost:8789`) | Calls the tools over `/mcp` end to end |
| `pnpm smoke:ui [baseUrl]` | running server (default `http://127.0.0.1:8789`), Chrome (`CHROME` env, default `/opt/langdock-browser/chrome-linux64/chrome`), `pdftotext` | Drives the design UI in headless Chrome: open, edit, drag, style, add text, model edit sync, conflict, download, sandboxed iframe, touch-up |
| `pnpm fidelity <in.pdf> [outDir]` | poppler tools (`pdftoppm`, `pdffonts`) | Imports and exports a PDF, rasterises both at 100 dpi, reports differing pixels, block counts and fonts |

Standalone: drop a PDF onto the page to open it.

Env: `PORT`, `ASSET_STORE_MAX_BYTES`, `MCP_AUTH_TOKEN` (optional bearer for `/mcp`), `PUBLIC_URL` (also `RAILWAY_PUBLIC_DOMAIN`).

## Limits

Design mode:

- One font, size and colour per block. Mixed styles inside a paragraph are
  normalised to the dominant font, with a warning
- No reflow: longer text does not push blocks below it
- Rotated pages are not imported (touch-up mode opens instead). Rotated or
  skewed text, text inside form XObjects and inline images stay in the
  background
- Images are PNG or JPEG. Other encodings (for example CMYK, JBIG2, JPX) stay
  in the background with a warning
- Page count is fixed by the background PDF
- Fonts: registry fonts only. A PDF font that is not in the registry is
  replaced by the fallback, so the typeface differs from the original
- Assets are kept in memory with a 7-day expiry, a 40 MB cap per PDF and a
  total cap of 512 MB (`ASSET_STORE_MAX_BYTES`, oldest asset evicted first);
  a restart clears them
- `apply_asset_edits` images: 10 MB each, 20 per call, 40 MB per call
- Designer overflow display can differ from the exported PDF; the export is
  the result
- The bundle grows: `dist/mcp-app.html` is about 8.7 MB (2.9 MB gzip),
  up from about 2.0 MB (0.6 MB gzip), because pdfme UI is inlined in the
  single file
- Tested with the standalone page, the smoke scripts and a sandboxed iframe
  harness. Not tested in a real MCP host

Touch-up mode:

- Edited text is exported in Helvetica (regular/bold); non-Latin characters
  the standard font cannot encode become `?`
- No reflow of the original text: an "edit" is cover + new text
- Rounded corners on rectangles are editor-only
