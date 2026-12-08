import type { Font, Template } from "@pdfme/common";
import { image, text } from "@pdfme/schemas";
import { Designer } from "@pdfme/ui";
import { canonical, describeAssetChanges } from "./asset-context.ts";
import type { AssetDoc, AssetPage, Block } from "./asset/types.ts";
import { toPngDataUrl } from "./pdf-render.ts";

/** What the editor needs from the page around it (MCP host or standalone). */
export interface AssetEditorHost {
  /** Absolute URL of our server ("" when unknown). */
  serverBase: string;
  /** Short note for the model about what the user did (`ui/update-model-context`). */
  shareChanges(text: string, docId: string): void;
  /** Open a URL the way the surface allows (link click standalone, host otherwise). */
  openUrl(url: string): Promise<boolean>;
}

interface FontInfo {
  key: string;
  url: string;
  fallback: boolean;
}

const SAVE_DELAY_MS = 800;
const RETRY_DELAY_MS = 3000;
const GONE_MESSAGE = "This asset is no longer on the server. Download is unavailable; re-open the asset.";

/** The server's `{ error }` text, or the status text when the body is not JSON (e.g. a proxy's 413 page). */
async function errorText(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    // Not JSON: fall through.
  }
  return response.statusText || `HTTP ${response.status}`;
}
const POLL_MS = 1500;
const HISTORY_LIMIT = 50;
/** Right-hand property panel starts open from this width up; below it the page needs the room. */
const SIDEBAR_MIN_WIDTH = 900;

function rightSidebarWidthFor(width: number): number {
  if (width >= SIDEBAR_MIN_WIDTH) return 360;
  if (width >= 560) return 250;
  return Math.max(196, Math.min(230, Math.round(width * 0.56)));
}
const NEW_TEXT = { fontSize: 11, fontColor: "#000000", lineHeight: 1.2, width: 80, height: 12 };
const NEW_IMAGE_WIDTH_MM = 60;
/** pdfme's wording is about form fields; ours is about blocks of a document. */
const LABELS = {
  fieldsList: "Blocks",
  editField: "Block settings",
  "schemas.text.fontName": "Font",
  "schemas.text.size": "Size (pt)",
  "schemas.text.spacing": "Letter spacing",
};
/** Longest side of an added image after re-encoding; keeps the saved document small. */
const MAX_IMAGE_SIDE = 2400;

/** Loaded once per page: the font files do not change while the widget is open. */
let fontsLoaded: Promise<{ fonts: Font; fallbackKey: string }> | undefined;

function loadFonts(base: string) {
  fontsLoaded ??= (async () => {
    const response = await fetch(`${base}/api/fonts`);
    if (!response.ok) throw new Error(`Fonts failed to load (${response.status})`);
    const { fonts: list } = (await response.json()) as { fonts: FontInfo[] };
    const fonts: Font = {};
    await Promise.all(
      list.map(async (font) => {
        const file = await fetch(new URL(font.url, `${base}/`));
        if (!file.ok) throw new Error(`Font ${font.key} failed to load (${file.status})`);
        fonts[font.key] = { data: new Uint8Array(await file.arrayBuffer()), ...(font.fallback ? { fallback: true } : {}) };
      }),
    );
    const fallbackKey = list.find((font) => font.fallback)?.key ?? list[0]?.key;
    if (!fallbackKey) throw new Error("The server has no fonts");
    fonts[fallbackKey]!.fallback = true;
    return { fonts, fallbackKey };
  })().catch((error) => {
    fontsLoaded = undefined;
    throw error;
  });
  return fontsLoaded;
}

/** pdfme theme tokens from the app's own CSS variables, so the Designer follows light/dark. */
function themeTokens() {
  const css = getComputedStyle(document.documentElement);
  const read = (name: string) => css.getPropertyValue(name).trim();
  return { token: { colorPrimary: read("--accent"), colorBgBase: read("--bg"), colorTextBase: read("--text") } };
}

function imageSize(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error("Could not read the image"));
    img.src = dataUrl;
  });
}

/**
 * Design mode: pdfme's Designer on the blocks of an asset document. The
 * server owns the document (version + blocks); this class keeps the Designer
 * and the server in step in both directions without save loops:
 * - user edits are saved (debounced) with the version they were based on;
 * - newer versions made by the model are polled and pushed into the Designer
 *   in place, so zoom, page and the DOM survive;
 * - a change coming from the server never triggers a save, and a save
 *   response never triggers a reload.
 */
export class AssetEditor {
  private designer: Designer | undefined;
  private docId: string | undefined;
  private version = 0;
  private background = new Uint8Array();
  private fallbackKey = "";
  /** Pages as the designer holds them now. */
  private local: AssetPage[] = [];
  /** Canonical JSON of the pages the server has (what we loaded or last sent). */
  private serverJson = "";
  /** The document as the assistant last left it, for the model-context diff. */
  private baseline: AssetPage[] = [];
  /** Block names the server has, so a rename never touches them. */
  private savedNames = new Set<string>();
  private history: string[] = [];
  private cursor = -1;
  /** True while we push a template into the Designer ourselves (it echoes into onChangeTemplate). */
  private applying = false;
  private timer: number | undefined;
  private poll: number | undefined;
  private queue: Promise<void> = Promise.resolve();
  private checking = false;
  private lastContext = "";
  /**
   * Set when the server refused a save for good (gone, invalid, too large): autosave stops
   * instead of retrying. `json` is the rejected state; a later edit that differs from it is
   * tried again. null means nothing the user does can help (asset gone).
   */
  private blocked: { message: string; json: string | null } | undefined;
  private opening: Promise<void> = Promise.resolve();
  private readonly stage: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly sizeObserver: ResizeObserver;
  private sidebarOpen = false;
  private rightSidebarWidth = 360;
  private lastStageWidth = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly host: AssetEditorHost,
  ) {
    this.stage = this.el("design-stage");
    this.statusEl = this.el("design-status");
    this.el("design-add-text").addEventListener("click", () => this.addText());
    this.el("design-add-image").addEventListener("click", () => this.el<HTMLInputElement>("design-image-file").click());
    this.el<HTMLInputElement>("design-image-file").addEventListener("change", (event) => {
      const input = event.target as HTMLInputElement;
      const file = input.files?.[0];
      input.value = "";
      if (file) void this.addImage(file).catch((error) => this.setStatus(error instanceof Error ? error.message : "Could not add the image"));
    });
    this.el("design-undo").addEventListener("click", () => this.step(-1));
    this.el("design-redo").addEventListener("click", () => this.step(1));
    this.el("design-download").addEventListener("click", () => void this.download());
    // Capture phase on window: pdfme binds its own Ctrl+Z on `document`, and
    // its history knows nothing about the assistant's edits (one undo would
    // throw them away with the user's). Ours covers both.
    window.addEventListener("keydown", (event) => this.onKey(event), true);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void this.checkVersion();
    });
    this.sizeObserver = new ResizeObserver(() => this.syncSidebar());
    this.sizeObserver.observe(this.stage);
    new MutationObserver(() => this.designer?.updateOptions({ theme: themeTokens() })).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  get currentDocId(): string | undefined {
    return this.docId;
  }

  /** Open an asset. The same id again only checks for a newer version. */
  open(docId: string): Promise<void> {
    if (this.docId === docId && this.designer) {
      void this.checkVersion();
      return Promise.resolve();
    }
    const run = this.opening.catch(() => undefined).then(() => this.mount(docId));
    this.opening = run;
    return run;
  }

  /** Leave design mode: save what is pending, stop polling, release the Designer. */
  async close(): Promise<void> {
    await this.opening.catch(() => undefined);
    await this.release();
  }

  private async release() {
    if (!this.designer) return;
    await this.flush().catch(() => undefined);
    this.teardown();
  }

  private teardown() {
    window.clearInterval(this.poll);
    window.clearTimeout(this.timer);
    this.poll = this.timer = undefined;
    this.designer?.destroy();
    this.designer = undefined;
    this.docId = undefined;
  }

  private el<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = this.root.querySelector<T>(`#${id}`);
    if (!node) throw new Error(`Missing #${id}`);
    return node;
  }

  private setStatus(textValue: string) {
    this.statusEl.textContent = textValue;
  }

  private url(path: string): string {
    return `${this.host.serverBase}/api/assets/${encodeURIComponent(this.docId!)}${path}`;
  }

  private async mount(docId: string): Promise<void> {
    await this.release();
    if (!this.host.serverBase) {
      this.setStatus("Cannot reach the editor server");
      return;
    }
    this.setStatus("Loading…");
    this.docId = docId;
    try {
      const [docResponse, backgroundResponse, fonts] = await Promise.all([
        fetch(this.url("")),
        fetch(this.url("/background.pdf")),
        loadFonts(this.host.serverBase),
      ]);
      if (!docResponse.ok) throw new Error(docResponse.status === 404 ? "This asset is no longer on the server" : `Asset failed to load (${docResponse.status})`);
      if (!backgroundResponse.ok) throw new Error(`Background failed to load (${backgroundResponse.status})`);
      const { doc } = (await docResponse.json()) as { doc: AssetDoc };
      this.background = new Uint8Array(await backgroundResponse.arrayBuffer());
      this.fallbackKey = fonts.fallbackKey;
      this.el("design-title").textContent = doc.title;
      this.adopt(doc);
      this.stage.replaceChildren();
      const stageWidth = this.stage.clientWidth;
      this.lastStageWidth = stageWidth;
      this.sidebarOpen = stageWidth >= SIDEBAR_MIN_WIDTH;
      this.rightSidebarWidth = rightSidebarWidthFor(stageWidth);
      this.designer = new Designer({
        domContainer: this.stage,
        template: this.template(doc.pages),
        plugins: { Text: text, Image: image },
        options: {
          font: fonts.fonts,
          lang: "en",
          labels: LABELS,
          theme: themeTokens(),
          sidebarOpen: this.sidebarOpen,
          leftSidebarWidth: 1,
          rightSidebarWidth: this.rightSidebarWidth,
        },
      });
      this.designer.onChangeTemplate((template) => this.onDesignerChange(template));
      this.poll = window.setInterval(() => void this.checkVersion(), POLL_MS);
      this.setStatus("Saved");
    } catch (error) {
      this.docId = undefined;
      this.setStatus(error instanceof Error ? error.message : "Could not open the asset");
      throw error;
    }
  }

  private template(pages: AssetPage[]): Template {
    return { basePdf: this.background, schemas: pages.map((page) => page.blocks) } as Template;
  }

  private pagesOf(template: Template): AssetPage[] {
    // Page sizes come from the background PDF, which the Designer cannot change.
    return this.local.map((page, index) => ({ width: page.width, height: page.height, blocks: (template.schemas[index] ?? []) as Block[] }));
  }

  /** Take a server document as the new truth: version, baseline, history. Does not touch the Designer. */
  private adopt(doc: AssetDoc) {
    this.blocked = undefined;
    this.version = doc.version;
    this.local = doc.pages;
    this.serverJson = canonical(doc.pages);
    this.baseline = structuredClone(doc.pages);
    this.savedNames = namesOf(doc.pages);
    this.lastContext = "";
    this.record();
  }

  /** Push pages into the Designer without it counting as a user edit. */
  private show(pages: AssetPage[]) {
    if (!this.designer) return;
    this.applying = true;
    try {
      this.designer.updateTemplate(this.template(pages), { page: this.designer.getPageCursor() });
    } finally {
      this.applying = false;
    }
  }

  // ---- history (undo / redo) ----

  private record() {
    const json = JSON.stringify(this.local);
    if (this.history[this.cursor] === json) return;
    this.history.length = this.cursor + 1;
    this.history.push(json);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    this.cursor = this.history.length - 1;
    this.syncHistoryButtons();
  }

  private syncHistoryButtons() {
    this.el<HTMLButtonElement>("design-undo").disabled = this.cursor <= 0;
    this.el<HTMLButtonElement>("design-redo").disabled = this.cursor >= this.history.length - 1;
  }

  private step(direction: -1 | 1) {
    const next = this.cursor + direction;
    if (!this.designer || next < 0 || next >= this.history.length) return;
    this.cursor = next;
    this.local = JSON.parse(this.history[next]!) as AssetPage[];
    this.show(this.local);
    this.syncHistoryButtons();
    this.changed();
  }

  private onKey(event: KeyboardEvent) {
    if (!this.designer || this.root.hidden) return;
    const target = event.target as HTMLElement | null;
    if (target?.isContentEditable || target?.matches("input, textarea, select")) return;
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    event.preventDefault();
    event.stopPropagation();
    this.step(key === "y" || event.shiftKey ? 1 : -1);
  }

  // ---- user edits -> server ----

  private onDesignerChange(template: Template) {
    if (this.applying) return;
    // The page count belongs to the background PDF; put it back if the Designer ever changes it.
    if (template.schemas.length !== this.local.length) {
      this.show(this.local);
      return;
    }
    this.local = this.pagesOf(template);
    if (canonical(this.local) === this.serverJson) return;
    this.record();
    this.changed();
  }

  /** Something differs from the server: show it and save after a short pause. */
  private changed(delay = SAVE_DELAY_MS) {
    if (this.blocked) {
      if (this.blocked.json === null || canonical(this.local) === this.blocked.json) {
        this.setStatus(this.blocked.message);
        return;
      }
      this.blocked = undefined;
    }
    if (canonical(this.local) === this.serverJson) {
      this.setStatus("Saved");
      return;
    }
    this.setStatus("Unsaved changes");
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.flush().catch(() => undefined), delay);
  }

  private hasUnsaved(): boolean {
    return this.timer !== undefined || canonical(this.local) !== this.serverJson;
  }

  /** Save now. Saves run one at a time, each from the latest state. */
  private flush(): Promise<void> {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = this.queue.then(() => this.save());
    return this.queue;
  }

  private async save(): Promise<void> {
    if (!this.designer || canonical(this.local) === this.serverJson) return;
    if (this.blocked && (this.blocked.json === null || canonical(this.local) === this.blocked.json)) {
      this.setStatus(this.blocked.message);
      return;
    }
    const localAtSend = canonical(this.local);
    const { pages, renamed } = withUniqueNames(this.local, this.savedNames);
    const sent = canonical(pages);
    this.setStatus("Saving…");
    let response: Response;
    try {
      response = await fetch(this.url(""), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseVersion: this.version, pages }),
      });
    } catch {
      this.setStatus("Not saved · retrying");
      this.changed(RETRY_DELAY_MS);
      return;
    }
    if (response.status === 409) {
      const { doc } = (await response.json()) as { doc: AssetDoc };
      this.take(doc);
      return;
    }
    if (response.status === 404) {
      this.blocked = { message: GONE_MESSAGE, json: null };
      this.setStatus(GONE_MESSAGE);
      return;
    }
    if (response.status === 400 || response.status === 413) {
      const reason = await errorText(response);
      this.blocked = { message: `Could not save: ${reason}`, json: localAtSend };
      this.setStatus(this.blocked.message);
      return;
    }
    if (!response.ok) {
      this.setStatus(`Save failed (${response.status}) · retrying`);
      this.changed(RETRY_DELAY_MS);
      return;
    }
    const { doc } = (await response.json()) as { doc: AssetDoc };
    this.version = doc.version;
    this.serverJson = sent;
    this.savedNames = namesOf(pages);
    // A duplicate was renamed in what we saved; show that, unless the user kept editing meanwhile.
    if (renamed && canonical(this.local) === localAtSend) {
      this.local = pages;
      this.record();
      this.show(pages);
    }
    this.shareChanges();
    if (this.hasUnsaved()) this.changed();
    else this.setStatus("Saved");
  }

  /** The server has a newer version than the one we wrote against: its document wins. */
  private take(doc: AssetDoc) {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.adopt(doc);
    this.show(doc.pages);
    this.setStatus("Updated by the assistant");
  }

  private shareChanges() {
    const text = describeAssetChanges(this.docId!, this.version, this.baseline, this.local);
    if (text === this.lastContext) return;
    this.lastContext = text;
    this.host.shareChanges(text, this.docId!);
  }

  // ---- model edits -> designer ----

  /** True while the user is typing into a block or a property field: do not swap the template under them. */
  private isEditing(): boolean {
    const active = document.activeElement;
    return !!active && this.stage.contains(active) && active.matches("input, textarea, [contenteditable='true'], [contenteditable='']");
  }

  private async checkVersion() {
    if (!this.designer || this.checking || document.hidden || this.isEditing()) return;
    this.checking = true;
    const docId = this.docId;
    try {
      const response = await fetch(this.url("/version"));
      if (response.status === 404) {
        this.blocked = { message: GONE_MESSAGE, json: null };
        this.setStatus(GONE_MESSAGE);
        return;
      }
      if (!response.ok) return;
      const { version } = (await response.json()) as { version: number };
      if (version <= this.version) return;
      // A local change is pending: saving it against the old version ends in a
      // 409, which takes the server document and tells the user.
      if (this.hasUnsaved()) {
        await this.flush();
        return;
      }
      await this.reload(docId!);
    } catch {
      /* offline or restarting: the next tick tries again */
    } finally {
      this.checking = false;
    }
  }

  private async reload(docId: string) {
    const response = await fetch(this.url(""));
    if (!response.ok) return;
    const { doc } = (await response.json()) as { doc: AssetDoc };
    // The user started typing while we fetched: their save will meet the 409 instead.
    if (docId !== this.docId || !this.designer || this.hasUnsaved() || this.isEditing() || doc.version <= this.version) return;
    this.take(doc);
  }

  // ---- adding blocks ----

  private nextName(pageNumber: number): string {
    const taken = namesOf(this.local);
    let n = 1;
    while (taken.has(`p${pageNumber}-u${n}`)) n++;
    return `p${pageNumber}-u${n}`;
  }

  /** Where the next block lands: top-left margin, shifted so stacked additions stay visible. */
  private nextPosition(pageIndex: number): { x: number; y: number } {
    const added = this.local[pageIndex]?.blocks.filter((block) => /-u\d+$/.test(block.name)).length ?? 0;
    return { x: 20 + (added % 6) * 6, y: 20 + (added % 6) * 6 };
  }

  private addBlock(build: (name: string, position: { x: number; y: number }) => Block) {
    if (!this.designer) return;
    const pageIndex = this.designer.getPageCursor();
    const block = build(this.nextName(pageIndex + 1), this.nextPosition(pageIndex));
    const pages = this.pagesOf(this.designer.getTemplate());
    pages[pageIndex] = { ...pages[pageIndex]!, blocks: [...pages[pageIndex]!.blocks, block] };
    this.local = pages;
    this.record();
    this.show(pages);
    this.designer.selectSchemas(block.name, { pageIndex });
    this.changed();
  }

  private addText() {
    this.addBlock(
      (name, position) =>
        ({
          ...structuredClone(text.propPanel.defaultSchema),
          name,
          position,
          width: NEW_TEXT.width,
          height: NEW_TEXT.height,
          content: "Text",
          fontName: this.fallbackKey,
          fontSize: NEW_TEXT.fontSize,
          fontColor: NEW_TEXT.fontColor,
          lineHeight: NEW_TEXT.lineHeight,
          alignment: "left",
          verticalAlignment: "top",
        }) as Block,
    );
  }

  private async addImage(file: File) {
    const content = await toPngDataUrl(file, MAX_IMAGE_SIDE);
    const size = await imageSize(content);
    const width = NEW_IMAGE_WIDTH_MM;
    const height = Math.round((width * size.height) / Math.max(1, size.width) * 10) / 10;
    this.addBlock((name, position) => ({ ...structuredClone(image.propPanel.defaultSchema), name, position, width, height, content }) as Block);
  }

  // ---- download ----

  private async download() {
    if (!this.designer) return;
    if (this.blocked) {
      this.setStatus(this.blocked.message);
      return;
    }
    this.setStatus("Preparing PDF…");
    // The export is built from the server's copy, so it has to have our edits.
    await this.flush();
    if (this.hasUnsaved()) {
      this.setStatus("Not saved yet · try again in a moment");
      return;
    }
    const opened = await this.host.openUrl(this.url("/export.pdf"));
    this.setStatus(opened ? "Saved" : "Host blocked the download link · ask the chat for the file");
  }

  // ---- layout ----

  /** Open the property panel when there is room for it (the user can still toggle it) and size it to the viewport. */
  private syncSidebar() {
    if (!this.designer) return;
    const width = this.stage.clientWidth;
    if (width <= 0) return;
    const crossed = (this.lastStageWidth >= SIDEBAR_MIN_WIDTH) !== (width >= SIDEBAR_MIN_WIDTH);
    this.lastStageWidth = width;
    const nextRightWidth = rightSidebarWidthFor(width);
    const updates: { sidebarOpen?: boolean; rightSidebarWidth?: number } = {};
    if (crossed) {
      this.sidebarOpen = width >= SIDEBAR_MIN_WIDTH;
      updates.sidebarOpen = this.sidebarOpen;
    }
    if (nextRightWidth !== this.rightSidebarWidth) {
      this.rightSidebarWidth = nextRightWidth;
      updates.rightSidebarWidth = nextRightWidth;
    }
    if (updates.sidebarOpen !== undefined || updates.rightSidebarWidth !== undefined) {
      this.designer.updateOptions(updates);
    }
  }
}

function namesOf(pages: AssetPage[]): Set<string> {
  return new Set(pages.flatMap((page) => page.blocks.map((block) => block.name)));
}

/**
 * Block names must be unique in the whole document. Names the server already
 * has are never touched; a later block that reuses a name (a copy the user
 * made) becomes `p{page}-u{n}`.
 */
export function withUniqueNames(pages: AssetPage[], known: Set<string>): { pages: AssetPage[]; renamed: boolean } {
  const used = new Set<string>();
  // Existing blocks keep their names first, wherever they sit in the list.
  for (const page of pages) {
    for (const block of page.blocks) if (known.has(block.name)) used.add(block.name);
  }
  const claimed = new Set<string>();
  let renamed = false;
  const out = pages.map((page, pageIndex) => ({
    ...page,
    blocks: page.blocks.map((block) => {
      const owner = known.has(block.name) ? !claimed.has(block.name) : !!block.name && !used.has(block.name);
      if (owner) {
        claimed.add(block.name);
        used.add(block.name);
        return block;
      }
      let n = 1;
      while (used.has(`p${pageIndex + 1}-u${n}`)) n++;
      const name = `p${pageIndex + 1}-u${n}`;
      used.add(name);
      renamed = true;
      return { ...block, name };
    }),
  }));
  return { pages: renamed ? out : pages, renamed };
}
