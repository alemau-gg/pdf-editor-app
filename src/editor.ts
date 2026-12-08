import { cssColorToHex } from "./color.ts";
import { closeContextMenu, isTextInputTarget, modKeyLabel, showContextMenu, type ContextMenuItem } from "./context-menu.ts";
import { bitmapScaleFor, PdfSource, toPngDataUrl } from "./pdf-render.ts";
import type { PageBitmap, TextItem } from "./pdf-render.ts";
import { requestSignature } from "./signature.ts";
import type { Component, Page, PdfDoc, WatermarkConfig } from "./types.ts";
import { blankPage, clampComponent, defaultComponent, rotatedSize, uid } from "./types.ts";
import "./editor.css";

export type Tool = "select" | "text" | "image" | "rect" | "highlight" | "whiteout" | "edittext" | "sign";
type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/** Document-level actions the editor delegates to whoever owns the server connection. */
export type DocAction =
  | { kind: "split"; afterPage: number }
  | { kind: "merge" }
  | { kind: "compress"; level: "light" | "medium" | "strong" };

const HANDLES: Handle[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
const GRID = 4;
const DRAG_THRESHOLD = 4;
const SIGNATURE_WIDTH = 180;
/** Gap between pages in stage (unscaled) units — matches `#pages` CSS gap. */
const PAGE_GAP = 24;
const TOOL_KEYS: Record<string, Tool> = { v: "select", t: "text", i: "image", r: "rect", h: "highlight", w: "whiteout", e: "edittext", s: "sign" };
const DEFAULT_WATERMARK = {
  opacity: 0.18,
  fontSize: 48,
  color: "#64748b",
  angle: -35,
} as const;

type FindMatch = {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

function snap(value: number, enabled: boolean): number {
  return enabled ? Math.round(value / GRID) * GRID : value;
}

export class PdfEditor {
  doc: PdfDoc;
  pageIndex = 0;
  selectedId: string | null = null;
  tool: Tool = "select";
  zoom = 1;
  panX = 48;
  panY = 36;
  status = "Ready";
  onChange: ((doc: PdfDoc) => void) | null = null;
  /** Split / merge / compress need the server; the host page handles them. */
  onAction: ((action: DocAction) => void) | null = null;
  /** Fires whenever the properties panel updates for the active selection/page. */
  onSelectionChange: ((selected: Component | undefined, pageIndex: number) => void) | null = null;
  /** Opens the properties panel/drawer when requested from a context menu. */
  onOpenProps: (() => void) | null = null;
  /** Whether plain wheel/trackpad scroll pans the canvas (off for inline cards). */
  wheelPans = true;

  private source: PdfSource | null = null;
  private clipboard: Component | null = null;
  private textItems = new Map<string, TextItem[]>();
  private sharpenTimer: number | undefined;
  private history: PdfDoc[] = [];
  private future: PdfDoc[] = [];
  private committed: PdfDoc;
  private editing = false;
  private spaceDown = false;
  private userZoomed = false;
  private pendingImageId: string | null = null;
  private lastClick: { id: string; at: number } | null = null;
  private findOpen = false;
  private findQuery = "";
  private findMatches: FindMatch[] = [];
  private findIndex = -1;
  private findSeq = 0;
  private textMeasureCtx: CanvasRenderingContext2D | null = null;
  private watermarkOpen = false;
  private watermarkDraft: WatermarkConfig | null | undefined = undefined;
  private drag:
    | { kind: "move" | "resize" | "pan"; handle?: Handle; startX: number; startY: number; origin: Component; moved: boolean }
    | null = null;

  constructor(private readonly root: HTMLElement, doc: PdfDoc) {
    this.doc = structuredClone(doc);
    this.committed = structuredClone(doc);
    this.bind();
    this.fit();
    this.render();
  }

  setDoc(doc: PdfDoc, status = "Loaded") {
    closeContextMenu();
    this.finishTextEdit();
    this.drag = null;
    this.el("viewport").classList.remove("panning");
    this.doc = structuredClone(doc);
    this.committed = structuredClone(doc);
    this.pageIndex = 0;
    this.selectedId = null;
    this.history = [];
    this.future = [];
    this.status = status;
    this.userZoomed = false;
    this.findQuery = "";
    const findInput = this.optEl<HTMLInputElement>("find-input");
    if (findInput) findInput.value = "";
    this.closeFind(false);
    this.closeWatermarkPanel(false);
    this.render();
    this.fit();
  }

  /** The original PDF bytes for `doc`; pages render from these. */
  async setSource(bytes: Uint8Array | null) {
    this.textItems.clear();
    this.source = bytes ? await PdfSource.load(bytes) : null;
    this.render();
    if (this.source) void this.ensureTextItems();
    if (this.findOpen) void this.runFind(false);
  }

  getDoc(): PdfDoc {
    this.finishTextEdit();
    return structuredClone(this.doc);
  }

  refit() {
    this.userZoomed = false;
    requestAnimationFrame(() => this.fit());
  }

  adoptId(id: string) {
    this.doc.id = id;
    this.committed.id = id;
  }

  private current(): Page {
    return this.doc.pages[this.pageIndex] ?? this.doc.pages[0]!;
  }

  private selected(): Component | undefined {
    return this.current().components.find((component) => component.id === this.selectedId);
  }

  private commit(label?: string, redraw = true) {
    if (this.editing) this.finishTextEdit(false);
    this.history.push(this.committed);
    if (this.history.length > 60) this.history.shift();
    this.future = [];
    this.doc.updatedAt = new Date().toISOString();
    this.doc.source = "user";
    this.committed = structuredClone(this.doc);
    if (label) this.status = label;
    this.onChange?.(this.getDoc());
    if (redraw) this.render();
    if (this.findOpen) void this.runFind(false);
  }

  private mutateSelected(patch: Partial<Component>, label?: string, redraw = true) {
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === this.selectedId);
    if (index < 0) return;
    page.components[index] = clampComponent({ ...page.components[index]!, ...patch }, page);
    this.commit(label, redraw);
  }

  private bind() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((button) => {
      button.addEventListener("click", () => this.setTool(button.dataset.tool as Tool));
    });
    this.el("fit-btn").addEventListener("click", () => {
      this.userZoomed = false;
      this.fit();
    });
    this.el("add-page").addEventListener("click", () => this.addPage());
    this.el("delete-btn").addEventListener("click", () => this.removeSelected());
    this.el("front-btn").addEventListener("click", () => this.nudgeLayer(1));
    this.el("back-btn").addEventListener("click", () => this.nudgeLayer(-1));

    const viewport = this.el("viewport");
    viewport.addEventListener("pointerdown", (event) => {
      this.onPointerDown(event);
      // Keep receiving the drag even when the pointer leaves the (small,
      // embedded) iframe or the node under it is re-rendered.
      if (this.drag) {
        try {
          viewport.setPointerCapture(event.pointerId);
        } catch {
          /* not a pointer we can capture */
        }
      }
    });
    viewport.addEventListener("pointermove", (event) => this.onHover(event));
    window.addEventListener("pointermove", (event) => this.onPointerMove(event));
    window.addEventListener("pointerup", () => this.onPointerUp());
    window.addEventListener("pointercancel", () => this.onPointerUp());
    viewport.addEventListener(
      "wheel",
      (event) => {
        if (!this.wheelPans && !(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        this.userZoomed = true;
        if (event.ctrlKey || event.metaKey) {
          const factor = Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.0035);
          this.zoomAt(this.zoom * factor, event.clientX, event.clientY);
        } else {
          this.panX -= event.deltaX;
          this.panY -= event.deltaY;
          this.applyTransform();
          this.syncPageFromView();
        }
      },
      { passive: false },
    );
    viewport.addEventListener("contextmenu", (event) => void this.onContextMenu(event));
    viewport.addEventListener("dblclick", (event) => this.onDoubleClick(event));
    viewport.addEventListener("dragover", (event) => event.preventDefault());
    viewport.addEventListener("drop", (event) => void this.onDrop(event));

    this.el<HTMLInputElement>("file").addEventListener("change", () => {
      const file = this.el<HTMLInputElement>("file").files?.[0];
      this.el<HTMLInputElement>("file").value = "";
      if (file) void this.assignImage(file);
    });

    window.addEventListener("keydown", (event) => this.onKey(event));
    window.addEventListener("keyup", (event) => {
      if (event.code === "Space") this.spaceDown = false;
    });
    new ResizeObserver(() => {
      if (!this.userZoomed) this.fit();
    }).observe(viewport);
    this.bindFind();
    this.bindWatermark();
  }

  private setTool(tool: Tool) {
    this.finishTextEdit();
    this.tool = tool;
    const hints: Record<Tool, string> = {
      select: "Select",
      text: "Click the page to add text",
      image: "Click the page to place an image",
      rect: "Click the page to add a rectangle",
      highlight: "Click the page to add a highlight",
      whiteout: "Click the page to cover something",
      edittext: "Click a line of text to edit it",
      sign: "Click where the signature should go",
    };
    this.status = hints[tool];
    if (tool === "edittext") void this.ensureTextItems();
    this.renderTools();
    this.renderOverlay();
    this.renderStatus();
  }

  private el<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = this.root.querySelector<T>(`#${id}`);
    if (!node) throw new Error(`Missing #${id}`);
    return node;
  }

  private optEl<T extends HTMLElement = HTMLElement>(id: string): T | null {
    return this.root.querySelector<T>(`#${id}`) ?? (document.getElementById(id) as T | null);
  }

  private stageWidth(): number {
    return Math.max(1, ...this.doc.pages.map((page) => page.width));
  }

  /** Y of a page's top edge in stage coordinates (stacked with PAGE_GAP). */
  private pageTop(index: number): number {
    let y = 0;
    for (let i = 0; i < index; i++) y += (this.doc.pages[i]?.height ?? 0) + PAGE_GAP;
    return y;
  }

  private pageNode(index = this.pageIndex): HTMLElement | null {
    return this.root.querySelector(`.page-wrap[data-index="${index}"] .page`);
  }

  private overlayNode(index = this.pageIndex): HTMLElement | null {
    return this.root.querySelector(`.page-wrap[data-index="${index}"] .page-overlay`);
  }

  /** Fit page width; keep the focused page near the top (scroll for the rest). */
  private fit() {
    const viewport = this.el("viewport");
    const pad = 40;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (width < 40 || height < 40) return;
    const page = this.current();
    const stackW = this.stageWidth();
    this.zoom = Math.max(0.1, (width - pad) / stackW);
    this.panX = (width - stackW * this.zoom) / 2;
    if (this.doc.pages.length === 1) {
      this.panY = (height - page.height * this.zoom) / 2;
    } else {
      this.panY = pad - this.pageTop(this.pageIndex) * this.zoom;
    }
    this.applyTransform();
    this.renderStatus();
    this.scheduleSharpen();
  }

  /** Pan so `index` sits near the top of the viewport without changing zoom. */
  private scrollToPage(index: number) {
    const viewport = this.el("viewport");
    const pad = 36;
    const stackW = this.stageWidth();
    this.panX = (viewport.clientWidth - stackW * this.zoom) / 2;
    this.panY = pad - this.pageTop(index) * this.zoom;
    this.applyTransform();
    this.scheduleSharpen();
  }

  /**
   * While scrolling with nothing selected, treat the page nearest the upper
   * third of the viewport as current (thumbs, status, props).
   */
  private syncPageFromView() {
    if (this.selectedId || this.drag?.kind === "move" || this.drag?.kind === "resize") return;
    const viewport = this.el("viewport");
    const vrect = viewport.getBoundingClientRect();
    if (vrect.height < 1) return;
    const focusY = vrect.top + Math.min(120, vrect.height * 0.35);
    let best = this.pageIndex;
    let bestDist = Infinity;
    this.root.querySelectorAll<HTMLElement>(".page-wrap").forEach((wrap) => {
      const rect = wrap.getBoundingClientRect();
      if (rect.bottom < vrect.top || rect.top > vrect.bottom) return;
      const index = Number(wrap.dataset.index);
      if (!Number.isFinite(index)) return;
      const dist = Math.abs(rect.top - focusY);
      if (dist < bestDist) {
        bestDist = dist;
        best = index;
      }
    });
    if (best === this.pageIndex) return;
    this.pageIndex = best;
    this.renderThumbs();
    this.renderStatus();
    this.renderLayers();
    this.renderProps();
    this.scheduleSharpen();
    void this.ensureTextItems();
  }

  private applyTransform() {
    this.el("stage").style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})`;
  }

  private zoomAt(next: number, clientX: number, clientY: number) {
    const zoom = Math.min(6, Math.max(0.1, next));
    const rect = this.el("viewport").getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const ratio = zoom / this.zoom;
    this.panX = px - (px - this.panX) * ratio;
    this.panY = py - (py - this.panY) * ratio;
    this.zoom = zoom;
    this.applyTransform();
    this.renderStatus();
    this.scheduleSharpen();
  }

  private startPan(event: PointerEvent) {
    this.drag = {
      kind: "pan",
      startX: event.clientX - this.panX,
      startY: event.clientY - this.panY,
      origin: this.selected() ?? defaultComponent("rect", 0, 0),
      moved: false,
    };
    this.userZoomed = true;
    this.el("viewport").classList.add("panning");
  }

  private clientToPage(event: PointerEvent | MouseEvent | DragEvent): { x: number; y: number; pageIndex: number } {
    const wraps = [...this.root.querySelectorAll<HTMLElement>(".page-wrap")];
    let nearest: { index: number; page: Page; rect: DOMRect; dist: number } | null = null;
    for (const wrap of wraps) {
      const node = wrap.querySelector<HTMLElement>(".page");
      const index = Number(wrap.dataset.index);
      const page = this.doc.pages[index];
      if (!node || !page) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (inside) {
        return {
          x: ((event.clientX - rect.left) / rect.width) * page.width,
          y: ((event.clientY - rect.top) / rect.height) * page.height,
          pageIndex: index,
        };
      }
      const cx = Math.min(Math.max(event.clientX, rect.left), rect.right);
      const cy = Math.min(Math.max(event.clientY, rect.top), rect.bottom);
      const dist = Math.hypot(event.clientX - cx, event.clientY - cy);
      if (!nearest || dist < nearest.dist) nearest = { index, page, rect, dist };
    }
    if (!nearest) return { x: 0, y: 0, pageIndex: this.pageIndex };
    return {
      x: ((event.clientX - nearest.rect.left) / nearest.rect.width) * nearest.page.width,
      y: ((event.clientY - nearest.rect.top) / nearest.rect.height) * nearest.page.height,
      pageIndex: nearest.index,
    };
  }

  /** Switch the focused page (layers / props / status) without a full re-render. */
  private focusPage(index: number) {
    if (index === this.pageIndex || index < 0 || index >= this.doc.pages.length) return;
    this.pageIndex = index;
    this.renderThumbs();
    this.renderStatus();
    this.renderLayers();
    this.renderProps();
    void this.ensureTextItems();
  }

  /** Topmost layer under a page point. Thin layers (highlights on a zoomed-out
   *  page) get a grab area of at least ~20 screen px so they stay draggable. */
  private hit(x: number, y: number): Component | undefined {
    const minSize = 20 / this.zoom;
    return [...this.current().components].reverse().find((c) => {
      const padX = Math.max(0, (minSize - c.width) / 2);
      const padY = Math.max(0, (minSize - c.height) / 2);
      return x >= c.x - padX && y >= c.y - padY && x <= c.x + c.width + padX && y <= c.y + c.height + padY;
    });
  }

  private hitText(x: number, y: number): TextItem | undefined {
    const items = this.textItems.get(this.pageKey()) ?? [];
    return items.find((t) => x >= t.x - 2 && y >= t.y - 2 && x <= t.x + t.width + 2 && y <= t.y + t.height + 2);
  }

  private onPointerDown(event: PointerEvent) {
    if (event.button === 2) {
      if (this.editing && !(event.target as HTMLElement).closest(".el.editing")) this.finishTextEdit();
      return;
    }
    if (this.editing) {
      const target = event.target as HTMLElement;
      if (!target.closest(".el.editing")) this.finishTextEdit();
      return;
    }
    const target = event.target as HTMLElement;
    if (target.closest(".handle")) {
      const origin = this.selected();
      if (!origin) return;
      this.drag = {
        kind: "resize",
        handle: target.dataset.handle as Handle,
        startX: event.clientX,
        startY: event.clientY,
        origin: structuredClone(origin),
        moved: false,
      };
      event.preventDefault();
      return;
    }
    if (event.button === 1 || this.spaceDown) {
      this.startPan(event);
      return;
    }

    const point = this.clientToPage(event);
    this.focusPage(point.pageIndex);
    if (this.tool === "edittext") {
      const item = this.hitText(point.x, point.y);
      if (item) {
        this.editExistingText(item);
        return;
      }
      this.startPan(event);
      return;
    }
    if (this.tool === "sign") {
      void this.placeSignature(point.x, point.y);
      return;
    }
    if (this.tool !== "select") {
      this.placeComponent(this.tool, point.x, point.y);
      return;
    }

    const hit = this.hit(point.x, point.y);
    const now = performance.now();
    const isDouble = !!hit && !!this.lastClick && this.lastClick.id === hit.id && now - this.lastClick.at < 450;
    this.lastClick = hit ? { id: hit.id, at: now } : null;

    if (hit && isDouble && hit.type === "text") {
      this.selectedId = hit.id;
      this.lastClick = null;
      event.preventDefault();
      this.startTextEdit();
      this.renderLayers();
      this.renderProps();
      return;
    }

    const changed = (hit?.id ?? null) !== this.selectedId;
    this.selectedId = hit?.id ?? null;
    if (hit) {
      this.drag = { kind: "move", startX: event.clientX, startY: event.clientY, origin: structuredClone(hit), moved: false };
    } else {
      this.startPan(event);
    }
    this.renderOverlay();
    if (changed) {
      this.renderLayers();
      this.renderProps();
    }
  }

  /** Edit-text tool: outline the line under the cursor. */
  private onHover(event: PointerEvent) {
    if (this.tool !== "edittext" || this.drag) return;
    const point = this.clientToPage(event);
    const page = this.doc.pages[point.pageIndex];
    if (!page) return;
    void this.ensureTextItems(page);
    const item = (this.textItems.get(this.pageKey(page)) ?? []).find(
      (t) => point.x >= t.x - 2 && point.y >= t.y - 2 && point.x <= t.x + t.width + 2 && point.y <= t.y + t.height + 2,
    );
    this.root.querySelectorAll(".text-hover").forEach((node) => {
      if (!item || node.parentElement !== this.overlayNode(point.pageIndex)) node.remove();
    });
    if (!item) return;
    const overlay = this.overlayNode(point.pageIndex);
    if (!overlay) return;
    const hover = overlay.querySelector<HTMLElement>(".text-hover") ?? document.createElement("div");
    hover.className = "text-hover";
    hover.style.left = `${item.x - 2}px`;
    hover.style.top = `${item.y - 2}px`;
    hover.style.width = `${item.width + 4}px`;
    hover.style.height = `${item.height + 4}px`;
    if (!hover.parentElement) overlay.append(hover);
  }

  private onPointerMove(event: PointerEvent) {
    if (!this.drag) return;
    if (this.drag.kind === "pan") {
      this.panX = event.clientX - this.drag.startX;
      this.panY = event.clientY - this.drag.startY;
      this.applyTransform();
      return;
    }
    const dist = Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY);
    if (dist > DRAG_THRESHOLD) this.drag.moved = true;
    if (!this.drag.moved && this.drag.kind === "move") return;

    const useGrid = !event.altKey;
    const page = this.current();
    const pageEl = this.pageNode();
    if (!pageEl) return;
    const rect = pageEl.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const dx = ((event.clientX - this.drag.startX) / rect.width) * page.width;
    const dy = ((event.clientY - this.drag.startY) / rect.height) * page.height;
    const origin = this.drag.origin;
    const next =
      this.drag.kind === "move"
        ? { ...origin, x: snap(origin.x + dx, useGrid), y: snap(origin.y + dy, useGrid) }
        : resizeBox(origin, this.drag.handle!, dx, dy, useGrid);
    const index = page.components.findIndex((component) => component.id === origin.id);
    if (index < 0) return;
    const updated = clampComponent(next, page);
    page.components[index] = updated;
    // Move the existing node rather than rebuilding the page: keeps the
    // pointer target alive and spares image layers a re-decode per frame.
    const node = this.root.querySelector<HTMLElement>(`.el[data-id="${updated.id}"]`);
    if (node) this.positionNode(node, updated);
    else this.renderPages();
    this.renderOverlay();
  }

  private positionNode(node: HTMLElement, component: Component) {
    node.style.left = `${component.x}px`;
    node.style.top = `${component.y}px`;
    node.style.width = `${component.width}px`;
    node.style.height = `${component.height}px`;
  }

  private onPointerUp() {
    if (!this.drag) return;
    const drag = this.drag;
    this.drag = null;
    if (drag.kind === "pan") {
      this.el("viewport").classList.remove("panning");
      this.syncPageFromView();
      return;
    }
    if (drag.moved) this.commit("Moved");
  }

  private onDoubleClick(event: MouseEvent) {
    if (this.editing) return;
    const point = this.clientToPage(event);
    this.focusPage(point.pageIndex);
    const hit = this.hit(point.x, point.y);
    if (hit?.type === "text") {
      this.selectedId = hit.id;
      this.startTextEdit();
    }
  }

  private async onDrop(event: DragEvent) {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (!file?.type.startsWith("image/")) return;
    const point = this.clientToPage(event);
    this.focusPage(point.pageIndex);
    const created = this.placeComponent("image", point.x, point.y, false);
    this.pendingImageId = created.id;
    await this.assignImage(file);
  }

  /**
   * Signature: ask for one (drawn or typed), then drop it as an image layer
   * centred on the click. Replacing an existing signature keeps its box.
   */
  private async placeSignature(x: number, y: number, replaceId: string | null = null) {
    this.tool = "select";
    this.renderTools();
    const signature = await requestSignature();
    if (!signature) {
      this.status = "Signature cancelled";
      this.renderStatus();
      return;
    }
    const page = this.current();
    const ratio = signature.height / signature.width;
    const width = Math.min(SIGNATURE_WIDTH, page.width * 0.6);
    const existing = replaceId ? page.components.find((c) => c.id === replaceId) : undefined;
    if (existing) {
      const w = existing.width;
      this.selectedId = existing.id;
      this.mutateSelected({ src: signature.src, height: w * ratio }, "Signature replaced");
      return;
    }
    const created: Component = {
      ...defaultComponent("image", 0, 0),
      name: "Signature",
      role: "signature",
      src: signature.src,
      objectFit: "contain",
      width,
      height: width * ratio,
    };
    created.x = snap(x - created.width / 2, true);
    created.y = snap(y - created.height / 2, true);
    page.components.push(clampComponent(created, page));
    this.selectedId = created.id;
    this.commit("Signed");
  }

  private placeComponent(type: Exclude<Tool, "select" | "edittext" | "sign">, x: number, y: number, pickImage = true) {
    const created = defaultComponent(type, 0, 0);
    created.x = snap(x - created.width / 2, true);
    created.y = snap(y - created.height / 2, true);
    const page = this.current();
    page.components.push(clampComponent(created, page));
    this.selectedId = created.id;
    this.tool = "select";
    if (type === "image" && pickImage) {
      this.pendingImageId = created.id;
      this.el<HTMLInputElement>("file").click();
    }
    this.commit(`Added ${created.name.toLowerCase()}`);
    // After the mousedown's own focus change, or the caret is lost again.
    if (type === "text") window.setTimeout(() => this.startTextEdit(), 0);
    return created;
  }

  /**
   * "Edit" a line of the original: cover it with a page-coloured rectangle
   * and put an editable text layer with the same words, size and weight on
   * top. The PDF's own text stays in the file underneath (searchable), which
   * is how every web PDF editor does this.
   */
  private editExistingText(item: TextItem) {
    const page = this.current();
    const pad = 1.5;
    const text: Component = {
      ...defaultComponent("text", item.x, item.y),
      name: item.text.length > 28 ? `${item.text.slice(0, 27)}…` : item.text,
      width: Math.max(item.width + 6, 24),
      height: Math.max(item.height, item.fontSize * 1.2),
      text: item.text,
      fontSize: item.fontSize,
      fontWeight: item.bold ? 700 : 400,
      lineHeight: Math.min(1.6, Math.max(1, item.height / item.fontSize)),
      replaces: item.text,
    };
    const cover: Component = {
      ...defaultComponent("whiteout", item.x - pad, item.y - pad),
      name: `Cover: ${item.text.slice(0, 20)}`,
      width: item.width + 2 * pad,
      height: item.height + 2 * pad,
      background: page.background || "#ffffff",
      coverFor: text.id,
    };
    page.components.push(clampComponent(cover, page), clampComponent(text, page));
    this.selectedId = text.id;
    this.tool = "select";
    this.commit("Editing original text");
    window.setTimeout(() => this.startTextEdit(), 0);
  }

  private async assignImage(file: File) {
    const id = this.pendingImageId ?? this.selectedId;
    this.pendingImageId = null;
    if (!id) return;
    let src: string;
    try {
      src = await toPngDataUrl(file);
    } catch {
      this.status = "Could not read that image";
      this.renderStatus();
      return;
    }
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === id);
    if (index < 0) return;
    const existing = page.components[index]!;
    // Size the placeholder to the image's aspect ratio.
    const dims = await imageSize(src);
    let { width, height } = existing;
    if (dims) {
      const scale = Math.min(width / dims.width, height / dims.height, 1) || 1;
      width = Math.max(8, dims.width * scale);
      height = Math.max(8, dims.height * scale);
    }
    page.components[index] = clampComponent({ ...existing, src, width, height, name: file.name || "Image" }, page);
    this.selectedId = id;
    this.commit("Image added");
  }

  private textNode(): HTMLElement | null {
    return this.root.querySelector(`.el[data-id="${this.selectedId}"] .text`);
  }

  private startTextEdit() {
    if (this.selected()?.type !== "text") return;
    this.editing = true;
    this.renderPages();
    this.renderOverlay();
    const node = this.textNode();
    const wrap = this.root.querySelector(`.el[data-id="${this.selectedId}"]`);
    if (!node || !wrap) {
      this.editing = false;
      return;
    }
    wrap.classList.add("editing");
    node.contentEditable = "true";
    node.spellcheck = false;
    node.addEventListener("blur", () => window.setTimeout(() => this.finishTextEdit(), 0), { once: true });
    node.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(node);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  private finishTextEdit(commitChange = true) {
    if (!this.editing) return;
    const node = this.textNode();
    const text = node?.innerText.replace(/\u00a0/g, " ") ?? this.selected()?.text ?? "";
    this.editing = false;
    node?.removeAttribute("contenteditable");
    this.root.querySelector(".el.editing")?.classList.remove("editing");
    const selected = this.selected();
    if (!selected || selected.type !== "text") return;
    if (selected.text === text) {
      if (commitChange) this.renderOverlay();
      return;
    }
    if (commitChange) this.mutateSelected({ text }, "Edited text");
    else selected.text = text;
  }

  private removeSelected() {
    if (!this.selectedId) return;
    this.current().components = this.current().components.filter((component) => component.id !== this.selectedId);
    this.selectedId = null;
    this.commit("Deleted");
  }

  private nudgeLayer(direction: 1 | -1) {
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === this.selectedId);
    const next = index + direction;
    if (index < 0 || next < 0 || next >= page.components.length) return;
    const [item] = page.components.splice(index, 1);
    page.components.splice(next, 0, item!);
    this.commit(direction > 0 ? "Brought forward" : "Sent back");
  }

  private moveLayerTo(where: "front" | "back") {
    const page = this.current();
    const index = page.components.findIndex((component) => component.id === this.selectedId);
    if (index < 0) return;
    if (where === "front" && index >= page.components.length - 1) return;
    if (where === "back" && index <= 0) return;
    const [item] = page.components.splice(index, 1);
    if (where === "front") page.components.push(item!);
    else page.components.unshift(item!);
    this.commit(where === "front" ? "Brought to front" : "Sent to back");
  }

  private alignSelected(align: "left" | "center-h" | "right" | "center-v") {
    const selected = this.selected();
    if (!selected) return;
    const page = this.current();
    if (align === "left") this.mutateSelected({ x: 0 }, "Aligned left");
    else if (align === "center-h") this.mutateSelected({ x: Math.round((page.width - selected.width) / 2) }, "Centered horizontally");
    else if (align === "right") this.mutateSelected({ x: Math.round(page.width - selected.width) }, "Aligned right");
    else this.mutateSelected({ y: Math.round((page.height - selected.height) / 2) }, "Centered vertically");
  }

  private copySelected() {
    const selected = this.selected();
    if (!selected) return;
    const { replaces: _replaces, coverFor: _coverFor, ...rest } = structuredClone(selected);
    this.clipboard = rest;
    this.status = "Copied";
    this.renderStatus();
  }

  private pasteAt(x?: number, y?: number) {
    if (!this.clipboard) return;
    const page = this.current();
    const base = structuredClone(this.clipboard);
    const targetX = x != null ? snap(x - base.width / 2, true) : base.x + 16;
    const targetY = y != null ? snap(y - base.height / 2, true) : base.y + 16;
    const pasted = clampComponent(
      {
        ...base,
        id: uid(base.type),
        x: targetX,
        y: targetY,
        name: base.name.endsWith(" copy") ? base.name : `${base.name} copy`,
      },
      page,
    );
    page.components.push(pasted);
    this.selectedId = pasted.id;
    this.commit("Pasted");
  }

  private async onContextMenu(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    if (isTextInputTarget(target) || (this.editing && target?.closest(".el.editing"))) return;
    event.preventDefault();
    if (this.editing) this.finishTextEdit();

    const point = this.clientToPage(event);
    this.focusPage(point.pageIndex);
    const page = this.current();
    const mod = modKeyLabel();
    const hit = this.hit(point.x, point.y);

    if (hit) {
      if (hit.id !== this.selectedId) {
        this.selectedId = hit.id;
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
      }
      const index = page.components.findIndex((c) => c.id === hit.id);
      const isTop = index >= page.components.length - 1;
      const isBottom = index <= 0;
      const kind = hit.role ?? hit.type;
      const kindLabel = kind.charAt(0).toUpperCase() + kind.slice(1);
      const items: ContextMenuItem[] = [{ kind: "label", text: kindLabel }];
      if (hit.type === "text") {
        items.push({ kind: "item", id: "edit-text", label: "Edit text", primary: true, shortcut: "Enter", action: () => this.startTextEdit() });
      } else if (hit.type === "image" && hit.role === "signature") {
        items.push({ kind: "item", id: "replace-signature", label: "Replace signature…", primary: true, action: () => void this.placeSignature(hit.x, hit.y, hit.id) });
      } else if (hit.type === "image") {
        items.push({
          kind: "item",
          id: "replace-image",
          label: "Replace image…",
          primary: true,
          action: () => {
            this.pendingImageId = hit.id;
            this.el<HTMLInputElement>("file").click();
          },
        });
      }
      if (items.length > 1) items.push({ kind: "separator" });
      items.push(
        { kind: "item", id: "copy", label: "Copy", shortcut: `${mod}C`, action: () => this.copySelected() },
        { kind: "item", id: "duplicate", label: "Duplicate", shortcut: `${mod}D`, action: () => this.duplicate() },
      );
      if (this.clipboard) {
        items.push({ kind: "item", id: "paste", label: "Paste here", shortcut: `${mod}V`, action: () => this.pasteAt(point.x, point.y) });
      }
      items.push(
        { kind: "separator" },
        { kind: "item", id: "bring-front", label: "Bring to front", shortcut: `${mod}⇧]`, disabled: isTop, action: () => this.moveLayerTo("front") },
        { kind: "item", id: "bring-forward", label: "Bring forward", shortcut: `${mod}]`, disabled: isTop, action: () => this.nudgeLayer(1) },
        { kind: "item", id: "send-backward", label: "Send backward", shortcut: `${mod}[`, disabled: isBottom, action: () => this.nudgeLayer(-1) },
        { kind: "item", id: "send-back", label: "Send to back", shortcut: `${mod}⇧[`, disabled: isBottom, action: () => this.moveLayerTo("back") },
        { kind: "separator" },
        { kind: "item", id: "align-left", label: "Align left", action: () => this.alignSelected("left") },
        { kind: "item", id: "center-h", label: "Center horizontally", action: () => this.alignSelected("center-h") },
        { kind: "item", id: "align-right", label: "Align right", action: () => this.alignSelected("right") },
        { kind: "item", id: "center-v", label: "Center vertically", action: () => this.alignSelected("center-v") },
        { kind: "separator" },
        { kind: "item", id: "props", label: "Properties", action: () => this.onOpenProps?.() },
        { kind: "item", id: "delete", label: "Delete", shortcut: "Del", danger: true, action: () => this.removeSelected() },
      );
      showContextMenu(event.clientX, event.clientY, items);
      return;
    }

    await this.ensureTextItems(page);
    const textItem = this.hitText(point.x, point.y);
    if (this.selectedId) {
      this.selectedId = null;
      this.renderOverlay();
      this.renderLayers();
      this.renderProps();
    }

    if (textItem) {
      const items: ContextMenuItem[] = [
        { kind: "label", text: "PDF text" },
        { kind: "item", id: "edit-pdf-text", label: "Edit this text", primary: true, action: () => this.editExistingText(textItem) },
        {
          kind: "item",
          id: "highlight-pdf-text",
          label: "Highlight this text",
          action: () => {
            const hl = clampComponent(
              {
                ...defaultComponent("highlight", textItem.x - 2, textItem.y - 1),
                name: `Highlight: ${textItem.text.slice(0, 18)}`,
                width: Math.max(8, textItem.width + 4),
                height: Math.max(8, textItem.height + 2),
              },
              page,
            );
            page.components.push(hl);
            this.selectedId = hl.id;
            this.commit("Highlighted text");
          },
        },
        {
          kind: "item",
          id: "whiteout-pdf-text",
          label: "Whiteout this text",
          action: () => {
            const wo = clampComponent(
              {
                ...defaultComponent("whiteout", textItem.x - 1.5, textItem.y - 1.5),
                name: `Cover: ${textItem.text.slice(0, 18)}`,
                width: Math.max(8, textItem.width + 3),
                height: Math.max(8, textItem.height + 3),
                background: page.background || "#ffffff",
              },
              page,
            );
            page.components.push(wo);
            this.selectedId = wo.id;
            this.commit("Covered text");
          },
        },
        { kind: "separator" },
        {
          kind: "item",
          id: "copy-pdf-text",
          label: "Copy text",
          action: () => {
            void navigator.clipboard?.writeText(textItem.text).catch(() => undefined);
            this.status = "Copied PDF text";
            this.renderStatus();
          },
        },
      ];
      if (this.clipboard) {
        items.push({ kind: "item", id: "paste", label: "Paste here", shortcut: `${mod}V`, action: () => this.pasteAt(point.x, point.y) });
      }
      items.push(
        { kind: "separator" },
        { kind: "item", id: "page-props", label: "Page & document…", action: () => this.onOpenProps?.() },
      );
      showContextMenu(event.clientX, event.clientY, items);
      return;
    }

    const items: ContextMenuItem[] = [
      { kind: "label", text: `Page ${this.pageIndex + 1}` },
      { kind: "item", id: "add-text", label: "Add text here", action: () => this.placeComponent("text", point.x, point.y) },
      { kind: "item", id: "add-image", label: "Add image here…", action: () => this.placeComponent("image", point.x, point.y) },
      { kind: "item", id: "add-sign", label: "Add signature here…", action: () => void this.placeSignature(point.x, point.y) },
      { kind: "item", id: "add-highlight", label: "Add highlight here", action: () => this.placeComponent("highlight", point.x, point.y) },
      { kind: "item", id: "add-whiteout", label: "Add whiteout here", action: () => this.placeComponent("whiteout", point.x, point.y) },
      { kind: "item", id: "add-rect", label: "Add rectangle here", action: () => this.placeComponent("rect", point.x, point.y) },
    ];
    if (this.clipboard) {
      items.push(
        { kind: "separator" },
        { kind: "item", id: "paste", label: "Paste here", shortcut: `${mod}V`, action: () => this.pasteAt(point.x, point.y) },
      );
    }
    items.push(
      { kind: "separator" },
      { kind: "item", id: "undo", label: "Undo", shortcut: `${mod}Z`, disabled: !this.history.length, action: () => this.undo() },
      { kind: "item", id: "redo", label: "Redo", shortcut: `${mod}⇧Z`, disabled: !this.future.length, action: () => this.redo() },
      { kind: "item", id: "fit", label: "Fit to view", action: () => { this.userZoomed = false; this.fit(); } },
      { kind: "separator" },
      { kind: "item", id: "rotate-r", label: "Rotate page ⟳", action: () => this.rotatePage(90) },
      { kind: "item", id: "add-page", label: "Add blank page", action: () => this.addPage() },
      { kind: "item", id: "page-props", label: "Page & document…", action: () => this.onOpenProps?.() },
    );
    showContextMenu(event.clientX, event.clientY, items);
  }

  // ---- pages ---------------------------------------------------------------

  private addPage() {
    const current = this.current();
    const page = blankPage(current.width, current.height, `Page ${this.doc.pages.length + 1}`);
    this.doc.pages.splice(this.pageIndex + 1, 0, page);
    this.pageIndex += 1;
    this.selectedId = null;
    this.commit("Added blank page");
    this.scrollToPage(this.pageIndex);
  }

  private duplicatePage() {
    const copy = structuredClone(this.current());
    copy.id = uid("page");
    copy.name = `${copy.name} copy`;
    const ids = new Map(copy.components.map((c) => [c.id, uid(c.type)]));
    copy.components = copy.components.map((c) => ({
      ...c,
      id: ids.get(c.id)!,
      ...(c.coverFor ? { coverFor: ids.get(c.coverFor) } : {}),
    }));
    this.doc.pages.splice(this.pageIndex + 1, 0, copy);
    this.pageIndex += 1;
    this.selectedId = null;
    this.commit("Duplicated page");
    this.scrollToPage(this.pageIndex);
  }

  private deletePage() {
    if (this.doc.pages.length <= 1) {
      this.status = "A document needs at least one page";
      this.renderStatus();
      return;
    }
    this.doc.pages.splice(this.pageIndex, 1);
    this.pageIndex = Math.min(this.pageIndex, this.doc.pages.length - 1);
    this.selectedId = null;
    this.commit("Deleted page");
    this.scrollToPage(this.pageIndex);
  }

  private movePage(direction: 1 | -1) {
    const next = this.pageIndex + direction;
    if (next < 0 || next >= this.doc.pages.length) return;
    const [page] = this.doc.pages.splice(this.pageIndex, 1);
    this.doc.pages.splice(next, 0, page!);
    this.pageIndex = next;
    this.commit(direction > 0 ? "Moved page down" : "Moved page up");
    this.scrollToPage(this.pageIndex);
  }

  /** Rotate the page view; layers turn with it so they stay on their content. */
  private rotatePage(by: 90 | -90) {
    const page = this.current();
    const { width, height, rotation } = rotatedSize(page, by);
    const old = { width: page.width, height: page.height };
    page.components = page.components.map((c) => {
      const rotated =
        by === 90
          ? { x: old.height - (c.y + c.height), y: c.x, width: c.height, height: c.width }
          : { x: c.y, y: old.width - (c.x + c.width), width: c.height, height: c.width };
      return { ...c, ...rotated };
    });
    page.width = width;
    page.height = height;
    page.rotation = rotation;
    this.commit(by > 0 ? "Rotated clockwise" : "Rotated counter-clockwise");
    this.scrollToPage(this.pageIndex);
  }

  // ---- keyboard ------------------------------------------------------------

  private onKey(event: KeyboardEvent) {
    if (this.root.hidden) return;
    if (event.code === "Space") this.spaceDown = true;
    const meta = event.metaKey || event.ctrlKey;
    if (meta && !event.altKey && event.key.toLowerCase() === "f") {
      if (this.optEl("find-bar") || this.optEl("find-input")) {
        event.preventDefault();
        this.finishTextEdit();
        this.openFind();
      }
      return;
    }
    const target = event.target as HTMLElement | null;
    const inField = isTextInputTarget(target);
    if (this.editing || inField) {
      if (event.key === "Escape") {
        event.preventDefault();
        if (this.watermarkOpen && this.optEl("watermark-panel")?.contains(target)) {
          this.closeWatermarkPanel(true);
        } else if (this.findOpen && this.optEl("find-bar")?.contains(target)) {
          this.closeFind();
        } else {
          this.finishTextEdit();
          target?.blur();
        }
      }
      return;
    }
    if (meta && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (meta && event.key.toLowerCase() === "d") {
      event.preventDefault();
      this.duplicate();
      return;
    }
    if (meta && event.key.toLowerCase() === "c") {
      if (this.selected()) {
        event.preventDefault();
        this.copySelected();
      }
      return;
    }
    if (meta && event.key.toLowerCase() === "v") {
      if (this.clipboard) {
        event.preventDefault();
        this.pasteAt();
      }
      return;
    }
    if (meta && (event.code === "BracketLeft" || event.code === "BracketRight")) {
      if (this.selected()) {
        event.preventDefault();
        if (event.shiftKey) this.moveLayerTo(event.code === "BracketLeft" ? "back" : "front");
        else this.nudgeLayer(event.code === "BracketLeft" ? -1 : 1);
      }
      return;
    }
    if (!meta && !event.altKey && TOOL_KEYS[event.key.toLowerCase()]) {
      this.setTool(TOOL_KEYS[event.key.toLowerCase()]!);
      return;
    }
    if (event.key === "Enter" && this.selected()?.type === "text") {
      event.preventDefault();
      this.startTextEdit();
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      this.removeSelected();
      return;
    }
    if (event.key === "Escape") {
      if (this.watermarkOpen) {
        event.preventDefault();
        this.closeWatermarkPanel(true);
        return;
      }
      if (this.findOpen) {
        event.preventDefault();
        this.closeFind();
        return;
      }
      this.selectedId = null;
      this.setTool("select");
      this.render();
      return;
    }
    if (event.key === "PageDown" || (event.key === "ArrowRight" && !this.selected())) {
      this.goToPage(this.pageIndex + 1);
      return;
    }
    if (event.key === "PageUp" || (event.key === "ArrowLeft" && !this.selected())) {
      this.goToPage(this.pageIndex - 1);
      return;
    }
    const selected = this.selected();
    if (!selected) return;
    const step = event.shiftKey ? 10 : 1;
    const map: Record<string, Partial<Component>> = {
      ArrowLeft: { x: selected.x - step },
      ArrowRight: { x: selected.x + step },
      ArrowUp: { y: selected.y - step },
      ArrowDown: { y: selected.y + step },
    };
    if (map[event.key]) {
      event.preventDefault();
      this.mutateSelected(map[event.key]!, "Nudged");
    }
  }

  private goToPage(index: number) {
    if (index < 0 || index >= this.doc.pages.length) return;
    this.finishTextEdit();
    this.pageIndex = index;
    this.selectedId = null;
    this.render();
    this.scrollToPage(index);
    void this.ensureTextItems();
  }

  private duplicate() {
    const selected = this.selected();
    if (!selected) return;
    const { replaces: _replaces, coverFor: _coverFor, ...rest } = structuredClone(selected);
    const copy = clampComponent(
      { ...rest, id: uid(selected.type), x: selected.x + 12, y: selected.y + 12, name: `${selected.name} copy` },
      this.current(),
    );
    this.current().components.push(copy);
    this.selectedId = copy.id;
    this.commit("Duplicated");
  }

  private undo() {
    this.finishTextEdit();
    const previous = this.history.pop();
    if (!previous) return;
    this.future.push(this.committed);
    this.doc = structuredClone(previous);
    this.committed = previous;
    this.clampSelection();
    this.status = "Undo";
    this.onChange?.(this.getDoc());
    this.render();
    if (this.findOpen) void this.runFind(false);
  }

  private redo() {
    const next = this.future.pop();
    if (!next) return;
    this.history.push(this.committed);
    this.doc = structuredClone(next);
    this.committed = next;
    this.clampSelection();
    this.status = "Redo";
    this.onChange?.(this.getDoc());
    this.render();
    if (this.findOpen) void this.runFind(false);
  }

  private clampSelection() {
    this.pageIndex = Math.min(this.pageIndex, this.doc.pages.length - 1);
    if (this.selectedId && !this.selected()) this.selectedId = null;
  }

  // ---- rendering -----------------------------------------------------------

  render() {
    this.el("deck-title").textContent = this.doc.title;
    this.renderTools();
    this.applyTransform();
    this.renderPages();
    this.renderOverlay();
    this.renderLayers();
    this.renderProps();
    this.renderThumbs();
    this.renderStatus();
    this.syncWatermarkButton();
    this.renderFindUI();
  }

  private renderTools() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((button) => {
      button.classList.toggle("active", button.dataset.tool === this.tool);
    });
    this.el("viewport").classList.toggle("edit-text", this.tool === "edittext");
  }

  private renderStatus() {
    const page = this.current();
    this.el("status").textContent =
      `${this.status} · ${Math.round(this.zoom * 100)}% · ${pageSizeLabel(page)} · ${this.pageIndex + 1}/${this.doc.pages.length}`;
  }

  private pageKey(page = this.current()): string {
    return `${page.sourceIndex}:${page.rotation}`;
  }

  /**
   * Bitmap for a page, sharp for the current zoom on this screen. Returns
   * the best one already rendered right away and, if that is not sharp
   * enough, renders a finer one and redraws when it lands.
   */
  private bitmapFor(page: Page, pageIndex = this.doc.pages.indexOf(page)): PageBitmap | undefined {
    if (page.sourceIndex < 0 || !this.source) return undefined;
    const cached = this.source.cached(page.sourceIndex, page.rotation);
    const scale = bitmapScaleFor(this.zoom, Math.max(page.width, page.height));
    if (cached && cached.scale >= scale) return cached;
    const key = this.pageKey(page);
    void this.source
      .render(page.sourceIndex, page.rotation, scale)
      .then(() => {
        const still = this.doc.pages[pageIndex];
        if (still && this.pageKey(still) === key) this.paintPageBitmap(pageIndex, still);
        if (!cached) this.renderThumbs();
      })
      .catch((error: unknown) => {
        console.error("Page render failed", error);
        this.status = `Could not render page: ${error instanceof Error ? error.message : String(error)}`;
        this.renderStatus();
      });
    return cached;
  }

  /** Swap in a sharper (or first) bitmap without rebuilding every layer. */
  private paintPageBitmap(index: number, page: Page) {
    const node = this.pageNode(index);
    if (!node) return;
    const bitmap = this.source?.cached(page.sourceIndex, page.rotation);
    if (!bitmap) return;
    const shown = node.querySelector<HTMLImageElement>(".page-bg");
    if (shown) {
      if (shown.src !== bitmap.url) shown.src = bitmap.url;
      return;
    }
    node.querySelector(".page-loading")?.remove();
    const img = document.createElement("img");
    img.className = "page-bg";
    img.src = bitmap.url;
    img.alt = "";
    img.draggable = false;
    node.prepend(img);
  }

  /** After a zoom settles, fetch sharper bitmaps for pages near the viewport. */
  private scheduleSharpen() {
    window.clearTimeout(this.sharpenTimer);
    this.sharpenTimer = window.setTimeout(() => {
      const from = Math.max(0, this.pageIndex - 1);
      const to = Math.min(this.doc.pages.length - 1, this.pageIndex + 2);
      for (let i = from; i <= to; i++) {
        const page = this.doc.pages[i]!;
        const bitmap = this.bitmapFor(page, i);
        if (!bitmap) continue;
        const shown = this.pageNode(i)?.querySelector<HTMLImageElement>(".page-bg");
        if (shown && shown.src !== bitmap.url) shown.src = bitmap.url;
      }
    }, 180);
  }

  private async ensureTextItems(page = this.current()) {
    if (page.sourceIndex < 0 || !this.source) return;
    const key = this.pageKey(page);
    if (this.textItems.has(key)) return;
    try {
      this.textItems.set(key, await this.source.textItems(page.sourceIndex, page.rotation));
    } catch (error) {
      console.error("Text extraction failed", error);
      this.textItems.set(key, []);
    }
  }

  private renderPages() {
    const pages = this.el("pages");
    pages.style.width = `${this.stageWidth()}px`;
    pages.replaceChildren(
      ...this.doc.pages.map((page, index) => {
        const wrap = document.createElement("div");
        wrap.className = "page-wrap";
        wrap.dataset.index = String(index);
        wrap.style.width = `${page.width}px`;

        const node = document.createElement("div");
        node.className = "page";
        node.style.width = `${page.width}px`;
        node.style.height = `${page.height}px`;
        node.style.background = page.background;

        const children: HTMLElement[] = [];
        const bitmap = this.bitmapFor(page, index);
        if (bitmap) {
          const img = document.createElement("img");
          img.className = "page-bg";
          img.src = bitmap.url;
          img.alt = "";
          img.draggable = false;
          children.push(img);
        } else if (page.sourceIndex >= 0) {
          const loading = document.createElement("div");
          loading.className = "page-loading";
          loading.textContent = this.source ? "Rendering page…" : "Loading PDF…";
          children.push(loading);
        }
        node.replaceChildren(...children, ...page.components.map((component) => this.componentNode(component)));

        const overlay = document.createElement("div");
        overlay.className = "page-overlay";

        wrap.append(node, overlay);
        return wrap;
      }),
    );
    this.renderWatermarkOverlays();
  }

  private componentNode(component: Component): HTMLElement {
    const el = document.createElement("div");
    el.className = "el";
    el.dataset.id = component.id;
    el.dataset.type = component.type;
    this.positionNode(el, component);
    el.style.opacity = String(component.opacity);
    el.style.borderRadius = component.borderRadius != null ? `${component.borderRadius}px` : "";
    el.style.background = component.background ?? "";
    el.style.border = component.border ?? "";
    el.style.padding = component.padding != null ? `${component.padding}px` : "";
    el.style.mixBlendMode = component.blend ?? "";

    if (component.type === "text") {
      const text = document.createElement("div");
      text.className = "text";
      text.textContent = component.text ?? "";
      text.style.fontSize = `${component.fontSize ?? 12}px`;
      text.style.fontWeight = String(component.fontWeight ?? 400);
      text.style.fontFamily = component.fontFamily ?? "Helvetica, Arial, sans-serif";
      text.style.color = component.color ?? "#111111";
      text.style.textAlign = component.textAlign ?? "left";
      text.style.lineHeight = String(component.lineHeight ?? 1.25);
      el.append(text);
    } else if (component.type === "image") {
      if (component.src) {
        const img = document.createElement("img");
        img.src = component.src;
        img.alt = component.name;
        img.draggable = false;
        img.style.objectFit = component.objectFit ?? "contain";
        el.append(img);
      } else {
        const ph = document.createElement("div");
        ph.className = "image-ph";
        ph.textContent = "Drop an image";
        el.append(ph);
      }
    }
    return el;
  }

  private renderOverlay() {
    this.root.querySelectorAll(".page-overlay").forEach((node) => node.replaceChildren());
    if (this.findOpen && this.findMatches.length) {
      this.findMatches.forEach((match, index) => {
        const overlay = this.overlayNode(match.pageIndex);
        if (!overlay) return;
        const box = document.createElement("div");
        box.className = index === this.findIndex ? "find-match active" : "find-match";
        box.style.left = `${match.x}px`;
        box.style.top = `${match.y}px`;
        box.style.width = `${match.width}px`;
        box.style.height = `${match.height}px`;
        overlay.append(box);
      });
    }
    const selected = this.selected();
    if (!selected || this.editing) return;
    const overlay = this.overlayNode();
    if (!overlay) return;
    const box = document.createElement("div");
    box.className = "sel";
    box.style.left = `${selected.x}px`;
    box.style.top = `${selected.y}px`;
    box.style.width = `${selected.width}px`;
    box.style.height = `${selected.height}px`;
    for (const handle of HANDLES) {
      const node = document.createElement("div");
      node.className = `handle ${handle}`;
      node.dataset.handle = handle;
      box.append(node);
    }
    overlay.append(box);
  }

  private renderLayers() {
    const layers = this.el("layers");
    layers.replaceChildren();
    for (const component of [...this.current().components].reverse()) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "layer";
      button.dataset.active = String(component.id === this.selectedId);
      button.innerHTML = `<small>${escape(component.role ?? component.type)}</small><span>${escape(component.name)}</span>`;
      button.addEventListener("click", () => {
        this.selectedId = component.id;
        this.renderPages();
        this.renderOverlay();
        this.renderLayers();
        this.renderProps();
      });
      layers.append(button);
    }
    if (!this.current().components.length) {
      const empty = document.createElement("p");
      empty.className = "layers-empty";
      empty.textContent = "No edits on this page yet.";
      layers.append(empty);
    }
  }

  private renderThumbs() {
    const thumbs = this.el("thumbs");
    thumbs.replaceChildren();
    this.doc.pages.forEach((page, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "thumb";
      button.dataset.active = String(index === this.pageIndex);
      button.style.background = page.background;
      button.style.aspectRatio = `${page.width} / ${page.height}`;
      const bitmap = page.sourceIndex >= 0 ? this.source?.cached(page.sourceIndex, page.rotation) : undefined;
      if (bitmap) {
        const img = document.createElement("img");
        img.src = bitmap.url;
        img.alt = "";
        img.draggable = false;
        button.append(img);
      }
      const label = document.createElement("span");
      label.textContent = `${index + 1}`;
      button.append(label);
      button.title = page.name;
      button.addEventListener("click", () => this.goToPage(index));
      thumbs.append(button);
    });
    thumbs.querySelector<HTMLElement>(".thumb[data-active='true']")?.scrollIntoView({
      inline: "nearest",
      block: "nearest",
    });
  }

  private renderProps() {
    const props = this.el("props");
    const selected = this.selected();
    this.onSelectionChange?.(selected, this.pageIndex);
    if (props.contains(document.activeElement) && document.activeElement?.matches("input, textarea, select")) {
      if (selected) this.syncPropValues(selected);
      return;
    }
    if (!selected) {
      const page = this.current();
      props.innerHTML = `
        <h2>Page ${this.pageIndex + 1}</h2>
        <div class="field"><label>Name</label><input id="page-name" value="${escape(page.name)}" /></div>
        <div class="field"><label>Size</label><div class="readout">${pageSizeLabel(page)}${page.sourceIndex >= 0 ? "" : " · blank"}</div></div>
        ${page.sourceIndex < 0 ? `<div class="field"><label>Background</label><input id="page-bg" type="color" value="${cssColorToHex(page.background)}" /></div>` : ""}
        <div class="prop-row">
          <button class="btn" id="page-rot-l" type="button" title="Rotate counter-clockwise">⟲ Rotate</button>
          <button class="btn" id="page-rot-r" type="button" title="Rotate clockwise">Rotate ⟳</button>
        </div>
        <div class="prop-row">
          <button class="btn" id="page-up" type="button" ${this.pageIndex === 0 ? "disabled" : ""}>Move up</button>
          <button class="btn" id="page-down" type="button" ${this.pageIndex === this.doc.pages.length - 1 ? "disabled" : ""}>Move down</button>
        </div>
        <div class="prop-row">
          <button class="btn" id="page-dup" type="button">Duplicate</button>
          <button class="btn danger" id="page-del" type="button" ${this.doc.pages.length <= 1 ? "disabled" : ""}>Delete page</button>
        </div>
        <div class="field"><label>Document title</label><input id="doc-name" value="${escape(this.doc.title)}" /></div>
        <h2 class="props-sub">Document</h2>
        <div class="prop-row">
          <button class="btn" id="doc-split" type="button" title="Two files: pages 1-${this.pageIndex + 1} and the rest" ${this.pageIndex >= this.doc.pages.length - 1 ? "disabled" : ""}>Split after this page</button>
        </div>
        <div class="prop-row">
          <button class="btn" id="doc-merge" type="button" title="Append the pages of another PDF">Merge PDF…</button>
        </div>
        <div class="prop-row">
          <select id="doc-compress-level" aria-label="Compression level">
            <option value="light">Light</option>
            <option value="medium" selected>Medium</option>
            <option value="strong">Strong</option>
          </select>
          <button class="btn" id="doc-compress" type="button" title="Smaller file: images are downsampled and re-encoded">Compress</button>
        </div>
        <p class="empty-props">Add text, images, highlights, a whiteout or your <b>signature</b> (S) from the toolbar. Use <b>Edit text</b> (E) to click a line of the original and rewrite it. Click a layer to change it; double-click text to edit.</p>
      `;
      this.bindField("page-name", (value) => {
        this.current().name = value;
        this.commit("Renamed page");
      });
      this.bindField(
        "page-bg",
        (value) => {
          this.current().background = value;
          this.commit("Page background");
        },
        "input",
      );
      this.bindField("doc-name", (value) => {
        this.doc.title = value;
        this.commit("Renamed document");
      });
      props.querySelector("#page-rot-l")?.addEventListener("click", () => this.rotatePage(-90));
      props.querySelector("#page-rot-r")?.addEventListener("click", () => this.rotatePage(90));
      props.querySelector("#page-up")?.addEventListener("click", () => this.movePage(-1));
      props.querySelector("#page-down")?.addEventListener("click", () => this.movePage(1));
      props.querySelector("#page-dup")?.addEventListener("click", () => this.duplicatePage());
      props.querySelector("#page-del")?.addEventListener("click", () => this.deletePage());
      props.querySelector("#doc-split")?.addEventListener("click", () => this.onAction?.({ kind: "split", afterPage: this.pageIndex + 1 }));
      props.querySelector("#doc-merge")?.addEventListener("click", () => this.onAction?.({ kind: "merge" }));
      props.querySelector("#doc-compress")?.addEventListener("click", () => {
        const level = props.querySelector<HTMLSelectElement>("#doc-compress-level")?.value as "light" | "medium" | "strong" | undefined;
        this.onAction?.({ kind: "compress", level: level ?? "medium" });
      });
      return;
    }

    const kind = selected.role ?? selected.type;
    props.innerHTML = `
      <h2>${escape(kind)}</h2>
      <div class="xywh">
        ${numField("X", "prop-x", selected.x)}
        ${numField("Y", "prop-y", selected.y)}
        ${numField("W", "prop-w", selected.width)}
        ${numField("H", "prop-h", selected.height)}
      </div>
      <div class="field"><label>Name</label><input id="prop-name" value="${escape(selected.name)}" /></div>
      <div class="field"><label>Opacity</label><input id="prop-opacity" type="range" min="0" max="1" step="0.05" value="${selected.opacity}" /></div>
      ${
        selected.type === "text"
          ? `
        <div class="field"><label>Text</label><textarea id="prop-text">${escape(selected.text ?? "")}</textarea></div>
        <div class="xywh">
          ${numField("Size", "prop-size", selected.fontSize ?? 12, 0.5)}
          <div class="field"><label>Weight</label>
            <select id="prop-weight">
              <option value="400" ${(selected.fontWeight ?? 400) < 600 ? "selected" : ""}>Regular</option>
              <option value="700" ${(selected.fontWeight ?? 400) >= 600 ? "selected" : ""}>Bold</option>
            </select>
          </div>
        </div>
        <div class="field"><label>Color</label><input id="prop-color" type="color" value="${cssColorToHex(selected.color ?? "#111111")}" /></div>
        <div class="field"><label>Align</label>
          <select id="prop-align">
            <option value="left" ${selected.textAlign === "left" ? "selected" : ""}>Left</option>
            <option value="center" ${selected.textAlign === "center" ? "selected" : ""}>Center</option>
            <option value="right" ${selected.textAlign === "right" ? "selected" : ""}>Right</option>
          </select>
        </div>
        <p class="hint">Exported in Helvetica (regular/bold), the closest font a PDF always has.</p>`
          : ""
      }
      ${
        selected.type === "image" && selected.role === "signature"
          ? `
        <button class="btn" id="prop-resign" type="button">Replace signature</button>
        <p class="hint">Drag the corners to resize. The signature is embedded as an image with a transparent background.</p>`
          : ""
      }
      ${
        selected.type === "image" && selected.role !== "signature"
          ? `
        <div class="field"><label>Fit</label>
          <select id="prop-fit">
            <option value="contain" ${selected.objectFit === "contain" ? "selected" : ""}>Contain</option>
            <option value="cover" ${selected.objectFit === "cover" ? "selected" : ""}>Cover</option>
            <option value="fill" ${selected.objectFit === "fill" ? "selected" : ""}>Stretch</option>
          </select>
        </div>
        <button class="btn" id="prop-file" type="button">Replace image</button>`
          : ""
      }
      ${
        selected.type === "rect"
          ? `
        <div class="field"><label>Fill</label><input id="prop-bg" type="color" value="${cssColorToHex(selected.background ?? "#ffffff")}" /></div>
        ${selected.role ? "" : numField("Radius", "prop-radius", selected.borderRadius ?? 0)}`
          : ""
      }
    `;

    const bindNum = (id: string, key: keyof Component) => {
      this.bindField(id, (value) => this.mutateSelected({ [key]: Number(value) } as Partial<Component>, undefined, true));
    };
    bindNum("prop-x", "x");
    bindNum("prop-y", "y");
    bindNum("prop-w", "width");
    bindNum("prop-h", "height");
    bindNum("prop-size", "fontSize");
    bindNum("prop-radius", "borderRadius");
    this.bindField("prop-name", (value) => this.mutateSelected({ name: value }));
    this.bindField("prop-opacity", (value) => this.mutateSelected({ opacity: Number(value) }, "Opacity"), "input");
    this.bindField(
      "prop-text",
      (value) => {
        this.mutateSelected({ text: value }, "Edited text", false);
        const node = this.textNode();
        if (node) node.textContent = value;
      },
      "input",
    );
    this.bindField("prop-weight", (value) => this.mutateSelected({ fontWeight: Number(value) }));
    this.bindField("prop-color", (value) => this.mutateSelected({ color: value }), "input");
    this.bindField("prop-align", (value) => this.mutateSelected({ textAlign: value as Component["textAlign"] }));
    this.bindField("prop-fit", (value) => this.mutateSelected({ objectFit: value as Component["objectFit"] }));
    this.bindField("prop-bg", (value) => this.mutateSelected({ background: value }), "input");
    props.querySelector("#prop-file")?.addEventListener("click", () => {
      this.pendingImageId = selected.id;
      this.el<HTMLInputElement>("file").click();
    });
    props.querySelector("#prop-resign")?.addEventListener("click", () => {
      void this.placeSignature(selected.x, selected.y, selected.id);
    });
  }

  private syncPropValues(selected: Component) {
    const values: Record<string, string | undefined> = {
      "prop-x": String(Math.round(selected.x)),
      "prop-y": String(Math.round(selected.y)),
      "prop-w": String(Math.round(selected.width)),
      "prop-h": String(Math.round(selected.height)),
      "prop-name": selected.name,
      "prop-text": selected.text,
      "prop-size": selected.fontSize != null ? String(Math.round(selected.fontSize * 2) / 2) : undefined,
    };
    for (const [id, value] of Object.entries(values)) {
      const field = this.root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`);
      if (!field || field === document.activeElement || value == null) continue;
      if (field.value !== value) field.value = value;
    }
  }


  // ---- find ----------------------------------------------------------------

  private bindFind() {
    this.optEl("find-btn")?.addEventListener("click", () => {
      if (this.findOpen) this.closeFind();
      else this.openFind();
    });
    const input = this.optEl<HTMLInputElement>("find-input");
    input?.addEventListener("input", () => {
      this.findQuery = input.value;
      void this.runFind(true);
    });
    input?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        this.stepFind(event.shiftKey ? -1 : 1);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeFind();
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        input.focus();
        input.select();
      }
    });
    this.optEl("find-prev")?.addEventListener("click", () => this.stepFind(-1));
    this.optEl("find-next")?.addEventListener("click", () => this.stepFind(1));
    this.optEl("find-close")?.addEventListener("click", () => this.closeFind());
  }

  private openFind() {
    this.findOpen = true;
    const input = this.optEl<HTMLInputElement>("find-input");
    if (input) {
      if (this.findQuery && input.value !== this.findQuery) input.value = this.findQuery;
      else this.findQuery = input.value;
    }
    this.renderFindUI();
    if (input) {
      input.focus();
      input.select();
    }
    if (this.findQuery.trim()) void this.runFind(true);
    else void this.ensureAllTextItems();
  }

  private closeFind(redraw = true) {
    this.findOpen = false;
    this.findSeq++;
    this.findMatches = [];
    this.findIndex = -1;
    this.renderFindUI();
    if (redraw) this.renderOverlay();
  }

  private renderFindUI() {
    const btn = this.optEl("find-btn");
    if (btn) {
      btn.classList.toggle("active", this.findOpen);
      btn.setAttribute("aria-pressed", String(this.findOpen));
      btn.setAttribute("aria-expanded", String(this.findOpen));
    }
    const bar = this.optEl("find-bar");
    if (bar) {
      bar.hidden = !this.findOpen;
      bar.classList.toggle("open", this.findOpen);
    }
    const total = this.findMatches.length;
    const active = total > 0 && this.findIndex >= 0 ? this.findIndex + 1 : 0;
    const count = this.optEl("find-count");
    if (count) {
      count.textContent = `${active} / ${total}`;
      count.dataset.empty = this.findQuery.trim().length > 0 && total === 0 ? "1" : "0";
    }
    const prev = this.optEl<HTMLButtonElement>("find-prev");
    if (prev) prev.disabled = total === 0;
    const next = this.optEl<HTMLButtonElement>("find-next");
    if (next) next.disabled = total === 0;
  }

  private async ensureAllTextItems() {
    if (!this.source) return;
    await Promise.all(this.doc.pages.map((page) => this.ensureTextItems(page)));
  }

  private async runFind(resetIndex: boolean) {
    const seq = ++this.findSeq;
    const query = this.findQuery;
    if (!query.trim()) {
      this.findMatches = [];
      this.findIndex = -1;
      this.renderFindUI();
      this.renderOverlay();
      return;
    }
    await this.ensureAllTextItems();
    if (seq !== this.findSeq || !this.findOpen) return;

    const matches = this.collectFindMatches(query);
    this.findMatches = matches;
    if (!matches.length) {
      this.findIndex = -1;
      this.renderFindUI();
      this.renderOverlay();
      return;
    }

    if (resetIndex || this.findIndex < 0) {
      const fromCurrent = matches.findIndex((m) => m.pageIndex >= this.pageIndex);
      this.findIndex = fromCurrent >= 0 ? fromCurrent : 0;
      this.focusFindMatch(this.findIndex);
    } else {
      this.findIndex = Math.min(this.findIndex, matches.length - 1);
      this.renderFindUI();
      this.renderOverlay();
    }
  }

  private stepFind(delta: 1 | -1) {
    if (!this.findMatches.length) return;
    const total = this.findMatches.length;
    this.findIndex = (this.findIndex + delta + total) % total;
    this.focusFindMatch(this.findIndex);
  }

  private focusFindMatch(index: number) {
    const match = this.findMatches[index];
    if (!match) return;
    const page = this.doc.pages[match.pageIndex];
    if (!page) return;
    this.focusPage(match.pageIndex);
    const viewport = this.el("viewport");
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    if (vw > 0 && vh > 0) {
      const stageX = (this.stageWidth() - page.width) / 2 + match.x;
      const stageY = this.pageTop(match.pageIndex) + match.y;
      const vx0 = this.panX + stageX * this.zoom;
      const vx1 = this.panX + (stageX + match.width) * this.zoom;
      const vy0 = this.panY + stageY * this.zoom;
      const vy1 = this.panY + (stageY + match.height) * this.zoom;
      const mx = Math.min(48, vw * 0.15);
      const my = Math.min(64, vh * 0.2);
      let moved = false;
      if (vx0 < mx || vx1 > vw - mx) {
        this.panX = vw / 2 - (stageX + match.width / 2) * this.zoom;
        moved = true;
      }
      if (vy0 < my || vy1 > vh - my) {
        this.panY = vh / 2 - (stageY + match.height / 2) * this.zoom;
        moved = true;
      }
      if (moved) {
        this.applyTransform();
        this.scheduleSharpen();
      }
    }
    this.renderFindUI();
    this.renderOverlay();
  }

  private collectFindMatches(query: string): FindMatch[] {
    const needle = query.toLowerCase();
    const results: FindMatch[] = [];
    for (let pageIndex = 0; pageIndex < this.doc.pages.length; pageIndex++) {
      const page = this.doc.pages[pageIndex]!;
      const pageMatches: FindMatch[] = [];

      const items = this.textItems.get(this.pageKey(page)) ?? [];
      const replacedIndices = new Set<number>();
      for (const component of page.components) {
        if (component.type !== "text" || !component.replaces) continue;
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < items.length; i++) {
          if (replacedIndices.has(i)) continue;
          const item = items[i]!;
          if (item.text !== component.replaces) continue;
          const dist = Math.hypot(item.x - component.x, item.y - component.y);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) replacedIndices.add(bestIdx);
      }

      for (let i = 0; i < items.length; i++) {
        if (replacedIndices.has(i)) continue;
        const item = items[i]!;
        const lower = item.text.toLowerCase();
        const weight = item.bold ? 700 : 400;
        const totalW = this.measureTextWidth(item.text, item.fontSize, weight, "Helvetica, Arial, sans-serif");
        let from = 0;
        while (from <= lower.length - needle.length) {
          const pos = lower.indexOf(needle, from);
          if (pos < 0) break;
          const startFrac =
            totalW > 0
              ? this.measureTextWidth(item.text.slice(0, pos), item.fontSize, weight, "Helvetica, Arial, sans-serif") / totalW
              : pos / Math.max(1, item.text.length);
          const endFrac =
            totalW > 0
              ? this.measureTextWidth(item.text.slice(0, pos + needle.length), item.fontSize, weight, "Helvetica, Arial, sans-serif") / totalW
              : (pos + needle.length) / Math.max(1, item.text.length);
          pageMatches.push({
            pageIndex,
            x: item.x + item.width * startFrac,
            y: item.y,
            width: Math.max(4, item.width * (endFrac - startFrac)),
            height: Math.max(4, item.height),
          });
          from = pos + Math.max(1, needle.length);
        }
      }

      for (const component of page.components) {
        if (component.type !== "text") continue;
        const text = component.text ?? "";
        if (!text) continue;
        const fontSize = component.fontSize ?? 12;
        const fontWeight = component.fontWeight ?? 400;
        const fontFamily = component.fontFamily ?? "Helvetica, Arial, sans-serif";
        const lineHeight = (component.lineHeight ?? 1.25) * fontSize;
        const pad = component.padding ?? 0;
        const maxWidth = Math.max(1, component.width - 2 * pad);
        const lines = this.wrapTextLines(text, maxWidth, fontSize, fontWeight, fontFamily);
        lines.forEach((line, lineIdx) => {
          if (!line) return;
          const lower = line.toLowerCase();
          const lineWidth = this.measureTextWidth(line, fontSize, fontWeight, fontFamily);
          let lx = component.x + pad;
          if (component.textAlign === "center") lx = component.x + (component.width - lineWidth) / 2;
          else if (component.textAlign === "right") lx = component.x + component.width - pad - lineWidth;
          const ly = component.y + pad + lineIdx * lineHeight;
          let from = 0;
          while (from <= lower.length - needle.length) {
            const pos = lower.indexOf(needle, from);
            if (pos < 0) break;
            const prefixW = this.measureTextWidth(line.slice(0, pos), fontSize, fontWeight, fontFamily);
            const matchW = this.measureTextWidth(line.slice(pos, pos + needle.length), fontSize, fontWeight, fontFamily);
            pageMatches.push({
              pageIndex,
              x: lx + prefixW,
              y: ly,
              width: Math.max(4, matchW),
              height: Math.max(fontSize, lineHeight),
            });
            from = pos + Math.max(1, needle.length);
          }
        });
      }

      pageMatches.sort((a, b) => a.y - b.y || a.x - b.x);
      results.push(...pageMatches);
    }
    return results;
  }

  private measureCtx(): CanvasRenderingContext2D | null {
    if (typeof document === "undefined") return null;
    if (!this.textMeasureCtx) {
      const canvas = document.createElement("canvas");
      this.textMeasureCtx = canvas.getContext("2d");
    }
    return this.textMeasureCtx;
  }

  private measureTextWidth(text: string, fontSize: number, fontWeight = 400, fontFamily = "Helvetica, Arial, sans-serif"): number {
    const ctx = this.measureCtx();
    if (!ctx) return text.length * fontSize * 0.55;
    ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
    return ctx.measureText(text).width;
  }

  private wrapTextLines(text: string, maxWidth: number, fontSize: number, fontWeight: number, fontFamily: string): string[] {
    const out: string[] = [];
    for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
      const words = paragraph.split(/(\s+)/).filter((w) => w.length);
      let line = "";
      for (const word of words) {
        const candidate = line + word;
        if (line && this.measureTextWidth(candidate.trimEnd(), fontSize, fontWeight, fontFamily) > maxWidth && word.trim()) {
          out.push(line.trimEnd());
          line = word.trimStart();
        } else {
          line = candidate;
        }
      }
      out.push(line.trimEnd());
    }
    return out;
  }

  // ---- watermark -----------------------------------------------------------

  private bindWatermark() {
    this.optEl("watermark-btn")?.addEventListener("click", () => {
      if (this.watermarkOpen) this.closeWatermarkPanel(true);
      else this.openWatermarkPanel();
    });
    const panel = this.optEl("watermark-panel");
    const fieldIds = ["watermark-text", "watermark-opacity", "watermark-size", "watermark-color", "watermark-angle"];
    for (const id of fieldIds) {
      const field = this.optEl(id);
      if (!field) continue;
      field.addEventListener("input", () => this.onWatermarkInput());
      field.addEventListener("change", () => this.onWatermarkInput());
    }
    panel?.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeWatermarkPanel(true);
      } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        this.applyWatermark();
      }
    });
    this.optEl("watermark-apply")?.addEventListener("click", () => this.applyWatermark());
    this.optEl("watermark-clear")?.addEventListener("click", () => this.clearWatermark());
    window.addEventListener("pointerdown", (event) => {
      if (!this.watermarkOpen) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      const panelEl = this.optEl("watermark-panel");
      const btnEl = this.optEl("watermark-btn");
      if (panelEl?.contains(target) || btnEl?.contains(target)) return;
      this.closeWatermarkPanel(true);
    });
  }

  private openWatermarkPanel() {
    this.finishTextEdit();
    this.watermarkOpen = true;
    const wm = this.doc.watermark;
    const textEl = this.optEl<HTMLInputElement | HTMLTextAreaElement>("watermark-text");
    const opacityEl = this.optEl<HTMLInputElement>("watermark-opacity");
    const sizeEl = this.optEl<HTMLInputElement>("watermark-size");
    const colorEl = this.optEl<HTMLInputElement>("watermark-color");
    const angleEl = this.optEl<HTMLInputElement>("watermark-angle");

    if (textEl) textEl.value = wm?.text ?? "";
    if (opacityEl) {
      const op = clampNumber(wm?.opacity ?? DEFAULT_WATERMARK.opacity, 0, 1, DEFAULT_WATERMARK.opacity);
      const max = Number(opacityEl.max);
      opacityEl.value = String(Number.isFinite(max) && max > 1 ? Math.round(op * max) : op);
    }
    if (sizeEl) sizeEl.value = String(clampNumber(wm?.fontSize ?? DEFAULT_WATERMARK.fontSize, 6, 300, DEFAULT_WATERMARK.fontSize));
    if (colorEl) colorEl.value = cssColorToHex(wm?.color ?? DEFAULT_WATERMARK.color);
    if (angleEl) angleEl.value = String(clampNumber(wm?.angle ?? DEFAULT_WATERMARK.angle, -180, 180, DEFAULT_WATERMARK.angle));

    this.watermarkDraft = wm ? { ...wm } : null;
    const panel = this.optEl("watermark-panel");
    if (panel) {
      panel.hidden = false;
      panel.classList.add("open");
    }
    this.syncWatermarkButton();
    if (textEl) {
      textEl.focus();
      textEl.select();
    }
  }

  private closeWatermarkPanel(restorePreview: boolean) {
    this.watermarkOpen = false;
    this.watermarkDraft = undefined;
    const panel = this.optEl("watermark-panel");
    if (panel) {
      panel.hidden = true;
      panel.classList.remove("open");
    }
    this.syncWatermarkButton();
    if (restorePreview) this.renderWatermarkOverlays();
  }

  private onWatermarkInput() {
    this.watermarkDraft = this.readWatermarkInputs();
    this.renderWatermarkOverlays();
  }

  private readWatermarkInputs(): WatermarkConfig | null {
    const textEl = this.optEl<HTMLInputElement | HTMLTextAreaElement>("watermark-text");
    const text = textEl?.value.trim() ?? "";
    if (!text) return null;

    const opacityEl = this.optEl<HTMLInputElement>("watermark-opacity");
    const sizeEl = this.optEl<HTMLInputElement>("watermark-size");
    const colorEl = this.optEl<HTMLInputElement>("watermark-color");
    const angleEl = this.optEl<HTMLInputElement>("watermark-angle");

    let opacity: number = DEFAULT_WATERMARK.opacity;
    if (opacityEl && opacityEl.value !== "") {
      const raw = Number(opacityEl.value);
      const max = Number(opacityEl.max);
      const normalized = Number.isFinite(max) && max > 1 ? raw / max : raw;
      opacity = clampNumber(normalized, 0, 1, DEFAULT_WATERMARK.opacity);
    }
    const rawSize = sizeEl && sizeEl.value !== "" ? Number(sizeEl.value) : NaN;
    const fontSize = clampNumber(rawSize, 6, 300, DEFAULT_WATERMARK.fontSize);
    const color = colorEl?.value?.trim() || DEFAULT_WATERMARK.color;
    const rawAngle = angleEl && angleEl.value !== "" ? Number(angleEl.value) : NaN;
    const angle = clampNumber(rawAngle, -180, 180, DEFAULT_WATERMARK.angle);
    return { text, opacity, fontSize, color, angle };
  }

  private applyWatermark() {
    const next = this.readWatermarkInputs();
    this.doc.watermark = next;
    this.closeWatermarkPanel(false);
    this.commit(next ? "Updated watermark" : "Cleared watermark");
  }

  private clearWatermark() {
    const textEl = this.optEl<HTMLInputElement | HTMLTextAreaElement>("watermark-text");
    if (textEl) textEl.value = "";
    this.doc.watermark = null;
    this.closeWatermarkPanel(false);
    this.commit("Cleared watermark");
  }

  private syncWatermarkButton() {
    const btn = this.optEl("watermark-btn");
    if (!btn) return;
    const hasWatermark = Boolean(this.doc.watermark?.text?.trim());
    btn.classList.toggle("active", this.watermarkOpen);
    btn.classList.toggle("has-watermark", hasWatermark);
    btn.dataset.active = String(this.watermarkOpen);
    btn.setAttribute("aria-expanded", String(this.watermarkOpen));
    btn.setAttribute("aria-pressed", String(this.watermarkOpen));
  }

  private activeWatermark(): WatermarkConfig | null {
    const wm = this.watermarkOpen && this.watermarkDraft !== undefined ? this.watermarkDraft : this.doc.watermark;
    if (!wm?.text?.trim()) return null;
    return wm;
  }

  private renderWatermarkOverlays() {
    const wm = this.activeWatermark();
    this.root.querySelectorAll<HTMLElement>(".page").forEach((pageEl) => {
      let overlay = pageEl.querySelector<HTMLElement>(".page-watermark");
      if (!wm) {
        overlay?.remove();
        return;
      }
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.className = "page-watermark";
        overlay.setAttribute("aria-hidden", "true");
        const textEl = document.createElement("div");
        textEl.className = "page-watermark-text";
        overlay.append(textEl);
        pageEl.append(overlay);
      }
      const textEl = overlay.querySelector<HTMLElement>(".page-watermark-text")!;
      const fontSize = clampNumber(wm.fontSize ?? DEFAULT_WATERMARK.fontSize, 6, 300, DEFAULT_WATERMARK.fontSize);
      const opacity = clampNumber(wm.opacity ?? DEFAULT_WATERMARK.opacity, 0, 1, DEFAULT_WATERMARK.opacity);
      const color = wm.color?.trim() || DEFAULT_WATERMARK.color;
      const angle = clampNumber(wm.angle ?? DEFAULT_WATERMARK.angle, -180, 180, DEFAULT_WATERMARK.angle);
      textEl.textContent = wm.text.trim();
      textEl.style.fontSize = `${fontSize}px`;
      textEl.style.opacity = String(opacity);
      textEl.style.color = color;
      textEl.style.transform = `rotate(${angle}deg)`;
      textEl.style.fontWeight = "700";
      textEl.style.fontFamily = "Helvetica, Arial, sans-serif";
      textEl.style.lineHeight = "1.2";
    });
  }

  private bindField(id: string, apply: (value: string) => void, eventName: "change" | "input" = "change") {
    const field = this.root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`#${id}`);
    field?.addEventListener(eventName, () => apply(field.value));
  }
}

function pageSizeLabel(page: Page): string {
  const mm = (pt: number) => Math.round(pt / 72 * 25.4);
  const named =
    Math.abs(page.width - 595.28) < 2 && Math.abs(page.height - 841.89) < 2
      ? "A4"
      : Math.abs(page.width - 841.89) < 2 && Math.abs(page.height - 595.28) < 2
        ? "A4 landscape"
        : Math.abs(page.width - 612) < 1 && Math.abs(page.height - 792) < 1
          ? "Letter"
          : null;
  return named ?? `${mm(page.width)}×${mm(page.height)} mm`;
}

function numField(label: string, id: string, value: number, step = 1): string {
  return `<div class="field"><label>${label}</label><input id="${id}" type="number" step="${step}" value="${Math.round(value * 2) / 2}" /></div>`;
}

function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function imageSize(src: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function resizeBox(origin: Component, handle: Handle, dx: number, dy: number, useGrid: boolean): Component {
  let { x, y, width, height } = origin;
  if (handle.includes("e")) width = origin.width + dx;
  if (handle.includes("s")) height = origin.height + dy;
  if (handle.includes("w")) {
    width = origin.width - dx;
    x = origin.x + dx;
  }
  if (handle.includes("n")) {
    height = origin.height - dy;
    y = origin.y + dy;
  }
  return { ...origin, x: snap(x, useGrid), y: snap(y, useGrid), width: Math.max(4, snap(width, useGrid)), height: Math.max(4, snap(height, useGrid)) };
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}
