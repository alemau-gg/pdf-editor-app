# Fonts

This directory holds the TTF font files and `fonts.json`, which configures the font registry used for PDF import, the in-browser pdfme Designer, and PDF export.

## Shipped fonts

- `NotoSans-Regular.ttf` (`NotoSans-Regular`, fallback)
- `NotoSans-Bold.ttf` (`NotoSans-Bold`)

Licensed under the SIL Open Font License 1.1 (see `OFL.txt`).

## Adding a brand font family

No code changes are needed.

1. Drop the `.ttf` files into this `fonts/` directory (for example, `Brand-Regular.ttf` and `Brand-Bold.ttf`).
2. Add entries to `fonts` in `fonts.json` and, if PDFs embed the font under aliases or alternate PostScript names, add `match` or `pattern` rules in `rules`.
3. Keep exactly one font marked `"fallback": true`.
4. Restart the server so the registry reloads `fonts.json`.

### Example (`fonts.json` snippet with comments — remove comments before saving JSON)

```jsonc
{
  "fonts": [
    // Set fallback: true on the single default font for unmapped PDFs.
    { "key": "Brand-Regular", "file": "Brand-Regular.ttf", "fallback": true },
    { "key": "Brand-Bold", "file": "Brand-Bold.ttf" },
    // Keep Noto Sans available if existing PDFs reference it.
    { "key": "NotoSans-Regular", "file": "NotoSans-Regular.ttf" },
    { "key": "NotoSans-Bold", "file": "NotoSans-Bold.ttf" }
  ],
  "rules": [
    // Exact matches (after stripping any 6-letter PDF subset prefix like ABCDEF+).
    // Keys listed in `fonts` also match themselves as exact automatically.
    { "match": "Brand-Regular", "fontKey": "Brand-Regular", "exact": true },
    { "match": "Brand-Bold", "fontKey": "Brand-Bold", "exact": true },
    // Optional PostScript alias that maps to the same face:
    { "match": "BrandSansPS-Regular", "fontKey": "Brand-Regular", "exact": true },
    { "match": "BrandSansPS-Bold", "fontKey": "Brand-Bold", "exact": true },

    // Approximate fallbacks for standard PDF fonts (exact: false triggers a warning).
    { "match": "Helvetica", "fontKey": "Brand-Regular", "exact": false },
    { "match": "Arial", "fontKey": "Brand-Regular", "exact": false },
    { "match": "ArialMT", "fontKey": "Brand-Regular", "exact": false },
    { "match": "Helvetica-Bold", "fontKey": "Brand-Bold", "exact": false },
    { "match": "Arial-BoldMT", "fontKey": "Brand-Bold", "exact": false },
    { "match": "Arial,Bold", "fontKey": "Brand-Bold", "exact": false },

    // Pattern rules run after exact matches and registered keys, in order.
    { "pattern": "bold|black|heavy|semibold", "flags": "i", "fontKey": "Brand-Bold", "exact": false }
  ]
}
```
