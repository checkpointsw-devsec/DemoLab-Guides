# DemoLab Guide Editor

Edit a [Field Manual](../demolab-manual.html) by drag and drop, then export HTML and Markdown. Existing SD-WAN guides and saved drafts retain their original layout.

## Start

```text
cd LabGuide-editor
python server.py
```

Python 3.9+ only, no packages to install. The browser opens `http://127.0.0.1:8765/?token=...`.
The token changes on every start; use the URL printed in the console. Stop with Ctrl+C.

The editor starts with the **Open** dialog. Browse to an HTML guide or a Markdown (`.md`) file, or cancel to keep editing your last draft. Use `..` above a drive root to switch drives. If the Field Manual files (`demolab-manual.html`, `guide-assets/`) are missing, the editor uses the standard guide template.

## Use

- **New manual** starts an unsaved copy of the repository's Field Manual, including its five chapters and chapter rail. To edit the original instead, choose **Open...** and select `demolab-manual.html` in the parent folder. Nothing is written until you export.
- Click a chapter heading, label, paragraph, list item or code block to edit it. Select a chapter to change its anchor or menu label in Properties. The **Chapter** palette item adds another chapter; changing its position also changes its position in the rail.
- The **Live network map** component is a selectable placeholder on the editing canvas. **Preview** opens the interactive, published map; manual HTML exports check for updates every minute while visible. Markdown exports contain a link to the map.

- **Add**: drag a component from the left into the page (the orange line shows where it lands), or click it to
  insert it after the selected block.
- **Edit**: type directly in the page. Select words and use **B**, *I*, <u>U</u> (underline), ~~S~~ (strike through),
  `</>` and **Link** in the top bar. **Font...** switches the selected words to one of the page fonts: Barlow (text),
  Barlow Semi Condensed (headings) or Monospace; **Default** removes it. In Markdown, underline becomes `<ins>`,
  strike-through `~~text~~`; fonts are not kept there (Markdown has no fonts).
  Enter = new paragraph / list item, Shift+Enter = line break.
- **Emoji**: click into a text (in the page or a field of the right panel), then **Emoji ▾**. Search by meaning or
  GitHub shortcode (`done`, `warning`, `firewall`, `:lock:`), use the arrow keys and Enter or click. Recently used
  emoji are listed first. They are inserted as plain text, so they look the same in the HTML and the Markdown.
  The list is in `static/emoji.js`.
- **Settings**: click a block, then use the right panel (anchor id, part number, time badge, menu label and group,
  callout style, code language, list type, table rows and columns...). With no block selected it shows the page settings.
- **Move**: drag the "Move" handle on the selected block, or use the up and down arrows. Ctrl+Z undoes.
- **Images**: drop picture files into the page, paste a screenshot (Ctrl+V), or pick a file in the properties panel
  of an Image block. They are stored in `images/` next to the exported page.
- **Open...**: load an existing `index.html` (for example `SD-WAN/index.html`) to edit it. Pictures the page keeps
  outside its `images` folder (for example `pics/a.png`) or with spaces in the name are taken over and get a clean
  name, so they end up in `images` on export too.
- **Open Markdown** converts a `.md` guide into an editable, templated page. Use **Preview** to see the HTML, then **Export** to save it. The suggested destination is `index.html` beside the source. The Markdown output field starts empty so exporting preserves your original Markdown.
- **Export...**: choose the HTML file or folder and the Markdown file name. Export to the same path to overwrite
  (you are asked first), or to another folder for a copy. Example: export to `C:\temp\myfolder\` writes
  `C:\temp\myfolder\index.html` and the Markdown file, and every picture the page uses (also the full-size
  picture behind an image link) into `C:\temp\myfolder\images\`.
- **Preview**: shows the exported page in a new tab.

Your work is kept as a draft in the browser, so a reload does not lose it.

Both formats inline their CSS. Field Manuals use the [shared guide stylesheet](../guide-assets/demolab.css); those with a map also inline only the repository's [map updater](../guide-assets/live-map.js). Scripts and arbitrary frames from imported HTML are not copied. Legacy SD-WAN exports remain script-free. Keep relative links to the offline map, playbooks and sibling designs in mind if you move a guide outside this repository.
