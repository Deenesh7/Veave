#!/usr/bin/env python3
"""
Veave document extraction worker.

A small long-running process that the Node server talks to over stdin/stdout, one JSON object per line:

    request : {"id": 1, "cmd": "docling", "args": {"path": "...", "outdir": "..."}}
    response: {"id": 1, "ok": true, "result": {...}}      or      {"id": 1, "ok": false, "error": "..."}

Every command returns the element vocabulary the Node side understands (see engines/pythonAdapters.js):

    {"pages": [{"number", "kind", "width", "height", "elements": [...]}], "metadata": {...}, "warnings": [...]}
    element: {"type", "text", "level", "rows", "cells", "bbox" [x0,y0,x1,y1 as 0..1 fractions, top-left origin], "imageFile",
              "mime", "alt", "caption", "links": [{"url","text"}], "confidence", "formula"}

Engines (each optional; `health` says which are importable) and their licences:
    docling      MIT          document layout, reading order, tables, formulas, OCR           (primary parser)
    paddleocr    Apache-2.0   text recognition with boxes and confidence                      (OCR)
    python-pptx  MIT          slides, shapes, positions, tables, charts, hyperlinks, pictures
    bs4          MIT          static HTML
    pymupdf      AGPL-3.0     NOT used unless VEAVE_ALLOW_AGPL=1 (see README.md)
"""
import json
import os
import sys
import traceback

URL_SAFE = ("http://", "https://", "mailto:", "tel:")


def log(*parts):
    print(*parts, file=sys.stderr, flush=True)


def safe_url(value):
    value = (value or "").strip()
    return value if value.lower().startswith(URL_SAFE) and len(value) < 2000 else ""


def module_version(name):
    try:
        module = __import__(name)
        return getattr(module, "__version__", "installed")
    except Exception:  # noqa: BLE001
        return None


def health(_args=None):
    allow_agpl = os.environ.get("VEAVE_ALLOW_AGPL") == "1"
    return {
        "python": sys.version.split()[0],
        "engines": {
            "docling": module_version("docling"),
            "paddleocr": module_version("paddleocr"),
            "python-pptx": module_version("pptx"),
            "bs4": module_version("bs4"),
            "pymupdf": module_version("fitz") if allow_agpl else None,
        },
    }


# ---------------------------------------------------------------------------------------------------------------- docling
_docling_converter = None


def docling_converter():
    global _docling_converter
    if _docling_converter is None:
        from docling.datamodel.base_models import InputFormat
        from docling.datamodel.pipeline_options import PdfPipelineOptions
        from docling.document_converter import DocumentConverter, PdfFormatOption

        options = PdfPipelineOptions()
        options.generate_picture_images = True
        options.generate_page_images = False
        options.images_scale = 2.0
        options.do_table_structure = True
        options.do_ocr = os.environ.get("DOCLING_OCR", "on") != "off"
        _docling_converter = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=options)})
    return _docling_converter


def norm_bbox(bbox, page_w, page_h):
    """A docling bounding box -> fractions of the page, top-left origin."""
    try:
        top_left = bbox.to_top_left_origin(page_h)
        l, t, r, b = top_left.l, top_left.t, top_left.r, top_left.b
    except Exception:  # noqa: BLE001
        l, t, r, b = bbox.l, bbox.t, bbox.r, bbox.b
    if not page_w or not page_h:
        return None
    clamp = lambda v: max(0.0, min(1.0, v))  # noqa: E731
    return [clamp(l / page_w), clamp(t / page_h), clamp(r / page_w), clamp(b / page_h)]


def docling_run(args):
    path, outdir = args["path"], args["outdir"]
    os.makedirs(outdir, exist_ok=True)
    result = docling_converter().convert(path)
    doc = result.document
    pages = {}
    warnings = []
    for number, page in doc.pages.items():
        pages[number] = {"number": number, "kind": "page", "width": page.size.width, "height": page.size.height, "elements": []}
    order = 0
    for item, level in doc.iterate_items():
        label = str(getattr(item, "label", "") or "").split(".")[-1].lower()
        prov = (getattr(item, "prov", None) or [None])[0]
        if prov is None:
            continue
        page = pages.get(prov.page_no)
        if page is None:
            continue
        bbox = norm_bbox(prov.bbox, page["width"], page["height"])
        order += 1
        element = {"bbox": bbox, "readingOrder": order, "confidence": None}
        cls = item.__class__.__name__
        if cls == "TableItem":
            data = item.data
            rows = [["" for _ in range(data.num_cols)] for _ in range(data.num_rows)]
            cells = []
            for cell in data.table_cells:
                r0, c0 = cell.start_row_offset_idx, cell.start_col_offset_idx
                if r0 < data.num_rows and c0 < data.num_cols:
                    rows[r0][c0] = (cell.text or "").strip()
                cells.append({"row": r0, "col": c0, "rowSpan": max(1, cell.end_row_offset_idx - r0), "colSpan": max(1, cell.end_col_offset_idx - c0), "text": (cell.text or "").strip(), "header": bool(getattr(cell, "column_header", False))})
            caption = ""
            try:
                caption = item.caption_text(doc)
            except Exception:  # noqa: BLE001
                pass
            element.update({"type": "table", "rows": rows, "cells": cells, "caption": caption, "headerRow": any(c["header"] for c in cells)})
        elif cls == "PictureItem":
            image_file = None
            try:
                image = item.get_image(doc)
                if image is not None:
                    image_file = os.path.join(outdir, "figure-%d.png" % order)
                    image.save(image_file, "PNG")
            except Exception as error:  # noqa: BLE001
                warnings.append("A figure image could not be cut out: %s" % error)
            caption = ""
            try:
                caption = item.caption_text(doc)
            except Exception:  # noqa: BLE001
                pass
            element.update({"type": "image", "imageFile": image_file, "mime": "image/png", "caption": caption, "renderedCrop": True})
        else:
            text = (getattr(item, "text", "") or "").strip()
            if not text:
                continue
            kind = {"title": "heading", "section_header": "heading", "list_item": "list_item", "caption": "caption", "formula": "equation", "page_header": "metadata", "page_footer": "metadata", "footnote": "note", "code": "paragraph"}.get(label, "paragraph")
            element.update({"type": kind, "text": text})
            if kind == "heading":
                element["level"] = 1 if label == "title" else min(4, max(1, int(getattr(item, "level", 1) or 1) + 1))
            if kind == "metadata":
                element["kind"] = "header" if label == "page_header" else "footer"
            if kind == "equation":
                element["formula"] = text
        page["elements"].append(element)
    meta = {}
    try:
        meta["title"] = getattr(doc, "name", "") or ""
    except Exception:  # noqa: BLE001
        pass
    return {"pages": [pages[key] for key in sorted(pages)], "metadata": meta, "warnings": warnings}


# -------------------------------------------------------------------------------------------------------------- paddleocr
_paddle = None


def paddle_engine():
    global _paddle
    if _paddle is None:
        from paddleocr import PaddleOCR

        lang = os.environ.get("PADDLEOCR_LANG", "en")
        try:  # PaddleOCR 3.x
            _paddle = PaddleOCR(lang=lang, use_doc_orientation_classify=False, use_doc_unwarping=False, use_textline_orientation=False)
        except TypeError:  # 2.x
            _paddle = PaddleOCR(lang=lang, use_angle_cls=True, show_log=False)
    return _paddle


def poly_to_bbox(poly, width, height):
    xs = [float(point[0]) for point in poly]
    ys = [float(point[1]) for point in poly]
    return [max(0.0, min(xs) / width), max(0.0, min(ys) / height), min(1.0, max(xs) / width), min(1.0, max(ys) / height)]


def paddle_run(args):
    """Text lines of ONE picture with their boxes (fractions of the picture) and confidence."""
    from PIL import Image

    path = args["path"]
    with Image.open(path) as image:
        width, height = image.size
    engine = paddle_engine()
    lines = []
    if hasattr(engine, "predict"):
        for page in engine.predict(path):
            data = page if isinstance(page, dict) else (getattr(page, "json", {}) or {})
            data = data.get("res", data)
            texts, scores = data.get("rec_texts", []), data.get("rec_scores", [])
            polys = data.get("rec_polys", None)
            if polys is None:
                polys = data.get("dt_polys", [])
            for text, score, poly in zip(texts, scores, polys):
                lines.append({"text": text, "confidence": float(score), "bbox": poly_to_bbox(poly, width, height)})
    else:
        for page in engine.ocr(path, cls=True) or []:
            for box, (text, score) in page or []:
                lines.append({"text": text, "confidence": float(score), "bbox": poly_to_bbox(box, width, height)})
    lines = [line for line in lines if (line["text"] or "").strip()]
    lines.sort(key=lambda line: (round(line["bbox"][1] * 60), line["bbox"][0]))
    return {"width": width, "height": height, "lines": lines}


# ----------------------------------------------------------------------------------------------------------------- pptx
def pptx_run(args):
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    path, outdir = args["path"], args["outdir"]
    os.makedirs(outdir, exist_ok=True)
    presentation = Presentation(path)
    sw, sh = float(presentation.slide_width or 1), float(presentation.slide_height or 1)
    warnings, pages = [], []
    props = presentation.core_properties
    meta = {"title": props.title or "", "author": props.author or "", "subject": props.subject or "", "created": str(props.created or ""), "modified": str(props.modified or "")}
    counter = [0]

    def box(shape):
        try:
            if shape.left is None or shape.width is None:
                return None
            return [max(0.0, shape.left / sw), max(0.0, shape.top / sh), min(1.0, (shape.left + shape.width) / sw), min(1.0, (shape.top + shape.height) / sh)]
        except Exception:  # noqa: BLE001
            return None

    def walk(shapes, out, number):
        for shape in shapes:
            kind = shape.shape_type
            if kind == MSO_SHAPE_TYPE.GROUP:
                walk(shape.shapes, out, number)
                continue
            bbox = box(shape)
            link = ""
            try:
                link = safe_url(shape.click_action.hyperlink.address)
            except Exception:  # noqa: BLE001
                pass
            if kind == MSO_SHAPE_TYPE.PICTURE:
                try:
                    counter[0] += 1
                    ext = shape.image.ext or "png"
                    file = os.path.join(outdir, "slide%d-img%d.%s" % (number, counter[0], ext))
                    with open(file, "wb") as handle:
                        handle.write(shape.image.blob)
                    alt = ""
                    try:
                        alt = shape._element.nvPicPr.cNvPr.get("descr") or ""
                    except Exception:  # noqa: BLE001
                        pass
                    out.append({"type": "image", "imageFile": file, "mime": shape.image.content_type, "alt": alt, "bbox": bbox, "links": [{"url": link, "text": alt}] if link else []})
                except Exception as error:  # noqa: BLE001
                    warnings.append("A picture on slide %d could not be read: %s" % (number, error))
                continue
            if getattr(shape, "has_table", False) and shape.has_table:
                rows, cells = [], []
                for r, row in enumerate(shape.table.rows):
                    values = []
                    for c, cell in enumerate(row.cells):
                        values.append(cell.text.strip())
                        if cell.is_merge_origin:
                            cells.append({"row": r, "col": c, "rowSpan": cell.span_height, "colSpan": cell.span_width, "text": cell.text.strip()})
                    rows.append(values)
                out.append({"type": "table", "rows": rows, "cells": cells, "bbox": bbox, "headerRow": True})
                continue
            if getattr(shape, "has_chart", False) and shape.has_chart:
                chart = shape.chart
                title = ""
                try:
                    title = chart.chart_title.text_frame.text if chart.has_title else ""
                except Exception:  # noqa: BLE001
                    pass
                rows = []
                try:
                    plot = chart.plots[0]
                    categories = [str(c) for c in plot.categories]
                    series = list(plot.series)
                    rows = [[""] + [s.name or "" for s in series]]
                    for i, category in enumerate(categories):
                        rows.append([category] + [str(list(s.values)[i]) if i < len(list(s.values)) else "" for s in series])
                except Exception as error:  # noqa: BLE001
                    warnings.append("Chart data on slide %d could not be read: %s" % (number, error))
                out.append({"type": "chart", "title": title, "chartKind": str(chart.chart_type).split(".")[-1].split(" ")[0].lower(), "rows": rows, "bbox": bbox})
                continue
            if getattr(shape, "has_text_frame", False) and shape.has_text_frame:
                placeholder = ""
                try:
                    placeholder = str(shape.placeholder_format.type).split(".")[-1].split(" ")[0].lower() if shape.is_placeholder else ""
                except Exception:  # noqa: BLE001
                    pass
                paragraphs = []
                for paragraph in shape.text_frame.paragraphs:
                    text = "".join(run.text for run in paragraph.runs).strip()
                    if not text:
                        continue
                    links, size, bold = [], 0, False
                    for run in paragraph.runs:
                        try:
                            address = safe_url(run.hyperlink.address)
                            if address:
                                links.append({"url": address, "text": run.text})
                        except Exception:  # noqa: BLE001
                            pass
                        try:
                            size = max(size, run.font.size.pt if run.font.size else 0)
                            bold = bold or bool(run.font.bold)
                        except Exception:  # noqa: BLE001
                            pass
                    paragraphs.append({"text": text, "level": paragraph.level, "links": links, "size": size, "bold": bold})
                if paragraphs:
                    out.append({"type": "text", "placeholder": placeholder, "paragraphs": paragraphs, "bbox": bbox, "links": ([{"url": link, "text": ""}] if link else [])})

    for number, slide in enumerate(presentation.slides, start=1):
        elements = []
        walk(slide.shapes, elements, number)
        notes = ""
        try:
            if slide.has_notes_slide:
                notes = slide.notes_slide.notes_text_frame.text.strip()
        except Exception:  # noqa: BLE001
            pass
        if notes:
            elements.append({"type": "note", "text": notes})
        pages.append({"number": number, "kind": "slide", "width": sw / 12700.0, "height": sh / 12700.0, "elements": elements})
    return {"pages": pages, "metadata": meta, "warnings": warnings}


# ------------------------------------------------------------------------------------------------------------------ html
def html_run(args):
    from bs4 import BeautifulSoup

    with open(args["path"], "rb") as handle:
        soup = BeautifulSoup(handle.read(), "lxml")
    for tag in soup(["script", "style", "noscript", "template"]):
        tag.decompose()
    elements = []

    def text_of(node):
        return " ".join(node.get_text(" ", strip=True).split())

    for node in soup.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "table", "img", "blockquote"]):
        name = node.name
        if name in ("p", "blockquote"):
            text = text_of(node)
            if text:
                links = [{"url": safe_url(a.get("href")), "text": text_of(a)} for a in node.find_all("a", href=True) if safe_url(a.get("href"))]
                elements.append({"type": "quote" if name == "blockquote" else "paragraph", "text": text, "links": links})
        elif name[0] == "h" and len(name) == 2:
            text = text_of(node)
            if text:
                elements.append({"type": "heading", "level": int(name[1]), "text": text})
        elif name in ("ul", "ol"):
            if node.find_parent(["ul", "ol"]):
                continue
            items = [text_of(li) for li in node.find_all("li", recursive=False)]
            items = [i for i in items if i]
            if items:
                elements.append({"type": "list", "listItems": items})
        elif name == "table":
            rows = [[text_of(cell) for cell in tr.find_all(["th", "td"])] for tr in node.find_all("tr")]
            rows = [row for row in rows if any(row)]
            if rows:
                elements.append({"type": "table", "rows": rows, "headerRow": bool(node.find("th"))})
        elif name == "img":
            src = node.get("src") or ""
            if src:
                elements.append({"type": "image", "src": src, "alt": node.get("alt") or ""})
    for a in soup.find_all("a", href=True):
        url = safe_url(a.get("href"))
        if url:
            elements.append({"type": "link", "url": url, "text": text_of(a)})
    title = soup.title.get_text(strip=True) if soup.title else ""
    return {"pages": [{"number": 1, "kind": "page", "width": 0, "height": 0, "elements": elements}], "metadata": {"title": title}, "warnings": []}


# --------------------------------------------------------------------------------------------------------------- pymupdf
def pymupdf_run(args):
    if os.environ.get("VEAVE_ALLOW_AGPL") != "1":
        raise RuntimeError("PyMuPDF is AGPL-licensed and is switched off. Set VEAVE_ALLOW_AGPL=1 only if its licence fits your product.")
    import importlib

    fitz = importlib.import_module("fitz")  # PyMuPDF is optional (AGPL): loaded by name so it is only needed when switched on

    path, outdir = args["path"], args["outdir"]
    os.makedirs(outdir, exist_ok=True)
    document = fitz.open(path)
    pages = []
    for index, page in enumerate(document, start=1):
        width, height = page.rect.width, page.rect.height
        elements = []
        for block in page.get_text("dict")["blocks"]:
            bbox = [block["bbox"][0] / width, block["bbox"][1] / height, block["bbox"][2] / width, block["bbox"][3] / height]
            if block["type"] == 0:
                text = " ".join(span["text"] for line in block["lines"] for span in line["spans"]).strip()
                if text:
                    elements.append({"type": "paragraph", "text": text, "bbox": bbox})
        for number, image in enumerate(page.get_images(full=True), start=1):
            data = document.extract_image(image[0])
            file = os.path.join(outdir, "p%d-i%d.%s" % (index, number, data["ext"]))
            with open(file, "wb") as handle:
                handle.write(data["image"])
            rects = page.get_image_rects(image[0])
            bbox = [rects[0].x0 / width, rects[0].y0 / height, rects[0].x1 / width, rects[0].y1 / height] if rects else None
            elements.append({"type": "image", "imageFile": file, "mime": "image/" + data["ext"], "bbox": bbox})
        for link in page.get_links():
            url = safe_url(link.get("uri"))
            if url:
                elements.append({"type": "link", "url": url, "text": page.get_textbox(link["from"]).strip()})
        pages.append({"number": index, "kind": "page", "width": width, "height": height, "elements": elements})
    return {"pages": pages, "metadata": dict(document.metadata or {}), "warnings": []}


COMMANDS = {"health": health, "docling": docling_run, "paddleocr": paddle_run, "pptx": pptx_run, "html": html_run, "pymupdf": pymupdf_run}


def serve():
    # Libraries print progress to stdout; the protocol uses the real stdout only, everything else goes to stderr.
    channel = sys.stdout
    sys.stdout = sys.stderr
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = {}
        try:
            request = json.loads(line)
            handler = COMMANDS[request["cmd"]]
            result = handler(request.get("args") or {})
            response = {"id": request.get("id"), "ok": True, "result": result}
        except Exception as error:  # noqa: BLE001
            log(traceback.format_exc())
            response = {"id": request.get("id"), "ok": False, "error": "%s: %s" % (error.__class__.__name__, error)}
        channel.write(json.dumps(response, default=str) + "\n")
        channel.flush()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "health":
        print(json.dumps(health()))
    else:
        serve()
