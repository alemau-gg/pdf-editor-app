# Langdock PDF editor (MCP App)

Sister app of the slide canvas: same chrome, same behaviour, for PDFs. The
user attaches a PDF in chat, the agent calls `open_pdf_editor`, and the file
opens as an editable document inside the conversation.

## What you can do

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
- Express + `@modelcontextprotocol/sdk` + `ext-apps`, Vite single-file build

## Tools

| Tool | For |
| --- | --- |
| `open_pdf_editor` | `file` (Langdock file input), `docId` to reopen, or nothing for a blank A4 |
| `export_pdf` | Resource link to the edited PDF (`file:///pdf/{docId}.pdf`) |
| `split_pdf` | `file` or `docId`, plus `afterPage` (two parts) or `ranges` like `["1-3", "4-"]`. One resource link per part; each part is also a doc |
| `merge_pdfs` | `files` (attached PDFs) and/or `docIds`, in order. Opens the merged doc in the editor; edits of merged docs are kept |
| `compress_pdf` | `file` or `docId`, `level` light / medium / strong. Returns the smaller file as a new doc with a resource link |
| `save_doc` | Internal, called by the UI |

Everything is scoped by `docId`; there is no server-wide current document.
Docs expire after 7 days (in memory).

Compression re-encodes 8-bit RGB / gray images (Flate or JPEG) to JPEG at a
pixel cap: light 2400 px / q85, medium 1600 px / q72, strong 1000 px / q55.
Stencil masks, indexed / CMYK images, and images with a `Decode` array are
left alone; images with a soft mask are re-encoded but not resized. Text and
vectors are never touched. Form fields and outlines do not survive the page
copy (same as every export from this editor).

## Run

```sh
pnpm install
pnpm build
pnpm start          # http://localhost:8789/editor, MCP at /mcp
pnpm dev            # watch build + server
```

Standalone: drop a PDF onto the page to open it.

Env: `PORT`, `MCP_AUTH_TOKEN` (optional bearer for `/mcp`), `PUBLIC_URL`.

## Deploy (Azure dev)

Container app `mcp-pdf-editor` in `rg-se-mcp-hosting` (Langdock Dev), deployed
with `infra/deploy-app.sh` from
[se-integrations-toolkit](https://github.com/Langdock/se-integrations-toolkit).
Docs live in memory, so keep it at exactly one replica: always pass
`--max-replicas 1`, and keep it warm with `--min-replicas 1` plus an
`--always-on-until` date (30 days max). Scaling out or to zero loses open
documents. CPU and memory (1 vCPU, 2 GiB, for compression) were set at create
time; the script leaves them alone on update.

```sh
MCP_AUTH_TOKEN="$(security find-generic-password -a "$USER" -s mcp-pdf-editor-MCP_AUTH_TOKEN -w)" \
  ~/Projects/se-integrations-toolkit/infra/deploy-app.sh \
  --name mcp-pdf-editor --source . --port 8080 \
  --owner niklas.meixner@langdock.com --purpose demo --expires 2027-01-31 \
  --secret MCP_AUTH_TOKEN \
  --env PUBLIC_URL=https://mcp-pdf-editor.politecliff-3db30282.westeurope.azurecontainerapps.io \
  --min-replicas 1 --max-replicas 1 --always-on-until YYYY-MM-DD
```

The bearer token lives in the macOS Keychain (`mcp-pdf-editor-MCP_AUTH_TOKEN`)
until it moves to Doppler; swap the first line for `doppler run -p … -c … --`
then.

## Limits

- Edited text is exported in Helvetica (regular/bold); non-Latin characters
  the standard font cannot encode become `?`
- No reflow of the original text: an "edit" is cover + new text
- Rounded corners on rectangles are editor-only
