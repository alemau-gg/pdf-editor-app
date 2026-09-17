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
- Move, resize, nudge, duplicate, reorder layers; undo/redo
- Pages: reorder, rotate, duplicate, delete, add blank
- Download: the original pages are copied as-is (vectors, fonts, links stay
  intact) and the edits are drawn on top with pdf-lib

## Stack

- `pdfjs-dist` renders pages and reads text positions in the browser
  (main-thread worker, because the app runs inside the host's sandboxed iframe)
- `pdf-lib` writes the result, in the browser-independent `src/pdf-export.ts`
  that the MCP tool and the Download button share
- Express + `@modelcontextprotocol/sdk` + `ext-apps`, Vite single-file build

## Tools

| Tool | For |
| --- | --- |
| `open_pdf_editor` | `file` (Langdock file input), `docId` to reopen, or nothing for a blank A4 |
| `export_pdf` | Resource link to the edited PDF (`file:///pdf/{docId}.pdf`) |
| `save_doc` | Internal, called by the UI |

Everything is scoped by `docId`; there is no server-wide current document.
Docs expire after 7 days (in memory).

## Run

```sh
pnpm install
pnpm build
pnpm start          # http://localhost:8789/editor, MCP at /mcp
pnpm dev            # watch build + server
```

Standalone: drop a PDF onto the page to open it.

Env: `PORT`, `MCP_AUTH_TOKEN` (optional bearer for `/mcp`), `PUBLIC_URL`.

## Limits

- Edited text is exported in Helvetica (regular/bold); non-Latin characters
  the standard font cannot encode become `?`
- No reflow of the original text: an "edit" is cover + new text
- Rounded corners on rectangles are editor-only
