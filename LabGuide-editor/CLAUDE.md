# myConverter

Local drag-and-drop editor for `../demolab-manual.html` and legacy SD-WAN guides.
Exports `index.html` + a Markdown copy + an `images/` folder. Can load and re-edit an existing `index.html`.

## Hard rules for the exported page

- **No imported JavaScript** in exported pages. A Field Manual with a typed topology block inlines only
  `../guide-assets/live-map.js` from the trusted template endpoint; its iframe uses a fixed published URL.
  Legacy exports contain no JavaScript. Other interaction (menu hide/show, collapsible parts, done check marks)
  is pure CSS from the template. Raw HTML blocks pass through `MC.cleanRaw` (no `<script>`, `on*=`, `javascript:`).
- **Inline exported CSS.** Manuals reuse `../guide-assets/demolab.css` plus `templates/manual-components.css`.
  Legacy CSS comes from `templates/base.html`.
- Legacy pages retain the same structure and class names as `SD-WAN/index.html` (`section.part`, `details.sub`, `details.extra`,
  `.callout.result|warn|tip`, `.questions`, `.facts`, `ol.steps`, `figure`, `.done-box`, sidebar `nav.toc`).
- Images are referenced as `./images/<name>` (clean `[A-Za-z0-9._-]` names) and copied into `<export folder>/images/`.
  On load, `adopt_images` in `server.py` copies pictures from other relative places into staging and rewrites them.

JavaScript is allowed only in the editor itself (`static/editor.js`, `static/core.js`, `static/emoji.js`).
A new static file must also be added to `STATIC_FILES` in `server.py`.

## Layout

| File | Role |
| --- | --- |
| `server.py` | Python stdlib HTTP server on 127.0.0.1. Auth, file browsing, load, image upload, export, preview |
| `mc_parser.py` | HTML -> document model (stdlib `html.parser`). Unknown markup becomes a raw `html` block |
| `static/core.js` | Model -> page HTML (export and editor canvas) and model -> Markdown. Runs in browser and Node |
| `static/editor.js` | Editor UI: palette, canvas (srcdoc iframe), properties panel, undo, dialogs |
| `static/emoji.js` | Emoji picker list `[emoji, shortcode, meaning]` by group. Emoji go into the text as plain Unicode |
| `static/editor.html` | Editor shell; its UI styles are inline. `{{MC_TOKEN}}` is filled in by the server |
| `templates/base.html` | Page CSS. Markers `/*@DONE_MARKS@*/` and `/*@STEP_STARTS@*/` are generated per page |
| `workspace/images/` | Staging for images dropped before the first export (created at runtime, git-ignored) |
| `tests/` | `test_converter.py` (unittest) + `render.js` (Node helper that renders a model with core.js) |

## Document model

`{version, title, description, brand, sideTitle, quick:{summary, rows}|null, blocks:[...]}`.
`layout: "manual"` uses `hero` for the manual header (`eyebrow`), `part` for each chapter (`num` is the chapter label),
`p.style` for notes/leads/link groups, and `topology` for the published map. Missing `layout` means legacy.
Root blocks are `hero` (once) and `part`. Block types: `hero, part, sub, extra, heading(level 3|4), p,
list(style ul|ol|steps, start, items:[{html, children}]), code(lang, code), table(head, rows), figure(src, alt,
caption, link), callout(variant, label), questions(label), facts(items:[{label, html}]), done(id, label), hr, html`.
Containers hold `children`. Parts/subs/extras carry `toc` (`show, label, num, group`) that builds the sidebar menu.
Text fields hold inline HTML limited to the allowlist in `MC.cleanInline` (strong, b, em, i, u, s, code, a, br, sub, sup, kbd, and span only with one of the font classes
`f-body`/`f-cond`/`f-mono` defined in `templates/base.html`; strike/del are stored as s, ins as u).
The editor adds a runtime `_u` uid to blocks and list items; it is stripped before export and draft save.

When adding a component: `MC.newBlock` + `renderBlock` + `mdBlock` in core.js, `parse_block` in mc_parser.py,
`PALETTE`/`FIELDS`/`NAMES`/`canDrop` in editor.js, and a round-trip test.

## Security model (keep it)

- Bind to 127.0.0.1 only. Per-run random token (printed at start) is swapped for an HttpOnly SameSite=Strict
  cookie; POSTs also need the `X-MC-Token` header. Host and Origin headers are checked (DNS rebinding / CSRF).
- Editor page has a strict CSP (`script-src 'self'`); the canvas adds `script-src 'none'`; `/preview/` too.
- Uploads: PNG/JPEG/GIF/WebP only (magic bytes checked, no SVG), 20 MB max, names reduced to `[A-Za-z0-9._-]`.
- Export: target must be `.html` or a folder; Markdown name must be a bare `*.md`; existing files return 409
  and are only replaced after the user confirms.
- No third-party dependencies (stdlib Python, vanilla JS). Check licenses before adding any.

## Commands

```text
python server.py                 # opens the browser with the token URL
python server.py --port 8800 --no-browser
python -m unittest discover -s tests -v   # needs node on PATH
```

The round-trip test must stay green: parsing `../SD-WAN/index.html` and rendering it again gives the same body.
