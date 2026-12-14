#!/usr/bin/env python3
"""Fetch REAL scanned/photographed pages with ground truth from freely usable public sources and
turn them into image-only PDFs + corpus/real.manifest.json. Needs network, python3, pillow, reportlab, pyarrow.

Sources (licence recorded per item in the manifest):
  tesseract-ocr/test   Apache-2.0      eurotext.tif, phototest.tif (text only)           (committed: tiny)
  FUNSD (test split)   research/non-commercial use only (guillaumejaume.github.io/FUNSD) -> downloaded on demand, NOT committed
  XFUND val (de/fr/es/it) multilingual forms, see https://github.com/doc-analysis/XFUND (MIT per repo)   -> not committed
  CORD-v2 test         CC-BY-4.0 (naver-clova-ix/cord-v2 on Hugging Face), phone-photographed receipts -> not committed
  Wikisource           public-domain book/journal scans (Internet Archive via Commons) + proofread text (text-only GT, approximate)
  getomni-ai/ocr-benchmark  MIT (dataset card), 1000 scanned/photographed business documents with markdown GT   -> hold-out only

Everything downloaded is cached under corpus/_cache (gitignored). Usage: fetch_real.py [source ...]
--holdout: build the independent hold-out set instead (corpus/holdout/ + corpus/holdout.manifest.json). It uses other
pages of the same sources than the real corpus (no overlap with real.manifest.json), fixed indices / seeds only.
"""
import io, json, random, re, subprocess, sys, zipfile, urllib.parse, urllib.request, zlib
from pathlib import Path
from PIL import Image
from reportlab.pdfgen import canvas
from reportlab.lib.utils import ImageReader

HERE = Path(__file__).resolve().parent
CORPUS = HERE / "corpus"; CACHE = CORPUS / "_cache"
HOLDOUT = "--holdout" in sys.argv
ARGS = [a for a in sys.argv[1:] if a != "--holdout"]
OUT = CORPUS / ("holdout" if HOLDOUT else "real")
UA = "ocr-bench/0.1 (OCR benchmark corpus builder)"
MAXEDGE = 2300

def get(url, dest, min_size=1000):
    dest = Path(dest)
    if dest.exists() and dest.stat().st_size >= min_size: return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["curl", "-sL", "--fail", "-m", "900", "-A", UA, "-o", str(dest), url], check=True)
    return dest

def jget(url, params):
    import time
    u = url + "?" + urllib.parse.urlencode(params)
    for attempt in range(6):
        try:
            time.sleep(1.2)
            return json.load(urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": UA})))
        except urllib.error.HTTPError as e:
            if e.code != 429: raise
            time.sleep(3 * (attempt + 1))
    raise RuntimeError("rate limited")

def write_pdf(iid, img, dpi, words_px, extra, scale=1.0, gray=False, q=72):
    """img: PIL image; words_px: list of [text,x0,y0,x1,y1] in image pixels (or [text]). Returns manifest entry."""
    OUT.mkdir(parents=True, exist_ok=True)
    if HOLDOUT: iid = "ho_" + iid[len("real_"):]
    if max(img.size) > MAXEDGE:
        scale = MAXEDGE / max(img.size); img = img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS)
    else: scale = 1.0
    img = img.convert("L" if gray else "RGB")
    k = 72 / (dpi * scale) if False else 72 / (dpi)  # page size is defined by the ORIGINAL pixels at `dpi`
    W0, H0 = img.width / scale, img.height / scale
    Wp, Hp = W0 * 72 / dpi, H0 * 72 / dpi
    b = io.BytesIO(); img.save(b, "JPEG", quality=q, optimize=True)
    c = canvas.Canvas(str(OUT / f"{iid}.pdf"), pagesize=(Wp, Hp), invariant=1)
    c.drawImage(ImageReader(io.BytesIO(b.getvalue())), 0, 0, Wp, Hp); c.showPage(); c.save()
    words = []
    for w in words_px:
        if len(w) == 5: words.append([w[0]] + [round(v * 72 / dpi, 1) for v in w[1:]])
        else: words.append(w)
    e = dict(id=iid, file=f"{OUT.name}/{iid}.pdf", real=True, needs=[], lang=None)
    e.update({"orderMode": "strict", **extra}); e.update(
             pages=[dict(kind="scan", w=round(Wp, 1), h=round(Hp, 1), rot=0, dpi=dpi, words=words)])
    print(f"{iid:28s} {(OUT / (iid + '.pdf')).stat().st_size / 1024:6.0f} KB words={len(words)}", flush=True)
    return e

def box_of(b): return [b[0], b[1], b[2], b[3]]

# ------------------------------------------------------------------ tesseract test images
def src_tesseract():
    base = "https://raw.githubusercontent.com/tesseract-ocr/test/main/testing/"
    out = []
    for name, tier, dpi, desc in [("eurotext", "easy", 150, "Tesseract test image: multilingual (en/de/fr/it/es/pt) typewriter-style lines with symbols and accents"),
                                  ("phototest", "medium", 100, "Tesseract test image: photographed-style low-contrast English text")]:
        im = get(base + name + ".tif", CACHE / f"{name}.tif"); tx = get(base + name + ".txt", CACHE / f"{name}.txt", 50)
        img = Image.open(im).convert("L"); text = Path(tx).read_text(encoding="utf-8")
        words = [[w] for w in text.split()]
        out.append(write_pdf(f"real_tess_{name}", img, dpi, words, dict(category="real-clean", tier=tier, source="github.com/tesseract-ocr/test (testing/%s.tif)" % name,
                             licence="Apache-2.0", desc=desc, geometry=False), gray=True, q=85))
    return out

# ------------------------------------------------------------------ FUNSD
def geo_words(entries):
    ws = []
    for e in entries:
        for w in e.get("words", []):
            if w["text"].strip(): ws.append([w["text"].strip()] + box_of(w["box"]))
    return ws

def src_funsd():
    z = get("https://guillaumejaume.github.io/FUNSD/dataset.zip", CACHE / "funsd.zip", 10_000_000)
    zf = zipfile.ZipFile(z); names = sorted(n for n in zf.namelist() if n.startswith("dataset/testing_data/annotations/") and n.endswith(".json") and "/._" not in n)
    out = []
    for n in (names[3::6][:8] if HOLDOUT else names[::6][:8]):  # hold-out: the other residue class (no overlap)
        stem = Path(n).stem; ann = json.loads(zf.read(n))
        img = Image.open(io.BytesIO(zf.read(f"dataset/testing_data/images/{stem}.png"))).convert("L")
        out.append(write_pdf(f"real_funsd_{stem}", img, 100, geo_words(ann["form"]),
                  dict(category="real-form", tier="hard", source=f"FUNSD testing_data/{stem} (guillaumejaume.github.io/FUNSD)", licence="FUNSD: research/non-commercial use only (not redistributed in this repo)",
                       desc="Noisy scanned business form (tobacco-industry era), word boxes from FUNSD annotations", orderMode="geometric"), gray=True, q=80))
    return out

# ------------------------------------------------------------------ XFUND
def src_xfund():
    out = []
    for lang, need in [("de", []), ("fr", ["fra"]), ("es", ["spa"]), ("it", ["ita"])]:
        pick = [3, 12] if HOLDOUT else [0, 7]
        base = "https://github.com/doc-analysis/XFUND/releases/download/v1.0/"
        js = json.load(open(get(base + f"{lang}.val.json", CACHE / f"xfund-{lang}.val.json", 10000), encoding="utf-8"))
        zf = zipfile.ZipFile(get(base + f"{lang}.val.zip", CACHE / f"xfund-{lang}.val.zip", 1_000_000))
        for i in pick:
            doc = js["documents"][i]; fname = doc["img"]["fname"]
            member = next(n for n in zf.namelist() if n.endswith(fname))
            img = Image.open(io.BytesIO(zf.read(member))).convert("RGB")
            dpi = img.width / 8.27  # treat as A4-width scan
            out.append(write_pdf(f"real_xfund_{lang}_{i}", img, dpi, geo_words(doc["document"]),
                      dict(category="real-form", tier="medium", source=f"XFUND v1.0 {lang}.val doc {i} ({fname}) github.com/doc-analysis/XFUND", licence="XFUND (MIT per repo; images of fictitious filled forms)",
                           desc=f"Scanned form with typed answers, language={lang}", orderMode="geometric", needs=need, lang=({"fr": "fra", "es": "spa", "it": "ita"}.get(lang))), q=75))
    return out

# ------------------------------------------------------------------ CORD
def src_cord():
    import pyarrow.parquet as pq
    url = "https://huggingface.co/datasets/naver-clova-ix/cord-v2/resolve/main/data/test-00000-of-00001-9c204eb3f4e11791.parquet"
    p = get(url, CACHE / "cord-test.parquet", 100_000_000)
    pf = pq.ParquetFile(p); out = []; idx = 0; want = {5, 21, 30, 38, 47, 57} if HOLDOUT else {3, 11, 19, 27, 35, 44, 52, 61}
    for rg in range(pf.num_row_groups):
        t = pf.read_row_group(rg).to_pylist()
        for row in t:
            if idx in want:
                img = Image.open(io.BytesIO(row["image"]["bytes"])).convert("RGB"); gt = json.loads(row["ground_truth"])
                words = []
                for ln in gt["valid_line"]:
                    for w in ln["words"]:
                        q = w["quad"]; xs = [q[f"x{j}"] for j in (1, 2, 3, 4)]; ys = [q[f"y{j}"] for j in (1, 2, 3, 4)]
                        if w["text"].strip(): words.append([w["text"].strip(), min(xs), min(ys), max(xs), max(ys)])
                out.append(write_pdf(f"real_cord_{idx:02d}", img, 200, words,
                           dict(category="real-photo", tier="hard", source=f"CORD-v2 test[{idx}] huggingface.co/datasets/naver-clova-ix/cord-v2", licence="CC-BY-4.0 (Park et al., NAVER CLOVA)",
                                desc="Phone-photographed receipt (perspective, shadow, thermal print). GT covers only annotated menu/total lines (partial)", orderMode="geometric", gtPartial=True), q=72))
            idx += 1
        if idx > max(want): break
    return out

# ------------------------------------------------------------------ Wikisource
WS_FILES = [  # (commons file, first page to try, columns, tier, how many to keep)
    ("Popular Science Monthly Volume 1.djvu", 40, 1, "medium", 3),
    ("Popular Science Monthly Volume 30.djvu", 60, 2, "hard", 3),
    ("Encyclopædia Britannica, Eleventh Edition, Volume 1.djvu", 150, 2, "hard", 3),
]
def clean_wikitext(t):
    t = re.sub(r"<noinclude>(.*?)</noinclude>", lambda m: m.group(1) if "{{rh|" in m.group(1) or "{{running" in m.group(1) else "", t, flags=re.S)
    if re.search(r"<ref|\{\||<math|\[\[File|\[\[Image|<poem|\{\{(?!rh\||sc\||smaller\||larger\||c\||dhr|rule|hi|di)", t): return None
    t = re.sub(r"\{\{rh\|([^|{}]*)\|([^|{}]*)\|([^|{}]*)(?:\|[^{}]*)?\}\}", lambda m: " ".join(x for x in m.groups() if x.strip()) + "\n\n", t)
    for _ in range(3): t = re.sub(r"\{\{(?:sc|smaller|larger|c|hi|di)\|(?:[^|{}]*\|)?([^{}]*)\}\}", r"\1", t)
    t = re.sub(r"\{\{(?:dhr|rule)[^}]*\}\}", "", t)
    t = re.sub(r"<[^>]+>", "", t); t = re.sub(r"\[\[(?:[^|\]]*\|)?([^\]]*)\]\]", r"\1", t); t = t.replace("'''", "").replace("''", "")
    t = re.sub(r"\{\{[^}]*\}\}", "", t)
    t = re.sub(r"-\n(?=[a-z])", "", t)  # printed end-of-line hyphenation is joined in proofread text
    return re.sub(r"\s+", " ", t).strip()

# hold-out pages are pinned (found once by a search of the residue class first+3 mod 7; the search is not repeated so the build is deterministic).
# Encyclopaedia Britannica 11th ed. vol. 1 yielded no page with proofread quality >= 3 and >= 1500 chars in its search range, so it is absent.
WS_HOLDOUT_PAGES = {"Popular Science Monthly Volume 1.djvu": [99, 148], "Popular Science Monthly Volume 30.djvu": [70, 105]}

def src_wikisource():
    out = []
    for fname, first, cols, tier, want in WS_FILES:
        kept = 0; import time as _t; t_end = _t.time() + 150
        if HOLDOUT:
            pages = WS_HOLDOUT_PAGES.get(fname, [])
        else:
            pages = range(first, first + 400, 7)
        for pno in pages:
            if not HOLDOUT and (kept >= want or _t.time() > t_end): break
            title = f"Page:{fname}/{pno}"
            try:
                d = jget("https://en.wikisource.org/w/api.php", dict(action="query", titles=title, prop="revisions|proofread", rvprop="content|ids", rvslots="main", format="json"))
                pg = list(d["query"]["pages"].values())[0]
                if pg.get("proofread", {}).get("quality", 0) < 3: continue
                rev = pg["revisions"][0]; txt = clean_wikitext(rev["slots"]["main"]["*"])
                if not txt or len(txt) < 1500: continue
                kept += 1
                c = jget("https://commons.wikimedia.org/w/api.php", dict(action="query", titles="File:" + fname, prop="imageinfo", iiprop="url|extmetadata", iiurlwidth=1600, iiurlparam=f"page{pno}-1600px", format="json"))
                ii = list(c["query"]["pages"].values())[0]["imageinfo"][0]
                lic = ii["extmetadata"].get("LicenseShortName", {}).get("value", "Public domain")
                jp = get(ii["thumburl"], CACHE / f"ws-{re.sub('[^A-Za-z0-9]+', '_', fname)}-{pno}.jpg", 5000)
                img = Image.open(jp).convert("L")
                words = [[w] for w in txt.split()]
                out.append(write_pdf(f"real_ws_{re.sub('[^a-z0-9]+', '', fname.lower())[:14]}_{pno}", img, 200, words,
                           dict(category="real-book" if cols == 1 else "real-multicolumn", tier=tier,
                                source=f"en.wikisource.org {title} (rev {rev['revid']}); scan via Wikimedia Commons File:{fname} (Internet Archive)",
                                licence=f"{lic}; Wikisource transcription CC-BY-SA-4.0", desc=f"Historical printed page, {cols} column(s); proofread text with wiki markup stripped (approximate GT: running heads kept, end-of-line hyphenation joined)",
                                geometry=False, orderMode="strict" if cols == 1 else "columns"), gray=True, q=80))
            except Exception as ex:
                print("skip", title, type(ex).__name__, ex)
    return out

# ------------------------------------------------------------------ getomni-ai/ocr-benchmark (hold-out only)
OMNI_BASE = "https://huggingface.co/datasets/getomni-ai/ocr-benchmark/resolve/main/test/"
OMNI_PLAN = [  # (category, document formats, number of pages); selection is seeded, tier follows the dataset's quality label
    ("real-table", {"TABLE", "SCANNED_TABLE", "PHOTO_TABLE", "WEB_TABLE"}, 3),
    ("real-receipt", {"PHOTO_RECEIPT"}, 2),
    ("real-form", {"FORM", "SCANNED_FORM", "FORM_1040", "PETITION_FORM", "PATIENT_INTAKE", "BANK_CHECK"}, 3),
    ("real-business", {"SHIPPING_INVOICE", "DELIVERY_NOTE", "ACCOUNT_STATEMENT", "CREDIT_CARD_STATEMENT"}, 3),
    ("real-document", {"PATENT", "GLOSSARY", "COMMERCIAL_LEASE_AGREEMENT", "PROXY_VOTING", "EQUIPMENT_INSPECTION"}, 3),
]
OMNI_TIER = {"CLEAN": "easy", "HIGH_QUALITY": "medium", "LOW_QUALITY": "hard", "PHOTO": "hard"}

def md_to_text(md):
    """Markdown ground truth -> plain running text (table rules dropped, pipes and emphasis removed)."""
    out = []
    for ln in md.splitlines():
        s_ = ln.strip()
        if not s_ or re.fullmatch(r"\|?[\s:|-]*-{3,}[\s:|-]*", s_): continue  # blank or table separator row
        s_ = re.sub(r"^#+\s*", "", s_).replace("**", "").replace("`", "").replace("|", " ")
        out.append(s_)
    return re.sub(r"\s+", " ", " ".join(out)).strip()

def src_omni():
    rows = [json.loads(l) for l in open(get(OMNI_BASE + "metadata.jsonl", CACHE / "omni-metadata.jsonl", 1_000_000), encoding="utf-8")]
    out = []
    for cat, fmts, k in OMNI_PLAN:
        pool = []
        for r in rows:
            m = json.loads(r["metadata"]); fmt = (m.get("format") or "").strip(); q = m.get("documentQuality")
            if fmt in fmts and q in OMNI_TIER and r.get("true_markdown_output") and len(md_to_text(r["true_markdown_output"])) > 300:
                pool.append((r, fmt, q))
        pool.sort(key=lambda t: t[0]["file_name"])
        for r, fmt, q in random.Random(zlib.crc32(cat.encode())).sample(pool, k):
            fn = r["file_name"]; name = fn.replace("/", "_").rsplit(".", 1)[0]
            img = Image.open(get(OMNI_BASE + fn, CACHE / f"omni-{name}{Path(fn).suffix}", 5000)).convert("RGB")
            text = md_to_text(r["true_markdown_output"])
            # no pixel size or dpi is recorded: treat the page as A4 wide, like XFUND
            out.append(write_pdf(f"real_omni_{name}", img, img.width / 8.27, [[w] for w in text.split()],
                       dict(category=cat, tier=OMNI_TIER[q], source=f"getomni-ai/ocr-benchmark test/{fn} (format {fmt}, quality {q}); GT = true_markdown_output (markdown stripped)",
                            licence="MIT (dataset card getomni-ai/ocr-benchmark); underlying document provenance not checked",
                            desc=f"{fmt.lower().replace('_', ' ')} document, quality label {q.lower().replace('_', ' ')}; GT is an approximate reading-order transcript (no boxes)",
                            geometry=False, orderMode="strict"), q=80))
    return out

SOURCES = dict(tesseract=src_tesseract, funsd=src_funsd, xfund=src_xfund, cord=src_cord, wikisource=src_wikisource)
HOLDOUT_SOURCES = dict(funsd=src_funsd, xfund=src_xfund, cord=src_cord, wikisource=src_wikisource, omni=src_omni)

def main():
    table = HOLDOUT_SOURCES if HOLDOUT else SOURCES
    which = ARGS or list(table)
    man = {}
    mp = CORPUS / ("holdout.manifest.json" if HOLDOUT else "real.manifest.json")
    if mp.exists() and not HOLDOUT:  # the hold-out manifest is always rebuilt from scratch (deterministic)
        for e in json.load(open(mp)): man[e["id"]] = e
    for s in which:
        try:
            for e in table[s](): man[e["id"]] = e
        except Exception as ex:
            if HOLDOUT: raise
            print(f"SOURCE {s} FAILED: {type(ex).__name__}: {ex}", file=sys.stderr)
    mp.write_text(json.dumps(list(man.values()), ensure_ascii=False, separators=(",", ":")))
    print(len(man), ("hold-out" if HOLDOUT else "real"), "items in manifest", mp.name)

if __name__ == "__main__": main()
