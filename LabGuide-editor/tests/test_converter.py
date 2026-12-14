"""Tests for myConverter. Run from the myConverter folder:  python -m unittest discover -s tests -v
Needs Node.js on PATH (the HTML / Markdown rendering is the same core.js the editor uses)."""
import http.client
import json
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

APP = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(APP))

import mc_parser  # noqa: E402
import server  # noqa: E402

SAMPLE = APP.parent / "PlayBooks" / "SD-WAN" / "index.html"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def render(model, tmp, assets=None):
    """Render a model with core.js; returns (html, markdown)."""
    m, h, md = tmp / "m.json", tmp / "o.html", tmp / "o.md"
    m.write_text(json.dumps(model), encoding="utf-8")
    args = ["node", str(APP / "tests" / "render.js"), str(m), str(h), str(md)]
    if assets is not None:
        args.append(str(assets))
    subprocess.run(args, check=True)
    return h.read_text(encoding="utf-8"), md.read_text(encoding="utf-8")


def node_eval(js):
    out = subprocess.run(["node", "-e", f"const MC=require({json.dumps(str(APP / 'static' / 'core.js'))});"
                          f"process.stdout.write(JSON.stringify({js}))"], check=True, capture_output=True, encoding="utf-8")
    return json.loads(out.stdout)


def body_of(html):
    s = re.sub(r"<!--.*?-->", "", html, flags=re.S)
    s = s[s.index("<body>"):]
    s = re.sub(r"&#(\d+);", lambda m: chr(int(m.group(1))), s)
    return re.sub(r"\s+", " ", re.sub(r">\s+<", "><", s))


@unittest.skipUnless(SAMPLE.is_file(), "SD-WAN/index.html sample not found")
class RoundTrip(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_sample_body_round_trips_exactly(self):
        src = SAMPLE.read_text(encoding="utf-8")
        html, _ = render(mc_parser.parse_page(src), self.tmp)
        self.assertEqual(body_of(src), body_of(html))

    def test_model_is_stable(self):
        model = mc_parser.parse_page(SAMPLE.read_text(encoding="utf-8"))
        html, _ = render(model, self.tmp)
        self.assertEqual(model, mc_parser.parse_page(html))

    def test_no_raw_fallback_blocks_for_sample(self):
        model = mc_parser.parse_page(SAMPLE.read_text(encoding="utf-8"))
        self.assertNotIn('"type": "html"', json.dumps(model))

    def test_export_has_no_javascript(self):
        html, _ = render(mc_parser.parse_page(SAMPLE.read_text(encoding="utf-8")), self.tmp)
        self.assertNotRegex(html, r"(?i)<script|\son[a-z]+\s*=|javascript:")

    def test_markdown(self):
        _, md = render(mc_parser.parse_page(SAMPLE.read_text(encoding="utf-8")), self.tmp)
        self.assertTrue(md.startswith('<a id="overview"></a>\n\n# Check Point SD-WAN'))
        self.assertIn("- [Part 0: Get familiar with the environment](#part-0)", md)
        self.assertIn("```bash\nvi /var/tmp/payload.json\n```", md)
        self.assertIn("![Gateways and Servers health view](./images/Gateway-health.png)", md)
        self.assertIn("> **Expected result**", md)
        self.assertIn("- [ ] Mark Part 0 as done", md)


class FieldManual(unittest.TestCase):
    @unittest.skipUnless((APP.parent / "demolab-manual.html").is_file(), "Optional Field Manual starter is not installed")
    def test_edit_render_reload_actual_manual(self):
        src = (APP.parent / "demolab-manual.html").read_text(encoding="utf-8")
        model = mc_parser.parse_page(src)
        hero, *chapters = model["blocks"]
        self.assertEqual(model["layout"], "manual")
        self.assertEqual([b["id"] for b in chapters], ["access", "topology", "prepare", "awx", "policy"])
        self.assertNotIn('"type": "html"', json.dumps(model))
        self.assertEqual(hero["title"], "Your lab, step by step.")
        self.assertEqual(chapters[1]["toc"]["label"], "Map & credentials")
        chapters[1]["title"] = "Updated network diagram"
        script = (APP.parent / "guide-assets" / "live-map.js").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            html, md = render(model, Path(tmp))
        self.assertEqual(mc_parser.parse_page(html), model)
        self.assertEqual(re.findall(r"<script>\s*(.*?)\s*</script>", html, re.S), [script.strip()])
        self.assertEqual(html.count('<iframe data-live-map'), 1)
        self.assertIn("Updated network diagram", md)
        self.assertIn(mc_parser.MAP_URL, md)
        self.assertIn(r".\ImportDemoLabToGitLab.ps1 -Apply", md)
        self.assertNotIn('contenteditable=', html)

    def test_manual_template_and_trusted_map_round_trip(self):
        # Exercise the optional layout even in checkouts without the standalone Field Manual starter.
        src = (APP / "tests" / "fixtures" / "field-manual.html").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            assets = Path(tmp)
            (assets / "demolab.css").write_text(".manual { display: grid; }", encoding="utf-8")
            (assets / "live-map.js").write_text("/* fixture map updater */", encoding="utf-8")
            model = mc_parser.parse_page(src)
            self.assertEqual(model["layout"], "manual")
            chapter = model["blocks"][1]
            chapter["title"] = "Updated chapter"
            chapter["children"][0]["html"] = 'See <a href="../notes.html">the notes</a>.'
            html, md = render(model, assets, assets)
            self.assertEqual(mc_parser.parse_page(html), model)
            self.assertIn(".manual { display: grid; }", html)
            self.assertEqual(re.findall(r"<script>\s*(.*?)\s*</script>", html, re.S), ["/* fixture map updater */"])
            self.assertIn("[the notes](../notes.html)", md)
            self.assertIn("Updated chapter", md)
            self.assertNotIn("contenteditable=", html)

            # A different frame and a script embedded in the source must never reach the output.
            src = src.replace(mc_parser.MAP_URL, "https://example.org/untrusted")
            src = src.replace("</head>", "<script>unknownScript()</script></head>")
            html, _ = render(mc_parser.parse_page(src), assets, assets)
            self.assertNotIn("unknownScript", html)
            self.assertNotIn("<iframe", html)
            self.assertNotIn("<script", html)


class Emoji(unittest.TestCase):
    def test_emoji_survive_html_markdown_and_reload(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            model = node_eval("(() => { const d = MC.newDocument(); const p = MC.newBlock('p');"
                              r" p.html = '✅ Done ⚠️ check <strong>🔒 lock</strong>';"
                              " d.blocks[d.blocks.length - 1].children.push(p); return d; })()")
            html, md = render(model, tmp)
            self.assertIn("✅ Done ⚠️ check", md)
            self.assertIn("**\U0001f512 lock**", md)
            self.assertEqual(model, mc_parser.parse_page(html))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class Sanitizing(unittest.TestCase):
    def test_pasted_link_destinations(self):
        hrefs = ["https://example.test/a?b=1&c=2", "../guide.html#lab", "#intro", "mailto:team@example.test",
                 "javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,test"]
        self.assertEqual(node_eval(json.dumps(hrefs) + ".map(MC.linkHref)"), hrefs[:4] + ["", "", ""])
        link = '<a href="../Lab Guide (1).html?x=1&amp;y=2">Read [v2] <strong>guide</strong></a>'
        self.assertEqual(node_eval("MC.inlineMd(" + json.dumps(link) + ")"),
                         r"[Read \[v2\] **guide**](<../Lab Guide (1).html?x=1&y=2>)")

    def test_inline_allowlist(self):
        out = node_eval('MC.cleanInline(\'<b onclick="x()">a</b><img src=x onerror=alert(1)>'
                        '<a href="javascript:alert(1)">l</a><a href="https://x" target="_blank">ok</a><span>s</span>\')')
        self.assertEqual(out, '<b>a</b><a>l</a><a href="https://x" target="_blank">ok</a>s')

    def test_underline_strike_and_font_spans(self):
        out = node_eval("MC.cleanInline('<u>a</u> <strike>b</strike> <del>c</del> <span class=\"f-mono\">d</span> "
                        "<span class=\"evil\" style=\"x\">e</span> <span class=\"f-cond\"><span>f</span></span>')")
        self.assertEqual(out, '<u>a</u> <s>b</s> <s>c</s> <span class="f-mono">d</span> e <span class="f-cond">f</span>')
        md = node_eval("MC.inlineMd('<u>a</u> <s>b</s> <span class=\"f-mono\"><b>d</b></span>')")
        self.assertEqual(md, "<ins>a</ins> ~~b~~ **d**")

    def test_raw_html_loses_scripts(self):
        out = node_eval("MC.cleanRaw('<div onmouseover=\"x()\">a<script>alert(1)</script>"
                        "<a href=\"javascript:x()\">b</a><iframe src=\"//e\"></iframe></div>')")
        self.assertEqual(out, "<div>a<a>b</a></div>")


class Server(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        server.STAGING = cls.tmp / "staging"
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        server.State.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def req(self, method, path, body=None, headers=None, auth=True):
        c = http.client.HTTPConnection("127.0.0.1", server.State.port)
        h = {"Host": f"127.0.0.1:{server.State.port}"}
        if auth:
            h["Cookie"] = f"{server.COOKIE}={server.State.token}"
            h["X-MC-Token"] = server.State.token
        h.update(headers or {})
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        c.request(method, path, body=body, headers=h)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, data, r

    def test_auth_required(self):
        self.assertEqual(self.req("GET", "/api/template", auth=False)[0], 401)
        self.assertEqual(self.req("POST", "/api/ls", {}, auth=False)[0], 401)
        self.assertEqual(self.req("GET", "/", auth=False)[0], 401)

    def test_token_login_sets_cookie(self):
        status, _, r = self.req("GET", "/?token=" + server.State.token, auth=False)
        self.assertEqual(status, 303)
        self.assertIn("HttpOnly", r.getheader("Set-Cookie"))
        self.assertIn("SameSite=Strict", r.getheader("Set-Cookie"))

    def test_bad_host_and_origin_rejected(self):
        self.assertEqual(self.req("GET", "/api/template", headers={"Host": "evil.example"})[0], 403)
        self.assertEqual(self.req("POST", "/api/ls", {}, headers={"Origin": "http://evil.example"})[0], 403)

    def test_editor_page_has_csp_and_token(self):
        status, data, r = self.req("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("script-src 'self'", r.getheader("Content-Security-Policy"))
        self.assertIn(server.State.token, data.decode())
        status, data, _ = self.req("GET", "/static/emoji.js")
        self.assertEqual(status, 200)
        self.assertIn("white_check_mark", data.decode("utf-8"))

    def test_upload_validates_type_and_content(self):
        self.assertEqual(self.req("POST", "/api/upload", b"<svg/>", {"X-Filename": "a.svg"})[0], 400)
        self.assertEqual(self.req("POST", "/api/upload", b"not a png", {"X-Filename": "a.png"})[0], 400)
        status, data, _ = self.req("POST", "/api/upload", PNG, {"X-Filename": "../../My Shot.png"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["src"], "./images/My-Shot.png")
        self.assertTrue((server.STAGING / "My-Shot.png").is_file())
        # same name, other bytes -> new name; same bytes -> same name
        other = self.req("POST", "/api/upload", PNG + b"x", {"X-Filename": "My Shot.png"})[1]
        self.assertEqual(json.loads(other)["src"], "./images/My-Shot-2.png")
        again = self.req("POST", "/api/upload", PNG, {"X-Filename": "My Shot.png"})[1]
        self.assertEqual(json.loads(again)["src"], "./images/My-Shot.png")
        self.assertEqual(self.req("GET", "/work/images/My-Shot.png")[0], 200)
        self.assertEqual(self.req("GET", "/work/images/..%2F..%2Fserver.py")[0], 404)

    def test_export_overwrite_and_images(self):
        self.req("POST", "/api/upload", PNG, {"X-Filename": "pic.png"})
        out = self.tmp / "out" / "guide"
        page = {"path": str(out), "mdName": "Guide.md", "html": '<p><img src="./images/pic.png"></p>', "md": "# x\n"}
        status, data, _ = self.req("POST", "/api/export", page)
        self.assertEqual(status, 200, data)
        res = json.loads(data)
        self.assertEqual(res["copied"], ["pic.png"])
        self.assertTrue((out / "index.html").is_file() and (out / "Guide.md").is_file())
        self.assertTrue((out / "images" / "pic.png").is_file())
        status, data, _ = self.req("POST", "/api/export", page)
        self.assertEqual(status, 409)
        self.assertEqual(len(json.loads(data)["exists"]), 2)
        self.assertEqual(self.req("POST", "/api/export", dict(page, overwrite=True))[0], 200)

    def test_export_to_folder_puts_images_in_images_subfolder(self):
        """Pick c:\\temp\\myfolder\\ -> index.html + .md in that folder, every picture in myfolder\\images."""
        a = json.loads(self.req("POST", "/api/upload", PNG + b"a", {"X-Filename": "shot-a.png"})[1])["src"]
        b = json.loads(self.req("POST", "/api/upload", PNG + b"b", {"X-Filename": "full-b.png"})[1])["src"]
        folder = self.tmp / "temp" / "myfolder"
        html = (f'<figure><a href="{b}" target="_blank"><img src="{a}" alt=""></a></figure>'
                '<p><a href="./images/notes.pdf">pdf</a></p>')
        page = {"path": str(folder) + "\\", "mdName": "Lab-Guide.md", "html": html, "md": f"![x]({a})\n"}
        status, data, _ = self.req("POST", "/api/export", page)
        self.assertEqual(status, 200, data)
        res = json.loads(data)
        self.assertEqual(sorted(p.name for p in folder.iterdir()), ["Lab-Guide.md", "images", "index.html"])
        self.assertEqual(sorted(p.name for p in (folder / "images").iterdir()), ["full-b.png", "shot-a.png"])
        self.assertEqual(res["missing"], [])
        self.assertEqual((folder / "images" / "shot-a.png").read_bytes(), PNG + b"a")

    def test_export_accepts_relative_image_path_and_rejects_directory_in_figure(self):
        blob = PNG + b"ipv6-scope"
        self.req("POST", "/api/upload", blob, {"X-Filename": "scope.png"})
        out = self.tmp / "ipv6-assets" / "index.html"
        html = '<figure><a href="images/scope.png"><img src="images/scope.png"></a></figure>'
        page = {"path": str(out), "html": html}
        status, data, _ = self.req("POST", "/api/export", page)
        self.assertEqual(status, 200, data)
        self.assertEqual(json.loads(data)["copied"], ["scope.png"])
        self.assertEqual((out.parent / "images" / "scope.png").read_bytes(), blob)
        for directory in ("images", "./images/"):
            with self.subTest(directory=directory):
                invalid = html.replace("images/scope.png", directory)
                status, data, _ = self.req("POST", "/api/export", dict(page, html=invalid, overwrite=True))
                self.assertEqual(status, 400, data)
                self.assertIn("image file", json.loads(data)["error"])
                self.assertEqual(out.read_text(encoding="utf-8"), html)

    def test_load_collects_images_from_other_places(self):
        src = self.tmp / "src-page"
        (src / "pics").mkdir(parents=True)
        (src / "images").mkdir()
        (src / "pics" / "Load Shot.png").write_bytes(PNG + b"1")
        (src / "images" / "ok.png").write_bytes(PNG + b"2")
        (src / "index.html").write_text(
            '<!doctype html><html><head><title>t</title></head><body><main>'
            '<section class="part" id="part-1"><details open><summary><h2>Part 1 X</h2></summary><div class="body">'
            '<figure><a href="pics/Load%20Shot.png" target="_blank"><img src="pics/Load%20Shot.png" alt="a"></a></figure>'
            '<figure><img src="./images/ok.png" alt="b"></figure>'
            '<figure><img src="https://example.com/x.png" alt="c"></figure>'
            '</div></details></section></main></body></html>', encoding="utf-8")
        status, data, _ = self.req("POST", "/api/load", {"path": str(src)})
        self.assertEqual(status, 200, data)
        figs = re.findall(r'"src": "([^"]+)"', json.dumps(json.loads(data)["model"]))
        self.assertEqual(figs, ["./images/Load-Shot.png", "./images/ok.png", "https://example.com/x.png"])
        self.assertEqual(self.req("GET", "/work/images/Load-Shot.png")[0], 200)
        self.assertEqual(self.req("GET", "/work/images/ok.png")[0], 200)

    def test_export_rejects_bad_names(self):
        base = {"path": str(self.tmp / "x" / "index.html"), "html": "<p>x</p>", "md": ""}
        self.assertEqual(self.req("POST", "/api/export", dict(base, mdName="..\\evil.md"))[0], 400)
        self.assertEqual(self.req("POST", "/api/export", dict(base, mdName="a.txt"))[0], 400)
        self.assertEqual(self.req("POST", "/api/export", dict(base, path=str(self.tmp / "a.py")))[0], 400)

    @unittest.skipUnless(SAMPLE.is_file(), "sample not found")
    def test_load_sample(self):
        status, data, _ = self.req("POST", "/api/load", {"path": str(SAMPLE.parent)})
        self.assertEqual(status, 200)
        res = json.loads(data)
        self.assertEqual(res["mdFiles"], sorted(p.name for p in SAMPLE.parent.glob("*.md")))
        self.assertEqual(res["model"]["blocks"][0]["type"], "hero")
        self.assertEqual(self.req("GET", "/work/images/Gateway-health.png")[0], 200)


if __name__ == "__main__":
    unittest.main()
