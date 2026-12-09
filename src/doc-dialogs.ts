/**
 * Document-level modal dialogs (Header/Footer, Metadata, Crop Margins,
 * AcroForm Fields, Element Link, OCR) and client-side redaction/flattening
 * PNG rasterizer.
 */

import type {
  Component,
  CropBox,
  HeaderFooterConfig,
  Page,
  PdfDoc,
  PdfMetadata,
  Point,
} from "./types.ts";
import type { PdfFormFieldInfo } from "./pdf-forms.ts";
import type { PdfSource } from "./pdf-render.ts";

const CLOSE_ICON_SVG =
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>`;

type ModalHandle = {
  backdrop: HTMLElement;
  dialog: HTMLElement;
  body: HTMLElement;
  foot: HTMLElement;
  close: () => void;
};

function createModal(title: string, wide = false): ModalHandle {
  const backdrop = document.createElement("div");
  backdrop.className = "dialog-backdrop";

  const dialog = document.createElement("div");
  dialog.className = wide ? "dialog dialog-wide" : "dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");

  const titleId = `dlg-${Math.random().toString(36).slice(2, 9)}`;
  dialog.setAttribute("aria-labelledby", titleId);

  const head = document.createElement("header");
  head.className = "dialog-head";
  const h3 = document.createElement("h3");
  h3.id = titleId;
  h3.textContent = title;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn icon dialog-close";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.innerHTML = CLOSE_ICON_SVG;

  head.append(h3, closeBtn);

  const body = document.createElement("section");
  body.className = "dialog-body";

  const foot = document.createElement("footer");
  foot.className = "dialog-foot";

  dialog.append(head, body, foot);
  backdrop.append(dialog);
  document.body.append(backdrop);

  let closed = false;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeyDown, true);
    backdrop.remove();
  };

  closeBtn.addEventListener("click", close);
  backdrop.addEventListener("pointerdown", (event) => {
    if (event.target === backdrop) close();
  });
  document.addEventListener("keydown", onKeyDown, true);

  return { backdrop, dialog, body, foot, close };
}

function makeField(labelText: string, control: HTMLElement): HTMLElement {
  const wrap = document.createElement("label");
  wrap.className = "modal-field";
  const span = document.createElement("span");
  span.className = "modal-field-label";
  span.textContent = labelText;
  wrap.append(span, control);
  return wrap;
}

function makeInput(type: string, value: string, placeholder = ""): HTMLInputElement {
  const input = document.createElement("input");
  input.type = type;
  input.value = value;
  if (placeholder) input.placeholder = placeholder;
  return input;
}

export function openHeaderFooterModal(
  current: HeaderFooterConfig | null | undefined,
  onSave: (next: HeaderFooterConfig | null) => void,
): void {
  const modal = createModal("Header, Footer & Page Numbers");
  const cfg = current ?? {};

  const headerLeft = makeInput("text", cfg.headerLeft ?? "", "Left");
  const headerCenter = makeInput("text", cfg.headerCenter ?? "", "Center");
  const headerRight = makeInput("text", cfg.headerRight ?? "", "Right");

  const footerLeft = makeInput("text", cfg.footerLeft ?? "", "Left");
  const footerCenter = makeInput("text", cfg.footerCenter ?? "", "Center");
  const footerRight = makeInput("text", cfg.footerRight ?? "", "Right");

  const pageNumbers = document.createElement("input");
  pageNumbers.type = "checkbox";
  pageNumbers.checked = Boolean(cfg.pageNumbers);

  const startPage = makeInput("number", String(cfg.startPage ?? 1));
  startPage.min = "1";
  startPage.step = "1";

  const fontSize = makeInput("number", String(cfg.fontSize ?? 9));
  fontSize.min = "6";
  fontSize.max = "36";
  fontSize.step = "1";

  const color = makeInput("color", cfg.color ?? "#64748b");

  const headerGrid = document.createElement("div");
  headerGrid.className = "modal-form-grid cols-3";
  headerGrid.append(
    makeField("Header left", headerLeft),
    makeField("Header center", headerCenter),
    makeField("Header right", headerRight),
  );

  const footerGrid = document.createElement("div");
  footerGrid.className = "modal-form-grid cols-3";
  footerGrid.append(
    makeField("Footer left", footerLeft),
    makeField("Footer center", footerCenter),
    makeField("Footer right", footerRight),
  );

  const checkLabel = document.createElement("label");
  checkLabel.className = "modal-check";
  checkLabel.append(pageNumbers, document.createTextNode("Include automatic page numbers"));

  const optsGrid = document.createElement("div");
  optsGrid.className = "modal-form-grid cols-3";
  optsGrid.append(
    makeField("Start page", startPage),
    makeField("Font size (pt)", fontSize),
    makeField("Color", color),
  );

  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "Placeholders: {page}, {pages}, {date}, {title}";

  modal.body.append(headerGrid, footerGrid, checkLabel, optsGrid, hint);

  const spacer = document.createElement("span");
  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "btn ghost";
  clearBtn.textContent = "Clear";
  clearBtn.addEventListener("click", () => {
    onSave(null);
    modal.close();
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn ghost";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", modal.close);

  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "btn primary";
  applyBtn.textContent = "Apply";
  applyBtn.addEventListener("click", () => {
    const hl = headerLeft.value.trim();
    const hc = headerCenter.value.trim();
    const hr = headerRight.value.trim();
    const fl = footerLeft.value.trim();
    const fc = footerCenter.value.trim();
    const fr = footerRight.value.trim();
    const pn = pageNumbers.checked;

    if (!hl && !hc && !hr && !fl && !fc && !fr && !pn) {
      onSave(null);
      modal.close();
      return;
    }

    const sp = Math.max(1, Math.round(Number(startPage.value) || 1));
    const fs = Math.max(6, Math.min(36, Number(fontSize.value) || 9));
    onSave({
      ...(hl ? { headerLeft: hl } : {}),
      ...(hc ? { headerCenter: hc } : {}),
      ...(hr ? { headerRight: hr } : {}),
      ...(fl ? { footerLeft: fl } : {}),
      ...(fc ? { footerCenter: fc } : {}),
      ...(fr ? { footerRight: fr } : {}),
      pageNumbers: pn,
      startPage: sp,
      fontSize: fs,
      color: color.value || "#64748b",
    });
    modal.close();
  });

  actions.append(clearBtn, cancelBtn, applyBtn);
  modal.foot.append(spacer, actions);

  requestAnimationFrame(() => headerLeft.focus());
}

export function openMetadataModal(
  current: PdfMetadata | null | undefined,
  docTitle: string,
  onSave: (next: PdfMetadata | null) => void,
): void {
  const modal = createModal("PDF Metadata");
  const meta = current ?? {};

  const titleInput = makeInput("text", meta.title ?? "", docTitle);
  const authorInput = makeInput("text", meta.author ?? "", "Author name");
  const subjectInput = makeInput("text", meta.subject ?? "", "Document subject");
  const keywordsInput = makeInput("text", meta.keywords ?? "", "invoice, finance, 2026");

  const grid = document.createElement("div");
  grid.className = "modal-form-grid";
  grid.append(
    makeField("Title", titleInput),
    makeField("Author", authorInput),
    makeField("Subject", subjectInput),
    makeField("Keywords (comma-separated)", keywordsInput),
  );
  modal.body.append(grid);

  const spacer = document.createElement("span");
  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "btn ghost";
  clearBtn.textContent = "Clear";
  clearBtn.addEventListener("click", () => {
    onSave(null);
    modal.close();
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn ghost";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", modal.close);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn primary";
  saveBtn.textContent = "Save";
  saveBtn.addEventListener("click", () => {
    const title = titleInput.value.trim();
    const author = authorInput.value.trim();
    const subject = subjectInput.value.trim();
    const keywords = keywordsInput.value.trim();

    if (!title && !author && !subject && !keywords) {
      onSave(null);
    } else {
      onSave({
        ...(title ? { title } : {}),
        ...(author ? { author } : {}),
        ...(subject ? { subject } : {}),
        ...(keywords ? { keywords } : {}),
      });
    }
    modal.close();
  });

  actions.append(clearBtn, cancelBtn, saveBtn);
  modal.foot.append(spacer, actions);

  requestAnimationFrame(() => titleInput.focus());
}

export function openCropModal(
  page: Page,
  totalPages: number,
  onSave: (cropBox: CropBox | null, scope: "current" | "all") => void,
): void {
  const modal = createModal("Crop Margins");
  const box = page.cropBox;
  const round2 = (n: number) => Math.round(n * 100) / 100;

  const initTop = box ? round2(box.y) : 0;
  const initLeft = box ? round2(box.x) : 0;
  const initRight = box ? round2(page.width - (box.x + box.width)) : 0;
  const initBottom = box ? round2(page.height - (box.y + box.height)) : 0;

  const topInput = makeInput("number", String(initTop));
  const rightInput = makeInput("number", String(initRight));
  const bottomInput = makeInput("number", String(initBottom));
  const leftInput = makeInput("number", String(initLeft));
  for (const inp of [topInput, rightInput, bottomInput, leftInput]) {
    inp.min = "0";
    inp.step = "1";
  }

  const grid = document.createElement("div");
  grid.className = "modal-form-grid cols-2";
  grid.append(
    makeField("Top trim (pt)", topInput),
    makeField("Right trim (pt)", rightInput),
    makeField("Bottom trim (pt)", bottomInput),
    makeField("Left trim (pt)", leftInput),
  );

  const readout = document.createElement("p");
  readout.className = "hint";

  const errorEl = document.createElement("p");
  errorEl.className = "modal-error";
  errorEl.hidden = true;

  modal.body.append(grid, readout, errorEl);

  const spacer = document.createElement("span");
  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "btn ghost";
  resetBtn.textContent = "Reset";
  resetBtn.addEventListener("click", () => {
    onSave(null, "current");
    modal.close();
  });

  const applyCurrentBtn = document.createElement("button");
  applyCurrentBtn.type = "button";
  applyCurrentBtn.className = "btn primary";
  applyCurrentBtn.textContent = "Apply to this page";

  let applyAllBtn: HTMLButtonElement | null = null;
  if (totalPages > 1) {
    applyAllBtn = document.createElement("button");
    applyAllBtn.type = "button";
    applyAllBtn.className = "btn";
    applyAllBtn.textContent = "Apply to all pages";
  }

  const compute = (): { valid: boolean; cropBox: CropBox | null } => {
    const t = Number(topInput.value) || 0;
    const r = Number(rightInput.value) || 0;
    const b = Number(bottomInput.value) || 0;
    const l = Number(leftInput.value) || 0;
    const remW = page.width - l - r;
    const remH = page.height - t - b;
    readout.textContent = `Resulting size: ${Math.max(0, round2(remW))} × ${Math.max(0, round2(remH))} pt`;

    if (t < 0 || r < 0 || b < 0 || l < 0) {
      errorEl.textContent = "Margins cannot be negative.";
      errorEl.hidden = false;
      return { valid: false, cropBox: null };
    }
    if (remW < 24 || remH < 24) {
      errorEl.textContent = "Remaining page width and height must be at least 24 pt.";
      errorEl.hidden = false;
      return { valid: false, cropBox: null };
    }
    errorEl.hidden = true;
    if (t === 0 && r === 0 && b === 0 && l === 0) {
      return { valid: true, cropBox: null };
    }
    return {
      valid: true,
      cropBox: { x: l, y: t, width: remW, height: remH },
    };
  };

  const refresh = () => {
    const { valid } = compute();
    applyCurrentBtn.disabled = !valid;
    if (applyAllBtn) applyAllBtn.disabled = !valid;
  };

  for (const inp of [topInput, rightInput, bottomInput, leftInput]) {
    inp.addEventListener("input", refresh);
  }
  refresh();

  applyCurrentBtn.addEventListener("click", () => {
    const { valid, cropBox } = compute();
    if (!valid) return;
    onSave(cropBox, "current");
    modal.close();
  });

  if (applyAllBtn) {
    applyAllBtn.addEventListener("click", () => {
      const { valid, cropBox } = compute();
      if (!valid) return;
      onSave(cropBox, "all");
      modal.close();
    });
  }

  actions.append(resetBtn, applyCurrentBtn);
  if (applyAllBtn) actions.append(applyAllBtn);
  modal.foot.append(spacer, actions);

  requestAnimationFrame(() => topInput.focus());
}

export function openFormsModal(
  fields: PdfFormFieldInfo[],
  formValues: Record<string, string | boolean>,
  flattenForms: boolean,
  onApply: (values: Record<string, string | boolean>, flatten: boolean) => void,
  onJumpToField?: (field: PdfFormFieldInfo) => void,
): void {
  const modal = createModal("Form Fields", true);
  const getters: Array<() => [string, string | boolean]> = [];

  if (fields.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-props";
    empty.textContent = "No interactive AcroForm fields found in this PDF.";
    modal.body.append(empty);
  } else {
    const list = document.createElement("div");
    list.className = "modal-form-grid";

    for (const field of fields) {
      const row = document.createElement("div");
      row.className = "form-field-row";

      const top = document.createElement("div");
      top.className = "modal-row";

      const nameWrap = document.createElement("span");
      nameWrap.className = "form-field-name";
      nameWrap.textContent = field.name;

      const badge = document.createElement("span");
      badge.className = "form-type-badge";
      badge.textContent = field.readOnly ? `${field.type} · read-only` : field.type;

      top.append(nameWrap, badge);

      if (onJumpToField && field.widgets.length > 0) {
        const locateBtn = document.createElement("button");
        locateBtn.type = "button";
        locateBtn.className = "btn ghost form-locate-btn";
        locateBtn.textContent = "Locate";
        locateBtn.addEventListener("click", () => onJumpToField(field));
        top.append(locateBtn);
      }

      const rawCurrent =
        formValues[field.name] !== undefined ? formValues[field.name] : field.value;
      const currentVal = Array.isArray(rawCurrent) ? (rawCurrent[0] ?? "") : rawCurrent;

      let control: HTMLElement;
      if (field.type === "checkbox") {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked =
          typeof currentVal === "boolean"
            ? currentVal
            : /^(true|yes|on|1)$/i.test(String(currentVal).trim());
        if (field.readOnly) cb.disabled = true;
        const wrap = document.createElement("label");
        wrap.className = "modal-check";
        wrap.append(cb, document.createTextNode(cb.checked ? "Checked" : "Unchecked"));
        cb.addEventListener("change", () => {
          wrap.lastChild!.textContent = cb.checked ? "Checked" : "Unchecked";
        });
        control = wrap;
        if (!field.readOnly) getters.push(() => [field.name, cb.checked]);
      } else if (
        field.type === "dropdown" ||
        field.type === "optionList" ||
        field.type === "radio"
      ) {
        const sel = document.createElement("select");
        const strVal = String(currentVal ?? "");
        const options = field.options ?? [];
        if (!strVal || !options.includes(strVal)) {
          const emptyOpt = document.createElement("option");
          emptyOpt.value = "";
          emptyOpt.textContent = strVal ? strVal : "— Select —";
          sel.append(emptyOpt);
        }
        for (const optVal of options) {
          const opt = document.createElement("option");
          opt.value = optVal;
          opt.textContent = optVal;
          sel.append(opt);
        }
        sel.value = options.includes(strVal) ? strVal : "";
        if (field.readOnly) sel.disabled = true;
        control = sel;
        if (!field.readOnly) getters.push(() => [field.name, sel.value]);
      } else if (field.multiline) {
        const ta = document.createElement("textarea");
        ta.rows = 2;
        ta.value = String(currentVal ?? "");
        if (field.maxLength !== undefined) ta.maxLength = field.maxLength;
        if (field.readOnly) ta.disabled = true;
        control = ta;
        if (!field.readOnly) getters.push(() => [field.name, ta.value]);
      } else {
        const inp = makeInput("text", String(currentVal ?? ""));
        if (field.maxLength !== undefined) inp.maxLength = field.maxLength;
        if (field.readOnly) inp.disabled = true;
        control = inp;
        if (!field.readOnly) getters.push(() => [field.name, inp.value]);
      }

      row.append(top, control);
      list.append(row);
    }

    modal.body.append(list);
  }

  const flattenCb = document.createElement("input");
  flattenCb.type = "checkbox";
  flattenCb.checked = flattenForms;
  const flattenLabel = document.createElement("label");
  flattenLabel.className = "modal-check";
  flattenLabel.append(flattenCb, document.createTextNode("Flatten form fields on export"));
  modal.body.append(flattenLabel);

  const spacer = document.createElement("span");
  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn ghost";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", modal.close);

  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "btn primary";
  applyBtn.textContent = "Apply";
  applyBtn.addEventListener("click", () => {
    const nextValues: Record<string, string | boolean> = { ...formValues };
    for (const get of getters) {
      const [key, val] = get();
      nextValues[key] = val;
    }
    onApply(nextValues, flattenCb.checked);
    modal.close();
  });

  actions.append(cancelBtn, applyBtn);
  modal.foot.append(spacer, actions);
}

export function openLinkModal(
  currentLink: string | undefined,
  onSave: (link: string | undefined) => void,
): void {
  const modal = createModal("Edit Link");
  const urlInput = makeInput("url", currentLink ?? "", "https://example.com or mailto:...");

  const errorEl = document.createElement("p");
  errorEl.className = "modal-error";
  errorEl.hidden = true;

  modal.body.append(makeField("Link URL", urlInput), errorEl);

  const spacer = document.createElement("span");
  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "btn ghost";
  removeBtn.textContent = "Remove Link";
  removeBtn.hidden = !currentLink;
  removeBtn.addEventListener("click", () => {
    onSave(undefined);
    modal.close();
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn ghost";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", modal.close);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn primary";
  saveBtn.textContent = "Save";

  const submit = () => {
    const raw = urlInput.value.trim();
    if (!raw) {
      onSave(undefined);
      modal.close();
      return;
    }
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "mailto:") {
        errorEl.textContent = "URL must start with http://, https://, or mailto:.";
        errorEl.hidden = false;
        return;
      }
      errorEl.hidden = true;
      onSave(raw);
      modal.close();
    } catch {
      errorEl.textContent = "Please enter a valid URL (e.g. https://example.com).";
      errorEl.hidden = false;
    }
  };

  saveBtn.addEventListener("click", submit);
  urlInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });
  urlInput.addEventListener("input", () => {
    errorEl.hidden = true;
  });

  actions.append(removeBtn, cancelBtn, saveBtn);
  modal.foot.append(spacer, actions);

  requestAnimationFrame(() => urlInput.focus());
}

const OCR_LANGUAGE_LABELS: Record<string, string> = {
  eng: "English (eng)",
  deu: "German (deu)",
  fra: "French (fra)",
  spa: "Spanish (spa)",
  ita: "Italian (ita)",
  "eng+deu": "English + German (eng+deu)",
};

export function openOcrModal(
  scannedPages: number[],
  totalPages: number,
  availableLanguages: string[],
  onRun: (opts: { lang: string; pages?: number[]; force: boolean }) => Promise<void>,
): void {
  const modal = createModal("Make Searchable (OCR)");

  const langs = availableLanguages.length > 0 ? [...availableLanguages] : ["eng"];
  if (langs.includes("eng") && langs.includes("deu") && !langs.includes("eng+deu")) {
    langs.push("eng+deu");
  }

  const langSelect = document.createElement("select");
  for (const code of langs) {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = OCR_LANGUAGE_LABELS[code] ?? code;
    langSelect.append(opt);
  }

  const scopeWrap = document.createElement("div");
  scopeWrap.className = "modal-form-grid";
  const scopeLabel = document.createElement("span");
  scopeLabel.className = "modal-field-label";
  scopeLabel.textContent = "Pages";
  scopeWrap.append(scopeLabel);

  const hasScanned = scannedPages.length > 0;
  const scannedRadio = document.createElement("input");
  scannedRadio.type = "radio";
  scannedRadio.name = "ocr-scope";
  scannedRadio.value = "scanned";
  scannedRadio.checked = hasScanned;
  scannedRadio.disabled = !hasScanned;

  const allRadio = document.createElement("input");
  allRadio.type = "radio";
  allRadio.name = "ocr-scope";
  allRadio.value = "all";
  allRadio.checked = !hasScanned;

  if (hasScanned) {
    const lblScanned = document.createElement("label");
    lblScanned.className = "modal-check";
    lblScanned.append(
      scannedRadio,
      document.createTextNode(`Scanned pages only (${scannedPages.length})`),
    );
    scopeWrap.append(lblScanned);
  }

  const lblAll = document.createElement("label");
  lblAll.className = "modal-check";
  lblAll.append(allRadio, document.createTextNode(`All pages (${totalPages})`));
  scopeWrap.append(lblAll);

  const errorEl = document.createElement("p");
  errorEl.className = "modal-error";
  errorEl.hidden = true;

  modal.body.append(makeField("OCR language", langSelect), scopeWrap, errorEl);

  const spacer = document.createElement("span");
  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn ghost";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", modal.close);

  const runBtn = document.createElement("button");
  runBtn.type = "button";
  runBtn.className = "btn primary";
  runBtn.textContent = "Run OCR";

  runBtn.addEventListener("click", async () => {
    const useAll = allRadio.checked;
    runBtn.disabled = true;
    runBtn.textContent = "Running OCR…";
    errorEl.hidden = true;
    try {
      await onRun({
        lang: langSelect.value || "eng",
        pages: useAll ? undefined : scannedPages,
        force: useAll,
      });
      modal.close();
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
      errorEl.hidden = false;
      runBtn.disabled = false;
      runBtn.textContent = "Run OCR";
    }
  });

  actions.append(cancelBtn, runBtn);
  modal.foot.append(spacer, actions);

  requestAnimationFrame(() => langSelect.focus());
}

/* ==== Client-side redaction & flattening PNG rasterizer ==== */

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load image for rasterization"));
    img.src = src;
  });
}

function parseBorder(border: string | undefined): { width: number; color: string } | null {
  if (!border || border === "none") return null;
  const match = border.match(/^\s*([\d.]+)\s*px\s+\S+\s+(.+?)\s*$/i);
  if (!match) return null;
  const width = Number(match[1]);
  if (!(width > 0)) return null;
  return { width, color: match[2]! };
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (radius <= 0) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!para) {
      out.push("");
      continue;
    }
    const words = para.split(" ");
    let line = words[0] ?? "";
    for (let i = 1; i < words.length; i++) {
      const candidate = `${line} ${words[i]}`;
      if (ctx.measureText(candidate).width <= maxWidth) {
        line = candidate;
      } else {
        out.push(line);
        line = words[i]!;
      }
    }
    out.push(line);
  }
  return out;
}

function resolveArrowPoints(c: Component): Point[] {
  if (c.points && c.points.length >= 2) {
    return c.points.map((p) => ({ x: c.x + p.x, y: c.y + p.y }));
  }
  const endX = c.x2 !== undefined ? c.x2 : c.x + c.width;
  const endY = c.y2 !== undefined ? c.y2 : c.y + c.height / 2;
  const startY = c.x2 !== undefined || c.y2 !== undefined ? c.y : c.y + c.height / 2;
  return [
    { x: c.x, y: startY },
    { x: endX, y: endY },
  ];
}

async function drawComponent(ctx: CanvasRenderingContext2D, c: Component): Promise<void> {
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, c.opacity ?? 1));
  if (c.blend === "multiply") {
    ctx.globalCompositeOperation = "multiply";
  }

  if (c.type === "rect") {
    traceRoundedRect(ctx, c.x, c.y, c.width, c.height, c.borderRadius ?? 0);
    if (c.background && c.background !== "transparent") {
      ctx.fillStyle = c.background;
      ctx.fill();
    }
    const border = parseBorder(c.border);
    if (border) {
      ctx.strokeStyle = border.color;
      ctx.lineWidth = border.width;
      ctx.stroke();
    }
  } else if (c.type === "text") {
    if ((c.background && c.background !== "transparent") || c.border) {
      traceRoundedRect(ctx, c.x, c.y, c.width, c.height, c.borderRadius ?? 0);
      if (c.background && c.background !== "transparent") {
        ctx.fillStyle = c.background;
        ctx.fill();
      }
      const border = parseBorder(c.border);
      if (border) {
        ctx.strokeStyle = border.color;
        ctx.lineWidth = border.width;
        ctx.stroke();
      }
    }
    const text = c.text ?? "";
    if (text) {
      const pad = c.padding ?? 0;
      const fontSize = c.fontSize ?? 12;
      const fontWeight = c.fontWeight ?? 400;
      const fontFamily = c.fontFamily || "Helvetica, Arial, sans-serif";
      const lineHeight = fontSize * (c.lineHeight ?? 1.25);
      const maxWidth = Math.max(1, c.width - pad * 2);

      ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
      ctx.fillStyle = c.color || "#111111";
      ctx.textBaseline = "top";
      ctx.textAlign = c.textAlign ?? "left";

      const lines = wrapLines(ctx, text, maxWidth);
      const textX =
        c.textAlign === "center"
          ? c.x + c.width / 2
          : c.textAlign === "right"
            ? c.x + c.width - pad
            : c.x + pad;

      lines.forEach((line, idx) => {
        ctx.fillText(line, textX, c.y + pad + idx * lineHeight);
      });
    }
  } else if (c.type === "image" && c.src) {
    try {
      const img = await loadImage(c.src);
      const iw = img.naturalWidth || c.width;
      const ih = img.naturalHeight || c.height;
      const fit = c.objectFit ?? "contain";

      if (fit === "fill") {
        ctx.drawImage(img, c.x, c.y, c.width, c.height);
      } else if (fit === "cover") {
        const scale = Math.max(c.width / iw, c.height / ih);
        const sw = c.width / scale;
        const sh = c.height / scale;
        const sx = (iw - sw) / 2;
        const sy = (ih - sh) / 2;
        ctx.drawImage(img, sx, sy, sw, sh, c.x, c.y, c.width, c.height);
      } else {
        const scale = Math.min(c.width / iw, c.height / ih);
        const dw = iw * scale;
        const dh = ih * scale;
        const dx = c.x + (c.width - dw) / 2;
        const dy = c.y + (c.height - dh) / 2;
        ctx.drawImage(img, dx, dy, dw, dh);
      }
    } catch {
      // Skip broken image
    }
  } else if (c.type === "arrow") {
    const pts = resolveArrowPoints(c);
    if (pts.length >= 2) {
      const strokeWidth = c.strokeWidth ?? 2.5;
      const color = c.color || "#dc2626";
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = strokeWidth;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      ctx.beginPath();
      ctx.moveTo(pts[0]!.x, pts[0]!.y);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i]!.x, pts[i]!.y);
      }
      ctx.stroke();

      if (c.arrowhead !== false) {
        const tail = pts[pts.length - 2]!;
        const tip = pts[pts.length - 1]!;
        const angle = Math.atan2(tip.y - tail.y, tip.x - tail.x);
        const headLen = Math.max(8, strokeWidth * 3.5);
        const spread = Math.PI / 6;
        ctx.beginPath();
        ctx.moveTo(tip.x, tip.y);
        ctx.lineTo(
          tip.x - headLen * Math.cos(angle - spread),
          tip.y - headLen * Math.sin(angle - spread),
        );
        ctx.lineTo(
          tip.x - headLen * Math.cos(angle + spread),
          tip.y - headLen * Math.sin(angle + spread),
        );
        ctx.closePath();
        ctx.fill();
      }
    }
  } else if (c.type === "pen") {
    const pts = c.points ?? [];
    if (pts.length > 0) {
      const strokeWidth = c.strokeWidth ?? 2;
      const color = c.color || "#111111";
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = strokeWidth;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(c.x + pts[0]!.x, c.y + pts[0]!.y, strokeWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(c.x + pts[0]!.x, c.y + pts[0]!.y);
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(c.x + pts[i]!.x, c.y + pts[i]!.y);
        }
        ctx.stroke();
      }
    }
  }

  ctx.restore();
}

export async function renderRedactedDocPngs(
  doc: PdfDoc,
  source: PdfSource | null,
  opts?: { flattenAll?: boolean },
): Promise<Record<number, string>> {
  const result: Record<number, string> = {};
  const scale = 2;

  for (let pageIndex = 0; pageIndex < doc.pages.length; pageIndex++) {
    const page = doc.pages[pageIndex]!;
    const hasWhiteout = page.components.some((c) => c.role === "whiteout");
    if (!hasWhiteout && !opts?.flattenAll) continue;

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(page.width * scale));
    canvas.height = Math.max(1, Math.round(page.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;

    ctx.fillStyle = page.background || "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (page.sourceIndex >= 0 && source) {
      try {
        const bitmap = await source.render(page.sourceIndex, page.rotation, scale);
        const bgImg = await loadImage(bitmap.url);
        ctx.drawImage(bgImg, 0, 0, canvas.width, canvas.height);
      } catch {
        // Keep solid background if source render fails
      }
    }

    ctx.save();
    ctx.scale(scale, scale);
    for (const component of page.components) {
      await drawComponent(ctx, component);
    }
    ctx.restore();

    const dataUrl = canvas.toDataURL("image/png");
    result[pageIndex] = dataUrl.replace(/^data:image\/png;base64,/, "");
  }

  return result;
}
