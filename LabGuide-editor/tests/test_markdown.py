"""Exercise Markdown opening and export with the same HTTP and rendering paths as the editor."""
import json
import tempfile
import unittest
from pathlib import Path

import test_converter
import md_parser


class MarkdownImport(unittest.TestCase):
    def test_title_fallback_and_workshop_screenshot(self):
        source = (
            "Read the setup notes.\n\n"
            '<img width="567" height="544" alt="Workshop view" '
            'src="https://example.com/view.png" />\n'
        )
        model = md_parser.parse_markdown(source, "Setup notes")
        with tempfile.TemporaryDirectory() as tmp:
            html, _ = test_converter.render(model, Path(tmp))
        self.assertIn("<title>Setup notes</title>", html)
        self.assertIn("Read the setup notes.", html)
        self.assertIn('src="https://example.com/view.png"', html)
        self.assertIn('alt="Workshop view"', html)

    def test_open_render_and_export_selected_markdown(self):
        http = test_converter.Server()
        http.setUpClass()
        self.addCleanup(http.tearDownClass)
        source = http.tmp / "source"
        pictures = source / "screens"
        pictures.mkdir(parents=True)
        (pictures / "Lab View.png").write_bytes(test_converter.PNG)
        (pictures / "full.png").write_bytes(test_converter.PNG + b"full")
        index = source / "index.html"
        index.write_text("<p>Existing guide</p>", encoding="utf-8")
        (source / "A.md").write_text("# Another guide", encoding="utf-8")
        guide = source / "Workshop.MD"
        markdown = (
            "# My workshop\n\n## Setup\n\nFollow **these steps**.\n\n"
            "- Read the guide\n- Review the diagram\n\n"
            "```text\nhello <world>\n```\n\n[![Lab view](screens/Lab%20View.png)](screens/full.png)\n"
        )
        guide.write_text(markdown, encoding="utf-8-sig")

        status, data, _ = http.req("POST", "/api/ls", {"path": str(source)})
        self.assertEqual(status, 200, data)
        self.assertIn(guide.name, json.loads(data)["files"])
        status, data, _ = http.req("POST", "/api/load", {"path": str(guide)})
        self.assertEqual(status, 200, data)
        opened = json.loads(data)
        self.assertEqual(Path(opened["path"]), guide)
        self.assertIn(guide.name, opened["mdFiles"])
        self.assertEqual(index.read_text(encoding="utf-8"), "<p>Existing guide</p>")
        self.assertEqual(guide.read_text(encoding="utf-8-sig"), markdown)

        html, md = test_converter.render(opened["model"], http.tmp)
        self.assertIn("<title>My workshop</title>", html)
        self.assertIn('<nav class="toc"', html)
        self.assertIn("Setup", html)
        self.assertIn("<strong>these steps</strong>", html)
        self.assertIn("<li>Read the guide</li>", html)
        self.assertIn("hello &lt;world&gt;", html)
        self.assertIn('src="./images/Lab-View.png"', html)
        self.assertIn('href="./images/full.png"', html)
        reloaded = test_converter.mc_parser.parse_page(html)
        self.assertIn('"link": "./images/full.png"', json.dumps(reloaded))

        export = {"path": str(index), "mdName": "", "html": html, "md": md}
        status, data, _ = http.req("POST", "/api/export", export)
        self.assertEqual(status, 409, data)
        self.assertEqual(json.loads(data)["exists"], [str(index)])
        destination = http.tmp / "export"
        status, data, _ = http.req("POST", "/api/export", dict(export, path=str(destination)))
        self.assertEqual(status, 200, data)
        self.assertEqual((destination / "index.html").read_text(encoding="utf-8"), html)
        self.assertEqual(guide.read_text(encoding="utf-8-sig"), markdown)
        self.assertFalse((destination / guide.name).exists())
        self.assertEqual((destination / "images" / "Lab-View.png").read_bytes(), test_converter.PNG)
        self.assertEqual((destination / "images" / "full.png").read_bytes(), test_converter.PNG + b"full")
