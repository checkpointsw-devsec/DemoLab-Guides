/* myConverter editor: palette, drag & drop canvas, properties panel, load / export.
   This script runs only in the editor. */
(function () {
'use strict';

const TOKEN = document.querySelector('meta[name="mc-token"]').content;
const $ = (s, r) => (r || document).querySelector(s);
const frame = $('#canvas');
const DRAFT_KEY = 'myConverter.draft';

let template;
const pageStyles = () => doc.layout === 'manual' ? template.manualCss : template.css;
const freshManual = () => structuredClone(template.manual || template.blank);
let BROWSE_ROOT = '';
let doc = null;          // the document model
let cdoc = null;         // canvas document (iframe)
let sel = null;          // selected block uid
// History entries for one guide share its current export destination (including Save As).
let guideFile = { path: '', mdName: null };
let dragInfo = null;     // {add: paletteKey} | {move: uid}
let pendingFocus = null; // {u, f}
let lastCell = null;     // last focused table cell {u, r, c}
let textKey = null;
let lastTyped = 0;
const undoStack = [];
const redoStack = [];

/* ---------------------------------------------------------------- model helpers */

let uidN = 0;
const uid = () => 'u' + (++uidN);

function tag(list) {
  (list || []).forEach(b => { if (!b._u) b._u = uid(); tag(MC.kids(b)); });
}

const strip = d => JSON.parse(JSON.stringify(d, (k, v) => (k === '_u' ? undefined : v)));

function find(u, list, owner) {
  list = list || doc.blocks;
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (b._u === u) return { node: b, arr: list, i, owner: owner || null };
    const r = find(u, MC.kids(b), b);
    if (r) return r;
  }
  return null;
}

function nodeOf(u) {
  if (u === 'page') return doc;
  const f = find(u);
  return f ? f.node : null;
}

function blockParent(u) {
  const f = find(u);
  let o = f && f.owner;
  while (o && !o.type) { const g = find(o._u); o = g && g.owner; }
  return o;
}

function setPath(obj, path, val) {
  const keys = path.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = /^\d+$/.test(keys[i]) ? +keys[i] : keys[i];
    if (o[k] == null) o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = val;
}

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? o : o[/^\d+$/.test(k) ? +k : k]), obj);
}

function allIds() {
  const ids = new Set();
  MC.walk(doc.blocks, b => { if (b.id) ids.add(b.id); });
  return ids;
}

function uniqueId(base) {
  base = (base || 'section').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'section';
  const ids = allIds();
  if (!ids.has(base)) return base;
  let n = 2;
  while (ids.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

function nextPartNumber() {
  let max = 0;
  doc.blocks.forEach(b => { if (b.type === 'part') { const n = parseInt(b.toc && b.toc.num, 10); if (n > max) max = n; } });
  return max + 1;
}

function createBlock(key) {
  const b = MC.newBlock(key);
  if (!b) return null;
  if (b.type === 'part') {
    const n = nextPartNumber();
    const manual = doc.layout === 'manual';
    b.id = uniqueId(`${manual ? 'chapter' : 'part'}-${n}`);
    b.toc.num = manual ? String(n).padStart(2, '0') : String(n);
    b.num = manual ? `Chapter ${b.toc.num}` : `Part ${n}`;
    b.title = manual ? 'New chapter' : 'New part';
    if (!manual) b.children.push({ type: 'done', id: uniqueId(`done-${n}`), label: `Mark Part ${n} as done` });
  } else if (b.type === 'sub' || b.type === 'extra') {
    b.id = uniqueId(b.type === 'sub' ? 'section' : 'extra');
  } else if (b.type === 'done') {
    b.id = uniqueId('done');
  }
  tag([b]);
  return b;
}

function cloneBlock(b) {
  const c = strip(b);
  MC.walk([c], x => { if (x.id) x.id = uniqueId(x.id); });
  tag([c]);
  return c;
}

/* ---------------------------------------------------------------- drop rules */

const NAMES = { hero: 'Page header', part: 'Part', sub: 'Sub-section', extra: 'Extra', heading: 'Heading', p: 'Paragraph',
  list: 'List', code: 'Code block', table: 'Table', figure: 'Image', callout: 'Callout', questions: 'Questions',
  facts: 'Fact tiles', done: 'Done box', hr: 'Divider', html: 'Raw HTML', topology: 'Live network map' };

function canDrop(kind, type, movingUid) {
  if (type === 'topology') return doc.layout === 'manual' && kind === 'part';
  if (kind === 'root') return type === 'part' || type === 'html' || (type === 'hero' && !doc.blocks.some(b => b.type === 'hero' && b._u !== movingUid));
  if (type === 'part' || type === 'hero') return false;
  if (type === 'sub' || type === 'extra') return kind === 'part' || kind === 'sub' || kind === 'extra';
  if (type === 'done') return kind === 'part';
  return true;
}

function containerInfo(el) {
  const [u, key] = el.dataset.c.split(':');
  if (u === 'root') return { arr: doc.blocks, kind: 'root', u };
  const node = nodeOf(u);
  if (!node) return null;
  if (!Array.isArray(node[key])) node[key] = [];
  return { arr: node[key], kind: node.type || 'li', u };
}

/* ---------------------------------------------------------------- undo / draft */

// Keep runtime block IDs in history so undo can restore the selection as well as the content.
function snapshot() {
  const el = document.activeElement === frame && cdoc?.activeElement?.closest('[data-f]');
  const selection = el && cdoc.getSelection();
  let focus = null;
  if (selection?.rangeCount && el.contains(selection.anchorNode)) {
    const range = selection.getRangeAt(0);
    if (el.contains(range.commonAncestorContainer)) {
      const prefix = fieldFragment(el, range, true);
      focus = { u: el.dataset.fu, f: el.dataset.f, caret: prefix.textContent.length + prefix.querySelectorAll('br').length };
    }
  }
  return { model: JSON.stringify(doc), sel, guideFile, focus };
}

function pushUndo() {
  undoStack.push(snapshot());
  if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
  updateUndoButtons();
}

function beginTextEdit(key) {
  const now = performance.now();
  if (textKey !== key || now - lastTyped > 1200) pushUndo();
  textKey = key;
  lastTyped = now;
}

function restore(state) {
  doc = JSON.parse(state.model);
  sel = state.sel;
  guideFile = state.guideFile;
  pendingFocus = state.focus;
  lastCell = null;
  textKey = null;
  updatePath();
  render();
  showProps();
}

function doUndo() {
  if (!undoStack.length) return;
  redoStack.push(snapshot());
  restore(undoStack.pop());
  updateUndoButtons();
}

function doRedo() {
  if (!redoStack.length) return;
  undoStack.push(snapshot());
  restore(redoStack.pop());
  updateUndoButtons();
}

function updateUndoButtons() {
  $('#btn-undo').disabled = !undoStack.length;
  $('#btn-redo').disabled = !redoStack.length;
}

let draftTimer = 0;
function saveDraft() {
  clearTimeout(draftTimer);
  if (!draftTimer) $('#draft-state').textContent = 'Saving draft…';
  draftTimer = setTimeout(writeDraft, 600);
}

function writeDraft() {
  clearTimeout(draftTimer);
  draftTimer = 0;
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ doc: strip(doc), srcPath: guideFile.path, mdName: guideFile.mdName }));
    $('#draft-state').textContent = 'Draft saved locally';
  } catch (_) {
    $('#draft-state').textContent = 'Draft unavailable · use Export to save';
  }
}

function loadDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
    return d && d.doc && Array.isArray(d.doc.blocks) ? d : null;
  } catch (_) { return null; }
}

/* ---------------------------------------------------------------- status / api */

let statusTimer = 0;
function status(msg, isErr) {
  const s = $('#status');
  s.textContent = msg;
  s.className = isErr ? 'err' : '';
  const error = document.querySelector('dialog[open] .dialog-error');
  if (error) {
    error.textContent = isErr ? msg : '';
    error.hidden = !isErr;
  }
  clearTimeout(statusTimer);
  if (!isErr) statusTimer = setTimeout(() => { s.textContent = ''; }, 6000);
}

async function api(path, body) {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MC-Token': TOKEN }, body: JSON.stringify(body || {}) });
    const j = await r.json();
    return { ok: r.ok, status: r.status, j };
  } catch (_) {
    return { ok: false, j: { error: 'Could not reach the editor server. Check that server.py is running.' } };
  }
}

// Explorer supplies the extension and MIME type independently of the actual bitmap encoding.
async function prepareImage(file) {
  if (file.size > 20 * 1024 * 1024) throw new Error('Choose an image smaller than 20 MB.');
  const header = new DataView(await file.slice(0, 26).arrayBuffer());
  if (header.byteLength < 2 || header.getUint16(0) !== 0x424d) return file;
  if (header.byteLength < 26) throw new Error('The bitmap header is incomplete.');
  const dib = header.getUint32(14, true);
  const width = dib === 12 ? header.getUint16(18, true) : header.getInt32(18, true);
  const height = dib === 12 ? header.getUint16(20, true) : Math.abs(header.getInt32(22, true));
  if ((dib !== 12 && dib < 40) || width < 1 || height < 1 || width > 16384 || height > 16384 ||
      width * height > 16777216) throw new Error('Choose a BMP of up to 16 megapixels and 16384 pixels per side.');
  let bitmap;
  try {
    bitmap = await createImageBitmap(file.slice(0, file.size, 'image/bmp'));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw new Error();
    return new File([png], (file.name || 'image').replace(/\.[^.]*$/, '') + '.png', { type: 'image/png' });
  } catch (_) {
    throw new Error('Could not decode this BMP. Save it as a PNG and try again.');
  } finally {
    bitmap?.close();
  }
}

let imageUploads = 0;
async function upload(file) {
  imageUploads++;
  $('#btn-preview').disabled = $('#btn-export').disabled = true;
  try {
    return await sendImage(await prepareImage(file));
  } finally {
    imageUploads--;
    $('#btn-preview').disabled = $('#btn-export').disabled = imageUploads > 0;
  }
}

async function sendImage(file) {
  let name = file.name || '';
  if (!name || /^image\.(png|jpe?g|gif|webp)$/i.test(name)) {
    const ext = (name.split('.')[1] || file.type.split('/')[1] || 'png').toLowerCase().replace('jpeg', 'jpg');
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    name = `image-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${ext}`;
  }
  const r = await fetch('/api/upload', { method: 'POST', headers: { 'X-MC-Token': TOKEN, 'X-Filename': encodeURIComponent(name), 'Content-Type': 'application/octet-stream' }, body: file });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Upload failed');
  return j.src;
}

const altFrom = src => src.replace(/^.*\//, '').replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ');

function setFigureSource(figure, src) {
  if (typeof figure.link === 'string' && figure.link === figure.src) figure.link = true;
  figure.src = src;
  if (!figure.alt) figure.alt = altFrom(src);
}

/* ---------------------------------------------------------------- canvas */

const OVERLAY = `
[data-u]:hover{outline:1px dashed rgba(11,79,138,.45);outline-offset:3px}
[data-sel]{outline:2px solid #0B4F8A !important;outline-offset:3px}
@media (prefers-color-scheme: dark){[data-sel]{outline-color:#8CC4F5 !important}}
[contenteditable]{cursor:text}
[contenteditable]:focus{outline:none;background:rgba(11,79,138,.07);border-radius:3px}
[contenteditable]:empty::before{content:attr(data-ph);color:var(--muted);opacity:.75;font-style:italic}
pre [contenteditable]:empty::before{color:#93A3B3}
[data-c]:not(li):not(:has(> [data-u]))::after{content:"Drop components here";display:block;padding:14px;margin:8px 0;
  border:1px dashed var(--rule);border-radius:8px;color:var(--muted);font-size:13px;text-align:center}
.mc-ph{display:block;padding:40px 24px;min-width:320px;border:2px dashed var(--rule);border-radius:8px;color:var(--muted);font-size:14px}
.mc-raw{outline:1px dotted var(--muted);outline-offset:2px}
.mc-drop{position:absolute;height:4px;margin-top:-2px;background:#E8590C;border-radius:2px;pointer-events:none;z-index:50;display:none}
.mc-drop::before{content:attr(data-label);position:absolute;bottom:4px;left:0;padding:3px 7px;
  max-width:100%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;border-radius:4px;
  background:#963800;color:white;font:600 12px/1.35 "Segoe UI",system-ui,sans-serif}
.mc-drop-c{outline:2px dashed #E8590C !important;outline-offset:2px}
.mc-tools{position:absolute;z-index:60;display:none;gap:2px;background:#16263A;border-radius:6px;padding:2px;
  box-shadow:0 2px 8px rgba(0,0,0,.3);font:12px/1 "Segoe UI",system-ui,sans-serif}
.mc-tools span{color:#93A3B3;padding:6px 8px}
.mc-tools button{all:unset;cursor:pointer;color:#fff;padding:6px 8px;border-radius:4px}
.mc-tools button:hover{background:#2D3B4A}
.mc-tools button:focus-visible{outline:2px solid white;outline-offset:-2px}
.mc-tools button:disabled{opacity:.42;cursor:default}
.mc-tools [data-a="drag"]{cursor:grab;touch-action:none;user-select:none}
body.mc-dragging .mc-tools,body.mc-moving .mc-tools{pointer-events:none}
body.mc-moving,body.mc-moving *{cursor:grabbing!important;user-select:none!important}
`;

function buildCanvas() {
  cdoc = null;
  // The canvas never runs scripts itself; the editor drives it from outside.
  const csp = '<meta http-equiv="Content-Security-Policy" content="script-src \'none\'; object-src \'none\'">\n';
  const html = MC.renderPage(doc, pageStyles(), { edit: true, head: `${csp}<base href="/work/">\n<style>${OVERLAY}</style>\n` });
  frame.onload = () => {
    cdoc = frame.contentDocument;
    // In a narrow canvas the standard template stacks its whole menu above the guide.
    // Start editing at the page header; the template's Menu button can reopen the TOC.
    const menuToggle = cdoc.getElementById('nav-hide');
    if (menuToggle && frame.clientWidth <= 960) menuToggle.checked = true;
    const tools = cdoc.createElement('div');
    tools.className = 'mc-tools';
    tools.innerHTML = '<span></span><button data-a="add" title="Add a block here">+ Add</button>' +
      '<button data-a="drag" title="Drag to move or click to choose a destination">&#10303; Move&hellip;</button>' +
      '<button data-a="up" aria-label="Move up" title="Move up">&#8593;</button><button data-a="down" aria-label="Move down" title="Move down">&#8595;</button>' +
      '<button data-a="parent" aria-label="Select parent" title="Select the surrounding block">&#8613;</button>' +
      '<button data-a="dup" aria-label="Duplicate" title="Duplicate">&#10697;</button><button data-a="del" aria-label="Delete" title="Delete (Del)">&#10005;</button>';
    const line = cdoc.createElement('div');
    line.className = 'mc-drop';
    cdoc.body.append(tools, line);
    wireCanvas();
    afterRender();
  };
  frame.srcdoc = html;
}

function render() {
  if (!cdoc || !!cdoc.querySelector('main.manual') !== (doc.layout === 'manual')) return buildCanvas();
  const main = cdoc.querySelector('[data-c="root:blocks"]');
  main.innerHTML = '\n' + MC.renderMain(doc, { edit: true }) + '\n';
  cdoc.querySelector('aside.rail, aside.sidebar').innerHTML = MC.renderSidebar(doc, { edit: true });
  const brand = cdoc.querySelector('.bar [data-f="brand"]');
  if (brand) brand.innerHTML = MC.cleanInline(doc.brand);
  const styles = cdoc.head.querySelectorAll('style');
  styles[styles.length - 1].textContent = '\n' + MC.pageCss(doc, pageStyles());
  cdoc.title = doc.title || 'Untitled';
  afterRender();
}

function afterRender() {
  refreshSectionPicker();
  markSelection();
  if (pendingFocus) {
    const { u, f, caret, selectText } = pendingFocus;
    // f === '' means "the main text of this block": a body paragraph beats a label or title.
    const el = (f && cdoc.querySelector(`[data-fu="${u}"][data-f="${f}"]`)) ||
      cdoc.querySelector(`[data-u="${u}"][data-f="html"]`) ||
      cdoc.querySelector(`[data-u="${u}"] [data-u][data-f="html"]`) ||
      cdoc.querySelector(`[data-fu="${u}"]`) || cdoc.querySelector(`[data-u="${u}"] [data-fu]`);
    if (el) focusFieldAt(el, caret, selectText);
    pendingFocus = null;
  }
  saveDraft();
}

function focusFieldAt(el, caret, selectText = false) {
  for (let ancestor = el.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.tagName === 'DETAILS' && !ancestor.open) ancestor.open = true;
  }
  el.focus();
  const r = cdoc.createRange();
  r.selectNodeContents(el);
  if (!selectText) r.collapse(caret === 0);
  if (caret > 0) {
    // Merging two blocks leaves the caret where their text joined.
    const walker = cdoc.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let remaining = caret;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === 3 && remaining <= n.length) {
        r.setStart(n, remaining);
        r.collapse(true);
        break;
      }
      if (n.nodeType === 3) remaining -= n.length;
      else if (n.nodeName === 'BR' && --remaining === 0) {
        r.setStartAfter(n);
        r.collapse(true);
        break;
      }
    }
  }
  const s = cdoc.getSelection();
  s.removeAllRanges();
  s.addRange(r);
  el.scrollIntoView({ block: 'nearest' });
}

let tocTimer = 0;
function refreshTocSoon() {
  clearTimeout(tocTimer);
  tocTimer = setTimeout(() => {
    refreshSectionPicker();
    const nav = cdoc && cdoc.querySelector('nav.toc');
    if (nav) nav.innerHTML = '\n' + MC.renderToc(doc, { edit: true }) + '\n  ';
  }, 300);
}

function markSelection() {
  if (!cdoc) return;
  cdoc.querySelectorAll('[data-sel]').forEach(e => e.removeAttribute('data-sel'));
  const el = sel && cdoc.querySelector(`[data-u="${sel}"]`);
  if (el) el.setAttribute('data-sel', '');
  else sel = null;
  updatePalette();
  positionTools();
}

function positionTools() {
  if (!cdoc) return;
  const tools = cdoc.querySelector('.mc-tools');
  const el = sel && cdoc.querySelector(`[data-u="${sel}"]`);
  if (!el) { tools.style.display = 'none'; return; }
  const f = find(sel);
  const node = f.node;
  tools.firstChild.textContent = blockTypeName(node);
  tools.querySelector('[data-a="up"]').disabled = f.i === 0;
  tools.querySelector('[data-a="down"]').disabled = f.i === f.arr.length - 1;
  tools.querySelector('[data-a="parent"]').disabled = !blockParent(sel);
  tools.querySelector('[data-a="dup"]').disabled = node.type === 'hero';
  tools.style.display = 'flex';
  const r = el.getBoundingClientRect();
  const w = tools.offsetWidth;
  const sx = cdoc.defaultView.scrollX, sy = cdoc.defaultView.scrollY;
  tools.style.left = (sx + Math.max(4, Math.min(r.right - w, cdoc.documentElement.clientWidth - w - 4))) + 'px';
  tools.style.top = Math.max(4, r.top + sy - tools.offsetHeight - 6) + 'px';
}

function select(u, focusField) {
  sel = u || null;
  markSelection();
  showProps();
  if (focusField && sel) { pendingFocus = { u: sel, f: '' }; afterRender(); }
}

/* ---- text fields ---- */

function syncField(el) {
  const node = nodeOf(el.dataset.fu);
  if (!node) return;
  const path = el.dataset.f;
  const key = el.dataset.fu + ':' + path;
  let val;
  if (path === 'code') {
    val = el.innerText.replace(/\n$/, '');
  } else {
    val = el.textContent.trim() === '' && !el.querySelector('br,img') ? '' : el.innerHTML;
    if (val === '<br>') val = '';
  }
  if (getPath(node, path) === val) return;
  beginTextEdit(key);
  setPath(node, path, val);
  refreshTocSoon();
  saveDraft();
}

// A Range fragment preserves partial links/emphasis when the caret splits an inline field.
function fieldFragment(field, range, before) {
  const part = field.ownerDocument.createRange();
  part.selectNodeContents(field);
  if (before) part.setEnd(range.startContainer, range.startOffset);
  else part.setStart(range.endContainer, range.endOffset);
  const box = field.ownerDocument.createElement('div');
  box.append(part.cloneContents());
  return box;
}

function enterAction(el) {
  const f = find(el.dataset.fu);
  const selection = cdoc.getSelection();
  if (!f || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!el.contains(range.commonAncestorContainer)) return;
  // From a section title, continue writing its body without visiting the palette.
  if (el.dataset.f === 'title' && ['hero', 'part', 'sub', 'extra'].includes(f.node.type)) {
    const tail = fieldFragment(el, range, false);
    if (f.node.type === 'hero' && range.collapsed && !tail.textContent) {
      const lead = cdoc.querySelector('[data-fu="' + f.node._u + '"][data-f="lead"]');
      if (lead) { focusFieldAt(lead, 0); return; }
    }
    pushUndo();
    f.node.title = fieldFragment(el, range, true).innerHTML;
    const children = f.node.children ||= [];
    let paragraph = children[0];
    if (tail.textContent || tail.querySelector('br') || paragraph?.type !== 'p' || paragraph.html) {
      paragraph = { type: 'p', html: tail.innerHTML, _u: uid() };
      children.unshift(paragraph);
    }
    sel = paragraph._u;
    pendingFocus = { u: sel, f: 'html', caret: 0 };
    textKey = null;
    render(); showProps(); return;
  }
  if (el.dataset.f !== 'html') return;
  const item = !f.node.type;
  if (!item && f.node.type !== 'p' && f.node.type !== 'heading') return;
  if (item && range.collapsed && !el.textContent && !f.node.children?.length && f.i === f.arr.length - 1) {
    // A second Enter on the last empty bullet continues the enclosing block's body.
    const list = find(f.owner._u);
    const next = { type: 'p', html: '', _u: uid() };
    pushUndo();
    f.arr.pop();
    if (f.arr.length) list.arr.splice(list.i + 1, 0, next);
    else list.arr.splice(list.i, 1, next);
    sel = next._u;
    pendingFocus = { u: sel, f: 'html', caret: 0 };
    textKey = null;
    render(); showProps(); return;
  }
  const left = fieldFragment(el, range, true);
  const right = fieldFragment(el, range, false);
  pushUndo();
  textKey = null;
  f.node.html = left.textContent || left.querySelector('br') ? left.innerHTML : '';
  const html = right.textContent || right.querySelector('br') ? right.innerHTML : '';
  const next = item ? { html, children: [], _u: uid() } : { type: 'p', html, _u: uid() };
  if (item && html && f.node.children?.length) next.children = f.node.children.splice(0);
  if (f.node.type === 'p' && f.node.style) next.style = f.node.style;
  f.arr.splice(f.i + 1, 0, next);
  sel = item ? f.owner._u : next._u;
  pendingFocus = { u: next._u, f: 'html', caret: 0 };
  render();
  showProps();
}

function backspaceAction(el, e) {
  const f = find(el.dataset.fu);
  const selection = cdoc.getSelection();
  if (!f || el.dataset.f !== 'html' || !selection.isCollapsed || !selection.rangeCount ||
      (f.node.type && f.node.type !== 'p')) return;
  const range = selection.getRangeAt(0);
  if (!el.contains(range.startContainer)) return;
  const before = fieldFragment(el, range, true);
  if (before.textContent || before.querySelector('br')) return;

  const prev = f.arr[f.i - 1];
  if (prev && (!prev.type || prev.type === 'p' || prev.type === 'heading')) {
    e.preventDefault();
    pushUndo();
    const beforeJoin = cdoc.createElement('div');
    beforeJoin.innerHTML = MC.cleanInline(prev.html);
    const caret = beforeJoin.textContent.length + beforeJoin.querySelectorAll('br').length;
    prev.html = beforeJoin.innerHTML + (el.textContent || el.querySelector('br') ? el.innerHTML : '');
    if (!prev.type && f.node.children?.length) (prev.children ||= []).push(...f.node.children);
    f.arr.splice(f.i, 1);
    sel = prev.type ? prev._u : f.owner._u;
    pendingFocus = { u: prev._u, f: 'html', caret };
  } else {
    // Backspace can remove an empty paragraph, but must keep a list item's nested content.
    if (el.textContent || f.arr.length < 2 || f.node.children?.length) return;
    e.preventDefault();
    pushUndo();
    f.arr.splice(f.i, 1);
    const near = f.arr[Math.max(0, f.i - 1)];
    sel = near.type ? near._u : f.owner._u;
    pendingFocus = { u: near._u, f: '', caret: prev ? undefined : 0 };
  }
  textKey = null;
  render();
  showProps();
}

/* ---- drag & drop ---- */

function dragType(e) {
  if (dragInfo && dragInfo.add) { const b = MC.newBlock(dragInfo.add); return b && b.type; }
  if (dragInfo && dragInfo.move) { const n = nodeOf(dragInfo.move); return n && n.type; }
  if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) return 'figure';
  return null;
}

function dropTarget(e) {
  const type = dragType(e);
  if (!type) return null;
  const target = e.target.nodeType === 1 ? e.target : e.target.parentElement;
  const movingUid = dragInfo && dragInfo.move;
  const moving = movingUid && cdoc.querySelector(`[data-u="${movingUid}"]`);
  if (!target || moving?.contains(target)) return null;

  // Aim at the edge for a sibling, or at the middle of a container to put
  // a block inside. Legacy part headers sit outside their child container.
  const block = target.closest('[data-u]');
  let c = target.closest('[data-c]');
  let replaceFigure = null;
  if (block) {
    const r = block.getBoundingClientRect();
    const edge = Math.min(14, r.height / 4);
    const singleFile = !dragInfo && (e.dataTransfer?.files.length ||
      [...(e.dataTransfer?.items || [])].filter(item => item.kind === 'file').length) === 1;
    if (singleFile && block.dataset.t === 'figure' && block.querySelector('.mc-ph')) {
      replaceFigure = block;
    } else if (e.clientY < r.top + edge || e.clientY > r.bottom - edge) {
      c = block.parentElement.closest('[data-c]');
    } else if (singleFile && block.dataset.t === 'figure') {
      replaceFigure = block;
    } else if (!c || !block.contains(c)) {
      const inner = block.querySelector(`[data-c="${block.dataset.u}:children"]`);
      if (inner) c = inner;
    }
  }
  while (c) {
    const info = containerInfo(c);
    if (info && !moving?.contains(c) && canDrop(info.kind, type, movingUid)) {
      const index = indexAt(c, e.clientY);
      const source = movingUid && find(movingUid);
      if (source && samePosition(source, info.arr, index)) return null;
      return { c, info, index, replaceFigure };
    }
    c = c.parentElement?.closest('[data-c]');
  }
  return null;
}

const blockKids = c => [...c.children].filter(x => x.hasAttribute('data-u'));

function indexAt(c, y) {
  const k = blockKids(c);
  for (let i = 0; i < k.length; i++) {
    const r = k[i].getBoundingClientRect();
    if (y < r.top + r.height / 2) return i;
  }
  return k.length;
}

let lastDropC = null;
function showDrop(t) {
  const line = cdoc.querySelector('.mc-drop');
  const k = blockKids(t.c);
  const collapsed = t.c.getClientRects().length ? null : t.c.closest('[data-u]');
  const outlined = t.replaceFigure || collapsed || t.c;
  const cr = outlined.getBoundingClientRect();
  const sx = cdoc.defaultView.scrollX, sy = cdoc.defaultView.scrollY;
  let y;
  if (t.replaceFigure || collapsed || !k.length) y = cr.bottom - 8;
  else if (t.index < k.length) y = k[t.index].getBoundingClientRect().top - 5;
  else y = k[k.length - 1].getBoundingClientRect().bottom + 5;
  const neighbor = t.info.arr[t.index];
  const owner = t.info.u === 'root' ? 'page' : blockTypeName(nodeOf(t.info.u));
  line.dataset.label = t.replaceFigure ? 'Replace image' :
    neighbor ? 'Before ' + blockLabel(neighbor) : 'At end of ' + owner;
  cdoc.body.classList.add('mc-dragging');
  line.style.display = 'block';
  line.style.left = (cr.left + sx + 4) + 'px';
  line.style.width = Math.max(40, cr.width - 8) + 'px';
  line.style.top = (y + sy) + 'px';
  if (lastDropC !== outlined) {
    lastDropC?.classList.remove('mc-drop-c');
    outlined.classList.add('mc-drop-c');
    lastDropC = outlined;
  }
}

function hideDrop() {
  if (!cdoc) return;
  cdoc.body.classList.remove('mc-dragging');
  cdoc.querySelector('.mc-drop').style.display = 'none';
  if (lastDropC) lastDropC.classList.remove('mc-drop-c');
  lastDropC = null;
}

async function doDrop(t, e) {
  const files = e.dataTransfer ? [...e.dataTransfer.files] : [];
  if (dragInfo && dragInfo.add) {
    addBlockAt(dragInfo.add, t.info.arr, t.index);
    return;
  }
  if (files.length) {
    const originalDoc = doc;
    const before = t.info.arr[t.index];
    const figure = t.replaceFigure;
    try {
      status(`Uploading ${files.length} image(s)...`);
      const srcs = [];
      for (const file of files) srcs.push(await upload(file));
      // Resolve the target again after upload in case another action re-rendered the canvas.
      const slot = cdoc?.querySelector(`[data-c="${t.c.dataset.c}"]`);
      const destination = slot && containerInfo(slot);
      const n = figure && nodeOf(figure.dataset.u);
      if (doc !== originalDoc || !destination || (figure && !n)) {
        status('The drop target changed during upload. Drop the image again.', true);
        return;
      }
      pushUndo();
      if (n) {
        setFigureSource(n, srcs[0]);
        sel = n._u;
      } else {
        const current = before ? destination.arr.indexOf(before) : -1;
        const index = current >= 0 ? current : destination.arr.length;
        srcs.forEach((src, i) => {
          const b = createBlock('figure');
          b.src = src;
          b.alt = altFrom(src);
          destination.arr.splice(index + i, 0, b);
          sel = b._u;
        });
      }
      status(`Added ${srcs.join(', ')}. Export to copy the image files beside the guide.`);
    } catch (err) { status(err.message, true); return; }
  } else { status('Drop an image file from Explorer.', true); return; }
  textKey = null;
  render();
  showProps();
}

async function insertImagesAfterSelection(files) {
  const page = doc;
  const anchor = sel;
  if (!insertionTarget('figure', 'auto', anchor)) {
    status('Add a part or a page header for the image first.', true);
    return;
  }
  try {
    status('Uploading image...');
    const figures = [];
    for (const file of files) {
      const src = await upload(file);
      const b = createBlock('figure');
      b.src = src;
      b.alt = altFrom(src);
      figures.push(b);
    }
    const target = page === doc && (!anchor || find(anchor)) && insertionTarget('figure', 'auto', anchor);
    if (!target) { status('The original image location is no longer available.', true); return; }
    pushUndo();
    target.blocks.splice(target.index, 0, ...figures);
    sel = figures[figures.length - 1]._u;
    textKey = null;
    render();
    showProps();
    status(`Added ${figures.length === 1 ? 'image' : figures.length + ' images'}.`);
  } catch (err) { status(err.message, true); }
}

// Suggested placement keeps a part's completion control at the end.
function endOfContainer(node, type) {
  if (!Array.isArray(node.children) || !canDrop(node.type || 'li', type)) return null;
  let index = node.children.length;
  if (node.type === 'part' && type !== 'done') {
    while (index && node.children[index - 1].type === 'done') index--;
  }
  return { blocks: node.children, index, parent: node };
}

let activeListItem = null;
function selectedListItem(node) {
  return node?.type === 'list' && node.items.find(item => item._u === activeListItem);
}

function insertionTarget(type, mode, anchor) {
  const selected = anchor && find(anchor);
  const node = selected && selected.node;
  if (mode === 'inside') {
    const parent = selectedListItem(node) || node;
    return parent && endOfContainer(parent, type);
  }
  if (mode === 'auto' && node) {
    const inside = endOfContainer(node, type);
    if (inside) return inside;
  }
  for (let f = selected; f; f = f.owner && find(f.owner._u)) {
    const kind = f.owner ? f.owner.type || 'li' : 'root';
    if (kind !== 'list' && canDrop(kind, type)) {
      return { blocks: f.arr, index: f.i + (mode === 'before' ? 0 : 1), parent: f.owner };
    }
    if (mode !== 'auto') return null;
  }
  if (mode !== 'auto') return null;
  if (canDrop('root', type)) return { blocks: doc.blocks, index: type === 'hero' ? 0 : doc.blocks.length, parent: null };
  // A new standard guide initially has only a page header.
  const part = [...doc.blocks].reverse().find(b => b.type === 'part');
  const parent = part || doc.blocks.find(b => b.type === 'hero');
  return parent && endOfContainer(parent, type);
}

/* ---- block actions ---- */

function blockTypeName(node) {
  if (!node?.type) return 'List item';
  if (node.type === 'part' && doc.layout === 'manual') return 'Chapter';
  return NAMES[node.type] || node.type;
}

function blockLabel(node) {
  const name = blockTypeName(node);
  const title = MC.plain(node.title || node.html || node.label || node.caption || node.alt || '');
  return title ? `${name} · ${title.length > 40 ? title.slice(0, 39) + '…' : title}` : name;
}

// Index refers to the destination before removing the source.
function samePosition(source, dest, index) {
  return source.arr === dest && (index === source.i || index === source.i + 1);
}

function moveBlock(source, dest, index) {
  if (samePosition(source, dest, index)) return;
  pushUndo();
  textKey = null;
  source.arr.splice(source.i, 1);
  if (source.arr === dest && source.i < index) index--;
  dest.splice(index, 0, source.node);
  sel = source.node._u;
  render();
  showProps();
  cdoc.querySelector(`[data-u="${sel}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  positionTools();
  status(`Moved ${blockLabel(source.node)}.`);
}

function openMoveDialog(source) {
  const dialog = $('#dlg-move');
  const containers = $('#move-container');
  const positions = $('#move-position');
  const apply = $('#move-apply');
  const moving = cdoc.querySelector(`[data-u="${source.node._u}"]`);
  if (!moving) return;

  // Use the template's actual editable slots, including list item children.
  const destinations = [];
  const paths = new Map();
  containers.replaceChildren();
  for (const slot of cdoc.querySelectorAll('[data-c]')) {
    if (moving.contains(slot)) continue;
    const info = containerInfo(slot);
    if (!info) continue;
    const parentPath = paths.get(slot.parentElement.closest('[data-c]'));
    const name = info.u === 'root' ? 'Page' : blockLabel(nodeOf(info.u));
    const path = parentPath ? `${parentPath} › ${name}` : name;
    paths.set(slot, path);
    if (!canDrop(info.kind, source.node.type, source.node._u)) continue;
    const option = new Option(path, String(destinations.length));
    containers.add(option);
    if (info.arr === source.arr) option.selected = true;
    destinations.push(info);
  }
  if (!destinations.length) { status('There is no destination for this block.', true); return; }

  const destination = () => destinations[Number(containers.value)].arr;
  function showPositions() {
    const arr = destination();
    positions.replaceChildren(new Option('At the start', '0'));
    arr.forEach((child, i) => {
      if (child !== source.node) positions.add(new Option('After ' + blockLabel(child), String(i + 1)));
    });
    if (arr === source.arr) positions.value = String(source.i);
    else positions.selectedIndex = positions.options.length - 1;
    apply.disabled = samePosition(source, arr, Number(positions.value));
  }
  containers.onchange = showPositions;
  positions.onchange = () => { apply.disabled = samePosition(source, destination(), Number(positions.value)); };
  apply.onclick = () => {
    dialog.close();
    moveBlock(source, destination(), Number(positions.value));
    cdoc.querySelector('.mc-tools [data-a="drag"]')?.focus({ preventScroll: true });
  };
  $('#move-title').textContent = 'Move ' + blockLabel(source.node);
  showPositions();
  dialog.showModal();
  containers.focus();
}

function blockAction(a) {
  const f = sel && find(sel);
  if (!f) return;
  if (a === 'add') {
    if ($('#palette').hidden) $('#toggle-palette').click();
    const search = $('#insert-filter');
    search.focus();
    search.select();
    return;
  }
  if (a === 'drag') { openMoveDialog(f); return; }
  if (a === 'parent') { const p = blockParent(sel); select(p ? p._u : null); return; }
  if (a === 'up' || a === 'down') {
    const offset = a === 'up' ? -1 : 1;
    if (f.i + offset < 0 || f.i + offset >= f.arr.length) return;
    const fromPanel = document.activeElement?.closest('#props');
    moveBlock(f, f.arr, a === 'up' ? f.i - 1 : f.i + 2);
    const buttons = fromPanel ? $('#props') : cdoc.querySelector('.mc-tools');
    const attr = fromPanel ? 'data-act' : 'data-a';
    const button = buttons.querySelector(`[${attr}="${a}"]`);
    (button.disabled ? buttons.querySelector(`[${attr}="drag"]`) : button).focus({ preventScroll: true });
    return;
  }
  if (a !== 'del' && (a !== 'dup' || f.node.type === 'hero')) return;
  pushUndo();
  textKey = null;
  if (a === 'dup') {
    const copy = cloneBlock(f.node);
    f.arr.splice(f.i + 1, 0, copy);
    sel = copy._u;
  } else {
    f.arr.splice(f.i, 1);
    sel = null;
    status(`Deleted ${blockTypeName(f.node)}. Ctrl+Z restores it.`);
  }
  render();
  showProps();
}

// Handle block moves with a captured pointer. A short click on the same
// control opens the destination picker; a drag can scroll within the iframe.
function wireMoveHandle() {
  const view = cdoc.defaultView;
  const handle = cdoc.querySelector('.mc-tools [data-a="drag"]');
  let pointer = null;
  let suppressClick = false;
  let scrollFrame = 0;

  function targetAtPointer() {
    const target = cdoc.elementFromPoint(pointer.x, pointer.y);
    return target && dropTarget({ target, clientY: pointer.y });
  }
  function draw() {
    const t = targetAtPointer();
    if (t) showDrop(t); else hideDrop();
  }
  function scrollAtEdge() {
    scrollFrame = 0;
    if (!pointer?.moving) return;
    const edge = 48;
    const distance = pointer.y < edge ? pointer.y - edge : Math.max(0, pointer.y - view.innerHeight + edge);
    if (!distance) return;
    const y = view.scrollY;
    const step = Math.sign(distance) * Math.min(20, Math.ceil(Math.abs(distance) / 3));
    view.scrollBy({ top: step, behavior: 'instant' });
    if (view.scrollY !== y) {
      draw();
      scrollFrame = view.requestAnimationFrame(scrollAtEdge);
    }
  }
  function finish(commit) {
    if (!pointer) return;
    const { id, moving, u } = pointer;
    const destination = moving && commit ? targetAtPointer() : null;
    pointer = null;
    if (scrollFrame) view.cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    if (!moving) return;
    suppressClick = true;
    dragInfo = null;
    cdoc.body.classList.remove('mc-moving');
    hideDrop();
    const source = find(u);
    if (source && destination) moveBlock(source, destination.info.arr, destination.index);
  }
  cdoc.addEventListener('pointerdown', () => { suppressClick = false; }, true);
  handle.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0 || !sel) return;
    pointer = { id: e.pointerId, u: sel, x: e.clientX, y: e.clientY, moving: false };
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', e => {
    if (pointer?.id !== e.pointerId) return;
    if (!pointer.moving) {
      if (Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) < 6) return;
      pointer.moving = true;
      dragInfo = { move: pointer.u };
      cdoc.body.classList.add('mc-moving');
    }
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    draw();
    if (!scrollFrame) scrollFrame = view.requestAnimationFrame(scrollAtEdge);
  });
  handle.addEventListener('pointerup', e => {
    if (pointer?.id !== e.pointerId) return;
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    finish(true);
  });
  handle.addEventListener('lostpointercapture', () => finish(false));
  handle.addEventListener('pointercancel', () => finish(false));
  cdoc.addEventListener('keydown', e => {
    if (pointer?.moving && e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      finish(false);
    }
  }, true);
  cdoc.addEventListener('click', e => {
    if (!suppressClick || !e.detail) return;
    suppressClick = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

/* ---- canvas events ---- */

function wireCanvas() {
  const win = cdoc.defaultView;
  function showBrokenImage(img) {
    if (!img.matches?.('figure[data-u] img')) return;
    const placeholder = cdoc.createElement('span');
    placeholder.className = 'mc-ph';
    placeholder.textContent = 'Could not load this image. Drop a file here to replace it.';
    img.replaceWith(placeholder);
  }
  cdoc.addEventListener('error', e => showBrokenImage(e.target), true);
  // The srcdoc load event can fire after its initial image requests have already failed.
  cdoc.querySelectorAll('figure[data-u] img').forEach(img => {
    if (img.complete && !img.naturalWidth) showBrokenImage(img);
  });
  win.addEventListener('scroll', positionTools, { passive: true });
  win.addEventListener('resize', positionTools);

  cdoc.addEventListener('click', e => {
    const tools = e.target.closest('.mc-tools');
    if (tools) { const b = e.target.closest('button'); if (b) blockAction(b.dataset.a); return; }
    const a = e.target.closest('a');
    if (a) {
      e.preventDefault();
      const h = a.getAttribute('href') || '';
      if (a.closest('nav.toc') && h.startsWith('#')) {
        const t = cdoc.getElementById(h.slice(1));
        if (t) {
          if (t.dataset.u) select(t.dataset.u);
          t.scrollIntoView({ block: 'start' });
        }
        return;
      }
    }
    const sum = e.target.closest('summary');
    if (sum && !e.target.closest('.chev,.tchev')) e.preventDefault();
    const b = e.target.closest('[data-u]');
    if (b) { if (b.dataset.u !== sel) select(b.dataset.u); }
    else if (!e.target.closest('aside')) select(null);
    else if (sel) select(null);
  });

  cdoc.addEventListener('focusin', e => {
    const el = e.target.closest && e.target.closest('[data-f]');
    if (!el) return;
    lastInput = null;                  // the emoji picker now targets the canvas
    const li = el.closest('[data-li]');
    const item = li && li.dataset.li;
    if (item !== activeListItem) { activeListItem = item; updatePalette(); }
    const u = el.closest('[data-u]')?.dataset.u || null;
    if (!pendingFocus && u !== sel) select(u);
    const m = /^rows\.(\d+)\.(\d+)$/.exec(el.dataset.f) || /^head\.(\d+)$/.exec(el.dataset.f);
    if (m) lastCell = { u: el.dataset.fu, r: m.length === 3 ? +m[1] : -1, c: +m[m.length - 1] };
  });

  cdoc.addEventListener('input', e => {
    const el = e.target.closest && e.target.closest('[data-f]');
    if (el) syncField(el);
  });

  cdoc.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
    if (mod && k === 'y') { e.preventDefault(); doRedo(); return; }
    const el = e.target.closest && e.target.closest('[data-f]');
    if (!el) {
      if ((e.key === 'Delete') && sel) { e.preventDefault(); blockAction('del'); }
      if (e.key === 'Escape' && sel) { const p = blockParent(sel); select(p ? p._u : null); }
      return;
    }
    if (e.key === 'Escape') { el.blur(); return; }
    if (mod && k === 'k' && el.dataset.f !== 'code') { e.preventDefault(); format('link'); return; }
    if (e.key === 'Enter' && !e.isComposing) {
      if (el.dataset.f === 'code') return;
      e.preventDefault();
      if (e.shiftKey && !el.closest('summary')) cdoc.execCommand('insertLineBreak');
      else enterAction(el);
      return;
    }
    if (e.key === ' ' && el.closest('summary')) { e.preventDefault(); cdoc.execCommand('insertText', false, ' '); return; }
    if (e.key === 'Backspace') backspaceAction(el, e);
  });

  cdoc.addEventListener('copy', copyLinkedText);
  cdoc.addEventListener('cut', copyLinkedText);
  cdoc.addEventListener('paste', pasteIntoCanvas);

  wireMoveHandle();
  cdoc.addEventListener('dragover', e => {
    const t = dropTarget(e);
    if (!t) {
      hideDrop();
      if (dragType(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; }
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = dragInfo && dragInfo.move ? 'move' : 'copy';
    showDrop(t);
  });
  cdoc.addEventListener('dragleave', e => { if (!e.relatedTarget) hideDrop(); });
  cdoc.addEventListener('drop', e => {
    const t = dropTarget(e);
    hideDrop();
    if (!dragType(e)) return;          // ordinary text drag inside an editable field
    e.preventDefault();                // never let the browser open a dropped file
    if (t) doDrop(t, e);
    else if (e.dataTransfer.types.includes('Files')) status('Drop the file onto an Image component or inside a guide section.', true);
    dragInfo = null;
  });
}

/* ---------------------------------------------------------------- formatting toolbar */

function inlineLink(href, content) {
  const external = /^https?:\/\//i.test(href) ? ' target="_blank" rel="noopener noreferrer"' : '';
  return `<a href="${MC.attr(href)}"${external}>${content}</a>`;
}

// Clipboard HTML often contains an entire document (Word, websites, or another guide).
// Parse it in an inert template and rebuild just the inline tags supported by the canvas.
function pastedInline(html) {
  const source = document.createElement('template');
  source.innerHTML = html;
  const blockTags = new Set('p div li ul ol section article header footer blockquote pre h1 h2 h3 h4 h5 h6 tr'.split(' '));
  const inlineTags = new Set('strong b em i u s code kbd sub sup'.split(' '));
  const aliases = { strike: 's', del: 's', ins: 'u' };

  function content(parent) {
    let result = '';
    let afterBlock = false;
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.data.replace(/\s+/g, ' ');
        if (afterBlock && !text.trim()) continue;
        if (afterBlock && !result.endsWith('<br>')) result += '<br>';
        result += MC.esc(text);
        afterBlock = false;
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
      const name = node.localName;
      if (/^(script|style|template|head|iframe|object|embed|noscript)$/.test(name) || node.hidden) continue;
      const tag = aliases[name] || name;
      let inner;
      if (tag === 'br') inner = '<br>';
      else if (tag === 'img') inner = MC.esc(node.getAttribute('alt') || '');
      else {
        inner = content(node);
        if (!inner) continue;
        if (tag === 'a') {
          const href = MC.linkHref(node.getAttribute('href'));
          if (href) inner = inlineLink(href, inner);
        } else if (inlineTags.has(tag)) inner = `<${tag}>${inner}</${tag}>`;
        else if (tag === 'span' && ['f-body', 'f-cond', 'f-mono'].includes(node.className)) {
          inner = `<span class="${node.className}">${inner}</span>`;
        }
      }
      if (!inner) continue;
      if ((afterBlock || blockTags.has(tag)) && result.trim() && !result.endsWith('<br>')) result += '<br>';
      if (tag === 'td' || tag === 'th') result += result ? ' ' : '';
      result += inner;
      afterBlock = blockTags.has(tag);
    }
    return result;
  }
  return content(source.content);
}

function pastedText(text) {
  // Keep the text outside a URL, including sentence punctuation and unbalanced closing parentheses.
  let html = '', start = 0;
  for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"']+/gi)) {
    let url = match[0].replace(/[.,;:!?]+$/, '');
    while (url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1);
    if (!MC.linkHref(url)) continue;
    html += MC.esc(text.slice(start, match.index)) + inlineLink(url, MC.esc(url));
    start = match.index + url.length;
  }
  return (html + MC.esc(text.slice(start))).replace(/\r\n?|\n/g, '<br>');
}

function insertInline(range, html) {
  const fragment = cdoc.createElement('template');
  fragment.innerHTML = html; // callers supply only rebuilt inline markup
  const last = fragment.content.lastChild;
  if (!last) return;
  range.deleteContents();
  const start = range.startContainer;
  const parent = start.nodeType === Node.ELEMENT_NODE ? start : start.parentElement;
  const link = parent.closest('a');
  // Split a link when inserting another inside it. Nested anchors lose their boundaries on HTML reload.
  if (link && fragment.content.querySelector('a')) {
    const tail = range.cloneRange();
    tail.setEnd(link, link.childNodes.length);
    const right = link.cloneNode(false);
    right.append(tail.extractContents());
    if (right.textContent || right.querySelector('br')) link.after(right);
    range.setStartAfter(link);
    if (!link.textContent && !link.querySelector('br')) link.remove();
    range.collapse(true);
  }
  range.insertNode(fragment.content);
  range.setStartAfter(last);
  range.collapse(true);
  const selection = cdoc.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}

function copyLinkedText(e) {
  const selection = cdoc.getSelection();
  if (!e.clipboardData || !selection.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const field = fieldAtSelectionOf(range);
  if (!field) return;
  const source = cdoc.createElement('template');
  source.content.append(range.cloneContents());
  const node = range.commonAncestorContainer;
  for (let p = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement; p && p !== field; p = p.parentElement) {
    const shell = p.cloneNode(false);
    shell.append(...source.content.childNodes);
    source.content.append(shell);
  }
  // Browsers can absolutize copied links against the canvas's /work/ URL. Keep the guide's original href.
  if (!source.content.querySelector('a[href]')) return;
  e.clipboardData.setData('text/html', pastedInline(source.innerHTML));
  e.clipboardData.setData('text/plain', selection.toString());
  e.preventDefault();
  if (e.type === 'cut') {
    textKey = null;
    range.deleteContents();
    syncField(field);
    textKey = null;
  }
}

function pasteIntoCanvas(e) {
  const data = e.clipboardData;
  if (!data) return;
  const el = e.target.closest?.('[data-f]');
  const text = data.getData('text/plain');
  const html = data.getData('text/html');
  const files = [...data.files].filter(f => /^image\//.test(f.type));
  if (files.length && (!el || !text.trim())) {
    e.preventDefault();
    const figure = sel && nodeOf(sel);
    if (files.length === 1 && figure?.type === 'figure') replaceFigureFromFile(figure, files[0]);
    else insertImagesAfterSelection(files);
    return;
  }
  if (!el) return;
  e.preventDefault();
  const selection = cdoc.getSelection();
  if (!selection.rangeCount || !el.contains(selection.getRangeAt(0).commonAncestorContainer)) {
    status('Click inside one text field to paste.', true); return;
  }
  const rich = html && pastedInline(html);
  if (!rich && !text) return;
  textKey = null; // Undo a paste independently of surrounding typing.
  if (el.dataset.f === 'code') {
    cdoc.execCommand('insertText', false, text || MC.decode(rich.replace(/<br>/g, '\n').replace(/<[^>]+>/g, '')));
  } else if (!selection.isCollapsed && /^https?:\/\/\S+$/i.test(text.trim()) && MC.linkHref(text)
      && (!rich || MC.plain(rich) === text.trim())) {
    cdoc.execCommand('createLink', false, text.trim());
  } else {
    insertInline(selection.getRangeAt(0), rich || pastedText(text));
  }
  syncField(el);
  textKey = null;
}

function fieldAtSelection() {
  if (!cdoc) return null;
  const s = cdoc.getSelection();
  if (!s || !s.rangeCount) return null;
  return fieldAtSelectionOf(s.getRangeAt(0));
}

function editLink(el, range) {
  const dialog = $('#dlg-link');
  const address = $('#link-url'), label = $('#link-label');
  const node = range.commonAncestorContainer;
  const container = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  let link = container.closest('a[href]');
  if (!link && !range.collapsed) {
    link = [...el.querySelectorAll('a[href]')].find(a => range.intersectsNode(a) && range.toString() === a.textContent);
  }
  const oldLabel = link ? link.textContent : range.toString();
  $('#link-heading').textContent = link ? 'Edit link' : 'Insert link';
  $('#link-remove').hidden = !link;
  address.value = link ? link.getAttribute('href') : (/^(https?:\/\/|mailto:|#)/i.test(oldLabel) ? oldLabel : '');
  address.setCustomValidity('');
  label.value = oldLabel;
  dialog.returnValue = '';
  address.oninput = () => address.setCustomValidity('');
  $('#link-cancel').onclick = () => dialog.close();
  $('#link-remove').onclick = () => dialog.close('remove');
  $('#link-form').onsubmit = e => {
    e.preventDefault();
    if (!MC.linkHref(address.value)) {
      address.setCustomValidity('Enter a web address, email link, or relative guide path.');
      address.reportValidity();
      return;
    }
    dialog.close('apply');
  };
  dialog.onclose = () => {
    dialog.onclose = null;
    if (!el.isConnected) return;
    frame.focus();
    el.focus({ preventScroll: true });
    const selection = cdoc.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    if (!dialog.returnValue) return;
    textKey = null;
    if (dialog.returnValue === 'remove' && link) {
      unwrap(link);
    } else {
      const href = MC.linkHref(address.value);
      const caption = label.value || href;
      if (link) {
        link.setAttribute('href', href);
        if (caption !== oldLabel) link.textContent = caption;
        if (/^https?:/i.test(href)) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
        else { link.removeAttribute('target'); link.removeAttribute('rel'); }
      } else if (range.collapsed || caption !== oldLabel) {
        insertInline(range, inlineLink(href, MC.esc(caption)));
      } else {
        cdoc.execCommand('createLink', false, href);
      }
    }
    syncField(el);
    textKey = null;
  };
  dialog.showModal();
  address.focus();
  address.select();
}

function format(cmd) {
  const el = fieldAtSelection();
  if (!el) { status('Click into a text first, then select the words to format.'); return; }
  const s = cdoc.getSelection();
  const anchorEl = s.anchorNode.nodeType === 1 ? s.anchorNode : s.anchorNode.parentElement;
  if (['bold', 'italic', 'underline', 'strikeThrough', 'unlink'].includes(cmd)) cdoc.execCommand(cmd);
  else if (cmd === 'code') {
    const inCode = anchorEl.closest('code');
    if (inCode && el.contains(inCode)) inCode.replaceWith(cdoc.createTextNode(inCode.textContent));
    else if (!s.isCollapsed) cdoc.execCommand('insertHTML', false, '<code>' + MC.esc(s.toString()) + '</code>');
  } else if (cmd === 'link') {
    editLink(el, s.getRangeAt(0).cloneRange());
    return;
  } else if (cmd === 'clear') {
    if (!s.isCollapsed) cdoc.execCommand('insertText', false, s.toString());
  }
  syncField(el);
}

/* Font switch: wrap the selected words in <span class="f-body|f-cond|f-mono"> (classes from templates/base.html).
   'none' removes the font from the selection. */
let fontRange = null;     // canvas selection saved when the Font menu opens (the menu takes the focus)

function fontSpanOf(n, stop) {
  for (let e = n && (n.nodeType === 1 ? n : n.parentElement); e && e !== stop; e = e.parentElement) {
    if (e.tagName === 'SPAN' && /\bf-(body|cond|mono)\b/.test(e.className)) return e;
  }
  return null;
}

function unwrap(el) { el.replaceWith(...el.childNodes); }

function applyFont(cls) {
  const range = fontRange;
  fontRange = null;
  const el = range && fieldAtSelectionOf(range);
  if (!el) { status('Click into a text first, then select the words for the new font.'); return; }
  if (range.collapsed) { status('Select the words that should get the new font.'); return; }
  frame.focus();
  el.focus();
  const outer = fontSpanOf(range.commonAncestorContainer, el);
  const whole = outer && range.toString() === outer.textContent;
  if (whole) {                          // the selection is exactly one font span: change or remove it
    if (cls === 'none') unwrap(outer); else outer.className = cls;
  } else {
    const frag = range.extractContents();
    frag.querySelectorAll('span.f-body, span.f-cond, span.f-mono').forEach(unwrap);
    let node = frag;
    if (cls !== 'none') {
      node = cdoc.createElement('span');
      node.className = cls;
      node.append(frag);
    } else if (outer) {                 // part of a font span back to default: use the default text font
      node = cdoc.createElement('span');
      node.className = el.closest('h2,h3,h4,summary,th,.label') ? 'f-cond' : 'f-body';
      node.append(frag);
    }
    const first = node.firstChild, last = node.lastChild;
    range.insertNode(node);
    const s = cdoc.getSelection();
    s.removeAllRanges();
    const r = cdoc.createRange();
    if (node.nodeType === 1) r.selectNodeContents(node); else if (first) { r.setStartBefore(first); r.setEndAfter(last); }
    s.addRange(r);
  }
  el.querySelectorAll('span:empty').forEach(x => x.remove());
  syncField(el);
}

function fieldAtSelectionOf(range) {
  const n = range.commonAncestorContainer;
  const e = n && (n.nodeType === 1 ? n : n.parentElement);
  const f = e && e.closest('[data-f]');
  return f && f.dataset.f !== 'code' ? f : null;
}

function setupFontPick() {
  const pick = $('#font-pick');
  const save = () => {
    const s = cdoc && cdoc.getSelection();
    if (s && s.rangeCount && fieldAtSelectionOf(s.getRangeAt(0))) fontRange = s.getRangeAt(0).cloneRange();
  };
  pick.addEventListener('mousedown', save);
  pick.addEventListener('focus', save);
  pick.addEventListener('change', () => {
    const v = pick.value;
    pick.value = '';
    if (v) applyFont(v);
  });
}

/* ---------------------------------------------------------------- emoji picker */

const RECENT_KEY = 'myConverter.recentEmoji';
let lastInput = null;     // last focused text input of the properties panel (else: the canvas)
let emojiTarget = null;   // where the picked emoji goes, captured when the picker opens

function recentEmoji() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter(e => typeof e === 'string').slice(0, 10); }
  catch (_) { return []; }
}

function rememberRecent(e) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([e, ...recentEmoji().filter(x => x !== e)].slice(0, 10))); }
  catch (_) { /* storage blocked: no recent list */ }
}

const PROP_TEXT = '#props input[type=text], #props textarea';

function captureEmojiTarget() {
  // The Emoji button does not take focus, so the active element is where the user was typing.
  const a = document.activeElement;
  const inp = a && a.matches && a.matches(PROP_TEXT) ? a : (a === frame ? null : lastInput);
  if (inp && inp.isConnected) {
    return { kind: 'input', el: inp, start: inp.selectionStart, end: inp.selectionEnd };
  }
  const f = fieldAtSelection() || (cdoc && (() => {
    const s = cdoc.getSelection(), n = s && s.rangeCount && s.anchorNode;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return el && el.closest('[data-f="code"]');   // emoji may go into code blocks too
  })());
  return f ? { kind: 'canvas', el: f, range: cdoc.getSelection().getRangeAt(0).cloneRange() } : null;
}

function emojiButtons() { return [...$('#emoji-list').querySelectorAll('button')]; }

function emojiRow(e, sc, meaning) {
  const b = document.createElement('button');
  b.type = 'button';
  b.setAttribute('role', 'option');
  b.dataset.e = e;
  b.title = e + '  :' + sc + ':';
  const ce = document.createElement('span'); ce.className = 'e'; ce.textContent = e;
  const cm = document.createElement('span'); cm.className = 'm'; cm.textContent = meaning;
  const cs = document.createElement('span'); cs.className = 's'; cs.textContent = ':' + sc + ':';
  b.append(ce, cm, cs);
  return b;
}

function renderEmojiList(q) {
  const list = $('#emoji-list');
  list.textContent = '';
  const words = q.toLowerCase().replace(/:/g, ' ').split(/\s+/).filter(Boolean);
  const all = window.MC_EMOJI || [];
  const groups = [];
  if (!words.length) {
    const byChar = new Map();
    all.forEach(([, items]) => items.forEach(it => byChar.set(it[0], it)));
    const rec = recentEmoji().map(e => byChar.get(e)).filter(Boolean);
    if (rec.length) groups.push(['Recently used', rec]);
  }
  all.forEach(([group, items]) => {
    // every search word must start a word of the shortcode, meaning or group ("lock" finds lock/locked, not clock)
    const hits = items.filter(([e, sc, m]) => {
      if (q.trim() === e) return true;
      const hay = (sc + ' ' + m + ' ' + group).toLowerCase().split(/[\s_/]+/);
      return words.every(w => hay.some(h => h.startsWith(w)));
    });
    if (hits.length) groups.push([group, hits]);
  });
  groups.forEach(([group, items]) => {
    const h = document.createElement('h4');
    h.textContent = group;
    list.append(h);
    items.forEach(([e, sc, m]) => list.append(emojiRow(e, sc, m.replace(/^./, c => c.toUpperCase()))));
  });
  if (!groups.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'No emoji matches "' + q + '".';
    list.append(p);
  }
  const first = emojiButtons()[0];
  if (first) first.classList.add('on');
}

function openEmoji() {
  emojiTarget = captureEmojiTarget();
  const pop = $('#emoji-pop'), q = $('#emoji-q');
  pop.hidden = false;
  $('#btn-emoji').setAttribute('aria-expanded', 'true');
  q.value = '';
  renderEmojiList('');
  q.focus();
  if (!emojiTarget) status('Tip: click into a text first, then pick an emoji.');
}

function closeEmoji() {
  $('#emoji-pop').hidden = true;
  $('#btn-emoji').setAttribute('aria-expanded', 'false');
}

function insertEmoji(e) {
  const t = emojiTarget;
  closeEmoji();
  if (!t || !t.el.isConnected) { status('Click into a text first, then pick an emoji.'); return; }
  rememberRecent(e);
  if (t.kind === 'input') {
    t.el.focus();
    t.el.setRangeText(e, t.start ?? t.el.value.length, t.end ?? t.el.value.length, 'end');
    t.el.dispatchEvent(new Event('input', { bubbles: true }));
    t.el.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  frame.focus();
  t.el.focus();
  const s = cdoc.getSelection();
  s.removeAllRanges();
  s.addRange(t.range);
  cdoc.execCommand('insertText', false, e);
  syncField(t.el);
}

function setupEmoji() {
  const btn = $('#btn-emoji'), pop = $('#emoji-pop'), q = $('#emoji-q'), list = $('#emoji-list');
  btn.addEventListener('mousedown', e => e.preventDefault());   // keep the caret where it is
  btn.addEventListener('click', () => (pop.hidden ? openEmoji() : closeEmoji()));
  document.addEventListener('focusin', e => {
    if (e.target.matches && e.target.matches(PROP_TEXT)) lastInput = e.target;
  });
  q.addEventListener('input', () => renderEmojiList(q.value));
  q.addEventListener('keydown', e => {
    const bs = emojiButtons(), i = bs.findIndex(b => b.classList.contains('on'));
    if (e.key === 'Escape') { e.preventDefault(); closeEmoji(); return; }
    if (e.key === 'Enter') { e.preventDefault(); if (bs[i]) insertEmoji(bs[i].dataset.e); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (!bs.length) return;
    const n = (i + (e.key === 'ArrowDown' ? 1 : -1) + bs.length) % bs.length;
    bs.forEach(b => b.classList.remove('on'));
    bs[n].classList.add('on');
    bs[n].scrollIntoView({ block: 'nearest' });
  });
  list.addEventListener('click', e => {
    const b = e.target.closest('button[data-e]');
    if (b) insertEmoji(b.dataset.e);
  });
  document.addEventListener('mousedown', e => { if (!pop.hidden && !e.target.closest('.emo')) closeEmoji(); });
  window.addEventListener('blur', () => { if (!pop.hidden) closeEmoji(); });   // click into the canvas
}

/* ---------------------------------------------------------------- palette */

const PALETTE = [
  ['Structure', [['part', '▤', 'Part'], ['sub', '▣', 'Sub-section'], ['extra', '▢', 'Extra (tagged, folds)'], ['hero', '⌂', 'Page header']]],
  ['Text', [['h4', 'H', 'Heading'], ['h3', 'H', 'Large heading'], ['p', '¶', 'Paragraph'], ['ul', '•', 'Bullet list'],
    ['steps', '①', 'Numbered steps'], ['ol', '1.', 'Numbered list']]],
  ['Boxes', [['note', 'i', 'Note'], ['result', '✓', 'Expected result'], ['warn', '!', 'Warning'], ['tip', '★', 'Tip / best practice'],
    ['questions', '?', 'Questions'], ['facts', '▦', 'Fact tiles']]],
  ['Media & code', [['figure', '▧', 'Image'], ['code', '{}', 'Code block'], ['table', '☷', 'Table'], ['topology', '@', 'Live network map']]],
  ['Other', [['done', '☑', 'Done box (in a part)'], ['hr', '―', 'Divider'], ['html', '</>', 'Raw HTML']]],
];

function updatePalette() {
  const position = $('#insert-position');
  if (!position || !doc) return;
  const node = sel && nodeOf(sel);
  position.disabled = !node;
  const item = selectedListItem(node);
  const inside = position.querySelector('[value="inside"]');
  inside.disabled = !node || (!Array.isArray(node.children) && !item);
  inside.textContent = item ? 'Inside list item ' + (node.items.indexOf(item) + 1) : 'Inside selected block';
  if (!node || (position.value === 'inside' && inside.disabled)) position.value = 'auto';
  const location = $('#insert-location');
  location.textContent = node ? blockLabel(node) : 'End of guide';
  location.title = location.textContent;
  const filter = $('#insert-filter').value.trim().toLowerCase();
  let count = 0;
  $('#palette').querySelectorAll('[data-add]').forEach(button => {
    const key = button.dataset.add;
    if (key === 'part') button.querySelector('.item-label').textContent = doc.layout === 'manual' ? 'Chapter' : 'Part';
    const label = button.querySelector('.item-label').textContent;
    button.hidden = (key === 'topology' && doc.layout !== 'manual') || !label.toLowerCase().includes(filter);
    if (button.hidden) return;
    count++;
    const target = insertionTarget(button.dataset.type, position.value, sel);
    button.setAttribute('aria-disabled', String(!target));
    button.title = target ? `Add ${label} to ${target.parent ? blockLabel(target.parent) : 'page'}`
      : key === 'hero' && doc.blocks.some(b => b.type === 'hero') ? 'This guide already has a page header.'
      : (position.value === 'auto' ? 'Add a part to use this component.' : 'Choose another position or drag this component into the guide.');
  });
  $('#palette').querySelectorAll('.palette-group').forEach(group => {
    group.hidden = !group.querySelector('[data-add]:not([hidden])');
  });
  $('#insert-empty').hidden = count > 0;
}

function focusForNewBlock(b) {
  if (['hero', 'part', 'extra', 'sub'].includes(b.type)) return { u: b._u, f: 'title', selectText: true };
  if (b.type === 'facts') return { u: b._u, f: 'items.0.label', selectText: true };
  if (b.type === 'table') return { u: b._u, f: 'head.0', selectText: true };
  return { u: b._u, f: '' };
}

function addBlockAt(key, blocks, index) {
  hideDrop();
  const b = createBlock(key);
  pushUndo();
  blocks.splice(index, 0, b);
  sel = b._u;
  pendingFocus = focusForNewBlock(b);
  textKey = null;
  if (matchMedia('(max-width: 900px)').matches && !$('#palette').hidden) $('#toggle-palette').click();
  render();
  showProps();
  if (b.type === 'html') {
    if ($('#props').hidden) $('#toggle-props').click();
    $('#pf-html').focus();
  }
  else if (!cdoc?.querySelector(`[data-fu="${b._u}"], [data-u="${b._u}"] [data-fu]`)) {
    cdoc?.querySelector(`[data-u="${b._u}"]`)?.scrollIntoView({ block: 'nearest' });
  }
}

function buildPalette() {
  const pal = $('#palette');
  pal.innerHTML = '<div class="palette-controls"><h2>Add block</h2>' +
    '<span id="insert-location"></span><label for="insert-position">Position</label>' +
    '<select id="insert-position"><option value="auto">Suggested position</option><option value="before">Before selected block</option>' +
    '<option value="inside">Inside selected block</option><option value="after">After selected block</option></select>' +
    '<input type="search" id="insert-filter" aria-label="Find a component" placeholder="Find a component…" autocomplete="off"></div>' +
    PALETTE.map(([g, items]) => `<section class="palette-group"><h3>${g}</h3>` + items.map(([k, ic, label]) =>
      `<button type="button" class="item" draggable="true" data-add="${k}" data-type="${MC.newBlock(k).type}"><span class="ic" aria-hidden="true">${MC.esc(ic)}</span><span class="item-label">${MC.esc(label)}</span></button>`).join('') + '</section>').join('') +
    '<p class="hint" id="insert-empty" hidden>No matching components.</p>';
  $('#insert-position').addEventListener('change', updatePalette);
  const search = $('#insert-filter');
  search.addEventListener('input', updatePalette);
  search.addEventListener('keydown', e => {
    if (e.isComposing || (e.key !== 'Enter' && e.key !== 'ArrowDown')) return;
    const matches = pal.querySelectorAll('[data-add]:not([hidden])[aria-disabled="false"]');
    if (!matches.length) return;
    e.preventDefault();
    if (e.key === 'Enter' && matches.length === 1) matches[0].click();
    else matches[0].focus();
  });

  function previewInsertion(e) {
    if (!cdoc || dragInfo) return;
    const button = e.target.closest('[data-add]');
    const target = button && insertionTarget(button.dataset.type, $('#insert-position').value, sel);
    const slot = target && (target.parent ? target.parent._u + ':children' : 'root:blocks');
    const c = slot && cdoc.querySelector(`[data-c="${slot}"]`);
    if (c) showDrop({ c, info: containerInfo(c), index: target.index });
    else hideDrop();
  }
  pal.addEventListener('pointerover', previewInsertion);
  pal.addEventListener('focusin', previewInsertion);
  pal.addEventListener('pointerleave', () => { if (!dragInfo) hideDrop(); });
  pal.addEventListener('focusout', () => { if (!dragInfo) hideDrop(); });
  pal.addEventListener('dragstart', e => {
    const it = e.target.closest('[data-add]');
    if (!it) return;
    dragInfo = { add: it.dataset.add };
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('text/plain', 'myconverter-' + it.dataset.add);
  });
  pal.addEventListener('dragend', () => { dragInfo = null; hideDrop(); });
  pal.addEventListener('click', e => {
    const it = e.target.closest('[data-add]');
    if (!it) return;
    const target = insertionTarget(it.dataset.type, $('#insert-position').value, sel);
    if (!target) { status(it.title, true); return; }
    addBlockAt(it.dataset.add, target.blocks, target.index);
  });
}

/* ---------------------------------------------------------------- properties panel */

const TOC_TOP = [['toc.show', 'Show in the menu', 'check'], ['toc.label', 'Menu label (empty = title)'], ['toc.num', 'Menu number'],
  ['toc.group', 'Menu group heading (starts a new group)']];
const TOC_SUB = [['toc.show', 'Show in the menu', 'check'], ['toc.label', 'Menu label (empty = title)']];
const FIELDS = {
  hero: [['id', 'Anchor id', 'id'], ...TOC_TOP],
  part: [['id', 'Anchor id', 'id'], ['num', 'Number label (e.g. Part 3)'], ['time', 'Time badge (e.g. 15 min)'], ['open', 'Expanded when the page opens', 'check'], ...TOC_TOP],
  sub: [['id', 'Anchor id', 'id'], ['open', 'Expanded when the page opens', 'check'], ...TOC_SUB],
  extra: [['id', 'Anchor id', 'id'], ['tag', 'Tag (e.g. EA phase)'], ['open', 'Expanded when the page opens', 'check'], ...TOC_SUB],
  heading: [['level', 'Size', 'select', [[4, 'Heading (h4)'], [3, 'Large heading (h3)']]]],
  list: [['style', 'Type', 'select', [['ul', 'Bullets'], ['steps', 'Numbered steps (circles)'], ['ol', 'Numbered list']]], ['start', 'Start number', 'number']],
  code: [['lang', 'Language label (bash, clish, powershell ...)']],
  figure: [['src', 'Image path'], ['alt', 'Alt text'], ['caption', 'Caption'], ['link', 'Click opens the full-size image', 'check']],
  topology: [['title', 'Accessible map title']],
  callout: [['variant', 'Style', 'select', [['', 'Note (blue)'], ['result', 'Expected result (green)'], ['warn', 'Warning (red)'], ['tip', 'Tip (purple)']]], ['label', 'Label (empty = no label)']],
  questions: [['label', 'Label']],
  done: [['id', 'Checkbox id', 'id'], ['label', 'Text']],
  html: [['html', 'HTML (kept as is)', 'textarea']],
  table: [], facts: [], p: [], hr: []
};

function fieldHtml(path, label, kind, opts, val) {
  const id = 'pf-' + path.replace(/\./g, '-');
  if (kind === 'check') return `<div class="field check"><label><input type="checkbox" id="${id}" data-p="${path}" data-k="check"${val ? ' checked' : ''}> ${label}</label></div>`;
  if (kind === 'select') return `<div class="field"><label for="${id}">${label}</label><select id="${id}" data-p="${path}" data-k="select">` +
    opts.map(([v, t]) => `<option value="${MC.attr(v)}"${String(v) === String(val == null ? '' : val) ? ' selected' : ''}>${t}</option>`).join('') + '</select></div>';
  if (kind === 'textarea') return `<div class="field"><label for="${id}">${label}</label><textarea id="${id}" data-p="${path}" data-k="text">${MC.esc(val || '')}</textarea></div>`;
  const type = kind === 'number' ? 'number' : 'text';
  return `<div class="field"><label for="${id}">${label}</label><input type="${type}" id="${id}" data-p="${path}" data-k="${kind || 'text'}" value="${MC.attr(val == null ? '' : val)}"></div>`;
}

function showProps() {
  const p = $('#props');
  const node = sel ? nodeOf(sel) : null;
  if (!node) {
    const q = doc.quick;
    p.innerHTML = '<p class="type">Page</p>' +
      fieldHtml('title', 'Browser tab title', 'text', null, doc.title) +
      fieldHtml('description', 'Description (meta)', 'text', null, doc.description) +
      fieldHtml('brand', 'Menu brand line', 'text', null, MC.plain(doc.brand)) +
      fieldHtml('sideTitle', 'Menu title', 'text', null, MC.plain(doc.sideTitle)) +
      '<h3>Quick values box (menu)</h3>' +
      fieldHtml('quick.on', 'Show a quick values table under the menu', 'check', null, !!q) +
      (q ? fieldHtml('quick.summary', 'Box title', 'text', null, q.summary) +
        '<div class="btns"><button data-act="qrow+">+ Row</button><button data-act="qrow-">&minus; Last row</button></div>' +
        '<p class="hint">Edit the cells directly in the menu on the left of the page.</p>' : '') +
      '<h3>Tips</h3><p class="hint">Click a block to edit its settings. Type directly in the page. ' +
      '<span class="kbd">Enter</span> adds a paragraph or list item, <span class="kbd">Shift+Enter</span> a line break, ' +
      '<span class="kbd">Esc</span> selects the surrounding block, <span class="kbd">Del</span> deletes the selected block, ' +
      '<span class="kbd">Ctrl+Z</span> undoes.</p>';
    return;
  }
  let defs = FIELDS[node.type] || [];
  if (doc.layout === 'manual' && node.type === 'part') defs = [['id', 'Anchor id', 'id'], ['num', 'Chapter label'], ...TOC_TOP];
  if (doc.layout === 'manual' && node.type === 'p') defs = [['style', 'Paragraph style', 'select', [['', 'Body'], ['note', 'Note'], ['lead', 'Lead'], ['links', 'Link group']]]];
  const selected = find(sel);
  let html = `<p class="type">${blockTypeName(node)}</p>` +
    '<div class="btns"><button data-act="drag">Move to&hellip;</button>' +
    `<button data-act="up"${selected.i === 0 ? ' disabled' : ''}>&#8593; Up</button>` +
    `<button data-act="down"${selected.i === selected.arr.length - 1 ? ' disabled' : ''}>&#8595; Down</button>` +
    `<button data-act="parent"${blockParent(sel) ? '' : ' disabled'}>&#8613; Parent</button>` +
    `<button data-act="dup"${node.type === 'hero' ? ' disabled' : ''}>Duplicate</button><button data-act="del" class="danger">Delete</button></div>`;
  html += defs.map(([path, label, kind, opts]) => fieldHtml(path, label, kind, opts, getPath(node, path))).join('');
  if (node.type === 'figure') {
    html += '<div class="field"><label for="pf-file">Choose an image or drop it here</label><input type="file" id="pf-file" accept="image/png,image/jpeg,image/gif,image/webp,image/bmp,.bmp"></div>' +
      '<p class="hint">Export copies the image into the <code>images</code> folder next to the guide. BMP files are converted to PNG.</p>';
  }
  if (node.type === 'table') {
    html += '<h3>Rows and columns</h3><div class="btns"><button data-act="row+">+ Row</button><button data-act="row-">&minus; Row</button>' +
      '<button data-act="col+">+ Column</button><button data-act="col-">&minus; Column</button>' +
      `<button data-act="head">${(node.head || []).length ? 'Remove' : 'Add'} header row</button></div>` +
      '<p class="hint">Rows and columns are added after, or removed at, the cell you clicked last.</p>';
  }
  if (node.type === 'facts') html += '<div class="btns"><button data-act="fact+">+ Tile</button><button data-act="fact-">&minus; Last tile</button></div>';
  if (node.type === 'list') html += '<div class="btns"><button data-act="item+">+ Item</button></div><p class="hint">Drop components onto an item to nest them inside it (images, notes, sub-lists).</p>';
  if (node.type === 'code') html += '<p class="hint">Type or paste the code straight into the dark box.</p>';
  p.innerHTML = html;
}

function wireProps() {
  const p = $('#props');
  p.addEventListener('input', e => {
    const inp = e.target.closest('[data-p]');
    if (!inp || inp.type === 'file') return;
    const node = sel ? nodeOf(sel) : doc;
    const path = inp.dataset.p;
    const key = (sel || 'page') + ':prop:' + path;
    beginTextEdit(key);
    if (path === 'quick.on') {
      doc.quick = inp.checked ? { summary: 'Quick values', rows: [['Item', 'Value']] } : null;
      render(); showProps(); return;
    }
    let v = inp.dataset.k === 'check' ? inp.checked : inp.value;
    if (inp.dataset.k === 'id') { v = v.replace(/[^A-Za-z0-9_-]/g, '-'); if (v !== inp.value) inp.value = v; }
    if (inp.dataset.k === 'number') v = v === '' ? null : Math.max(1, parseInt(v, 10) || 1);
    if (path === 'level') v = +v;
    if (!sel && (path === 'brand' || path === 'sideTitle')) v = MC.esc(v);
    setPath(node, path, v);
    render();
  });
  p.addEventListener('change', e => {
    if (e.target.id === 'pf-file' && e.target.files.length) replaceFigureFromFile(nodeOf(sel), e.target.files[0]);
  });
  p.addEventListener('dragover', e => {
    if (!sel || nodeOf(sel)?.type !== 'figure' || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  p.addEventListener('drop', e => {
    if (!sel || nodeOf(sel)?.type !== 'figure' || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    if (e.dataTransfer.files.length === 1) replaceFigureFromFile(nodeOf(sel), e.dataTransfer.files[0]);
    else status('Drop one image file to replace the selected image.', true);
  });
  p.addEventListener('click', e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const a = b.dataset.act;
    if (['drag', 'up', 'down', 'parent', 'dup', 'del'].includes(a)) { blockAction(a); return; }
    const node = sel ? nodeOf(sel) : null;
    pushUndo();
    textKey = null;
    if (a === 'qrow+') {
      const index = doc.quick.rows.push(['', '']) - 1;
      pendingFocus = { u: 'page', f: 'quick.rows.' + index + '.0', caret: 0 };
    }
    else if (a === 'qrow-') doc.quick.rows.pop();
    else if (a === 'fact+') {
      const index = node.items.push({ label: 'Label', html: 'Value' }) - 1;
      pendingFocus = { u: node._u, f: 'items.' + index + '.label', selectText: true };
    }
    else if (a === 'fact-') node.items.pop();
    else if (a === 'item+') {
      const item = { html: '', children: [], _u: uid() };
      node.items.push(item);
      pendingFocus = { u: item._u, f: 'html', caret: 0 };
    }
    else if (node && node.type === 'table') tableAction(node, a);
    render(); showProps();
  });
}

async function replaceFigureFromFile(figure, file) {
  try {
    status('Uploading image…');
    const src = await upload(file);
    if (nodeOf(figure._u) !== figure) { status('The selected image was removed during upload.', true); return; }
    pushUndo();
    setFigureSource(figure, src);
    render(); showProps();
    status(`Added ${src}. Export to copy the image file beside the guide.`);
  } catch (err) { status(err.message, true); }
}

function tableAction(t, a) {
  const cols = Math.max((t.head || []).length, ...t.rows.map(r => r.length), 1);
  const cell = lastCell && lastCell.u === t._u ? lastCell : { r: t.rows.length - 1, c: cols - 1 };
  if (a === 'row+') {
    t.rows.splice(cell.r + 1, 0, Array(cols).fill(''));
    pendingFocus = { u: t._u, f: 'rows.' + (cell.r + 1) + '.' + cell.c, caret: 0 };
  }
  else if (a === 'row-' && t.rows.length > 1) t.rows.splice(Math.max(0, cell.r), 1);
  else if (a === 'col+') {
    if (t.head.length) t.head.splice(cell.c + 1, 0, '');
    t.rows.forEach(r => r.splice(cell.c + 1, 0, ''));
    pendingFocus = { u: t._u, f: (cell.r === -1 ? 'head.' : 'rows.' + cell.r + '.') + (cell.c + 1), caret: 0 };
  }
  else if (a === 'col-' && cols > 1) { if (t.head.length) t.head.splice(cell.c, 1); t.rows.forEach(r => r.splice(cell.c, 1)); }
  else if (a === 'head') t.head = t.head.length ? [] : Array(cols).fill('');
  lastCell = null;
}

/* ---------------------------------------------------------------- dialogs */

function makeBrowser(box, onFile, onDir, readInput = () => '') {
  let cur = '';
  let latest = 0;
  async function go(path, updateInput = true) {
    const originalInput = readInput();
    const request = ++latest;
    const r = await api('/api/ls', { path });
    if (request !== latest) return;
    if (!r.ok) { status(r.j.error || 'Cannot open folder', true); return; }
    cur = r.j.path;
    const drives = cur === template.drives;
    if (updateInput && readInput() === originalInput) onDir(drives ? '' : cur);
    box.innerHTML = `<div class="cur">${drives ? 'This PC' : MC.esc(cur)}</div>` +
      (r.j.parent ? '<button type="button" class="dir" data-up="1">..</button>' : '') +
      r.j.dirs.map(d => `<button type="button" class="dir" data-d="${MC.attr(d)}">${MC.esc(d)}</button>`).join('') +
      r.j.files.map(f => `<button type="button" class="file${/\.md$/i.test(f) ? ' md' : ''}" data-f="${MC.attr(f)}">${MC.esc(f)}</button>`).join('');
    box.onclick = e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.up) go(r.j.parent);
      else if (b.dataset.d != null) go(drives ? b.dataset.d : joinPath(cur, b.dataset.d));
      else if (b.dataset.f != null) onFile(joinPath(cur, b.dataset.f), b.dataset.f, false);
    };
    box.ondblclick = e => {
      const b = e.target.closest('button[data-f]');
      if (b) onFile(joinPath(cur, b.dataset.f), b.dataset.f, true);
    };
  }
  return { go, get cur() { return cur; } };
}

const joinPath = (dir, name) => dir.replace(/[\\/]+$/, '') + (dir.includes('\\') ? '\\' : '/') + name;
const dirOf = p => p.replace(/([^\\/]*)([\\/])[^\\/]*$/, (match, parent, slash) =>
  !parent || /^[A-Za-z]:$/.test(parent) ? parent + slash : parent);

function setupDialogs() {
  const dOpen = $('#dlg-open');
  const openBrowser = makeBrowser($('#open-browser'), (path, _name, dbl) => {
    $('#open-path').value = path;
    if (dbl) loadPage(path);
  }, () => {});
  $('#btn-open').onclick = () => {
    dOpen.querySelector('.dialog-error').hidden = true;
    const srcPath = guideFile.path;
    $('#open-path').value = srcPath;
    openBrowser.go(srcPath ? dirOf(srcPath) : BROWSE_ROOT);
    dOpen.showModal();
  };
  $('#open-go').onclick = () => openBrowser.go($('#open-path').value);
  $('#open-load').onclick = () => loadPage($('#open-path').value);
  $('#open-path').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); loadPage($('#open-path').value); } };

  const dExp = $('#dlg-export');
  const exportPath = $('#exp-path');
  const expBrowser = makeBrowser($('#exp-browser'), (path, name) => {
    if (/\.html?$/i.test(name)) $('#exp-path').value = path;
    else if (/\.md$/i.test(name)) $('#exp-md').value = name;
  }, dir => {
    const filename = exportPath.value.split(/[\\/]/).pop();
    if (dir) exportPath.value = joinPath(dir, /\.html?$/i.test(filename) ? filename : 'index.html');
  }, () => exportPath.value);
  $('#btn-export').onclick = () => {
    dExp.querySelector('.dialog-error').hidden = true;
    const { path: srcPath, mdName } = guideFile;
    const fromMarkdown = /\.md$/i.test(srcPath);
    exportPath.value = fromMarkdown ? joinPath(dirOf(srcPath), 'index.html') : srcPath || joinPath(BROWSE_ROOT, 'index.html');
    $('#exp-md').value = fromMarkdown ? '' : mdName ?? (MC.slug(doc.title) || 'index') + '.md';
    expBrowser.go(srcPath ? dirOf(srcPath) : BROWSE_ROOT, false);
    dExp.showModal();
  };
  $('#exp-go').onclick = () => expBrowser.go($('#exp-path').value || BROWSE_ROOT);
  $('#exp-do').onclick = () => exportPage(false);
}

async function loadPage(path) {
  if (!path) return;
  const r = await api('/api/load', { path });
  if (!r.ok) { status(r.j.error || 'Load failed', true); return; }
  if (doc) pushUndo();
  doc = r.j.model;
  tag(doc.blocks);
  const srcPath = r.j.path;
  const mdName = doc.layout === 'manual' ? srcPath.split(/[\\/]/).pop().replace(/\.html?$/i, '.md')
    : r.j.mdFiles.length === 1 ? r.j.mdFiles[0] : null;
  guideFile = { path: srcPath, mdName };
  sel = null;
  textKey = null;
  $('#dlg-open').close();
  updatePath();
  buildCanvas();
  showProps();
  status(`Loaded ${srcPath}`);
}

async function exportPage(overwrite) {
  const path = $('#exp-path').value.trim();
  const md = $('#exp-md').value.trim();
  if (!path) { status('Enter where to write index.html', true); return; }
  const clean = strip(doc);
  const r = await api('/api/export', { path, mdName: md, overwrite, html: MC.renderPage(clean, pageStyles(), { mapScript: template.mapScript }), md: MC.renderMarkdown(clean) });
  if (r.status === 409) {
    if (window.confirm('These files already exist and will be replaced:\n\n' + r.j.exists.join('\n') + '\n\nOverwrite them?')) return exportPage(true);
    return;
  }
  if (!r.ok) { status(r.j.error || 'Export failed', true); return; }
  guideFile.path = r.j.path;
  guideFile.mdName = md;
  $('#dlg-export').close();
  updatePath();
  saveDraft();
  let msg = `Exported ${r.j.written.length} file(s)`;
  if (r.j.copied.length) msg += `, copied ${r.j.copied.length} image(s)`;
  if (r.j.missing.length) { status(msg + `. Missing images: ${r.j.missing.join(', ')}`, true); return; }
  status(msg + '.');
}

async function preview() {
  const r = await api('/api/preview', { html: MC.renderPage(strip(doc), pageStyles()) });
  if (!r.ok) { status(r.j.error || 'Preview failed', true); return; }
  window.open('/preview/', 'myconverter-preview');
}

function updatePath() {
  const el = $('#doc-path');
  el.textContent = guideFile.path.split(/[\\/]/).pop() || 'Unsaved page';
  el.title = guideFile.path;
}

/* ---------------------------------------------------------------- workspace */

function refreshSectionPicker() {
  const jump = $('#jump-section');
  const current = jump.value;
  const options = [new Option('Jump to section…', '')];
  MC.walk(doc.blocks, block => {
    if (!['hero', 'part', 'sub', 'extra'].includes(block.type)) return;
    const label = MC.plain(block.title) || (block.type === 'hero' ? 'Page header' : NAMES[block.type]);
    const prefix = block.type === 'part' && block.num ? MC.plain(block.num) + ' · ' :
      (block.type === 'sub' || block.type === 'extra' ? '　' : '');
    options.push(new Option(prefix + label, block._u));
  });
  jump.replaceChildren(...options);
  if (options.some(o => o.value === current)) jump.value = current;
}

function setupWorkspace() {
  const compact = matchMedia('(max-width: 900px)');
  const formatToggle = $('#toggle-format');
  formatToggle.addEventListener('mousedown', e => e.preventDefault());
  formatToggle.onclick = () => formatToggle.setAttribute('aria-expanded', String(formatToggle.getAttribute('aria-expanded') !== 'true'));
  const names = ['palette', 'props'];
  function showPanel(name, visible) {
    $('#' + name).hidden = !visible;
    $('#workspace').classList.toggle('no-' + name, !visible);
    $('#toggle-' + name).setAttribute('aria-expanded', String(visible));
  }
  function fit() {
    names.forEach(name => showPanel(name, !compact.matches));
  }
  for (const name of names) {
    $('#toggle-' + name).onclick = () => {
      const open = $('#' + name).hidden;
      if (open && compact.matches) showPanel(name === 'props' ? 'palette' : 'props', false);
      showPanel(name, open);
    };
  }
  // Focus returns to the iframe after adding a block or clicking back into the guide.
  frame.addEventListener('focus', () => { if (compact.matches) fit(); });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !compact.matches || document.querySelector('dialog[open]')) return;
    const name = names.find(n => !$('#' + n).hidden);
    if (name) { showPanel(name, false); $('#toggle-' + name).focus(); }
  });
  compact.addEventListener('change', fit);
  fit();
  $('#jump-section').onchange = e => {
    const target = cdoc?.querySelector(`[data-u="${e.target.value}"]`);
    if (!target) return;
    for (let p = target; p; p = p.parentElement) {
      if (p.tagName === 'DETAILS') p.open = true;
    }
    const details = target.querySelector(':scope > details');
    if (details) details.open = true;
    select(target.dataset.u);
    target.scrollIntoView({ block: 'start' });
    if (compact.matches) fit();
    e.target.value = '';
  };
}

/* ---------------------------------------------------------------- start */

async function start() {
  const r = await fetch('/api/template');
  if (!r.ok) {
    const message = r.headers.get('Content-Type')?.includes('application/json') ? (await r.json()).error : await r.text();
    status(message || 'Cannot load the page template. Restart server.py and open its URL.', true); return;
  }
  const t = await r.json();
  template = t;
  BROWSE_ROOT = t.browseRoot;
  buildPalette();
  wireProps();
  setupDialogs();
  setupEmoji();
  setupFontPick();
  $('#btn-new').onclick = () => {
    if (!window.confirm('Start a new page? The current page stays available with Undo.')) return;
    pushUndo();
    doc = freshManual();
    tag(doc.blocks);
    guideFile = { path: '', mdName: null }; sel = null;
    updatePath(); render(); showProps();
  };
  $('#btn-preview').onclick = preview;
  setupWorkspace();
  $('#btn-undo').onclick = doUndo;
  $('#btn-redo').onclick = doRedo;
  document.querySelectorAll('.fmt button').forEach(b => {
    b.addEventListener('mousedown', e => e.preventDefault());   // keep the caret in the canvas
    b.addEventListener('click', () => format(b.dataset.cmd));
  });
  document.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.target.closest('input,textarea,select')) return;
    if (e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); }
    if (e.key.toLowerCase() === 'y') { e.preventDefault(); doRedo(); }
  });
  // A file dropped outside the canvas must not replace the editor.
  ['dragover', 'drop'].forEach(ev => document.addEventListener(ev, e => { if (!e.target.closest('#canvas')) e.preventDefault(); }));

  const draft = loadDraft();
  if (draft) {
    doc = draft.doc; guideFile = { path: draft.srcPath || '', mdName: draft.mdName ?? null };
    status('Restored your last draft.');
  } else {
    doc = freshManual();
  }
  tag(doc.blocks);
  updatePath();
  updateUndoButtons();
  buildCanvas();
  showProps();
  window.addEventListener('pagehide', () => { if (draftTimer) writeDraft(); });
  if (!draft) $('#btn-open').click();
}

start().catch(error => status(error.message || 'The editor could not start.', true));
})();
