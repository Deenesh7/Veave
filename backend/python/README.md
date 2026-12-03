# Python extraction engines

`veave_extract.py` is a worker the Node server talks to (JSON lines over stdin/stdout, see `src/services/templateSites/documents/engines/pythonRunner.js`).
Every engine is optional; `GET /api/template-sites/:siteId/documents/engines` shows what is installed. When an engine is missing, fails or
times out, the next engine of the plan reads the document (`engines/index.js`), and the owner is told in the document's warnings and log.

## Install

    python3 -m venv backend/python/.venv
    backend/python/.venv/bin/pip install -r backend/python/requirements.txt

Models are downloaded on first use (Docling's layout and table models, PaddleOCR's recognition models) and cached; the first document is slow.
Environment: `VEAVE_PYTHON` (interpreter), `VEAVE_ENGINES_PYTHON=off` (never use Python), `DOCLING_TIMEOUT_MS`, `PADDLEOCR_LANG` (default `en`),
`DOCUMENT_OCR=off`, `DOCUMENT_DISABLED_ENGINES=name,name`, `DOCUMENT_ENGINES_<FORMAT>=name,name` (own plan for a format, e.g. `DOCUMENT_ENGINES_PDF=pdfjs`).

## Engines and licences (reviewed)

| Engine | Used for | Licence | Notes |
|---|---|---|---|
| Docling | PDF layout, reading order, tables, formulas, OCR | MIT | primary parser for PDF; merged with PDF.js (original pictures, links, page pictures) |
| PaddleOCR / PaddlePaddle | text in scans and pictures, boxes, confidence | Apache-2.0 | |
| python-pptx | PowerPoint shapes, positions, tables, charts, hyperlinks | MIT | first choice for .pptx |
| BeautifulSoup4 + lxml | static HTML files | MIT / BSD-3 | |
| PDF.js (`pdfjs-dist`) | PDF text layer, embedded pictures, links, page pictures | Apache-2.0 | built in (Node) |
| `@napi-rs/canvas` | drawing page and slide pictures | MIT | built in (Node) |
| linkedom, fast-xml-parser, yauzl, sharp | HTML DOM, OOXML, zip, images | MIT, MIT, MIT, Apache-2.0 | built in (Node) |
| Playwright (Chromium) | websites built by JavaScript | Apache-2.0 | Chromium is BSD-3 |
| LibreOffice | old .doc/.xls/.ppt conversion, true slide pictures | MPL-2.0 | used as a separate program, optional (`SOFFICE_PATH`) |
| **PyMuPDF** | PDF text/pictures/links (alternative engine) | **AGPL-3.0** | **off by default.** The AGPL requires publishing the source of a network service that uses it; use it only if that fits your product, then set `VEAVE_ALLOW_AGPL=1` and `pip install pymupdf`. The built-in PDF.js engine does the same work under Apache-2.0. |

No paid OCR or document service is called. The vision model that already serves the site (OpenRouter) is only a fallback when no OCR engine is installed.
