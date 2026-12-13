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
let srcPath = '';        // last opened guide or exported HTML path
let mdName = '';
let dragInfo = null;     // {add: paletteKey} | {move: uid}
let pendingFocus = null; // {u, f}
let lastCell = null;     // last focused table cell {u, r, c}
let textKey = null;      // field currently being typed into (one undo step per field visit)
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

function canDrop(kind, type) {
  if (type === 'topology') return doc.layout === 'manual' && kind === 'part';
  if (kind === 'root') return type === 'part' || type === 'html' || (type === 'hero' && !doc.blocks.some(b => b.type === 'hero'));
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

function snapshot() { return JSON.stringify(strip(doc)); }

function pushUndo() {
  undoStack.push(snapshot());
  if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
  updateUndoButtons();
}

function restore(json) {
  doc = JSON.parse(json);
  tag(doc.blocks);
  sel = null;
  textKey = null;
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
  draftTimer = setTimeout(() => {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ doc: strip(doc), srcPath, mdName })); } catch (_) { /* storage unavailable */ }
  }, 600);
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
  clearTimeout(statusTimer);
  if (!isErr) statusTimer = setTimeout(() => { s.textContent = ''; }, 6000);
}

async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MC-Token': TOKEN }, body: JSON.stringify(body || {}) });
  let j = {};
  try { j = await r.json(); } catch (_) { /* empty body */ }
  return { ok: r.ok, status: r.status, j };
}

async function upload(file) {
  let name = file.name || '';
  if (!name || /^image\.(png|jpe?g|gif|webp)$/i.test(name)) {
    const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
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
.mc-drop-c{outline:2px dashed #E8590C !important;outline-offset:2px}
.mc-tools{position:absolute;z-index:60;display:none;gap:2px;background:#16263A;border-radius:6px;padding:2px;
  box-shadow:0 2px 8px rgba(0,0,0,.3);font:12px/1 "Segoe UI",system-ui,sans-serif}
.mc-tools span{color:#93A3B3;padding:6px 8px}
.mc-tools button{all:unset;cursor:pointer;color:#fff;padding:6px 8px;border-radius:4px}
.mc-tools button:hover{background:#2D3B4A}
.mc-tools [data-a="drag"]{cursor:grab}
`;

function buildCanvas() {
  cdoc = null;
  // The canvas never runs scripts itself; the editor drives it from outside.
  const csp = '<meta http-equiv="Content-Security-Policy" content="script-src \'none\'; object-src \'none\'">\n';
  const html = MC.renderPage(doc, pageStyles(), { edit: true, head: `${csp}<base href="/work/">\n<style>${OVERLAY}</style>\n` });
  frame.onload = () => {
    cdoc = frame.contentDocument;
    const tools = cdoc.createElement('div');
    tools.className = 'mc-tools';
    tools.innerHTML = '<span></span><button data-a="drag" draggable="true" title="Drag to move">&#10303; Move</button>' +
      '<button data-a="up" title="Move up">&#8593;</button><button data-a="down" title="Move down">&#8595;</button>' +
      '<button data-a="parent" title="Select the surrounding block">&#8613;</button>' +
      '<button data-a="dup" title="Duplicate">&#10697;</button><button data-a="del" title="Delete (Del)">&#10005;</button>';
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
  const manual = doc.layout === 'manual';
  $('#palette [data-add="topology"]').hidden = !manual;
  $('#palette [data-add="part"]').lastChild.textContent = manual ? 'Chapter' : 'Part';
  markSelection();
  if (pendingFocus) {
    const { u, f } = pendingFocus;
    pendingFocus = null;
    // f === '' means "the main text of this block": a body paragraph beats a label or title.
    const el = (f && cdoc.querySelector(`[data-fu="${u}"][data-f="${f}"]`)) ||
      cdoc.querySelector(`[data-u="${u}"][data-f="html"]`) ||
      cdoc.querySelector(`[data-u="${u}"] [data-u][data-f="html"]`) ||
      cdoc.querySelector(`[data-fu="${u}"]`) || cdoc.querySelector(`[data-u="${u}"] [data-fu]`);
    if (el) focusEnd(el);
  }
  saveDraft();
}

function focusEnd(el) {
  el.focus();
  const r = cdoc.createRange();
  r.selectNodeContents(el);
  r.collapse(false);
  const s = cdoc.getSelection();
  s.removeAllRanges();
  s.addRange(r);
  el.scrollIntoView({ block: 'nearest' });
}

let tocTimer = 0;
function refreshTocSoon() {
  clearTimeout(tocTimer);
  tocTimer = setTimeout(() => {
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
  positionTools();
}

function positionTools() {
  if (!cdoc) return;
  const tools = cdoc.querySelector('.mc-tools');
  const el = sel && cdoc.querySelector(`[data-u="${sel}"]`);
  if (!el) { tools.style.display = 'none'; return; }
  const node = nodeOf(sel);
  tools.firstChild.textContent = NAMES[node.type] || node.type;
  tools.style.display = 'flex';
  const r = el.getBoundingClientRect();
  const w = tools.offsetWidth;
  const sx = cdoc.defaultView.scrollX, sy = cdoc.defaultView.scrollY;
  tools.style.left = Math.max(4, r.right + sx - w) + 'px';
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
  if (textKey !== key) { pushUndo(); textKey = key; }
  let val;
  if (path === 'code') {
    val = el.innerText.replace(/\n$/, '');
  } else {
    val = el.textContent.trim() === '' && !el.querySelector('br,img') ? '' : el.innerHTML;
    if (val === '<br>') val = '';
  }
  setPath(node, path, val);
  refreshTocSoon();
  saveDraft();
}

function enterAction(el) {
  const f = find(el.dataset.fu);
  if (!f) return;
  const n = f.node;
  if (!n.type && el.dataset.f === 'html') {            // list item: new item below
    const it = { html: '', children: [], _u: uid() };
    pushUndo();
    f.arr.splice(f.i + 1, 0, it);
    pendingFocus = { u: it._u, f: 'html' };
    render();
  } else if ((n.type === 'p' || n.type === 'heading') && el.dataset.f === 'html') {
    const p = { type: 'p', html: '', _u: uid() };
    pushUndo();
    f.arr.splice(f.i + 1, 0, p);
    sel = p._u;
    pendingFocus = { u: p._u, f: 'html' };
    render();
    showProps();
  }
}

function backspaceAction(el, e) {
  const f = find(el.dataset.fu);
  if (!f || el.dataset.f !== 'html' || f.arr.length < 2) return;
  if (f.node.type && f.node.type !== 'p') return;
  e.preventDefault();
  pushUndo();
  f.arr.splice(f.i, 1);
  const prev = f.arr[Math.max(0, f.i - 1)];
  if (prev && (!prev.type || prev.type === 'p' || prev.type === 'heading')) pendingFocus = { u: prev._u, f: 'html' };
  if (f.node.type) sel = prev && prev.type ? prev._u : null;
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
  const t = e.target.nodeType === 1 ? e.target : e.target.parentElement;
  const moving = dragInfo && dragInfo.move ? cdoc.querySelector(`[data-u="${dragInfo.move}"]`) : null;
  let c = t && t.closest('[data-c]');
  while (c) {
    const info = containerInfo(c);
    if (info && canDrop(info.kind, type) && !(moving && moving.contains(c))) return { c, info, index: indexAt(c, e.clientY) };
    c = c.parentElement && c.parentElement.closest('[data-c]');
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
  const cr = t.c.getBoundingClientRect();
  const sx = cdoc.defaultView.scrollX, sy = cdoc.defaultView.scrollY;
  let y;
  if (!k.length) y = cr.top + 8;
  else if (t.index < k.length) y = k[t.index].getBoundingClientRect().top - 5;
  else y = k[k.length - 1].getBoundingClientRect().bottom + 5;
  line.style.display = 'block';
  line.style.left = (cr.left + sx + 4) + 'px';
  line.style.width = Math.max(40, cr.width - 8) + 'px';
  line.style.top = (y + sy) + 'px';
  if (lastDropC !== t.c) { if (lastDropC) lastDropC.classList.remove('mc-drop-c'); t.c.classList.add('mc-drop-c'); lastDropC = t.c; }
}

function hideDrop() {
  if (!cdoc) return;
  cdoc.querySelector('.mc-drop').style.display = 'none';
  if (lastDropC) lastDropC.classList.remove('mc-drop-c');
  lastDropC = null;
}

async function doDrop(t, e) {
  const files = e.dataTransfer ? [...e.dataTransfer.files].filter(f => /^image\//.test(f.type)) : [];
  if (dragInfo && dragInfo.move) {
    const f = find(dragInfo.move);
    if (!f) return;
    pushUndo();
    let idx = t.index;
    f.arr.splice(f.i, 1);
    if (f.arr === t.info.arr && f.i < idx) idx--;
    t.info.arr.splice(idx, 0, f.node);
    sel = f.node._u;
  } else if (dragInfo && dragInfo.add) {
    const b = createBlock(dragInfo.add);
    pushUndo();
    t.info.arr.splice(t.index, 0, b);
    sel = b._u;
    pendingFocus = { u: b._u, f: '' };
  } else if (files.length) {
    const fig = e.target.closest && e.target.closest('figure[data-u]');
    try {
      status(`Uploading ${files.length} image(s)...`);
      const srcs = [];
      for (const file of files) srcs.push(await upload(file));
      pushUndo();
      if (fig && files.length === 1) {
        const n = nodeOf(fig.dataset.u);
        n.src = srcs[0];
        if (!n.alt) n.alt = altFrom(srcs[0]);
        sel = n._u;
      } else {
        srcs.forEach((src, i) => {
          const b = createBlock('figure');
          b.src = src;
          b.alt = altFrom(src);
          t.info.arr.splice(t.index + i, 0, b);
          sel = b._u;
        });
      }
      status(`Added ${srcs.join(', ')}`);
    } catch (err) { status(err.message, true); return; }
  } else return;
  textKey = null;
  render();
  showProps();
}

async function insertImagesAfterSelection(files) {
  try {
    status('Uploading image...');
    const srcs = [];
    for (const f of files) srcs.push(await upload(f));
    pushUndo();
    srcs.forEach(src => {
      const b = createBlock('figure');
      b.src = src;
      b.alt = altFrom(src);
      insertNear(b);
    });
    status(`Added ${srcs.join(', ')}`);
    render();
    showProps();
  } catch (err) { status(err.message, true); }
}

// Insert a block after the selection, or into the selected container, or at the end of the last part.
function insertNear(b) {
  let f = sel ? find(sel) : null;
  while (f) {
    const n = f.node;
    const kind = n.type || 'li';
    if (['part', 'sub', 'extra', 'callout', 'questions', 'hero'].includes(kind) && canDrop(kind, b.type) && f.node._u === sel) {
      n.children.push(b); sel = b._u; return true;
    }
    const parent = f.owner;
    const pkind = !parent ? 'root' : parent.type || 'li';
    if (canDrop(pkind, b.type)) { f.arr.splice(f.i + 1, 0, b); sel = b._u; return true; }
    f = parent ? find(parent._u) : null;
  }
  if (canDrop('root', b.type)) { doc.blocks.push(b); sel = b._u; return true; }
  const last = [...doc.blocks].reverse().find(x => x.type === 'part');
  if (last && canDrop('part', b.type)) { last.children.push(b); sel = b._u; return true; }
  return false;
}

/* ---- block actions ---- */

function blockAction(a) {
  const f = sel && find(sel);
  if (!f) return;
  if (a === 'parent') { const p = blockParent(sel); select(p ? p._u : null); return; }
  pushUndo();
  textKey = null;
  if (a === 'up' && f.i > 0) { f.arr.splice(f.i - 1, 0, f.arr.splice(f.i, 1)[0]); }
  else if (a === 'down' && f.i < f.arr.length - 1) { f.arr.splice(f.i + 1, 0, f.arr.splice(f.i, 1)[0]); }
  else if (a === 'dup') { const c = cloneBlock(f.node); f.arr.splice(f.i + 1, 0, c); sel = c._u; }
  else if (a === 'del') {
    f.arr.splice(f.i, 1);
    sel = null;
    status(`Deleted ${NAMES[f.node.type] || 'block'}. Ctrl+Z restores it.`);
  } else { undoStack.pop(); updateUndoButtons(); return; }
  render();
  showProps();
}

/* ---- canvas events ---- */

function wireCanvas() {
  const win = cdoc.defaultView;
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
        if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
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
    if (e.key === 'Enter') {
      if (el.dataset.f === 'code') return;
      e.preventDefault();
      if (e.shiftKey && !el.closest('summary')) cdoc.execCommand('insertLineBreak');
      else enterAction(el);
      return;
    }
    if (e.key === ' ' && el.closest('summary')) { e.preventDefault(); cdoc.execCommand('insertText', false, ' '); return; }
    if (e.key === 'Backspace' && el.textContent === '') backspaceAction(el, e);
  });

  cdoc.addEventListener('paste', e => {
    const files = [...((e.clipboardData && e.clipboardData.files) || [])].filter(f => /^image\//.test(f.type));
    if (files.length) { e.preventDefault(); insertImagesAfterSelection(files); return; }
    const el = e.target.closest && e.target.closest('[data-f]');
    if (!el) return;
    e.preventDefault();
    cdoc.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  });

  cdoc.addEventListener('dragstart', e => {
    const h = e.target.closest && e.target.closest('[data-a="drag"]');
    if (!h || !sel) return;
    dragInfo = { move: sel };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'myconverter-block');
    const el = cdoc.querySelector(`[data-u="${sel}"]`);
    if (el) e.dataTransfer.setDragImage(el, 16, 16);
  });
  cdoc.addEventListener('dragend', () => { dragInfo = null; hideDrop(); });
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
    dragInfo = null;
  });
}

/* ---------------------------------------------------------------- formatting toolbar */

function fieldAtSelection() {
  if (!cdoc) return null;
  const s = cdoc.getSelection();
  if (!s || !s.rangeCount) return null;
  const n = s.anchorNode;
  const el = n && (n.nodeType === 1 ? n : n.parentElement);
  const f = el && el.closest('[data-f]');
  return f && f.dataset.f !== 'code' ? f : null;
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
    const linkOf = n => {
      const e = n && (n.nodeType === 1 ? n : n.parentElement);
      const a = e && e.closest('a[href]');
      return a && el.contains(a) ? a : null;
    };
    let link = linkOf(s.anchorNode) || linkOf(s.focusNode);
    if (!link && !s.isCollapsed) {
      const r = s.getRangeAt(0);
      link = [...el.querySelectorAll('a[href]')].find(a => r.intersectsNode(a)) || null;
    }
    if (s.isCollapsed && !link) { status('Select the text that should become a link, or click into an existing link.'); return; }
    const url = window.prompt(link ? 'Link address (clear it to remove the link)' : 'Link address (https://... or #anchor-id)',
      link ? link.getAttribute('href') : 'https://');
    if (url === null || /^\s*(javascript|vbscript|data):/i.test(url)) return;
    if (!url.trim()) {
      if (link) unwrap(link);
    } else if (link && (s.isCollapsed || (link.contains(s.anchorNode) && link.contains(s.focusNode)))) {
      link.setAttribute('href', url.trim());
    } else {
      cdoc.execCommand('createLink', false, url.trim());
    }
    el.querySelectorAll('a[href]').forEach(a => {
      const external = /^https?:/i.test(a.getAttribute('href'));
      if (external && !a.target) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      if (!external && a.target === '_blank') { a.removeAttribute('target'); a.removeAttribute('rel'); }
    });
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

function buildPalette() {
  const pal = $('#palette');
  pal.innerHTML = PALETTE.map(([g, items]) => `<h3>${g}</h3>` + items.map(([k, ic, label]) =>
    `<div class="item" draggable="true" data-add="${k}" tabindex="0" role="button" title="Drag into the page, or click to insert after the selection"><span class="ic">${ic}</span>${label}</div>`).join('')).join('') +
    '<p class="hint">Drag a component into the page. Click one to insert it after the selected block. Drop or paste screenshots straight into the page.</p>';
  pal.addEventListener('dragstart', e => {
    const it = e.target.closest('[data-add]');
    if (!it) return;
    dragInfo = { add: it.dataset.add };
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('text/plain', 'myconverter-' + it.dataset.add);
  });
  pal.addEventListener('dragend', () => { dragInfo = null; hideDrop(); });
  const add = it => {
    const b = createBlock(it.dataset.add);
    pushUndo();
    if (!insertNear(b)) { undoStack.pop(); updateUndoButtons(); status(`A ${NAMES[b.type]} cannot go there. Select a part first.`, true); return; }
    pendingFocus = { u: b._u, f: '' };
    textKey = null;
    render();
    showProps();
  };
  pal.addEventListener('click', e => { const it = e.target.closest('[data-add]'); if (it) add(it); });
  pal.addEventListener('keydown', e => { const it = e.target.closest('[data-add]'); if (it && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); add(it); } });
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
  let html = `<p class="type">${NAMES[node.type] || node.type}</p>` +
    '<div class="btns"><button data-act="up">&#8593; Up</button><button data-act="down">&#8595; Down</button>' +
    '<button data-act="parent">&#8613; Parent</button><button data-act="dup">Duplicate</button><button data-act="del" class="danger">Delete</button></div>';
  html += defs.map(([path, label, kind, opts]) => fieldHtml(path, label, kind, opts, getPath(node, path))).join('');
  if (node.type === 'figure') {
    html += '<div class="field"><label for="pf-file">Pick an image file</label><input type="file" id="pf-file" accept="image/png,image/jpeg,image/gif,image/webp"></div>' +
      '<p class="hint">Images are stored in the <code>images</code> folder next to the exported page.</p>';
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
    if (textKey !== key) { pushUndo(); textKey = key; }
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
  p.addEventListener('change', async e => {
    if (e.target.id !== 'pf-file' || !e.target.files.length) return;
    try {
      const src = await upload(e.target.files[0]);
      const n = nodeOf(sel);
      pushUndo();
      n.src = src;
      if (!n.alt) n.alt = altFrom(src);
      render(); showProps();
      status(`Added ${src}`);
    } catch (err) { status(err.message, true); }
  });
  p.addEventListener('click', e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const a = b.dataset.act;
    if (['up', 'down', 'parent', 'dup', 'del'].includes(a)) { blockAction(a); return; }
    const node = sel ? nodeOf(sel) : null;
    pushUndo();
    textKey = null;
    if (a === 'qrow+') doc.quick.rows.push(['', '']);
    else if (a === 'qrow-') doc.quick.rows.pop();
    else if (a === 'fact+') node.items.push({ label: 'Label', html: 'Value' });
    else if (a === 'fact-') node.items.pop();
    else if (a === 'item+') node.items.push({ html: '', children: [], _u: uid() });
    else if (node && node.type === 'table') tableAction(node, a);
    render(); showProps();
  });
}

function tableAction(t, a) {
  const cols = Math.max((t.head || []).length, ...t.rows.map(r => r.length), 1);
  const cell = lastCell && lastCell.u === t._u ? lastCell : { r: t.rows.length - 1, c: cols - 1 };
  if (a === 'row+') t.rows.splice(cell.r + 1, 0, Array(cols).fill(''));
  else if (a === 'row-' && t.rows.length > 1) t.rows.splice(Math.max(0, cell.r), 1);
  else if (a === 'col+') { if (t.head.length) t.head.splice(cell.c + 1, 0, ''); t.rows.forEach(r => r.splice(cell.c + 1, 0, '')); }
  else if (a === 'col-' && cols > 1) { if (t.head.length) t.head.splice(cell.c, 1); t.rows.forEach(r => r.splice(cell.c, 1)); }
  else if (a === 'head') t.head = t.head.length ? [] : Array(cols).fill('');
  lastCell = null;
}

/* ---------------------------------------------------------------- dialogs */

function makeBrowser(box, onFile, onDir) {
  let cur = '';
  async function go(path) {
    const r = await api('/api/ls', { path });
    if (!r.ok) { status(r.j.error || 'Cannot open folder', true); return; }
    cur = r.j.path;
    const drives = cur === template.drives;
    onDir(drives ? '' : cur);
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
    $('#open-path').value = srcPath;
    openBrowser.go(srcPath ? dirOf(srcPath) : BROWSE_ROOT);
    dOpen.showModal();
  };
  $('#open-go').onclick = () => openBrowser.go($('#open-path').value);
  $('#open-load').onclick = () => loadPage($('#open-path').value);
  $('#open-path').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); loadPage($('#open-path').value); } };

  const dExp = $('#dlg-export');
  const expBrowser = makeBrowser($('#exp-browser'), (path, name) => {
    if (/\.html?$/i.test(name)) $('#exp-path').value = path;
    else if (/\.md$/i.test(name)) $('#exp-md').value = name;
  }, dir => {
    const cur = $('#exp-path').value;
    if (!cur || dirOf(cur) !== dir) $('#exp-path').value = joinPath(dir, 'index.html');
  });
  $('#btn-export').onclick = () => {
    const fromMarkdown = /\.md$/i.test(srcPath);
    $('#exp-path').value = fromMarkdown ? joinPath(dirOf(srcPath), 'index.html') : srcPath;
    $('#exp-md').value = fromMarkdown ? '' : mdName || (MC.slug(doc.title) || 'index') + '.md';
    expBrowser.go(srcPath ? dirOf(srcPath) : BROWSE_ROOT);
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
  srcPath = r.j.path;
  mdName = doc.layout === 'manual' ? srcPath.split(/[\\/]/).pop().replace(/\.html?$/i, '.md')
    : r.j.mdFiles.length === 1 ? r.j.mdFiles[0] : '';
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
  srcPath = r.j.path;
  mdName = md;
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
  el.textContent = srcPath || 'Unsaved page';
  el.title = srcPath;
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
    srcPath = ''; mdName = ''; sel = null;
    updatePath(); render(); showProps();
  };
  $('#btn-preview').onclick = preview;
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
    doc = draft.doc; srcPath = draft.srcPath || ''; mdName = draft.mdName || '';
    status('Restored your last draft.');
  } else {
    doc = freshManual();
  }
  tag(doc.blocks);
  updatePath();
  updateUndoButtons();
  buildCanvas();
  showProps();
  $('#btn-open').click();
}

start();
})();
