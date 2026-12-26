---
name: oasis-print-publishing
description: "Use for Oasis VMPrint PDF/PNG/SDL publishing: paper and media options, timeline decks, output paths, and artifact verification. Load oasis-browser first."
when-to-use: "When publishing a page or HTML as VMPrint PDF, PNG, SDL, or settled HTML."
---

# Oasis print and publishing

Load `oasis-browser` first. Use this skill for **VMPrint PDF, PNG, SDL, and HTML output** and for checking print artifacts.

## Presets and multiple formats

Set `options.preset` to `report` (paged print layout), `app` (paged screen layout), `scroll` (continuous screen layout), or `deck` (timeline). Explicit PDF options override the preset.

```json
{"url":"https://example.com/","formats":["pdf","png","html"],"path":".oasis/publication","options":{"preset":"report","diagnostics":true}}
```

Use `oasis_native action=export` to export the current interactive page, preserving its state. Use `oasis_batch` to publish several inputs. For localized URL printing, set `options.locale` and `options.timezone`. Printing reuses warm isolated pools; `options.pool:false` selects a dedicated process.

## Pick the right path

- **One-shot capture:** `oasis_print url=... format=pdf path=... options={...}`.
- **Live page PNG / SDL:** `oasis_native action=capture` and `oasis_native action=observe`.
- **Live page PDF:** use `oasis_native action="export"` with `params.format:"pdf"` to preserve the current page state. Playwright compatibility sessions support `oasis_browser action="pdf"`.
- **Markdown source:** `oasis_markdown_pdf markdown=... title=... path=... options={...}` converts generated Markdown to a review-ready PDF with safe HTML (raw HTML disabled) and print-friendly CSS.
- **Raster screenshot:** `oasis_native action=capture` or `oasis_print ... format=png`.
- **Structured inspection:** `oasis_print ... format=sdl` or `format=sdl-json`.

Use `oasis_print` for a fresh capture, a timeline deck, or a quick artifact.
Use `oasis_markdown_pdf` for chat deliverables, specs, notes, and reports whose source is Markdown; keep the concise answer in chat and attach the PDF.

## PDF options

```text
oasis_print url=https://example.com format=pdf path=report.pdf options={paperFormat:"A4", mediaType:"screen"}
```

- `paperFormat`: `LETTER`, `LEGAL`, `TABLOID`, `A3`, `A4`, or `A5`.
- `mediaType`: `print` (default; print CSS and pagination) or `screen` (on-screen styling).
- `layoutMode`: `paged` or `continuous` (one full-height sheet).
- `layoutWidth`: `paper`, `viewport`, or a CSS-pixel number.
- `scale`: 0.1–2.0.
- `landscape`, `margins`, `marginTop/Right/Bottom/Left`, `pageRanges`, `printBackground`, `shrinkToFit`, `title`, `compress`.

`report`-style defaults use print CSS; if the requirement is “what I see on screen,” pass `mediaType:"screen"`. For a tall app, `layoutMode:"continuous"` avoids pagination.

## Timeline decks

`options.frames` (1–120), `options.intervalMs`, and `options.startMs` produce a multi-frame PDF via `renderPdfTimeline`. Use explicit frame counts for animated CSS decks; headless animation timing is not real-time.

## PNG and SDL

```text
oasis_native action=capture path=.oasis/exports/full.png params={fullDocument:true, scale:0.5}
oasis_native action=capture path=.oasis/exports/button.png params={handle:"@e7",revision:"<revision>",padding:12}
oasis_print url=https://example.com format=sdl-json
```

For an element crop, use a fresh handle + revision. For full-document PNG, set `fullDocument:true`.

## Paths and verification

- Outputs must stay inside the session workspace unless `allowOutsideWorkspace` is configured.
- Binary formats without `path` go to `.oasis/exports/`.
- Check the file exists, is non-empty, and starts with the expected signature (`%PDF-` for PDF, PNG signature for PNG). For visual acceptance, inspect the rendered PDF/PNG; do not assume success from the tool result alone.
- SDL and SDL JSON output redact password/OTP-like values. PDFs and screenshots can still contain visible sensitive data; review them before sharing.

## Limits

- No exposed header/footer templates, encryption, PDF/A, tagged accessibility, bookmarks, or signatures.
- Oasis is pre-alpha; print fidelity is not universal Chrome parity.
- The CLI/SDK is proprietary pre-alpha software; review its license before redistribution.
