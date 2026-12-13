"""Parse a lab-guide index.html (the SD-WAN/index.html layout) into the myConverter document model.

Standard library only. Anything the parser does not recognise is kept as a raw "html" block,
so loading and re-exporting a page never silently drops content.
"""
from html import escape
from html.parser import HTMLParser
import re

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
BLOCK_TAGS = {"ul", "ol", "figure", "div", "pre", "table", "p", "details", "h1", "h2", "h3", "h4", "h5",
              "hr", "label", "section", "header", "blockquote"}
BOOL_ATTRS = {"open", "checked", "disabled", "hidden", "crossorigin"}
MAP_URL = "https://checkpointsw-devsec.github.io/DemoLab-Guides/PlayBooks/Shared-Books/index.html"


class Element:
    def __init__(self, tag, attrs, parent=None):
        self.tag = tag
        self.attrs = dict(attrs)
        self.children = []
        self.parent = parent

    @property
    def classes(self):
        return (self.attrs.get("class") or "").split()

    def has(self, cls):
        return cls in self.classes

    def elements(self):
        return [c for c in self.children if isinstance(c, Element)]

    def find(self, tag=None, cls=None):
        for c in self.elements():
            if (tag is None or c.tag == tag) and (cls is None or c.has(cls)):
                return c
        return None

    def find_all(self, tag=None, cls=None):
        """Depth-first search over all descendants."""
        out = []
        for c in self.elements():
            if (tag is None or c.tag == tag) and (cls is None or c.has(cls)):
                out.append(c)
            out.extend(c.find_all(tag, cls))
        return out

    def text(self):
        return "".join(c if isinstance(c, str) else c.text() for c in self.children)


class TreeBuilder(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Element("#root", {})
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        cur = self.stack[-1]
        if tag in ("li", "p") and cur.tag == tag:  # implicit close of an unclosed li / p
            self.stack.pop()
            cur = self.stack[-1]
        el = Element(tag, [(k, v if v is not None else "") for k, v in attrs], cur)
        cur.children.append(el)
        if tag not in VOID:
            self.stack.append(el)

    def handle_startendtag(self, tag, attrs):
        cur = self.stack[-1]
        cur.children.append(Element(tag, [(k, v if v is not None else "") for k, v in attrs], cur))

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def parse_dom(html):
    tb = TreeBuilder()
    tb.feed(html)
    tb.close()
    return tb.root


def serialize(node):
    if isinstance(node, str):
        return escape(node, quote=False)
    attrs = "".join(f" {k}" if v == "" and k in BOOL_ATTRS else f' {k}="{escape(v)}"'
                    for k, v in node.attrs.items())
    if node.tag in VOID:
        return f"<{node.tag}{attrs}>"
    return f"<{node.tag}{attrs}>{inner(node)}</{node.tag}>"


def inner(node):
    return "".join(serialize(c) for c in node.children)


def inline(nodes):
    """Serialize a run of inline nodes into normalised inline HTML."""
    s = "".join(serialize(n) for n in nodes)
    return re.sub(r"\s+", " ", s).strip()


def clean_text(s):
    return re.sub(r"\s+", " ", s or "").strip()


# ---------------------------------------------------------------- blocks

def parse_blocks(nodes):
    blocks, loose = [], []

    def flush():
        html = inline(loose)
        if html:
            blocks.append({"type": "p", "html": html})
        loose.clear()

    for n in nodes:
        if isinstance(n, str) or n.tag not in BLOCK_TAGS:
            loose.append(n)
            continue
        flush()
        b = parse_block(n)
        if b:
            blocks.append(b)
    flush()
    return blocks


def parse_list(el):
    style = "ul" if el.tag == "ul" else ("steps" if el.has("steps") else "ol")
    start = el.attrs.get("start")
    items = []
    for li in el.elements():
        if li.tag != "li":
            continue
        head, rest = [], []
        for c in li.children:
            if rest or (isinstance(c, Element) and c.tag in BLOCK_TAGS):
                rest.append(c)
            else:
                head.append(c)
        items.append({"html": inline(head), "children": parse_blocks(rest)})
    return {"type": "list", "style": style, "start": int(start) if start and start.isdigit() else None, "items": items}


def parse_table(table):
    head, rows = [], []
    thead = table.find("thead")
    if thead:
        tr = thead.find("tr")
        if tr:
            head = [inline(c.children) for c in tr.elements() if c.tag in ("th", "td")]
    trs = []
    for part in table.elements():
        if part.tag in ("tbody", "tfoot"):
            trs.extend(t for t in part.elements() if t.tag == "tr")
        elif part.tag == "tr":
            trs.append(part)
    for tr in trs:
        rows.append([inline(c.children) for c in tr.elements() if c.tag in ("th", "td")])
    return {"type": "table", "head": head, "rows": rows}


def parse_figure(el):
    img = el.find_all("img")
    img = img[0] if img else None
    src = img.attrs.get("src", "") if img else ""
    link = False
    parent = img.parent if img else None
    while parent is not None and parent is not el:
        if parent.tag == "a":
            href = parent.attrs.get("href")
            link = href if href and href != src else True
            break
        parent = parent.parent
    cap = el.find("figcaption")
    return {
        "type": "figure",
        "src": src,
        "alt": img.attrs.get("alt", "") if img else "",
        "link": link,
        "caption": inline(cap.children) if cap else "",
    }


def split_label(el):
    """Return (label inline html, remaining child nodes) for callout / questions boxes."""
    label, rest = "", []
    for c in el.children:
        if not label and isinstance(c, Element) and c.tag == "span" and c.has("label"):
            label = inline(c.children)
        else:
            rest.append(c)
    return label, rest


def summary_parts(details):
    summary = details.find("summary")
    nodes = [c for c in (summary.children if summary else [])
             if not (isinstance(c, Element) and c.tag == "span" and (c.has("chev") or c.has("tchev")))]
    body = [c for c in details.children if c is not summary]
    return nodes, body


def container_body(nodes, cls):
    for n in nodes:
        if isinstance(n, Element) and n.has(cls):
            return parse_blocks(n.children)
    return parse_blocks(nodes)


def parse_block(el):
    t = el.tag
    if t == "details" and (el.has("sub") or el.has("extra")):
        nodes, body = summary_parts(el)
        if el.has("sub"):
            h3 = next((n for n in nodes if isinstance(n, Element) and n.tag == "h3"), None)
            title = inline(h3.children) if h3 else inline(nodes)
            return {"type": "sub", "id": el.attrs.get("id", ""), "open": "open" in el.attrs, "title": title,
                    "toc": {"show": False, "label": ""}, "children": container_body(body, "inner")}
        tag = next((n for n in nodes if isinstance(n, Element) and n.tag == "span" and n.has("tag")), None)
        rest = [n for n in nodes if n is not tag]
        return {"type": "extra", "id": el.attrs.get("id", ""), "open": "open" in el.attrs,
                "tag": inline(tag.children) if tag else "", "title": inline(rest),
                "toc": {"show": False, "label": ""}, "children": container_body(body, "inner")}
    if t in ("h3", "h4"):
        return {"type": "heading", "level": int(t[1]), "html": inline(el.children)}
    if t == "p":
        style = next((name for name in ("lead", "note", "links") if el.has(name)), None)
        return {"type": "p", "html": inline(el.children), **({"style": style} if style else {})}
    if t in ("ul", "ol"):
        return parse_list(el)
    if t == "pre":
        code = el.find("code")
        text = (code or el).text()
        return {"type": "code", "lang": el.attrs.get("data-lang", ""), "code": text}
    if t == "div" and el.has("table-wrap") and el.find_all("table"):
        return parse_table(el.find_all("table")[0])
    if t == "table":
        return parse_table(el)
    if t == "figure":
        return parse_figure(el)
    if t == "div" and el.has("callout"):
        label, rest = split_label(el)
        variant = next((c for c in el.classes if c in ("result", "warn", "tip")), "")
        return {"type": "callout", "variant": variant, "label": label, "children": parse_blocks(rest)}
    if t == "div" and el.has("questions"):
        label, rest = split_label(el)
        return {"type": "questions", "label": label, "children": parse_blocks(rest)}
    if t == "div" and el.has("facts"):
        items = []
        for f in el.elements():
            b = f.find("b")
            items.append({"label": inline(b.children) if b else "",
                          "html": inline([c for c in f.children if c is not b])})
        return {"type": "facts", "items": items}
    if t == "label" and el.has("done-box"):
        inp = el.find("input")
        return {"type": "done", "id": inp.attrs.get("id", "") if inp else "",
                "label": inline([c for c in el.children if c is not inp])}
    if t == "hr":
        return {"type": "hr"}
    if t == "div" and not el.attrs:  # plain wrapper div: unwrap when it holds a single block
        blocks = parse_blocks(el.children)
        if len(blocks) == 1:
            return blocks[0]
    return {"type": "html", "html": serialize(el)}


# ---------------------------------------------------------------- page

def parse_toc(nav):
    """Return ({id: entry}, {id: child label}) from the sidebar menu."""
    top, sub = {}, {}
    group = ""
    for el in nav.elements():
        if el.tag == "p" and el.has("group"):
            group = clean_text(el.text())
        elif el.tag == "ol":
            for li in el.elements():
                details = li.find("details")
                a = None
                if details and details.find("summary"):
                    a = details.find("summary").find("a")
                    for child in details.find_all("a")[1:]:
                        if child.attrs.get("href", "").startswith("#"):
                            sub[child.attrs["href"][1:]] = clean_text(child.text())
                else:
                    a = li.find("a")
                if a is None or not a.attrs.get("href", "").startswith("#"):
                    continue
                num = a.find("span", "num")
                label = clean_text("".join(c if isinstance(c, str) else c.text()
                                           for c in a.children if c is not num))
                top[a.attrs["href"][1:]] = {"show": True, "label": label,
                                            "num": clean_text(num.text()) if num else "", "group": group}
    return top, sub


def parse_part(section):
    details = section.find("details")
    summary = details.find("summary") if details else None
    h2 = summary.find("h2") if summary else section.find_all("h2")[0] if section.find_all("h2") else None
    num, title = "", ""
    if h2:
        num_el = h2.find("span", "num")
        num = inline(num_el.children) if num_el else ""
        title = inline([c for c in h2.children if c is not num_el])
    time_el = summary.find("span", "time") if summary else None
    body_nodes = details.children if details else section.children
    return {"type": "part", "id": section.attrs.get("id", ""), "open": bool(details and "open" in details.attrs),
            "num": num, "title": title, "time": inline(time_el.children) if time_el else "",
            "toc": {"show": False, "label": "", "num": "", "group": ""},
            "children": container_body([c for c in body_nodes if c is not summary], "body")}


def parse_hero(header):
    h1 = header.find("h1")
    lead = header.find("p", "lead")
    rest = [c for c in header.children if c is not h1 and c is not lead]
    return {"type": "hero", "id": header.attrs.get("id", ""), "title": inline(h1.children) if h1 else "",
            "lead": inline(lead.children) if lead else "",
            "toc": {"show": False, "label": "", "num": "", "group": ""}, "children": parse_blocks(rest)}


def parse_manual(main, root, doc):
    article = main.find("article")
    rail = next(iter(main.find_all(cls="rail")), None)
    if not article or not rail:
        raise ValueError("Field Manual layout requires an article and a chapter rail")
    brand = next(iter(root.find_all("span", "brand")), None)
    label = rail.find("p", "label")
    doc.update(layout="manual", brand=inline([c for c in brand.children if c is not brand.find("span", "mark")])
               if brand else "", sideTitle=inline(label.children) if label else "")
    nav = rail.find("nav") or rail
    toc = {}
    group = ""
    for el in nav.elements():
        if el.has("group"):
            group = clean_text(el.text())
        if el.tag == "a" and el.attrs.get("href", "").startswith("#"):
            number = el.find("span", "number")
            toc[el.attrs["href"][1:]] = {
                "show": True, "num": clean_text(number.text()) if number else "", "group": group,
                "label": clean_text("".join(c if isinstance(c, str) else c.text() for c in el.children if c is not number))}
    quick = rail.find("details", "quick")
    if quick:
        doc["quick"] = {"summary": clean_text(quick.find("summary").text()),
                        "rows": [[inline(c.children) for c in row.elements()] for row in quick.find_all("tr")]}

    for el in article.elements():
        if el.tag == "header":
            eyebrow = el.find("p", "label")
            if eyebrow:
                el.children.remove(eyebrow)
            block = parse_hero(el)
            block["eyebrow"] = inline(eyebrow.children) if eyebrow else ""
        elif el.tag == "section" and el.has("chapter"):
            tag, h2 = el.find("p", "tag"), el.find("h2")
            children = []
            for child in el.elements():
                if child in (tag, h2):
                    continue
                if child.has("map-foot") and children and children[-1]["type"] == "topology":
                    continue  # The topology component renders its own status and fallback links.
                if child.tag == "iframe" and "data-live-map" in child.attrs and child.attrs.get("src") == MAP_URL:
                    children.append({"type": "topology", "title": child.attrs.get("title", "Lab network topology")})
                elif child.tag == "details" and not child.classes:
                    summary, rest = summary_parts(child)
                    children.append({"type": "extra", "id": child.attrs.get("id", ""), "open": "open" in child.attrs,
                                     "tag": "", "title": inline(summary), "toc": {"show": False, "label": ""},
                                     "children": parse_blocks(rest)})
                elif child.tag == "div" and child.has("links"):
                    children.append({"type": "p", "style": "links", "html": inline(child.children)})
                else:
                    children.append(parse_block(child))
            block = {"type": "part", "id": el.attrs.get("id", ""), "open": True, "time": "",
                     "num": inline(tag.children) if tag else "", "title": inline(h2.children) if h2 else "",
                     "toc": {"show": False, "label": "", "num": "", "group": ""}, "children": children}
        else:
            doc["blocks"].append(parse_block(el))
            continue
        if block["id"] in toc:
            block["toc"] = toc[block["id"]]
        doc["blocks"].append(block)

    def restore_submenus(blocks):
        for b in blocks:
            if b.get("type") in ("sub", "extra") and b["id"] in toc:
                b["toc"] = {"show": True, "label": toc[b["id"]]["label"]}
            restore_submenus(b.get("items" if b.get("type") == "list" else "children", []))
    restore_submenus(doc["blocks"])
    return doc


def parse_page(html):
    root = parse_dom(html)
    title_el = root.find_all("title")
    desc = next((m.attrs.get("content", "") for m in root.find_all("meta") if m.attrs.get("name") == "description"), "")
    doc = {"version": 1, "title": clean_text(title_el[0].text()) if title_el else "", "description": desc,
           "brand": "", "sideTitle": "", "quick": None, "blocks": []}

    main = next(iter(root.find_all("main")), None)
    if main and main.has("manual"):
        return parse_manual(main, root, doc)
    aside = next(iter(root.find_all("aside")), None)
    top, sub = {}, {}
    if aside is not None:
        brand = aside.find("p", "brand")
        side = aside.find("p", "side-title")
        doc["brand"] = inline(brand.children) if brand else ""
        doc["sideTitle"] = inline(side.children) if side else ""
        nav = aside.find("nav")
        if nav is not None:
            top, sub = parse_toc(nav)
        quick = aside.find("details", "quick")
        if quick is not None:
            summary = quick.find("summary")
            rows = [[inline(td.children) for td in tr.elements() if td.tag in ("td", "th")]
                    for tr in quick.find_all("tr")]
            doc["quick"] = {"summary": clean_text(summary.text()) if summary else "", "rows": rows}

    if main is None:  # not our layout: import the body as generic content in one part
        body = next(iter(root.find_all("body")), root)
        doc["blocks"] = [{"type": "part", "id": "part-1", "open": True, "num": "", "title": doc["title"] or "Imported",
                          "time": "", "toc": {"show": True, "label": "", "num": "", "group": ""},
                          "children": parse_blocks(body.children)}]
        return doc

    for el in main.elements():
        if el.tag == "header" and el.has("hero"):
            doc["blocks"].append(parse_hero(el))
        elif el.tag == "section" and el.has("part"):
            doc["blocks"].append(parse_part(el))
        else:
            b = parse_block(el)
            if b:
                doc["blocks"].append({"type": "part", "id": "", "open": True, "num": "", "title": "", "time": "",
                                      "toc": {"show": False, "label": "", "num": "", "group": ""},
                                      "children": [b]} if b["type"] != "html" else b)

    def apply(blocks):
        for b in blocks:
            bid = b.get("id")
            if b["type"] in ("part", "hero") and bid in top:
                b["toc"] = dict(top[bid])
            elif b["type"] in ("sub", "extra") and bid in sub:
                b["toc"] = {"show": True, "label": sub[bid]}
            for it in b.get("items", []) if b["type"] == "list" else []:
                apply(it["children"])
            apply(b.get("children", []))

    apply(doc["blocks"])
    return doc
