# DemoLab Guide Editor

Build and edit lab guides using the standard SD-WAN or Field Manual template. The same document model drives the editing canvas, preview and HTML export.

## Start

From the repository root, run the local editor with Python 3.9 or later.

```text
cd LabGuide-editor
python server.py
```

The server opens your browser. To open another tab, use the local URL with the session token printed in the console. Stop the server with Ctrl+C.

## Open or start a guide

- **Open** loads HTML or imports a Markdown (`.md`) file as an editable guide. To try it with an existing page, open the [SD-WAN playbook](../PlayBooks/SD-WAN/index.html) in the editor's file browser.
- **New guide** starts from the repository's Field Manual when `demolab-manual.html` and its `guide-assets/` files are available. Otherwise it starts a standard guide. Markdown imports use the same choice of template. Existing supported HTML guides keep their layout.
- Edits automatically save as a draft in this browser. Reopening the editor at the same local address restores the draft. On your first visit, **Open** appears so you can select a file or cancel to start editing.

## Add and move blocks

1. Select the chapter, part, paragraph or list item where you want to work. Use **Jump to section** to reach a distant part of a long guide.
2. Click **+ Add** on the selected block, or open **Blocks**, then search **Find a component**. If only one available component matches, Enter inserts it immediately. Leave **Position** on **Suggested position**, or choose **Before**, **Inside** or **After** the selection. Hover or tab to a component to preview its location. Click it or press Enter to insert it. For nested content in a list, click the list item and choose **Inside**.
3. To rearrange a block, select it and click **Move…** on the canvas or **Move to…** in **Properties**. Choose a destination and position, then **Move here**. The up and down buttons reorder a block among its siblings. You can also drag from **Blocks** or drag the selected block's **Move…** handle. The insertion line shows where it will land.

**Properties** also lets you edit section names, menu labels, anchor IDs, image descriptions and other settings for the selection. On narrow screens, **Blocks** and **Properties** open one panel at a time. Use **Format** to reveal text tools when space is limited.

## Edit text and links

- Click in the canvas to type. Enter splits a paragraph or list item at the caret. In a section title, Enter continues into its body. In the last empty list item, Enter leaves the list. Shift+Enter adds a line break in body text. At the start of a paragraph or list item, Backspace joins it to a compatible preceding item.
- Paste copied text into a field to keep its hyperlinks, labels, basic formatting and line breaks. A pasted web address becomes a link. To make existing words clickable, select them and paste the address. Code blocks accept plain text.
- Select words or place the caret in a link, then click **Link** or press Ctrl+K (Cmd+K on Mac). The dialog lets you change the address, edit the label or remove the link. At an empty caret, enter an address and an optional label to insert a link.
- The toolbar supports bold, italic, underline, strike-through, inline code and the template fonts. **Emoji** searches by meaning or shortcode. **Undo** and **Redo** apply to text and structural edits. Use Ctrl/Cmd+Z to undo and Ctrl/Cmd+Shift+Z to redo.
- Add an **Image** block and drop a picture from File Explorer onto its placeholder, or choose the file in **Properties**. The picture appears in the editor after upload. The editor converts Windows bitmaps (BMP) to PNG. To replace an existing picture, drop onto its center. Dropping at its edge inserts a separate figure. You can also paste a screenshot.
- Choose **Export** to copy staged pictures into the `images/` folder beside the exported HTML. For example, exporting `PlayBooks/IPv6/index.html` with `scope.png` writes `PlayBooks/IPv6/images/scope.png`. The image path in the guide includes the filename, `./images/scope.png`.

## Preview and export

**Preview** opens the rendered guide in another tab. **Export** writes the HTML and, if you enter a Markdown file name, a Markdown copy. When you open Markdown, the suggested HTML destination is `index.html` next to the source and the Markdown output field starts empty. Existing destination files require confirmation.

The HTML contains its template CSS. Standard guides use [the bundled page template](templates/base.html). Field Manuals use the repository's guide stylesheet plus [manual component styles](templates/manual-components.css). Manuals with a live map use the template's trusted map updater in HTML and a link in Markdown.

## Run the tests

From `LabGuide-editor/`, run the Python tests with Node.js on PATH for the rendering checks.

```text
python -m unittest discover -s tests -v
```

For a browser check of the editor and export workflow, use Node.js 22 or later, Python and Chrome or Chromium. Set `CHROME_BIN` or `PYTHON` to override the detected executables.

```text
node tests/editor-ui.js
```
