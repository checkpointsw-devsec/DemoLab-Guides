"""Markdown spans and figures for the editor's typed document model."""
import re
import string
from html import escape, unescape

from mc_parser import parse_dom


_ESCAPE = re.compile(r"\\([" + re.escape(string.punctuation) + r"])")
_ATTRS = r"""(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?/?>"""
_TAG = r"</?[a-zA-Z][\w-]*" + _ATTRS
_LINKED_IMAGE = re.compile(r"<a" + _ATTRS + r"\s*(<img" + _ATTRS + r")\s*</a\s*>", re.I)
_TOKEN = re.compile(r"""\\.|\\\n| {2,}\n|`+|!?\[|\*{1,3}|_{1,3}|~~|<https?://[^<>\s]+>"""
                    r"""|<[\w.+-]+@[\w.-]+>|\bhttps?://[^\s<>"']+|""" + _TAG, re.I)
_DEST = re.compile(r"""(?:<([^<>\n]*)>|((?:\\.|[^\s()\\]|\((?:\\.|[^()\\]|\([^()]*\))*\))*))"""
                   r"""(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*""")
_TAGS = {"strong", "b", "em", "i", "s", "u", "code", "br", "sup", "sub", "kbd"}
_ALIAS = {"strike": "s", "del": "s", "ins": "u"}


def _label(text):
    return " ".join(text.casefold().split())


def _url(value, image=False):
    value = unescape(_ESCAPE.sub(r"\1", value)).strip()
    scheme = re.match(r"^([a-z][a-z0-9+.-]*):", value, re.I)
    if re.search(r"[\x00-\x1f\x7f]", value):
        return ""
    allowed = ("http", "https") if image else ("http", "https", "mailto", "ftp")
    if scheme and scheme[1].lower() not in allowed:
        return ""
    return value


def reference_definition(line):
    match = re.fullmatch(r" {0,3}\[([^\[\]]+)\]:[ \t]*(.+?)\s*", line)
    if match:
        dest = _DEST.fullmatch(match[2])
        if dest:
            return _label(match[1]), dest[1] or dest[2] or ""
    return None


def _link(text, pos, refs):
    """Read the label and destination of an inline or reference link."""
    i, depth = pos + 1, 1
    while i < len(text):
        if text[i] == "\\":
            i += 2
            continue
        if text[i] == "[":
            depth += 1
        elif text[i] == "]":
            depth -= 1
            if not depth:
                break
        i += 1
    if i == len(text) or depth:
        return None
    label, end = text[pos + 1:i], i + 1
    if text.startswith("(", end):
        dest = _DEST.match(text, end + 1)
        if dest and text.startswith(")", dest.end()):
            return label, dest[1] or dest[2] or "", dest.end() + 1
        return None
    ref = re.match(r"\[([^\[\]]*)\]", text[end:]) if text.startswith("[", end) else None
    key = _label(ref[1] if ref and ref[1] else label)
    if key in refs:
        return label, refs[key], end + (ref.end() if ref else 0)
    return None


def _attrs(tag):
    return parse_dom(tag).elements()[0].attrs


def _anchor(label, url):
    return f'<a href="{escape(url)}">{label}</a>' if url else label


def _figure(src, alt, link=False):
    if not src:
        return escape(alt, quote=False)
    return {"type": "figure", "src": src, "alt": alt, "caption": "", "link": True if link == src else link}


def _as_text(item):
    if isinstance(item, str):
        return item
    url = item["link"] if isinstance(item["link"], str) else item["src"]
    return _anchor(escape(item["alt"] or item["src"], quote=False), url)


def _html_span(token, text, start):
    end = start + len(token)
    if token.lower().startswith(("<https://", "<http://")):
        url = _url(token[1:-1])
        return _anchor(escape(url, quote=False), url), end
    if re.fullmatch(r"<[\w.+-]+@[\w.-]+>", token):
        return _anchor(token[1:-1], "mailto:" + token[1:-1]), end
    tag = re.match(r"</?([\w-]+)", token)[1].lower()
    tag = _ALIAS.get(tag, tag)
    closing = token.startswith("</")
    if tag in _TAGS:
        return ("<br>" if tag == "br" else f"<{'/' if closing else ''}{tag}>"), end
    if tag == "img" and not closing:
        attrs = _attrs(token)
        return _figure(_url(attrs.get("src", ""), image=True), attrs.get("alt", "")), end
    if tag == "a":
        if closing:
            return "</a>", end
        url = _url(_attrs(token).get("href", ""))
        linked = _LINKED_IMAGE.match(text, start)
        if linked:
            attrs = _attrs(linked[1])
            return _figure(_url(attrs.get("src", ""), image=True), attrs.get("alt", ""), url or False), linked.end()
        return (f'<a href="{escape(url)}">' if url else "<a>"), end
    return escape(token, quote=False), end


def _spans(text, refs, depth=0, in_link=False):
    """Yield sanitized inline HTML and figure blocks in source order."""
    pos = 0
    while depth < 24:
        match = _TOKEN.search(text, pos)
        if not match:
            break
        start, end = match.span()
        yield escape(unescape(text[pos:start]), quote=False)
        token = match[0]
        value = escape(token, quote=False)
        if token.endswith("\n"):
            value = "<br>"
        elif token[0] == "\\" and token[1] in string.punctuation:
            value = escape(token[1], quote=False)
        elif token[0] == "`":
            close = re.search(r"(?<!`)" + token + r"(?!`)", text[end:])
            if close:
                code = text[end:end + close.start()].replace("\n", " ")
                if code.startswith(" ") and code.endswith(" ") and code.strip():
                    code = code[1:-1]
                value = "<code>" + escape(code, quote=False) + "</code>"
                end += close.end()
        elif token in ("[", "!["):
            result = _link(text, end - 1, refs)
            if result:
                label, target, end = result
                if token == "![":
                    value = _figure(_url(target, image=True), unescape(_ESCAPE.sub(r"\1", label)))
                else:
                    content = [part for part in _spans(label, refs, depth + 1, in_link=True) if part]
                    url = _url(target)
                    if len(content) == 1 and isinstance(content[0], dict):
                        image = content[0]
                        value = _figure(image["src"], image["alt"], link=url or False)
                    else:
                        value = _anchor("".join(_as_text(part) for part in content), url)
        elif token[0] in "*_~" and end < len(text) and not text[end].isspace():
            inside_word = token[0] == "_" and start and text[start - 1].isalnum()
            if not inside_word:
                after = r"(?!\w)" if token[0] == "_" else "(?!" + re.escape(token[0]) + ")"
                close = re.search(r"(?<![\s\\])" + re.escape(token) + after, text[end:])
                if close and close.start():
                    nested = _spans(text[end:end + close.start()], refs, depth + 1, in_link)
                    body = "".join(_as_text(part) for part in nested)
                    tag = "s" if token == "~~" else "em" if len(token) == 1 else "strong"
                    if len(token) == 3:
                        body = f"<em>{body}</em>"
                    value = f"<{tag}>{body}</{tag}>"
                    end += close.end()
        elif token[0] == "<":
            value, end = _html_span(token, text, start)
            if isinstance(value, str) and re.fullmatch(r"<a(?: href=.*)?>|</a>", value):
                in_link = value != "</a>"
        elif not in_link and token.lower().startswith(("https://", "http://")):
            url = token.rstrip(".,;:!?")
            while url.endswith(")") and url.count(")") > url.count("("):
                url = url[:-1]
            end = start + len(url)
            value = _anchor(escape(unescape(url), quote=False), _url(url))
        yield value
        pos = end
    yield escape(unescape(text[pos:]), quote=False)


def inline(text, refs=None):
    return "".join(_as_text(item) for item in _spans(text, refs or {}))


def paragraph_blocks(text, refs=None):
    blocks, pending = [], []
    for item in _spans(text, refs or {}):
        if isinstance(item, str):
            pending.append(item)
            continue
        html = "".join(pending).strip()
        if html:
            blocks.append({"type": "p", "html": html})
        blocks.append(item)
        pending.clear()
    html = "".join(pending).strip()
    if html:
        blocks.append({"type": "p", "html": html})
    return blocks
