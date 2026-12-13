"""Import Markdown lab guides into the same editable blocks as an HTML guide."""
from html import escape, unescape
import re

from md_inline import inline, paragraph_blocks, reference_definition


ATX = re.compile(r"^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)")
SETEXT = re.compile(r"^ {0,3}(=+|-+)[ \t]*$")
FENCE = re.compile(r"^( {0,3})(`{3,}|~{3,})(.*)$")
BULLET = re.compile(r"^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)")
RULE = re.compile(r"^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$")
QUOTE = re.compile(r"^ {0,3}> ?")
ANCHOR = re.compile(r"""^\s*<a\s+(?:id|name)=["']([\w-]+)["']\s*>\s*</a>\s*$""", re.I)
CENTER = re.compile(r"""^\s*<div\s+align\s*=\s*(?:"center"|'center'|center)\s*>\s*$""", re.I)


def cells(line):
    row = re.split(r"(?<!\\)\|", line.strip())
    if row and not row[0]:
        row.pop(0)
    if row and not row[-1]:
        row.pop()
    return [cell.strip() for cell in row]


def starts_block(line):
    return ATX.match(line) or FENCE.match(line) or BULLET.match(line) or QUOTE.match(line) or RULE.match(line)


def parse_list(lines, i, refs):
    first = BULLET.match(lines[i])
    indent, mark = first.group(1, 2)
    ordered = mark[0].isdigit()
    items = []
    while i < len(lines):
        marker = BULLET.match(lines[i])
        if not marker or marker[1] != indent or marker[2][-1] != mark[-1] or RULE.match(lines[i]):
            break
        width = marker.end()
        item = [lines[i][width:]]
        i += 1
        while i < len(lines):
            line = lines[i]
            if not line.strip():
                item.append("")
            elif line.startswith(" " * width):
                item.append(line[width:])
            elif item[-1] and not starts_block(line):
                item.append(line)  # Lazy paragraph continuation
            else:
                break
            i += 1
        items.append({"html": "", "children": parse_blocks(item, refs)})
    return {"type": "list", "style": "ol" if ordered else "ul",
            "start": int(mark[:-1]) if ordered else None, "items": items}, i


def parse_blocks(lines, refs):
    """Collect block structure before formatting text so forward references work."""
    blocks, paragraph = [], []

    def flush():
        if paragraph:
            blocks.append({"type": "p", "html": "\n".join(paragraph)})
            paragraph.clear()

    i = 0
    centered = 0
    while i < len(lines):
        line = lines[i]
        fence = FENCE.match(line)
        heading = ATX.match(line)
        underline = SETEXT.match(line)
        if not line.strip():
            flush()
        elif fence:
            flush()
            i += 1
            closing = re.compile(r"^ {0,3}" + fence[2][0] + "{" + str(len(fence[2])) + r",}[ \t]*$")
            code = []
            while i < len(lines) and not closing.match(lines[i]):
                body = lines[i]
                code.append(body[min(len(fence[1]), len(body) - len(body.lstrip(" "))):])
                i += 1
            info = fence[3].strip().split()
            blocks.append({"type": "code", "lang": info[0] if info else "", "code": "\n".join(code)})
        elif heading:
            flush()
            title = re.sub(r"[ \t]+#+[ \t]*$", "", heading[2] or "").strip()
            blocks.append({"type": "heading", "level": len(heading[1]), "html": title})
        elif underline and paragraph:
            blocks.append({"type": "heading", "level": 1 if underline[1][0] == "=" else 2,
                           "html": " ".join(paragraph).strip()})
            paragraph.clear()
        elif RULE.match(line):
            flush()
            blocks.append({"type": "hr"})
        elif BULLET.match(line):
            flush()
            block, i = parse_list(lines, i, refs)
            blocks.append(block)
            continue
        elif QUOTE.match(line):
            flush()
            quote = []
            while i < len(lines) and QUOTE.match(lines[i]):
                quote.append(QUOTE.sub("", lines[i], count=1))
                i += 1
            blocks.append({"type": "callout", "variant": "", "label": "", "children": parse_blocks(quote, refs)})
            continue
        elif not paragraph and line.startswith(("    ", "\t")):
            code = []
            while i < len(lines) and (not lines[i].strip() or lines[i].startswith(("    ", "\t"))):
                code.append(lines[i][1:] if lines[i].startswith("\t") else lines[i][4:])
                i += 1
            blocks.append({"type": "code", "lang": "", "code": "\n".join(code).rstrip("\n")})
            continue
        elif (len(paragraph) == 1 and "|" in paragraph[0] and "|" in line
              and len(cells(line)) == len(cells(paragraph[0]))
              and all(re.fullmatch(r":?-{3,}:?", cell) for cell in cells(line))):
            head = cells(paragraph.pop())
            i += 1
            rows = []
            while i < len(lines) and "|" in lines[i] and not starts_block(lines[i]):
                rows.append(cells(lines[i]))
                i += 1
            blocks.append({"type": "table", "head": head, "rows": rows})
            continue
        elif anchor := ANCHOR.fullmatch(line):
            flush()
            blocks.append({"type": "html", "html": f'<a id="{anchor[1]}"></a>'})
        elif CENTER.fullmatch(line):
            flush()
            centered += 1
        elif centered and line.strip().lower() == "</div>":
            flush()
            centered -= 1
        elif not paragraph and (definition := reference_definition(line)):
            refs.setdefault(*definition)
        else:
            paragraph.append(line.lstrip())
        i += 1
    flush()
    return blocks


def format_blocks(blocks, refs):
    for block in blocks:
        kind = block["type"]
        if kind == "p":
            yield from paragraph_blocks(block["html"], refs)
            continue
        if kind == "heading":
            block["html"] = inline(block["html"], refs)
        elif kind == "table":
            for row in [block["head"], *block["rows"]]:
                row[:] = [inline(cell, refs) for cell in row]
        elif kind == "callout":
            block["children"] = list(format_blocks(block["children"], refs))
        elif kind == "list":
            for item in block["items"]:
                children = list(format_blocks(item["children"], refs))
                if children and children[0]["type"] == "p":
                    item["html"] = children.pop(0)["html"]
                item["children"] = children
        yield block


def plain(html):
    return unescape(re.sub(r"<[^>]*>", "", html)).strip()


def parse_markdown(text, title_fallback, manual=False):
    refs = {}
    parsed = parse_blocks(text.lstrip("\ufeff").splitlines(), refs)
    blocks = []
    for block in format_blocks(parsed, refs):
        # Markdown exported by this editor puts explicit anchors immediately before titles.
        if block["type"] == "heading" and block["level"] <= 3 and blocks and blocks[-1]["type"] == "html":
            anchor = ANCHOR.fullmatch(blocks[-1]["html"])
            if anchor:
                blocks.pop()
                block["anchor"] = anchor[1]
        blocks.append(block)

    title = escape(title_fallback)
    title_anchor = ""
    if blocks and blocks[0]["type"] == "heading" and blocks[0]["level"] == 1:
        first = blocks.pop(0)
        title = first["html"] or title
        title_anchor = first.get("anchor", "")

    ids = {"toc", "guide", "nav-hide"}

    def heading_id(html, anchor):
        slug = re.sub(r"[^\w -]", "", plain(html).lower()).strip().replace(" ", "-")
        base = anchor or slug or "section"
        result = base
        suffix = 0
        while result in ids:
            suffix += 1
            result = f"{base}-{suffix}"
        ids.add(result)
        return result

    hero = {"type": "hero", "title": title, "id": heading_id(title, title_anchor), "lead": "",
            "toc": {"show": True, "label": "Overview", "num": "", "group": ""}, "children": []}
    doc = {"version": 1, "title": plain(title), "description": "", "brand": "Check Point Demo Lab",
           "sideTitle": "Hands-On Lab", "quick": None, "blocks": [hero]}
    if manual:
        doc.update(layout="manual", sideTitle="Chapters")
        hero["eyebrow"] = "Field manual"

    # Guides use either H1 or H2 for their chapters. Keep their nesting and TOC links.
    chapter_level = min((b["level"] for b in blocks if b["type"] == "heading"), default=2)
    section_stack = []
    chapter = 0
    for block in blocks:
        if block["type"] != "heading" or block["level"] > max(3, chapter_level):
            parent = section_stack[-1][1] if section_stack else hero
            parent["children"].append(block)
            continue
        level, heading = block["level"], block["html"]
        while section_stack and section_stack[-1][0] >= level:
            section_stack.pop()
        section = {"id": heading_id(heading, block.get("anchor")), "title": heading, "open": True, "children": [],
                   "toc": {"show": True, "label": "", "num": "", "group": ""}}
        if section_stack:
            section["type"] = "sub"
            section_stack[-1][1]["children"].append(section)
        else:
            chapter += 1
            numbered = re.match(r"^(Part|Chapter) (\d+):\s+", heading, re.I)
            num = f"{'Chapter' if manual else 'Part'} {chapter}"
            if numbered:
                num = numbered[0].rstrip(": ")
                section["title"] = heading[numbered.end():]
            section.update(type="part", num=num, time="")
            section["toc"]["num"] = str(chapter)
            doc["blocks"].append(section)
        section_stack.append((level, section))
    return doc
