"""myConverter: local drag-and-drop editor for lab-guide pages (SD-WAN/index.html layout).

Run:  python server.py [--port 8765] [--no-browser]

Standard library only. Listens on 127.0.0.1 only. Every request needs the per-run session token
that is printed at start-up (it is exchanged for an HttpOnly, SameSite=Strict cookie).
"""
import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import string
import sys
import threading
import webbrowser
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import mc_parser
import md_parser

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
TEMPLATE = APP_DIR / "templates" / "base.html"
STAGING = APP_DIR / "workspace" / "images"   # images dropped into the editor before the first export
DEFAULT_BROWSE = APP_DIR.parent
FIELD_MANUAL = APP_DIR.parent / "demolab-manual.html"
GUIDE_ASSETS = APP_DIR.parent / "guide-assets"
DRIVES = "::drives"   # pseudo folder above a Windows drive root: lists the local drives
BLANK_PAGE = {"version": 1, "title": "New lab guide", "description": "", "brand": "", "sideTitle": "", "quick": None,
              "blocks": [{"type": "hero", "id": "overview", "title": "New lab guide", "lead": "Describe the lab.",
                          "toc": {"show": False, "label": "", "num": "", "group": ""}, "children": []}]}

STATIC_FILES = {"editor.html": "text/html; charset=utf-8", "core.js": "text/javascript; charset=utf-8",
                "editor.js": "text/javascript; charset=utf-8", "emoji.js": "text/javascript; charset=utf-8"}
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
               ".webp": "image/webp"}
MAGIC = {".png": [b"\x89PNG"], ".jpg": [b"\xff\xd8\xff"], ".jpeg": [b"\xff\xd8\xff"],
         ".gif": [b"GIF87a", b"GIF89a"], ".webp": [b"RIFF"]}
MAX_UPLOAD = 20 * 1024 * 1024
MAX_JSON = 30 * 1024 * 1024
COOKIE = "mc_session"
# Editor page: only our own script files run; the canvas (srcdoc iframe) inherits this policy.
EDITOR_CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
              "font-src https://fonts.gstatic.com; img-src 'self' data: blob: https:; frame-src 'self' about:; "
              "object-src 'none'; base-uri 'self'; form-action 'self'")


class State:
    token = secrets.token_urlsafe(32)
    port = 8765
    source_dir = None    # folder of the page that was loaded (its images/ are visible to the editor)
    target_dir = None    # folder of the last export
    preview = ""
    lock = threading.Lock()


def template_css():
    src = TEMPLATE.read_text(encoding="utf-8")
    start = src.index("<style>") + len("<style>\n")
    return src[start:src.index("</style>")]


def field_manual():
    """The optional Field Manual starter; the editor still works on regular guides without it."""
    try:
        manual = mc_parser.parse_page(FIELD_MANUAL.read_text(encoding="utf-8"))
        if manual.get("layout") != "manual":
            return {}
        components = (APP_DIR / "templates" / "manual-components.css").read_text(encoding="utf-8")
        return {"manual": manual, "manualCss": (GUIDE_ASSETS / "demolab.css").read_text(encoding="utf-8") + "\n" + components,
                "mapScript": (GUIDE_ASSETS / "live-map.js").read_text(encoding="utf-8")}
    except (OSError, ValueError):
        return {}


def list_drives():
    return [f"{c}:\\" for c in string.ascii_uppercase if os.path.exists(f"{c}:\\")]


def safe_image_name(name):
    """Reduce a file name to [A-Za-z0-9._-] and require an allowed image extension."""
    name = Path(unquote(name or "")).name
    stem, ext = Path(name).stem, Path(name).suffix.lower()
    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", stem).strip("-.") or "image"
    if ext not in IMAGE_TYPES:
        return None
    return stem[:80] + ext


def image_dirs():
    dirs = [STAGING]
    for d in (State.source_dir, State.target_dir):
        if d is not None:
            dirs.append(d / "images")
    return dirs


def find_image(name):
    name = safe_image_name(name)
    if not name:
        return None
    for d in image_dirs():
        p = d / name
        if p.is_file():
            return p
    return None


def is_image_bytes(blob, ext):
    return bool(blob) and any(blob.startswith(m) for m in MAGIC.get(ext, []))


def stage_image(name, blob):
    """Put an image into staging under a clean, unique name; returns the './images/<name>' reference.
    Same name + same bytes reuses the existing file; same name + other bytes gets a -2, -3... suffix."""
    STAGING.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(blob).hexdigest()
    ext = Path(name).suffix.lower()
    stem, final, n = Path(name).stem, name, 1
    while True:
        existing = find_image(final)
        if existing is None or file_hash(existing) == digest:
            break
        n += 1
        final = f"{stem}-{n}{ext}"
    if find_image(final) is None:
        (STAGING / final).write_bytes(blob)
    return f"./images/{final}"


EXTERNAL_REF = re.compile(r"^(?:[a-z][a-z0-9+.-]*:|/|\\|#)", re.I)   # http:, data:, C:, /abs, #anchor


def adopt_image(ref, base):
    """Make an image the loaded page uses available as ./images/<clean name>.
    Images already in ./images/ with a clean name stay as they are; images elsewhere next to the page
    (pics/a.png, ../shared/a.png, images/My Shot.png) are copied into staging, so the editor shows them
    and the export puts them into the images/ folder. Returns the reference to use."""
    if not isinstance(ref, str) or not ref.strip() or EXTERNAL_REF.match(ref.strip()):
        return ref
    rel = unquote(re.split(r"[?#]", ref.strip())[0])
    name = safe_image_name(Path(rel).name)
    if not name:
        return ref                      # not an image (a link to a page, a PDF ...)
    p = (base / rel).resolve()
    m = re.fullmatch(r"(?:\./)?images/([^/]+)", rel)
    if m and m.group(1) == name and p.is_file():
        return f"./images/{name}"
    try:
        blob = p.read_bytes() if p.is_file() and p.stat().st_size <= MAX_UPLOAD else b""
    except OSError:
        blob = b""
    if not is_image_bytes(blob, Path(name).suffix.lower()):
        return ref                      # missing or not a real image: keep it, the export reports it
    return stage_image(name, blob)


def adopt_images(model, base):
    """Apply adopt_image to every image reference in a parsed page model."""
    def fix_attr(m):
        return m.group(1) + adopt_image(m.group(2), base) + '"'

    def walk(x):
        if isinstance(x, list):
            for v in x:
                walk(v)
        elif isinstance(x, dict):
            if x.get("type") == "figure":
                x["src"] = adopt_image(x.get("src"), base)
                if isinstance(x.get("link"), str):     # true = links to its own src
                    x["link"] = adopt_image(x["link"], base)
            elif x.get("type") == "html" and isinstance(x.get("html"), str):
                x["html"] = re.sub(r'(\b(?:src|href)=")([^"]*)"', fix_attr, x["html"])
            for v in x.values():
                if isinstance(v, (list, dict)):
                    walk(v)
    walk(model)
    return model


def export_image_refs(html):
    """Collect local image references and catch a figure pointing at the images folder itself."""
    refs = set()
    pending = [(mc_parser.parse_dom(html), False)]
    while pending:
        el, in_figure = pending.pop()
        in_figure = in_figure or el.tag == "figure"
        pending.extend((child, in_figure) for child in el.elements())
        for attr in ("src", "href"):
            value = el.attrs.get(attr)
            if not value:
                continue
            path = re.split(r"[?#]", value.strip(), maxsplit=1)[0].replace("\\", "/")
            path = path.removeprefix("./")
            if in_figure and el.tag == "img" and attr == "src" and path.rstrip("/").lower() == "images":
                raise ValueError(f'An image component points to the folder "{value}". '
                                 'Drop a picture onto the component or pick an image file in Properties, then export again.')
            if path.startswith("images/"):
                name = path[len("images/"):]
                if "/" not in name and safe_image_name(name):
                    refs.add(name)
    return sorted(refs)


def file_hash(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def resolve_path(raw):
    if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
        raise ValueError("A path is required")
    return Path(raw.strip().strip('"')).expanduser().resolve()


class Handler(BaseHTTPRequestHandler):
    server_version = "myConverter/1.0"

    def log_message(self, fmt, *args):  # quiet: one short line per request
        sys.stderr.write("%s %s\n" % (self.command, self.path.split("?")[0]))

    # ------------------------------------------------------------ helpers
    def send(self, status, body=b"", ctype="application/json; charset=utf-8", headers=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def json(self, status, obj):
        self.send(status, json.dumps(obj, ensure_ascii=False))

    def error(self, status, msg):
        self.json(status, {"error": msg})

    def host_ok(self):
        host = (self.headers.get("Host") or "").lower()
        return host in (f"127.0.0.1:{State.port}", f"localhost:{State.port}")

    def authed(self):
        cookie = SimpleCookie(self.headers.get("Cookie") or "")
        val = cookie[COOKIE].value if COOKIE in cookie else ""
        return secrets.compare_digest(val, State.token)

    def read_body(self, limit):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("Request too large")
        return self.rfile.read(n) if n else b""

    def read_json(self):
        data = json.loads(self.read_body(MAX_JSON) or b"{}")
        if not isinstance(data, dict):
            raise ValueError("JSON object expected")
        return data

    # ------------------------------------------------------------ routing
    def do_GET(self):
        if not self.host_ok():
            return self.error(HTTPStatus.FORBIDDEN, "Bad host")
        url = urlparse(self.path)
        if url.path == "/":
            token = parse_qs(url.query).get("token", [""])[0]
            if token and secrets.compare_digest(token, State.token):
                # Swap the URL token for a cookie and drop it from the address bar.
                return self.send(HTTPStatus.SEE_OTHER, headers={
                    "Location": "/",
                    "Set-Cookie": f"{COOKIE}={State.token}; HttpOnly; SameSite=Strict; Path=/"})
            if not self.authed():
                return self.send(HTTPStatus.UNAUTHORIZED, "Open the URL with ?token=... printed by server.py",
                                 "text/plain; charset=utf-8")
            page = (STATIC_DIR / "editor.html").read_text(encoding="utf-8").replace("{{MC_TOKEN}}", State.token)
            return self.send(HTTPStatus.OK, page, STATIC_FILES["editor.html"], {"Content-Security-Policy": EDITOR_CSP})
        if not self.authed():
            return self.error(HTTPStatus.UNAUTHORIZED, "Not authenticated")
        if url.path.startswith("/static/"):
            name = url.path[len("/static/"):]
            if name not in STATIC_FILES:
                return self.error(HTTPStatus.NOT_FOUND, "Not found")
            return self.send(HTTPStatus.OK, (STATIC_DIR / name).read_bytes(), STATIC_FILES[name])
        if url.path == "/api/template":
            try:
                css = template_css()
            except (OSError, ValueError) as e:
                return self.error(HTTPStatus.INTERNAL_SERVER_ERROR, f"Cannot load the page template: {e}")
            return self.json(HTTPStatus.OK, {"css": css, "browseRoot": str(DEFAULT_BROWSE), "blank": BLANK_PAGE,
                                             "drives": DRIVES if os.name == "nt" else "", **field_manual()})
        m = re.fullmatch(r"/(?:work|preview)/images/([^/]+)", url.path)
        if m:
            p = find_image(m.group(1))
            if not p:
                return self.error(HTTPStatus.NOT_FOUND, "Image not found")
            return self.send(HTTPStatus.OK, p.read_bytes(), IMAGE_TYPES[p.suffix.lower()])
        if url.path == "/preview/":
            with State.lock:
                html = State.preview
            return self.send(HTTPStatus.OK, html or "<p>Nothing to preview yet.</p>", "text/html; charset=utf-8",
                             {"Content-Security-Policy": "script-src 'none'"})
        return self.error(HTTPStatus.NOT_FOUND, "Not found")

    def do_POST(self):
        if not self.host_ok():
            return self.error(HTTPStatus.FORBIDDEN, "Bad host")
        origin = self.headers.get("Origin")
        if origin and origin not in (f"http://127.0.0.1:{State.port}", f"http://localhost:{State.port}"):
            return self.error(HTTPStatus.FORBIDDEN, "Bad origin")
        if not self.authed() or self.headers.get("X-MC-Token") != State.token:
            return self.error(HTTPStatus.UNAUTHORIZED, "Not authenticated")
        routes = {"/api/ls": self.api_ls, "/api/load": self.api_load, "/api/upload": self.api_upload,
                  "/api/export": self.api_export, "/api/preview": self.api_preview}
        fn = routes.get(urlparse(self.path).path)
        if not fn:
            return self.error(HTTPStatus.NOT_FOUND, "Not found")
        try:
            fn()
        except (ValueError, OSError, json.JSONDecodeError) as e:
            self.error(HTTPStatus.BAD_REQUEST, str(e))

    # ------------------------------------------------------------ API
    def api_ls(self):
        data = self.read_json()
        if os.name == "nt" and data.get("path") == DRIVES:
            return self.json(HTTPStatus.OK, {"path": DRIVES, "parent": "", "dirs": list_drives(), "files": []})
        p = resolve_path(data.get("path") or str(DEFAULT_BROWSE))
        if p.is_file():
            p = p.parent
        if not p.is_dir():
            raise ValueError(f"Not a folder: {p}")
        dirs, files = [], []
        for c in sorted(p.iterdir(), key=lambda c: c.name.lower()):
            if c.name.startswith("."):
                continue
            if c.is_dir():
                dirs.append(c.name)
            elif c.suffix.lower() in (".html", ".htm", ".md"):
                files.append(c.name)
        parent = str(p.parent) if p.parent != p else (DRIVES if os.name == "nt" else "")
        self.json(HTTPStatus.OK, {"path": str(p), "parent": parent,
                                  "dirs": dirs, "files": files})

    def api_load(self):
        data = self.read_json()
        p = resolve_path(data.get("path"))
        if p.is_dir():
            p = p / "index.html"
        suffix = p.suffix.lower()
        if suffix not in (".html", ".htm", ".md") or not p.is_file():
            raise ValueError(f"No HTML or Markdown file at {p}")
        source = p.read_text(encoding="utf-8-sig")
        if suffix == ".md":
            model = md_parser.parse_markdown(source, p.stem, manual=bool(field_manual()))
        else:
            model = mc_parser.parse_page(source)
        with State.lock:
            State.source_dir = p.parent
        adopt_images(model, p.parent)
        md = sorted(c.name for c in p.parent.iterdir() if c.suffix.lower() == ".md" and c.is_file())
        self.json(HTTPStatus.OK, {"path": str(p), "model": model, "mdFiles": md})

    def api_upload(self):
        name = safe_image_name(self.headers.get("X-Filename"))
        if not name:
            raise ValueError("Only PNG, JPEG, GIF and WebP images are accepted")
        blob = self.read_body(MAX_UPLOAD)
        ext = Path(name).suffix.lower()
        if not is_image_bytes(blob, ext):
            raise ValueError(f"{name} has a {ext} extension, but its contents do not match that image format. "
                             "Save the picture as PNG, JPEG, GIF, or WebP and try again.")
        self.json(HTTPStatus.OK, {"src": stage_image(name, blob)})

    def api_preview(self):
        data = self.read_json()
        with State.lock:
            State.preview = str(data.get("html") or "")
        self.json(HTTPStatus.OK, {"url": "/preview/"})

    def api_export(self):
        data = self.read_json()
        target = resolve_path(data.get("path"))
        if target.is_dir() or not target.suffix:
            target = target / "index.html"
        if target.suffix.lower() not in (".html", ".htm"):
            raise ValueError("The target must be an .html file or a folder")
        md_name = (data.get("mdName") or "").strip()
        if md_name:
            if Path(md_name).name != md_name or not md_name.lower().endswith(".md"):
                raise ValueError("The Markdown file name must be a plain name ending in .md")
        html, md = data.get("html"), data.get("md")
        if not isinstance(html, str) or not html.strip():
            raise ValueError("Nothing to export")
        refs = export_image_refs(html)
        out_dir = target.parent
        files = [target] + ([out_dir / md_name] if md_name else [])
        existing = [str(f) for f in files if f.exists()]
        if existing and not data.get("overwrite"):
            return self.json(HTTPStatus.CONFLICT, {"exists": existing})

        out_dir.mkdir(parents=True, exist_ok=True)
        copied, missing = [], []
        if refs:
            (out_dir / "images").mkdir(exist_ok=True)
        for ref in refs:
            src = find_image(ref)
            dst = out_dir / "images" / (safe_image_name(ref) or "_")
            if src is None:
                if not dst.is_file():
                    missing.append(ref)
                continue
            if src.resolve() != dst.resolve() and (not dst.is_file() or file_hash(dst) != file_hash(src)):
                shutil.copyfile(src, dst)
                copied.append(ref)
        target.write_text(html, encoding="utf-8", newline="\n")
        written = [str(target)]
        if md_name and isinstance(md, str):
            (out_dir / md_name).write_text(md, encoding="utf-8", newline="\n")
            written.append(str(out_dir / md_name))
        with State.lock:
            State.target_dir = out_dir
            State.source_dir = out_dir
        self.json(HTTPStatus.OK, {"written": written, "copied": copied, "missing": missing, "path": str(target)})


def main():
    ap = argparse.ArgumentParser(description="myConverter local editor")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true", help="do not open the browser")
    args = ap.parse_args()
    State.port = args.port
    httpd = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    url = f"http://127.0.0.1:{args.port}/?token={State.token}"
    print(f"myConverter editor: {url}\nPress Ctrl+C to stop.", flush=True)
    if not args.no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
