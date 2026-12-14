#!/usr/bin/env python3
"""Deterministically generate the synthetic OCR corpus (image-only PDFs + ground truth).

Needs: python3, pillow, numpy, reportlab, poppler-utils (pdftoppm).
Outputs corpus/synthetic/*.pdf and corpus/synthetic.manifest.json.
Ground truth never goes into the PDFs; it lives only in the manifest.
"""
import io, json, math, os, re, subprocess, sys, tempfile, zlib
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.utils import ImageReader
import texts as T

HERE = Path(__file__).resolve().parent
FONTS = HERE.parent.parent / "fonts"
OUT = HERE / "corpus" / "synthetic"
FONTMAP = {
    "serif": "LiberationSerif-Regular", "serifB": "LiberationSerif-Bold", "serifI": "LiberationSerif-Italic",
    "sans": "Carlito-Regular", "sansB": "Carlito-Bold", "sansI": "Carlito-Italic",
    "inter": "Inter-Regular", "interB": "Inter-Bold",
    "mono": "LiberationMono-Regular", "monoB": "LiberationMono-Bold",
}
for k, v in FONTMAP.items():
    pdfmetrics.registerFont(TTFont(k, str(FONTS / (v + ".ttf"))))
sw = pdfmetrics.stringWidth
HL = (396, 612)
A4 = (595, 842)

# ---------------------------------------------------------------- drawing
class Pg:
    """Page drawing helper; records ground-truth words in drawing (reading) order."""
    def __init__(s, c, W, H, textonly=False):
        s.c, s.W, s.H, s.textonly, s.words = c, W, H, textonly, []
    def _col(s, g):
        s.c.setFillGray(0 if s.textonly else g)
    def text(s, txt, x, y, font, size, color=0, align="l", gt=True):
        """y = baseline measured from page top."""
        w = sw(txt, font, size)
        if align == "r": x -= w
        elif align == "c": x -= w / 2
        s._col(color); s.c.setFont(font, size); s.c.drawString(x, s.H - y, txt)
        if gt:
            for m in re.finditer(r"\S+", txt):
                x0 = x + sw(txt[:m.start()], font, size); x1 = x + sw(txt[:m.end()], font, size)
                s.words.append([m.group(), x0, y - size * .92, x1, y + size * .22])
    def rtext(s, txt, cx, cy, ang, font, size, color=0):
        """Rotated snippet; ground-truth words without boxes."""
        s.c.saveState(); s._col(color); s.c.translate(cx, s.H - cy); s.c.rotate(ang)
        s.c.setFont(font, size); s.c.drawCentredString(0, -size * .35, txt); s.c.restoreState()
        for w in txt.split(): s.words.append([w])
    def rect(s, x, y, w, h, fill=None, stroke=None, lw=.6):
        if s.textonly: return
        s.c.setLineWidth(lw)
        if fill is not None: s.c.setFillGray(fill)
        if stroke is not None: s.c.setStrokeGray(stroke)
        s.c.rect(x, s.H - y - h, w, h, fill=fill is not None, stroke=stroke is not None)
    def line(s, x0, y0, x1, y1, lw=.6, g=0):
        if s.textonly: return
        s.c.setLineWidth(lw); s.c.setStrokeGray(g); s.c.line(x0, s.H - y0, x1, s.H - y1)
    def hatch(s, x, y, w, h, gap=4, g=.78, lw=.7):
        if s.textonly: return
        s.c.saveState(); p = s.c.beginPath(); p.rect(x, s.H - y - h, w, h); s.c.clipPath(p, stroke=0)
        s.c.setStrokeGray(g); s.c.setLineWidth(lw)
        for k in range(int(-h), int(w), gap):
            s.c.line(x + k, s.H - y - h, x + k + h, s.H - y)
        s.c.restoreState()
    def bars(s, x, y, w, h, vals, g=.45):
        if s.textonly: return
        s.rect(x, y, w, h, stroke=0, lw=.8)
        bw = w / (len(vals) * 1.6)
        for i, v in enumerate(vals):
            s.rect(x + bw * .4 + i * bw * 1.6, y + h - v * h, bw, v * h, fill=g, stroke=0, lw=.4)

def wrap(txt, font, size, width):
    out, cur = [], ""
    for w in txt.split():
        t = (cur + " " + w).strip()
        if sw(t, font, size) <= width or not cur: cur = t
        else: out.append(cur); cur = w
    if cur: out.append(cur)
    return out

def para(pg, txt, x, y, w, font, size, lead=None, color=0, maxy=None, align="l"):
    """Draw a paragraph with its top at y; returns y after it. Stops at maxy (whole lines only)."""
    lead = lead or size * 1.22
    for ln in wrap(txt, font, size, w):
        base = y + size * .95
        if maxy is not None and base > maxy: return maxy + 1
        pg.text(ln, x, base, font, size, color, align)
        y += lead
    return y

def simple_page(paras, font="serif", size=11, title=None, tfont="serifB", tsize=15, margin=40, lead=None, gap=None):
    def b(pg):
        y = margin
        if title:
            y = para(pg, title, margin, y, pg.W - 2 * margin, tfont, tsize) + 6
        for p in paras:
            y = para(pg, p, margin, y, pg.W - 2 * margin, font, size, lead, maxy=pg.H - margin) + (gap if gap is not None else size * .6)
    return b

def invoice_page(lang="en"):
    de = lang == "de"
    L = dict(inv="Rechnung" if de else "Invoice", no="Rechnungsnr." if de else "Invoice no.", dt="Datum" if de else "Date",
             pos="Pos." , desc="Beschreibung" if de else "Description", qty="Menge" if de else "Qty",
             up="Einzelpreis" if de else "Unit price", amt="Betrag" if de else "Amount",
             sub="Zwischensumme" if de else "Subtotal", vat="MwSt. 19 %" if de else "VAT 19%", tot="Gesamtbetrag" if de else "Total due")
    items = [("Aluminium profile 40x40, 2 m", 24, 18.90), ("Hex bolts M8 x 40 (box of 100)", 6, 12.45), ("Cable gland PG21, black", 40, 1.35),
             ("Safety gloves, size 9", 12, 4.80), ("LED worklight 30 W", 3, 39.99), ("Cutting disc 125 x 1.0 mm", 50, 0.89),
             ("Epoxy adhesive 2-part, 250 ml", 8, 14.20), ("Stainless washers M8 (500 pcs)", 2, 21.75), ("Delivery & handling", 1, 29.00),
             ("Torque wrench 20-100 Nm", 1, 118.50), ("Marker pens, assorted", 10, 2.15), ("Label printer tape 12 mm", 6, 7.60)]
    if de:
        items = [("Aluprofil 40x40, 2 m", 24, 18.90), ("Sechskantschrauben M8 x 40 (100 St.)", 6, 12.45), ("Kabelverschraubung PG21, schwarz", 40, 1.35),
                 ("Schutzhandschuhe, Größe 9", 12, 4.80), ("LED-Arbeitsleuchte 30 W", 3, 39.99), ("Trennscheibe 125 x 1,0 mm", 50, 0.89),
                 ("Epoxidkleber 2K, 250 ml", 8, 14.20), ("Edelstahl-Unterlegscheiben M8 (500 St.)", 2, 21.75), ("Versand & Bearbeitung", 1, 29.00),
                 ("Drehmomentschlüssel 20–100 Nm", 1, 118.50)]
    f = (lambda v: f"{v:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")) if de else (lambda v: f"{v:,.2f}")
    def b(pg):
        m = 36; W = pg.W
        pg.text("Stahlhandel Brandt & Söhne GmbH" if de else "Brandt & Sons Metalworks Ltd.", m, 52, "sansB", 15)
        pg.text("Hafenstraße 14, 20457 Hamburg" if de else "14 Harbour Road, Bristol BS1 4XY", m, 66, "sans", 8.5)
        pg.text(f"{L['no']} RE-2024-0{'0817'}", W - m, 52, "sansB", 11, align="r")
        pg.text(f"{L['dt']}: 14.03.2024" if de else f"{L['dt']}: 14/03/2024", W - m, 66, "sans", 9, align="r")
        pg.text("Kunde: Müller Maschinenbau AG, Königsallee 88, 40212 Düsseldorf" if de else "Bill to: Kowalski Engineering plc, 7 Mill Lane, Leeds LS2 7HY", m, 100, "sans", 10)
        cols = [m, m + 34, 330, 382, 458]  # pos, desc, qty, unit, amount-left
        right = [None, None, 366, 444, W - m]
        y0 = 120; rh = 21
        pg.rect(m, y0, W - 2 * m, rh, fill=.18, stroke=0)
        for x, t, r in zip(cols, [L["pos"], L["desc"], L["qty"], L["up"], L["amt"]], right):
            if r: pg.text(t, r - 4, y0 + 14, "sansB", 9.5, color=1, align="r")
            else: pg.text(t, x + 4, y0 + 14, "sansB", 9.5, color=1)
        tot = 0
        for i, (d, q, p) in enumerate(items):
            y = y0 + rh * (i + 1)
            if i % 2: pg.rect(m, y, W - 2 * m, rh, fill=.93)
            pg.text(f"{i + 1:02d}", cols[0] + 4, y + 14, "sans", 9.5)
            pg.text(d, cols[1] + 4, y + 14, "sans", 9.5)
            pg.text(str(q), right[2] - 4, y + 14, "sans", 9.5, align="r")
            pg.text(f(p), right[3] - 4, y + 14, "sans", 9.5, align="r")
            pg.text(f(q * p), right[4] - 4, y + 14, "sans", 9.5, align="r"); tot += q * p
        yb = y0 + rh * (len(items) + 1)
        for x in [m, m + 34, 296, 372, 454, W - m]: pg.line(x, y0, x, yb, .6)
        for i in range(len(items) + 2): pg.line(m, y0 + rh * i, W - m, y0 + rh * i, .6)
        y = yb + 20
        for lab, v, fnt in [(L["sub"], tot, "sans"), (L["vat"], tot * .19, "sans"), (L["tot"], tot * 1.19, "sansB")]:
            pg.text(lab, 420, y, fnt, 10, align="r"); pg.text(("EUR " if de else "GBP ") + f(v), W - m, y, fnt, 10, align="r"); y += 15
        y += 14
        pg.text("Zahlbar innerhalb von 14 Tagen auf IBAN DE89 3704 0044 0532 0130 00, BIC COBADEFFXXX." if de else
                "Payable within 14 days to IBAN GB29 NWBK 6016 1331 9268 19, BIC NWBKGB2L.", m, y, "sans", 9)
        para(pg, ("Es gelten unsere Allgemeinen Geschäftsbedingungen. Eigentumsvorbehalt bis zur vollständigen Zahlung. Reklamationen bitte innerhalb von 7 Tagen schriftlich an service@brandt-stahl.example."
                  if de else "Standard terms of sale apply; title passes on full payment. Claims must be made in writing within 7 days to accounts@brandt-metal.example. Registered in England no. 04417738, VAT GB 238 4417 55."),
             m, y + 12, W - 2 * m, "sans", 6.5)
    return b

def academic_page():
    def b(pg):
        W, m = pg.W, 46; cw = (W - 2 * m - 18) / 2
        pg.text("Journal of Applied Microbiology 41 (2024) 213–220", m, 34, "serifI", 8)
        pg.text("doi:10.1000/jam.2024.0213", W - m, 34, "serif", 8, align="r"); pg.line(m, 40, W - m, 40, .5)
        pg.text("Temperature dependence of growth in minimal medium", W / 2, 76, "serifB", 17, align="c")
        pg.text("A. Okafor, L. Brandt and M. Ishikawa", W / 2, 96, "serifI", 10.5, align="c")
        y = para(pg, "Abstract. " + T.EN["science"][0], m, 108, W - 2 * m, "serif", 9, 11)
        pg.line(m, y + 3, W - m, y + 3, .5); top = y + 14; limit = pg.H - 90
        col1 = [T.EN["science"][1], T.EN["business"][0], T.EN["tech"][0]]
        y = top
        pg.text("1. Introduction", m, y + 9, "serifB", 10.5); y += 17
        for p in col1: y = para(pg, p, m, y, cw, "serif", 9, 11, maxy=limit - 150) + 4
        pg.bars(m + 8, y + 4, cw - 16, 80, [.2, .35, .6, .9, .75, .5, .3]); pg.line(m, y + 94, m + cw, y + 94, .0, 1)
        y = para(pg, "Figure 2. Relative doubling time at 25, 30, 37 and 42 degrees; error bars omitted for clarity.", m, y + 90, cw, "serifI", 8, 9.5) + 4
        x2 = m + cw + 18; y2 = top
        pg.text("2. Methods", x2, y2 + 9, "serifB", 10.5); y2 += 17
        for p in [T.EN["story"][0], T.EN["news"][0], T.EN["tech"][1], T.EN["business"][2], T.EN["news"][1]]:
            y2 = para(pg, p, x2, y2, cw, "serif", 9, 11, maxy=limit) + 4
        pg.line(m, pg.H - 70, m + 120, pg.H - 70, .5)
        para(pg, "1 Department of Microbiology, University of Leeds, Leeds LS2 9JT. Corresponding author: a.okafor@leeds.example. Received 3 May 2023; accepted 19 January 2024.", m, pg.H - 66, W - 2 * m, "serif", 7, 8.4)
        pg.text("213", W / 2, pg.H - 30, "serif", 9, align="c")
    return b

def magazine_page():
    def b(pg):
        W, m = pg.W, 36
        pg.rect(0, 0, W, 250, fill=.2)
        pg.text("THE LAST", m, 90, "interB", 40, color=1); pg.text("LIGHTHOUSE", m, 136, "interB", 40, color=1)
        pg.text("A winter on the rocks, 31 years in the making", m, 168, "sans", 14, color=.85)
        pg.text("Words: Eleanor Whitcombe  Photographs: J. Pirrie", m, 230, "sans", 9, color=.8)
        pg.hatch(m - 10, 262, W - 2 * m + 20, 300, 5, .7); y = 270
        for p in T.EN["story"]: y = para(pg, p, m, y, W - 2 * m, "serif", 11, 14) + 4
        pg.rect(m + 30, y + 6, W - 2 * m - 60, 78, fill=.97, stroke=0, lw=1.4)
        pg.text("\"Not of this magnitude.\"", W / 2, y + 40, "serifI", 20, align="c")
        pg.text("- Dr. Amelia Okafor-Smith, 2 July 2024", W / 2, y + 66, "sans", 9, align="c")
        y += 96; pg.rect(m, y, 150, 190, fill=.88)
        y2 = para(pg, "Facts: 148 steps, 31 years, 212 miles by post, 9 days.", m + 8, y + 8, 134, "sansB", 9, 11)
        para(pg, T.EN["tech"][0][:200], m + 8, y2 + 4, 134, "sans", 8, 10, maxy=y + 188)
        y3 = para(pg, T.EN["news"][1], m + 170, y + 4, W - 2 * m - 170, "serif", 10, 12.5, maxy=pg.H - 36)
        pg.text("36  |  COASTAL LIFE  |  DECEMBER 2024", W / 2, pg.H - 16, "inter", 7, align="c")
    return b

def newspaper_page():
    def b(pg):
        W, m = pg.W, 30
        pg.text("The Daily Courier", W / 2, 54, "serifB", 34, align="c")
        pg.line(m, 64, W - m, 64, 2); pg.line(m, 68, W - m, 68, .5)
        pg.text("Vol. CXII No. 38,114   Tuesday, 12 March 1996   Price 40p", W / 2, 80, "serif", 8, align="c"); pg.line(m, 85, W - m, 85, .5)
        pg.text("TRAM LINE TO AIRPORT APPROVED", m, 116, "serifB", 22)
        pg.text("Council splits 31 to 14 after marathon debate", m, 132, "serifI", 11)
        ncol, gut = 4, 10; cw = (W - 2 * m - gut * (ncol - 1)) / ncol; top = 146; limit = pg.H - 30
        blocks = [("", T.EN["news"][0]), ("Opposition grows", T.EN["news"][1]), ("Weather", T.EN["news"][2]), ("Budget", T.EN["business"][0]),
                  ("Committee", T.EN["business"][2]), ("Lighthouse", T.EN["story"][0]), ("Letter", T.EN["story"][1]), ("Science", T.EN["science"][1]),
                  ("Notice", T.EN["business"][1]), ("Tech", T.EN["tech"][1]), ("Health", T.EN["science"][0])]
        seq = (blocks * 3)
        k = 0
        for ci in range(ncol):
            x = m + ci * (cw + gut); y = top
            while k < len(seq):
                h, p = seq[k]
                if h: pg.text(h, x, y + 9, "serifB", 9.5); y += 14
                y2 = para(pg, p, x, y, cw, "serif", 7.2, 8.6, maxy=limit)
                if y2 > limit: k += 0; break
                y = y2 + 4; k += 1
            if ci < ncol - 1: pg.line(x + cw + gut / 2, top - 4, x + cw + gut / 2, limit, .4)
    return b

def receipt_page():
    def b(pg):
        W = pg.W; y = 34
        pg.text("MARKTKAUF SÜD", W / 2, y, "monoB", 12, align="c"); y += 14
        for t in ["Bahnhofstr. 12, 80335 München", "Tel. 089 / 555 01 23", "USt-IdNr. DE 123 456 789", ""]:
            if t: pg.text(t, W / 2, y, "mono", 8, align="c")
            y += 11
        pg.text("Kasse 3   Bon 004417   09.12.2024 17:42", 14, y, "mono", 8); y += 16
        items = [("Vollmilch 3,5% 1L", 2, 1.19), ("Roggenbrot 750g", 1, 2.49), ("Äpfel Elstar 1kg", 1, 3.29), ("Butter 250g", 2, 2.19),
                 ("Mineralwasser 6x1,5L", 1, 4.74), ("Käse Gouda 300g", 1, 3.99), ("Joghurt Natur 500g", 3, 0.89), ("Kaffee Bohnen 500g", 1, 6.49)]
        tot = 0
        for n, q, p in items:
            pg.text(f"{n[:22]}", 14, y, "mono", 8.5); y += 11
            pg.text(f"{q} x {p:.2f}".replace(".", ","), 28, y, "mono", 8.5); v = q * p; tot += v
            pg.text(f"{v:.2f} A".replace(".", ","), W - 14, y, "mono", 8.5, align="r"); y += 13
        pg.line(14, y - 6, W - 14, y - 6, .8); y += 6
        pg.text("SUMME EUR", 14, y, "monoB", 10.5); pg.text(f"{tot:.2f}".replace(".", ","), W - 14, y, "monoB", 10.5, align="r"); y += 15
        pg.text("EC-Karte", 14, y, "mono", 8.5); pg.text(f"{tot:.2f}".replace(".", ","), W - 14, y, "mono", 8.5, align="r"); y += 13
        pg.text(f"MwSt 7% A  {tot * .07 / 1.07:.2f}".replace(".", ","), 14, y, "mono", 8); y += 10
        pg.text("Vielen Dank für Ihren Einkauf!", W / 2, y + 12, "mono", 8.5, align="c")
        for i in range(60):
            pg.rect(30 + i * 2.7, y + 24, 1.2 + (i * 7 % 3) * .6, 36, fill=0, stroke=None)
        pg.text("4 0 0 6 3 8 1 3 3 3 9 3 1", W / 2, y + 72, "mono", 7, align="c")
    return b

def form_page():
    def b(pg):
        W, m = pg.W, 36
        pg.text("APPLICATION FOR PERMIT", W / 2, 50, "sansB", 18, align="c")
        pg.text("Form 27-B  |  Please print clearly in block letters", W / 2, 65, "sans", 8.5, align="c")
        def field(x, y, w, lab, val, h=30):
            pg.rect(x, y, w, h, stroke=0, lw=.7); pg.text(lab, x + 3, y + 9, "sans", 6.8)
            pg.text(val, x + 5, y + h - 7, "serifI", 11)
        def sec(y, t):
            pg.rect(m, y, W - 2 * m, 16, fill=.82, stroke=0); pg.text(t, m + 4, y + 11.5, "sansB", 9.5)
        sec(84, "1. APPLICANT")
        field(m, 100, 250, "Family name", "Hernandez-Brandt"); field(m + 250, 100, 273, "Given names", "Maria Elisabeth")
        field(m, 130, 160, "Date of birth", "04/11/1987"); field(m + 160, 130, 200, "Nationality", "Spanish"); field(m + 360, 130, 163, "Passport no.", "XDA 4417 2290")
        field(m, 160, W - 2 * m, "Street address", "Königsallee 88, Apt. 3C, 40212 Düsseldorf, Germany")
        field(m, 190, 260, "E-mail", "m.hernandez@example-mail.example"); field(m + 260, 190, 263, "Telephone", "+49 211 555 0142")
        sec(228, "2. TYPE OF PERMIT (tick one)")
        for i, (lab, chk) in enumerate([("Residence", True), ("Work", False), ("Study", False), ("Family reunion", False), ("Other", False)]):
            x = m + 6 + i * 104; pg.rect(x, 250, 11, 11, stroke=0, lw=.8)
            if chk: pg.text("X", x + 1.8, 259, "sansB", 10)
            pg.text(lab, x + 16, 259, "sans", 9.5)
        sec(276, "3. EMPLOYMENT")
        field(m, 292, 300, "Employer", "Brandt & Söhne GmbH"); field(m + 300, 292, 223, "Position", "Quality engineer")
        field(m, 322, 160, "Start date", "01/02/2025"); field(m + 160, 322, 200, "Monthly salary (EUR)", "3.850,00"); field(m + 360, 322, 163, "Contract ref.", "AV-2024-0817")
        sec(360, "4. DECLARATION")
        para(pg, "I declare that the information given in this application is true and complete to the best of my knowledge. I understand that false statements may lead to refusal of the permit and to legal proceedings.", m + 4, 382, W - 2 * m - 8, "sans", 9.5)
        pg.text("Signature:", m + 4, 450, "sans", 9.5); pg.line(m + 60, 452, m + 250, 452); pg.text("Date:", m + 290, 450, "sans", 9.5); pg.line(m + 320, 452, W - m, 452)
        pg.text("12/03/2024", m + 330, 448, "serifI", 11)
        pg.rect(W - 205, 480, 170, 60, stroke=.3, lw=2)
        pg.rtext("RECEIVED 12 MAR 2024", W - 120, 510, 12, "sansB", 14, color=.3)
        pg.text("Official use only: file no. 24/0817-B   Fee paid: EUR 110,00", m, 560, "sans", 7.5)
    return b

def letter_page():
    def b(pg):
        W, m = pg.W, 50
        pg.rect(0, 0, W, 78, fill=.82); pg.rect(m, 22, 34, 34, fill=.25)
        pg.text("Lichtwerk GmbH", m + 46, 44, "interB", 20); pg.text("Beleuchtung · Planung · Service", m + 46, 58, "sans", 8.5)
        pg.text("Lichtwerk GmbH · Rheinufer 5 · 50667 Köln", m, 110, "sans", 7)
        y = 124
        for t in ["Frau Anna Müller", "Gartenweg 17", "40479 Düsseldorf"]: pg.text(t, m, y, "sans", 11); y += 14
        for t, yy in [("Köln, den 9. November 2023", 124), ("Kundennr.: 2230-447", 138), ("Ihr Zeichen: AM/2023-11", 152)]: pg.text(t, W - m, yy, "sans", 9.5, align="r")
        pg.text("Ihre Bestellung Nr. 55-2093", m, 236, "sansB", 12)
        y = 258
        for p in T.DE: y = para(pg, p, m, y, W - 2 * m, "sans", 10.5, 14) + 7
        pg.text("Mit freundlichen Grüßen", m, y + 8, "sans", 10.5); pg.text("Dr. Katharina Brandt, Vertriebsleitung", m, y + 52, "sans", 10.5)
        pg.line(m, pg.H - 62, W - m, pg.H - 62, .4)
        pg.text("Lichtwerk GmbH · Geschäftsführer: Peter Lang · Amtsgericht Köln HRB 40117 · USt-IdNr. DE 811 234 567", W / 2, pg.H - 48, "sans", 6.8, align="c")
        pg.text("Kölner Volksbank · IBAN DE89 3704 0044 0532 0130 00 · BIC GENODED1KOE", W / 2, pg.H - 38, "sans", 6.8, align="c")
    return b

def financial_page():
    def b(pg):
        W, m = pg.W, 36
        pg.text("Harbor & Finch Ltd. — Consolidated income statement", m, 44, "serifB", 12)
        pg.text("for the year ended 31 December 2023 (in thousands of pounds)", m, 57, "serifI", 8.5)
        rows = [("Revenue", "1,203,990", "1,141,220", "5.5"), ("Cost of sales", "(742,310)", "(698,115)", "6.3"), ("Gross profit", "461,680", "443,105", "4.2"),
                ("Distribution costs", "(88,420)", "(85,960)", "2.9"), ("Administrative expenses", "(131,075)", "(139,402)", "(6.0)"), ("Other operating income", "12,305", "9,870", "24.7"),
                ("Operating profit", "254,490", "227,613", "11.8"), ("Finance income", "3,118", "2,544", "22.6"), ("Finance costs", "(19,872)", "(21,430)", "(7.3)"),
                ("Profit before tax", "237,736", "208,727", "13.9"), ("Income tax expense", "(59,434)", "(52,182)", "13.9"), ("Profit for the year", "178,302", "156,545", "13.9"),
                ("Basic earnings per share (pence)", "41.7", "36.6", "13.9"), ("Dividend per share (pence)", "12.5", "11.0", "13.6")]
        y0 = 70; rh = 15.5
        cl = [m, 300, 370, 450, 520, W - m]  # column rules: label | note | 2023 | 2022 | change %
        rn, r23, r22, rch = 362, 442, 512, 552  # right edges of the numeric columns
        pg.rect(m, y0, W - 2 * m, rh * 2, fill=.85, stroke=0)
        pg.text("Note", rn, y0 + 11, "sansB", 7.5, align="r"); pg.text("Year ended 31 December", (cl[2] + cl[4]) / 2, y0 + 11, "sansB", 7.5, align="c")
        pg.text("2023", r23, y0 + 26, "sansB", 7.5, align="r"); pg.text("2022", r22, y0 + 26, "sansB", 7.5, align="r"); pg.text("Change %", rch, y0 + 26, "sansB", 7.5, align="r")
        pg.text("(in £000)", m + 4, y0 + 26, "sansI", 7.5)
        for i, (a, b2, c, d) in enumerate(rows):
            y = y0 + rh * (i + 2); bold = a in ("Gross profit", "Operating profit", "Profit before tax", "Profit for the year")
            pg.text(a, m + 4, y + 11, "sansB" if bold else "sans", 8); pg.text(str(i + 3), rn, y + 11, "sans", 8, align="r")
            pg.text(b2, r23, y + 11, "sansB" if bold else "sans", 8, align="r"); pg.text(c, r22, y + 11, "sansB" if bold else "sans", 8, align="r"); pg.text(d, rch, y + 11, "sans", 8, align="r")
        yb = y0 + rh * (len(rows) + 2)
        for i in range(len(rows) + 3): pg.line(m, y0 + rh * i if i else y0, W - m, y0 + rh * i, .3 if 0 < i < len(rows) + 2 else .9)
        for x in cl: pg.line(x, y0 + (rh if x in (cl[2], cl[3], cl[4]) else 0), x, yb, .3)  # no rule through the "Year ended" caption
        y = yb + 14
        for p in ["Notes: (1) Figures for 2022 have been restated following the adoption of IFRS 17 on 1 January 2023. (2) The effective tax rate was 25.0% (2022: 25.0%).",
                  T.EN["business"][0], "The notes on pages 41 to 58 form an integral part of these financial statements. Approved by the board on 14 March 2024 and signed on its behalf by A. Okafor-Smith, Chair."]:
            y = para(pg, p, m, y, W - 2 * m, "serif", 7, 8.5) + 4
    return b

# ---------------------------------------------------------------- degradations
def arr(img): return np.asarray(img, dtype=np.float32)
def img_from(a): return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8), "L")
def mm(img, ctx, M): ctx["M"] = M @ ctx["M"]; return img

def op_skew(deg, bg=255):
    def f(img, rng, ctx):
        W, H = img.size; cx, cy = W / 2, H / 2; t = math.radians(deg); c, s = math.cos(t), math.sin(t)
        out = img.rotate(deg, resample=Image.BICUBIC, center=(cx, cy), fillcolor=bg)
        return mm(out, ctx, np.array([[c, s, cx - c * cx - s * cy], [-s, c, cy + s * cx - c * cy], [0, 0, 1.]]))
    return f
def op_rot(k):  # content rotated k degrees clockwise
    def f(img, rng, ctx):
        W, H = img.size
        if k == 90: return mm(img.transpose(Image.ROTATE_270), ctx, np.array([[0, -1, H], [1, 0, 0], [0, 0, 1.]]))
        if k == 180: return mm(img.transpose(Image.ROTATE_180), ctx, np.array([[-1, 0, W], [0, -1, H], [0, 0, 1.]]))
        return mm(img.transpose(Image.ROTATE_90), ctx, np.array([[0, 1, 0], [-1, 0, W], [0, 0, 1.]]))
    return f
def op_desk(frac, g=70):
    def f(img, rng, ctx):
        W, H = img.size; px, py = int(W * frac), int(H * frac)
        out = Image.new("L", (W + 2 * px, H + 2 * py), g)
        noise = rng.normal(0, 6, (H + 2 * py, W + 2 * px)); out = img_from(arr(out) + noise); out.paste(img, (px, py))
        return mm(out, ctx, np.array([[1, 0, px], [0, 1, py], [0, 0, 1.]]))
    return f
def op_persp(off, fill=70):
    """off: 4 corner offsets as fractions of (W,H): TL,TR,BR,BL each (dx,dy)."""
    def f(img, rng, ctx):
        W, H = img.size; src = np.array([[0, 0], [W, 0], [W, H], [0, H]], float)
        dst = src + np.array([[dx * W, dy * H] for dx, dy in off])
        def hom(a, b):
            A = []
            for (x, y), (u, v) in zip(a, b):
                A.append([x, y, 1, 0, 0, 0, -u * x, -u * y]); A.append([0, 0, 0, x, y, 1, -v * x, -v * y])
            h = np.linalg.solve(np.array(A), b.reshape(-1)); return np.append(h, 1).reshape(3, 3)
        Hm = hom(src, dst); Hi = np.linalg.inv(Hm); Hi /= Hi[2, 2]
        out = img.transform((W, H), Image.PERSPECTIVE, tuple(Hi.reshape(-1)[:8]), Image.BICUBIC, fillcolor=fill)
        return mm(out, ctx, Hm)
    return f
def op_noise(sigma):
    return lambda img, rng, ctx: img_from(arr(img) + rng.normal(0, sigma, img.size[::-1]))
def op_sp(p):
    def f(img, rng, ctx):
        a = arr(img).copy(); r = rng.random(a.shape); a[r < p / 2] = 0; a[r > 1 - p / 2] = 255; return img_from(a)
    return f
def op_blur(r): return lambda img, rng, ctx: img.filter(ImageFilter.GaussianBlur(r))
def op_jpeg(q):
    def f(img, rng, ctx):
        b = io.BytesIO(); img.save(b, "JPEG", quality=q); b.seek(0); return Image.open(b).convert("L")
    return f
def op_contrast(lo, hi): return lambda img, rng, ctx: img_from(lo + arr(img) / 255 * (hi - lo))
def op_paper(level): return lambda img, rng, ctx: img_from(arr(img) * (level / 255))  # grey paper / tint
def _lowfreq(rng, H, W, scale=48):
    h, w = max(2, H // scale), max(2, W // scale)
    return np.asarray(Image.fromarray(rng.random((h, w)).astype(np.float32)).resize((W, H), Image.BICUBIC))
def op_illum(strength=.5):
    def f(img, rng, ctx):
        H, W = img.size[1], img.size[0]; yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        ang = rng.uniform(0, 2 * math.pi); ramp = (np.cos(ang) * (xx / W - .5) + np.sin(ang) * (yy / H - .5))
        vig = 1 - ((xx / W - .5) ** 2 + (yy / H - .5) ** 2) * 1.6
        shade = 1 - strength * (.5 + ramp) * .8; shade *= np.clip(vig, .4, 1); shade *= (1 - .12 * _lowfreq(rng, H, W))
        # soft diagonal shadow band
        d = (xx / W + yy / H * .7) - rng.uniform(.5, 1.0); shade *= 1 - .3 * np.exp(-(d / .09) ** 2)
        return img_from(arr(img) * np.clip(shade, .15, 1))
    return f
def op_faint(k=.5, thin=3):
    def f(img, rng, ctx):
        o = img.filter(ImageFilter.MaxFilter(thin)) if thin else img
        a = 255 - (255 - arr(o)) * k; a = a + rng.normal(0, 4, a.shape)
        return img_from(a)
    return f
def op_bleed(strength=.22, other=None):
    def f(img, rng, ctx):
        src = ctx["bleed_src"]; o = src.resize(img.size).transpose(Image.FLIP_LEFT_RIGHT).filter(ImageFilter.GaussianBlur(1.3))
        a = arr(img) * (1 - strength * (1 - arr(o) / 255)); return img_from(a)
    return f
def op_borders(px=0.025):
    def f(img, rng, ctx):
        a = arr(img); H, W = a.shape; b = int(W * px)
        a[:, :b] *= .12; a[:, :int(b * 3)] *= np.linspace(.55, 1, int(b * 3))[None, :].clip(0, 1)[:, :a[:, :int(b * 3)].shape[1]] if False else 1
        a[:, W - int(b * .6):] *= .2; a[H - int(b * .5):, :] *= .25
        g = np.linspace(.65, 1, int(b * 4))[None, :]; a[:, :int(b * 4)] *= np.maximum(g, .0) ** 1 if False else 1
        sh = np.ones(W, np.float32); sh[b:b * 5] = np.linspace(.7, 1, b * 4); a *= sh[None, :]
        return img_from(a)
    return f

# ---------------------------------------------------------------- pipeline
def render_gray(builder, size, dpi, textonly=False):
    with tempfile.TemporaryDirectory() as td:
        pdf = Path(td) / "s.pdf"; c = canvas.Canvas(str(pdf), pagesize=size, invariant=1)
        pg = Pg(c, size[0], size[1], textonly); builder(pg); c.showPage(); c.save()
        subprocess.run(["pdftoppm", "-gray", "-r", str(dpi), "-singlefile", str(pdf), str(Path(td) / "r")], check=True)
        img = Image.open(Path(td) / "r.pgm").convert("L"); img.load()
    return img, pg.words

def ink_refine(words, size):
    ink, w2 = render_gray(lambda pg: None, size, 300)  # placeholder to keep API symmetrical
    return ink

def refine(words, ink):
    a = np.asarray(ink); k = 72 / 300; out = []
    for w in words:
        if len(w) < 5: out.append(w); continue
        x0, y0, x1, y1 = [int(round(v / k)) for v in w[1:]]
        x0, y0 = max(0, x0), max(0, y0); sub = a[y0:y1, x0:x1] < 140
        if sub.any():
            ys, xs = np.where(sub); out.append([w[0], (x0 + xs.min()) * k, (y0 + ys.min()) * k, (x0 + xs.max() + 1) * k, (y0 + ys.max() + 1) * k])
        else: out.append(w)
    return out

def seed_for(name): return zlib.crc32(name.encode())

def build_item(it):
    rng = np.random.default_rng(seed_for(it["id"]))
    c_buf = io.BytesIO(); pages_meta = []; c = None
    tmp_pages = []
    for ps in it["pages"]:
        size = ps["size"]; builder = ps["builder"]
        _, words = render_gray(builder, size, 72, textonly=True)  # words with font-box geometry
        ink, _ = render_gray(builder, size, 300, textonly=True)
        words = refine(words, ink)
        if ps["kind"] == "digital":
            tmp_pages.append(dict(kind="digital", size=size, builder=builder, rot=ps.get("pdf_rotate", 0)))
            pages_meta.append(dict(kind="digital", w=size[0], h=size[1], rot=ps.get("pdf_rotate", 0), words=words)); continue
        dpi = ps["dpi"]; img, _ = render_gray(builder, size, dpi)
        ctx = dict(M=np.eye(3))
        if any(getattr(o, "__name__", "") == "f" for o in ps.get("ops", [])) and ps.get("bleed"):
            ctx["bleed_src"], _ = render_gray(simple_page([T.EN["story"][1] + " " + T.EN["tech"][1]], "serif", 10), size, dpi)
        for op in ps.get("ops", []): img = op(img, rng, ctx)
        M = ctx["M"]; k = 72 / dpi; Wp, Hp = img.size[0] * k, img.size[1] * k
        nw = []
        for w in words:
            if len(w) < 5: nw.append(w); continue
            pts = np.array([[w[1], w[2]], [w[3], w[2]], [w[3], w[4]], [w[1], w[4]]]) / k
            q = (M @ np.c_[pts, np.ones(4)].T).T; q = q[:, :2] / q[:, 2:3]
            nw.append([w[0], q[:, 0].min() * k, q[:, 1].min() * k, q[:, 0].max() * k, q[:, 1].max() * k])
        b = io.BytesIO(); img.save(b, "JPEG", quality=ps.get("q", 70), optimize=True, dpi=(dpi, dpi)); 
        tmp_pages.append(dict(kind="scan", size=(Wp, Hp), jpeg=b.getvalue(), rot=ps.get("pdf_rotate", 0)))
        pages_meta.append(dict(kind="scan", w=Wp, h=Hp, rot=ps.get("pdf_rotate", 0), dpi=dpi, words=nw))
    path = OUT / (it["id"] + ".pdf"); c = canvas.Canvas(str(path), pagesize=tmp_pages[0]["size"], invariant=1)
    for p in tmp_pages:
        c.setPageSize(p["size"][::-1] if p["rot"] in (90, 270) else p["size"])  # reportlab swaps the MediaBox for 90/270
        if p["kind"] == "digital": pg = Pg(c, p["size"][0], p["size"][1]); p["builder"](pg)
        else: c.drawImage(ImageReader(io.BytesIO(p["jpeg"])), 0, 0, p["size"][0], p["size"][1])
        if p["rot"]: c.setPageRotation(p["rot"])
        c.showPage()
    c.save()
    rnd = lambda w: [w[0]] + [round(v, 1) for v in w[1:]]
    for pm in pages_meta: pm["w"], pm["h"] = round(pm["w"], 1), round(pm["h"], 1); pm["words"] = [rnd(w) for w in pm["words"]]
    return dict(id=it["id"], file=f"synthetic/{it['id']}.pdf", category=it["cat"], tier=it["tier"], real=False,
                needs=it.get("needs", []), lang=it.get("lang"), source="synthetic (scripts/ocr-bench/gen_corpus.py)", licence="MIT (generated)",
                desc=it["desc"], orderMode=it.get("orderMode", "strict"), pages=pages_meta)


# ---------------------------------------------------------------- short-line column families (reading order)
# Pages whose columns hold short lines (1-3 words): lists, indexes, glossaries, directories (canonical order = column by
# column) and, as counter-examples, borderless tables / key-value forms (canonical order = row by row). Each page draws its
# text in canonical order, so the ground truth is simply the drawing order. Each uses its own seeded Random: adding pages
# here never changes the existing items.
import random
SURN = "Abbott Alvarez Andersson Bauer Becker Brandt Carvalho Chen Dubois Eriksen Fischer Garcia Haddad Ishikawa Jansen Kowalski Lindqvist Moreau Novak Okafor Petrov Quinn Rossi Schmidt Tanaka Ulrich Varga Weber Yilmaz Zielinski".split()
FIRST = "Anna Boris Clara David Elena Farid Greta Hugo Irene Jonas Katya Luis Maria Nils Olga Pavel Rita Samir Tomas Ursula".split()
PLACE = "Aberdeen Bristol Cardiff Dundee Exeter Glasgow Hull Inverness Leeds Lincoln Norwich Oxford Plymouth Reading Salford Truro York".split()
SUB = "harbour history population railway trade climate churches markets schools bridges".split()
TERM = ["Abrasion", "Annealing", "Backlash", "Bearing", "Burr", "Camber", "Chamfer", "Clearance", "Datum", "Draft angle", "Eccentric", "Fillet", "Flange",
        "Gasket", "Hardness", "Idler", "Jig", "Knurl", "Lathe", "Mandrel", "Nominal size", "Offset", "Pitch", "Quench", "Reamer", "Shim", "Taper", "Tolerance", "Undercut", "Washer"]
DEF = ["Wearing away by friction", "Heating then slow cooling", "Play between mating gears", "Supports a rotating shaft", "Raised rough edge",
       "Slight convex curve", "Bevelled edge", "Gap between parts", "Reference point", "Taper for mould release"]
def _rng(name): return random.Random(zlib.crc32(name.encode()))
def _patno(r): return f"{r.choice(['US', 'US', 'EP', 'DE', 'GB'])} {r.randint(1, 9)},{r.randint(100, 999)},{r.randint(100, 999)}"

def list_cols(cols, heading=None, font="serif", size=9, lead=11.2, top=60, m=48, gut=22, boldfont="serifB", sub_indent=10, sub_title=None):
    """cols: list of columns, each a list of (indent_level, text, bold). Drawn column by column (canonical order)."""
    def b(pg):
        y0 = top
        if heading:
            pg.text(heading, pg.W / 2, 44, "serifB", 15, align="c"); pg.line(m, 52, pg.W - m, 52, .6); y0 = 80
        cw = (pg.W - 2 * m - gut * (len(cols) - 1)) / len(cols)
        for ci, col in enumerate(cols):
            x = m + ci * (cw + gut); y = y0
            for lvl, t, bold in col:
                pg.text(t, x + lvl * sub_indent, y, boldfont if bold else font, size + (1 if bold else 0)); y += lead * (1.6 if bold else 1)
    return b

def _flow(entries, per_col, ncol):
    """Split a flat entry list into ncol columns of at most per_col lines (a letter heading counts 1.6 lines)."""
    cols = [[]]; used = 0
    for e in entries:
        w = 1.6 if e[2] else 1
        if used + w > per_col:
            if len(cols) == ncol: break  # page full: later entries are not drawn (and not in the ground truth)
            cols.append([]); used = 0
        cols[-1].append(e); used += w
    return cols

def patents_cols(name, ncol, per_col, last_short=0):
    r = _rng(name); seen = set(); cols = []
    for ci in range(ncol):
        n = per_col - (last_short if ci == ncol - 1 else 0); col = []
        while len(col) < n:
            p = _patno(r)
            if p not in seen: seen.add(p); col.append((0, p, False))
        cols.append(col)
    return cols

def index_cols(name, ncol, per_col):
    r = _rng(name); ent = []
    for L in "ABCDEFG":
        ent.append((0, L, True))
        for _ in range(r.randint(4, 7)):
            ent.append((0, f"{r.choice(PLACE)}, {r.randint(2, 190)}" + (f", {r.randint(2, 190)}" if r.random() < .5 else ""), False))
            for _ in range(r.choice([0, 0, 1, 2, 3])): ent.append((1, f"{r.choice(SUB)}, {r.randint(2, 190)}", False))
    return _flow(ent, per_col, ncol)

def glossary_cols(name, ncol, per_col):
    r = _rng(name); ent = []; terms = TERM[:]
    for t in terms:
        ent.append((0, t, True))
        for ln in wrap(r.choice(DEF), "serif", 8.5, 120): ent.append((1, ln, False))
    return _flow(ent, per_col, ncol)

def directory_cols(name, ncol, per_col):
    r = _rng(name); ent = []
    for dept in ["Accounts", "Design", "Logistics", "Research", "Support"]:
        ent.append((0, dept, True))
        for _ in range(r.randint(5, 9)): ent.append((1, f"{r.choice(SURN)}, {r.choice(FIRST)}", False))
    return _flow(ent, per_col, ncol)

def refs_cols(name, ncol, per_col):
    """Reference list with hanging indents: author, year, title wrapped narrowly (3-4 words per line)."""
    r = _rng(name); ent = []; W = ["Growth", "model", "soil", "coastal", "survey", "network", "analysis", "estimate", "bridge", "design", "heat", "flow", "marine", "trade"]
    for _ in range(60):
        a = f"{r.choice(SURN)}, {r.choice(FIRST)[0]}. ({r.randint(1971, 2023)}). " + " ".join(r.choice(W) for _ in range(r.randint(4, 7))) + f". J. Appl. Sci. {r.randint(1, 60)}, {r.randint(10, 400)}."
        for k, ln in enumerate(wrap(a, "serif", 9, 112)): ent.append((0 if k == 0 else 1, ln, False))
    return _flow(ent, per_col, ncol)

def table_page(header, rows, xs, aligns, font="serif", size=9, lead=12.5, title=None, top=70):
    """Borderless table, drawn row by row. xs = x of each column (right edge for 'r')."""
    def b(pg):
        y = top
        if title: pg.text(title, pg.W / 2, 44, "serifB", 15, align="c"); y = top
        for c, (x, a) in enumerate(zip(xs, aligns)): pg.text(header[c], x, y, "serifB", size, align=a)
        pg.line(xs[0], y + 3, xs[-1] + 40, y + 3, .5); y += lead + 2
        for row in rows:
            for c, (x, a) in enumerate(zip(xs, aligns)):
                if row[c]: pg.text(row[c], x, y, font, size, align=a)
            y += lead
    return b

def numeric_table(name, nrows=44):
    r = _rng(name); rows = []; v = 1000
    for i in range(nrows):
        v += r.randint(-80, 140); rows.append((str(1975 + i), f"{v:,}", f"{r.randint(10, 99)}.{r.randint(0, 9)}", f"{r.randint(100, 999)}"))
    return rows

def word_table(name, nrows=40):
    r = _rng(name); col = "red green blue black white grey amber olive navy teal".split(); sz = "XS S M L XL XXL".split(); rows = []
    for i in range(nrows):
        rows.append((f"{r.choice(['AB', 'KT', 'MX', 'ZR'])}-{r.randint(100, 999)}", r.choice(col), r.choice(sz), str(r.randint(0, 250))))
    return rows

def kv_form(name, nrows=22):
    """Label/value form, two label+value pairs per row (4 aligned columns); some values blank."""
    L = ["Surname", "Forename", "Born", "Place", "Phone", "Postcode", "Nation", "Status", "Branch", "Grade", "Start", "Ends"]
    def b(pg):
        r = _rng(name)  # builders run several times (ground truth + renders): draw the random values inside
        pg.text("MEMBER RECORD", pg.W / 2, 44, "sansB", 15, align="c"); y = 80
        for i in range(nrows):
            for j, x in enumerate((50, 140, 300, 390)):
                if j % 2 == 0: pg.text(L[(i * 2 + j // 2) % len(L)] + ":", x, y, "sansB", 9)
                elif r.random() > .12: pg.text(r.choice([r.choice(SURN), r.choice(PLACE), str(r.randint(100, 9999)), r.choice(FIRST)]), x, y, "sans", 9)
            y += 20
    return b

def kv_wrapped(name, nrows=24):
    """One label column and one value column; about a quarter of the values wrap onto a second line."""
    L = ["Applicant", "Employer", "Street", "Town", "Referee", "Reason", "Dependants", "Previous post", "Notes", "Contact"]
    def b(pg):
        r = _rng(name)
        pg.text("APPLICATION DETAILS", pg.W / 2, 44, "sansB", 15, align="c"); y = 80
        for i in range(nrows):
            pg.text(L[i % len(L)], 70, y, "sansB", 9)
            pg.text(r.choice([f"{r.choice(FIRST)} {r.choice(SURN)}", f"{r.randint(2, 99)} {r.choice(PLACE)} Road", r.choice(PLACE), f"{r.choice(SURN)} & Sons"]), 190, y, "sans", 9)
            if r.random() < .27: y += 12; pg.text(f"{r.choice(PLACE)} {r.randint(1, 9)}{r.choice('ABC')}{r.randint(1, 9)} {r.randint(1, 9)}{r.choice('XYZ')}{r.choice('XYZ')}", 190, y, "sans", 9)
            y += 22
    return b

TRI = [("house", "Haus", "maison"), ("water", "Wasser", "eau"), ("bread", "Brot", "pain"), ("street", "Strasse", "rue"), ("window", "Fenster", "fenetre"),
       ("garden", "Garten", "jardin"), ("river", "Fluss", "riviere"), ("school", "Schule", "ecole"), ("market", "Markt", "marche"), ("bridge", "Bruecke", "pont"),
       ("winter", "Winter", "hiver"), ("summer", "Sommer", "ete"), ("mother", "Mutter", "mere"), ("father", "Vater", "pere"), ("friend", "Freund", "ami"),
       ("table", "Tisch", "table"), ("chair", "Stuhl", "chaise"), ("light", "Licht", "lumiere"), ("stone", "Stein", "pierre"), ("forest", "Wald", "foret"),
       ("silver", "Silber", "argent"), ("island", "Insel", "ile"), ("mirror", "Spiegel", "miroir"), ("candle", "Kerze", "bougie"), ("button", "Knopf", "bouton"),
       ("ladder", "Leiter", "echelle"), ("pocket", "Tasche", "poche"), ("anchor", "Anker", "ancre"), ("blanket", "Decke", "couverture"), ("harvest", "Ernte", "recolte"),
       ("kitchen", "Kueche", "cuisine"), ("letter", "Brief", "lettre"), ("ticket", "Karte", "billet"), ("valley", "Tal", "vallee"), ("thunder", "Donner", "tonnerre")]

PARTS = ["Power cable", "Housing", "Display unit", "Battery pack", "Cooling fan", "Main board", "Antenna", "Keypad", "Speaker", "Camera lens",
         "Hinge", "Charger", "Case screw", "Sensor", "Bracket", "Gasket", "Switch", "Filter"]

def sparse_remarks(name, nrows=16, nfilled=6):
    r = _rng(name); rem = ["Replaced", "Pending", "Checked", "Missing", "Worn", "Faulty"]
    rows = [(PARTS[i % len(PARTS)], str(r.randint(1, 12)), "") for i in range(nrows)]
    for i in sorted(r.sample(range(nrows), nfilled)): rows[i] = (rows[i][0], rows[i][1], r.choice(rem))
    return rows

def checklist_marks(name, nrows=16, nmarks=10):
    r = _rng(name); rows = [(PARTS[i % len(PARTS)], "") for i in range(nrows)]
    for i in sorted(r.sample(range(nrows), nmarks)): rows[i] = (rows[i][0], "X")
    return rows

def ledger(name, nrows=20):
    r = _rng(name); rows = []; d = 3
    for i in range(nrows):
        d += r.randint(0, 3); amt = f"{r.randint(12, 2900):,}.{r.randint(0, 99):02d}"
        rows.append((f"{d:02d} Mar", r.choice(PARTS) + " order", amt if i % 2 == 0 else "", amt if i % 2 else ""))
    return rows

def trailing_blanks(name, nrows=18, nblank=5):
    r = _rng(name); rows = []
    for i in range(nrows):
        rows.append((PARTS[i % len(PARTS)], r.choice(["Dock A", "Dock B", "Shelf 4", "Shelf 9"]), r.choice(["Checked", "Pending", "Ordered", "Packed"]) if i < nrows - nblank else ""))
    return rows

def A4P(builder, dpi, ops, q=50): return P(builder, A4, dpi, ops, q=q)

# ---------------------------------------------------------------- items
E, B = T.EN, T.EN["business"]
def P(builder, size, dpi, ops=(), **kw): return dict(kind="scan", builder=builder, size=size, dpi=dpi, ops=list(ops), **kw)
ITEMS = [
 dict(id="clean_300_serif", cat="clean", tier="easy", desc="Clean 300 dpi serif page", pages=[P(simple_page(B + [E["tech"][0]], "serif", 11, "Annual Report Summary"), HL, 300, [], q=80)]),
 dict(id="clean_200_de", cat="language", tier="easy", desc="Clean German letter text, 200 dpi", pages=[P(simple_page(T.DE, "sans", 11, "Ihre Bestellung"), HL, 200, [], q=80)]),
 dict(id="clean_150_sans", cat="resolution", tier="easy", desc="150 dpi sans body", pages=[P(simple_page(E["story"] + [E["news"][1]], "sans", 11.5), HL, 150, [op_jpeg(60)])]),
 dict(id="res_100_serif", cat="resolution", tier="medium", desc="100 dpi serif 11 pt (fax-like)", pages=[P(simple_page(B + E["story"][:1], "serif", 11, "Board Minutes"), HL, 100, [op_blur(.4), op_jpeg(60)])]),
 dict(id="small_7pt_200", cat="size", tier="medium", desc="7 pt sans, 200 dpi", pages=[P(simple_page(B + E["tech"] + E["science"] + E["news"], "sans", 7, margin=34, lead=8.4), HL, 200, [op_jpeg(60)], q=60)]),
 dict(id="skew3_jpeg", cat="skew", tier="medium", desc="3 degree skew, JPEG, 200 dpi", pages=[P(simple_page(E["science"] + [E["news"][0]], "serif", 10.5, "Results"), HL, 200, [op_skew(3), op_jpeg(45)])]),
 dict(id="skew7_noise", cat="skew", tier="hard", desc="7 degree skew + noise + low contrast, 150 dpi", pages=[P(simple_page(E["story"] + [E["tech"][0]], "serif", 11), HL, 150, [op_skew(7), op_contrast(40, 215), op_noise(14), op_jpeg(40)])]),
 dict(id="rot90_in_image", cat="rotation", tier="medium", desc="Content rotated 90 deg CW inside image, /Rotate 0", pages=[P(simple_page(B + [E["tech"][0]], "serif", 11, "Memo"), HL, 200, [op_rot(90), op_jpeg(60)])]),
 dict(id="rot180_in_image", cat="rotation", tier="medium", desc="Content upside down inside image, /Rotate 0", pages=[P(simple_page(E["story"] + [E["tech"][0]], "sans", 11), HL, 200, [op_rot(180), op_jpeg(60)])]),
 dict(id="rot270_in_image", cat="rotation", tier="medium", desc="Content rotated 270 deg CW inside image, /Rotate 0", pages=[P(simple_page(E["news"] + B[:1], "serif", 11), HL, 200, [op_rot(270), op_jpeg(60)])]),
 dict(id="pdfrot270_sideways_store", cat="rotation", tier="medium", desc="Image stored rotated 90 CW, PDF /Rotate 270 (displays upright)", pages=[P(simple_page(E["science"], "serif", 11, "Abstract"), HL, 200, [op_rot(90), op_jpeg(60)], pdf_rotate=270)]),
 dict(id="pdfrot180_upsidedown_store", cat="rotation", tier="medium", desc="Image stored upside down, PDF /Rotate 180 (displays upright)", pages=[P(simple_page(B[:2], "sans", 11, "Notice"), HL, 200, [op_rot(180), op_jpeg(60)], pdf_rotate=180)]),
 dict(id="pdfrot90_upright_store", cat="rotation", tier="medium", desc="Upright image with PDF /Rotate 90 (displays sideways)", pages=[P(simple_page(E["tech"] + B[:1], "serif", 11), HL, 200, [op_jpeg(60)], pdf_rotate=90)]),
 dict(id="mono_200", cat="font", tier="medium", desc="Monospace 9.5 pt", pages=[P(simple_page(E["tech"] + [B[1]], "mono", 9.5, "README", "monoB", 12), HL, 200, [op_noise(6), op_jpeg(60)])]),
 dict(id="fr_200", cat="language", tier="medium", needs=["fra"], lang="fra", desc="French with accents, 200 dpi", pages=[P(simple_page(T.FR, "serif", 11, "Confirmation de commande"), HL, 200, [op_skew(1), op_jpeg(55)])]),
 dict(id="es_200", cat="language", tier="medium", needs=["spa"], lang="spa", desc="Spanish with accents/inverted punctuation", pages=[P(simple_page(T.ES, "sans", 11, "Confirmación de pedido"), HL, 200, [op_skew(1), op_jpeg(55)])]),
 dict(id="it_200", cat="language", tier="medium", needs=["ita"], lang="ita", desc="Italian with accents/apostrophes", pages=[P(simple_page(T.IT, "serif", 11, "Conferma dell'ordine"), HL, 200, [op_skew(1), op_jpeg(55)])]),
 dict(id="mixed_en_de", cat="language", tier="medium", desc="Mixed English + German paragraphs, small", pages=[P(simple_page(T.MIX + T.DE[2:], "serif", 9, "Frühjahrskonferenz / Spring Conference", lead=11), HL, 200, [op_skew(-1.5), op_jpeg(50)])]),
 dict(id="mixed_digital_scanned", cat="mixed", tier="medium", desc="3 pages: digital text, 200 dpi scan, 150 dpi skewed scan",
      pages=[dict(kind="digital", builder=simple_page(B, "serif", 11, "Digital page"), size=HL),
             P(simple_page(E["story"], "serif", 11, "Scanned page"), HL, 200, [op_jpeg(60)]),
             P(simple_page(E["tech"], "sans", 11, "Skewed scan"), HL, 150, [op_skew(2), op_noise(8), op_jpeg(45)])]),
 # ------------- hard, composed
 dict(id="hard_invoice_grid", cat="table", tier="hard", desc="Dense ruled invoice, white-on-dark header, zebra rows, skew 2, shading, 150 dpi, JPEG q35",
      pages=[P(invoice_page("en"), A4, 150, [op_skew(2), op_illum(.5), op_noise(7), op_jpeg(35)], q=45)]),
 dict(id="hard_invoice_de_grid", cat="table", tier="hard", desc="German invoice (EUR, comma decimals), skew -1.5, grey paper, 150 dpi",
      pages=[P(invoice_page("de"), A4, 150, [op_skew(-1.5), op_paper(205), op_illum(.35), op_noise(8), op_jpeg(35)], q=45)]),
 dict(id="hard_academic_twocol", cat="multicolumn", tier="hard", orderMode="columns", desc="Two-column paper with figure/caption/footnote/header/footer, skew 1, noise, JPEG, 200 dpi",
      pages=[P(academic_page(), A4, 200, [op_skew(1), op_noise(9), op_blur(.5), op_jpeg(40)], q=50)]),
 dict(id="hard_magazine_patterns", cat="background", tier="hard", desc="White text on dark panel, text over hatch pattern, pull quote, tinted sidebar; 150 dpi, shading, blur, JPEG",
      pages=[P(magazine_page(), A4, 150, [op_skew(-1), op_illum(.45), op_blur(.8), op_noise(6), op_jpeg(35)], q=45)]),
 dict(id="hard_newspaper_4col", cat="multicolumn", tier="hard", orderMode="columns", desc="Dense 4-column newspaper, 7 pt, grey yellowed paper, bleed-through, dark scanner edges, 200 dpi",
      pages=[P(newspaper_page(), A4, 200, [op_skew(.8), op_paper(215), op_bleed(.25), op_borders(), op_noise(10), op_blur(.6), op_jpeg(30)], q=40, bleed=True)]),
 dict(id="hard_receipt_photo", cat="photo", tier="hard", desc="Receipt photographed on a desk: perspective, shadow, blur, noise, JPEG",
      pages=[P(receipt_page(), (226, 470), 300, [op_paper(235), op_desk(.18), op_persp([(.03, .02), (-.04, .0), (-.015, -.015), (.02, .01)]), op_illum(.55), op_blur(1.6), op_noise(8), op_jpeg(30)], q=45)]),
 dict(id="hard_form_stamp", cat="form", tier="hard", desc="Boxed form with typed answers in italic, rotated stamp, checkbox; skew 3, salt&pepper, 150 dpi",
      pages=[P(form_page(), A4, 150, [op_skew(3), op_sp(.03), op_illum(.3), op_jpeg(35)], q=45)]),
 dict(id="hard_letter_letterhead", cat="background", tier="hard", desc="German letter with tinted letterhead band, 6.8 pt footer, shading, skew 2, 150 dpi",
      pages=[P(letter_page(), A4, 150, [op_skew(2), op_paper(225), op_illum(.5), op_noise(7), op_jpeg(35)], q=45)]),
 dict(id="hard_financial_table", cat="table", tier="hard", desc="7-8 pt financial statement, grid lines, parentheses negatives, faded print (no erosion), skew -1, 150 dpi, JPEG",
      pages=[P(financial_page(), A4, 150, [op_faint(.8, 0), op_skew(-1), op_blur(.5), op_noise(6), op_jpeg(35)], q=45)]),
 dict(id="hard_twocol_rot90", cat="multicolumn", tier="hard", orderMode="columns", desc="Two-column page stored rotated 90 with PDF /Rotate 0, noise + JPEG",
      pages=[P(academic_page(), A4, 150, [op_rot(90), op_skew(1), op_noise(8), op_jpeg(35)], q=45)]),
 dict(id="hard_letter_photo_de", cat="photo", tier="hard", desc="German letter photographed: perspective, strong shading, blur, JPEG",
      pages=[P(letter_page(), A4, 150, [op_paper(235), op_desk(.1), op_persp([(.025, .02), (-.03, .005), (-.02, -.01), (.015, .012)]), op_illum(.65), op_blur(1.0), op_noise(8), op_jpeg(30)], q=40)]),
 dict(id="hard_lowcontrast_small", cat="size", tier="hard", desc="8 pt sans, 100 dpi, low contrast, noise, JPEG q25",
      pages=[P(simple_page(E["tech"] + E["science"] + E["news"][:2], "sans", 8, margin=34), HL, 100, [op_contrast(95, 200), op_noise(9), op_jpeg(25)], q=40)]),
 # ------------- short-line columns (canonical order: column by column) and counter-examples (row by row)
 dict(id="cols_patents_2col", cat="shortcols", tier="medium", orderMode="columns", desc="Two columns of patent numbers (2 words per line), uneven lengths, skew 1, JPEG, 200 dpi",
      pages=[A4P(list_cols(patents_cols("cols_patents_2col", 2, 52, 9), "References Cited"), 200, [op_skew(1), op_noise(6), op_jpeg(50)])]),
 dict(id="cols_codes_2col_grid", cat="shortcols", tier="medium", orderMode="columns", desc="Two equally long columns of patent numbers on one baseline grid (ambiguous with a 2-column table), clean 200 dpi",
      pages=[A4P(list_cols(patents_cols("cols_codes_2col_grid", 2, 48), "Cited Documents"), 200, [op_jpeg(60)], q=60)]),
 dict(id="hard_index_3col", cat="shortcols", tier="hard", orderMode="columns", desc="Back-of-book index, 3 columns, letter headings and indented sub-entries, skew -1, noise, JPEG, 200 dpi",
      pages=[A4P(list_cols(index_cols("hard_index_3col", 3, 62), "Index", gut=40), 200, [op_skew(-1), op_illum(.3), op_noise(8), op_jpeg(40)], q=50)]),
 dict(id="cols_glossary_2col", cat="shortcols", tier="medium", orderMode="columns", desc="Glossary, 2 narrow columns (term + wrapped definition, 2-4 words per line), uneven column lengths, 200 dpi",
      pages=[A4P(list_cols(glossary_cols("cols_glossary_2col", 2, 56), "Glossary of Machining Terms", size=9, lead=11.4, gut=40, m=70), 200, [op_skew(.5), op_jpeg(55)], q=55)]),
 dict(id="hard_directory_3col_head", cat="shortcols", tier="hard", orderMode="columns", desc="Staff directory: full-width heading above 3 columns of names under department headings, uneven columns, grey paper, noise, 150 dpi",
      pages=[A4P(list_cols(directory_cols("hard_directory_3col_head", 3, 17), "Staff Directory 2024", font="sans", boldfont="sansB", size=9.5, lead=12.5), 150, [op_skew(1.5), op_paper(225), op_illum(.4), op_noise(8), op_jpeg(35)], q=45)]),
 dict(id="cols_refs_hanging_2col", cat="shortcols", tier="medium", orderMode="columns", desc="Reference list, 2 narrow columns, hanging indents (3-4 words per line), 200 dpi",
      pages=[A4P(list_cols(refs_cols("cols_refs_hanging_2col", 2, 60), "References", size=9, lead=11, sub_indent=9, gut=34, m=80), 200, [op_jpeg(55)], q=55)]),
 dict(id="table_numbers_4col", cat="shortcols", tier="medium", desc="Counter-example: borderless 4-column numeric table (right-aligned), 44 rows, read row by row, 200 dpi",
      pages=[A4P(table_page(("Year", "Sales", "Index", "Units"), numeric_table("table_numbers_4col"), (80, 200, 280, 360), ("l", "r", "r", "r"), title="Annual Figures"), 200, [op_skew(.5), op_jpeg(55)])]),
 dict(id="table_words_4col", cat="shortcols", tier="medium", desc="Counter-example: borderless 4-column table of short codes/words/numbers (left-aligned text), 40 rows, read row by row, 150 dpi",
      pages=[A4P(table_page(("Code", "Colour", "Size", "Stock"), word_table("table_words_4col"), (70, 190, 300, 420), ("l", "l", "l", "r"), title="Stock List", lead=13), 150, [op_skew(-.7), op_noise(6), op_jpeg(40)], q=50)]),
 dict(id="hard_kv_form_2col", cat="shortcols", tier="hard", desc="Counter-example: key-value form, two label/value pairs per row, some blanks, read row by row, skew 2, noise, JPEG, 150 dpi",
      pages=[A4P(kv_form("hard_kv_form_2col"), 150, [op_skew(2), op_illum(.3), op_noise(8), op_jpeg(35)], q=45)]),
 dict(id="table_words_3col_same", cat="shortcols", tier="medium", desc="Counter-example: three-column word table (English/German/French, one short word per cell, all cells one format), 35 rows, read row by row, 200 dpi",
      pages=[A4P(table_page(("English", "German", "French"), TRI, (90, 230, 370), ("l", "l", "l"), title="Vocabulary", lead=13), 200, [op_jpeg(55)])]),
 dict(id="table_kv_wrapped", cat="shortcols", tier="medium", desc="Counter-example: label column + value column, a quarter of the values wrap to a second line, read row by row, skew 1, JPEG, 150 dpi",
      pages=[A4P(kv_wrapped("table_kv_wrapped"), 150, [op_skew(1), op_noise(5), op_jpeg(45)], q=50)]),
 dict(id="table_sparse_remarks", cat="shortcols", tier="medium", desc="Counter-example: table (part, quantity, remarks) whose remarks column is filled in 6 of 16 rows with single words, read row by row, 200 dpi",
      pages=[A4P(table_page(("Part", "Qty", "Remarks"), sparse_remarks("table_sparse_remarks"), (80, 220, 320), ("l", "r", "l"), title="Parts Check", lead=14), 200, [op_skew(.4), op_jpeg(55)])]),
 dict(id="table_checklist_marks", cat="shortcols", tier="medium", desc="Counter-example: checklist (item, X mark in 10 of 16 rows), read row by row, 200 dpi",
      pages=[A4P(table_page(("Item", "Done"), checklist_marks("table_checklist_marks"), (80, 300), ("l", "l"), title="Checklist", lead=14), 200, [op_skew(-.4), op_jpeg(55)])]),
 dict(id="table_ledger_alt", cat="shortcols", tier="medium", desc="Counter-example: ledger (date, description, debit, credit) with debit and credit cells alternating by row, 20 rows, read row by row, 150 dpi",
      pages=[A4P(table_page(("Date", "Description", "Debit", "Credit"), ledger("table_ledger_alt"), (70, 140, 400, 480), ("l", "l", "r", "r"), title="Ledger", lead=13), 150, [op_skew(.6), op_noise(5), op_jpeg(45)], q=50)]),
 dict(id="table_trailing_blanks", cat="shortcols", tier="medium", desc="Counter-example: three-column table whose last column is blank in the bottom 5 of 18 rows, read row by row, 200 dpi",
      pages=[A4P(table_page(("Item", "Location", "Status"), trailing_blanks("table_trailing_blanks"), (80, 210, 330), ("l", "l", "l"), title="Stock Locations", lead=14), 200, [op_jpeg(55)])]),
]

def main():
    OUT.mkdir(parents=True, exist_ok=True)
    only = sys.argv[1] if len(sys.argv) > 1 else ""
    man = []
    for it in ITEMS:
        if only not in it["id"]: continue
        m = build_item(it); man.append(m)
        print(f"{it['id']:32s} {(OUT / (it['id'] + '.pdf')).stat().st_size / 1024:7.0f} KB  words={sum(len(p['words']) for p in m['pages'])}", flush=True)
    mp = HERE / "corpus" / "synthetic.manifest.json"
    if not only: mp.write_text(json.dumps(man, ensure_ascii=False, separators=(",", ":")))
    elif man and mp.exists():  # filtered run: replace only the regenerated entries, keep the rest of the manifest
        old = {e["id"]: e for e in json.loads(mp.read_text())}; old.update({e["id"]: e for e in man})
        mp.write_text(json.dumps(list(old.values()), ensure_ascii=False, separators=(",", ":")))

if __name__ == "__main__": main()
