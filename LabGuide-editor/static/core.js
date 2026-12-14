/* myConverter core: document model -> page HTML and Markdown.
   Shared by the editor (browser, window.MC) and the tests (node, require).
   Legacy pages are script-free; manual exports can include the trusted map updater. */
(function (root) {
'use strict';

/* ---------- escaping and inline HTML ---------- */

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attr = s => esc(s).replace(/"/g, '&quot;');

// A human-entered or pasted link may point to a web address, email, phone or relative guide.
function linkHref(value) {
  const url = String(value || '').trim();
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(url);
  if (/[\x00-\x1f\x7f]/.test(url) || (scheme && !/^(?:https?|mailto|tel|ftp):$/i.test(scheme[0]))) return '';
  return url;
}

function markdownDestination(url) {
  return /[\s()<>]/.test(url) ? '<' + url.replace(/</g, '%3C').replace(/>/g, '%3E') + '>' : url;
}
const INLINE_TAGS = new Set(['strong', 'b', 'em', 'i', 'u', 's', 'code', 'a', 'br', 'sub', 'sup', 'kbd', 'span']);
const TAG_ALIAS = { strike: 's', del: 's', ins: 'u' };          // browsers write <strike> for strike-through
// Font switch: a span may carry exactly one of these classes (defined in templates/base.html); other spans are unwrapped.
const FONT_CLASSES = ['f-body', 'f-cond', 'f-mono'];
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

// Keep only a small allowlist of inline tags; everything else is unwrapped.
function cleanInline(html) {
  let s = String(html == null ? '' : html);
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '');
  const spans = [];   // for each open <span>: was it kept?
  s = s.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (m, tag, rest) => {
    tag = tag.toLowerCase();
    tag = TAG_ALIAS[tag] || tag;
    if (!INLINE_TAGS.has(tag)) return '';
    if (tag === 'br') return '<br>';
    if (tag === 'span') {
      if (m[1] === '/') return spans.pop() ? '</span>' : '';
      const c = /\bclass\s*=\s*["']?\s*([\w-]+)\s*["']?/i.exec(rest);
      const cls = c && FONT_CLASSES.includes(c[1]) ? c[1] : '';
      spans.push(!!cls);
      return cls ? `<span class="${cls}">` : '';
    }
    if (m[1] === '/') return `</${tag}>`;
    if (tag !== 'a') return `<${tag}>`;
    const keep = {};
    let a;
    ATTR_RE.lastIndex = 0;
    while ((a = ATTR_RE.exec(rest))) {
      const name = a[1].toLowerCase();
      const val = a[3] != null ? a[3] : a[4] != null ? a[4] : a[5];
      if (name === 'href' || name === 'target' || name === 'rel') keep[name] = val;
    }
    if (keep.href && /^\s*(javascript|vbscript|data):/i.test(decode(keep.href))) delete keep.href;
    return '<a' + ['href', 'target', 'rel'].filter(k => keep[k] != null)
      .map(k => ` ${k}="${String(keep[k]).replace(/"/g, '&quot;')}"`).join('') + '>';
  });
  s = s.replace(/&nbsp;| /g, ' ').replace(/[​﻿]/g, '');
  return s.replace(/\s+/g, ' ').trim();
}
const inl = cleanInline;

// Raw HTML blocks keep their markup, but never scripts: exported pages must stay JavaScript-free,
// and the editor canvas must not run code from an imported page.
function cleanRaw(html) {
  let s = String(html == null ? '' : html);
  s = s.replace(/<(script|iframe|object|embed|frame|frameset|applet|base|meta|link)\b[\s\S]*?(<\/\1\s*>|$)/gi, '');
  s = s.replace(/<\/?(script|iframe|object|embed|frame|frameset|applet|base|meta|link)\b[^>]*>/gi, '');
  s = s.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/\s(href|src|action|formaction|xlink:href)\s*=\s*("\s*(javascript|vbscript|data):[^"]*"|'\s*(javascript|vbscript|data):[^']*'|(javascript|vbscript|data):[^\s>]*)/gi, '');
  return s;
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–',
  rarr: '→', larr: '←', middot: '·', hellip: '…', copy: '©', reg: '®', times: '×' };
function decode(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch (_) { return m; }
    }
    return NAMED[e.toLowerCase()] != null ? NAMED[e.toLowerCase()] : m;
  });
}
const plain = html => decode(cleanInline(html).replace(/<br>/g, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

function slug(text) {
  return plain(text).toLowerCase().replace(/[^\w\- ]+/g, '').trim().replace(/\s/g, '-');
}

/* ---------- walking the model ---------- */

// Child arrays that hold blocks (lists hold items, and each item holds blocks).
function kids(b) {
  if (!b) return [];
  if (b.type === 'list') return b.items || [];
  return b.children || [];
}

function walk(list, fn, parent) {
  (list || []).forEach(b => {
    fn(b, parent);
    walk(kids(b), fn, b);
  });
}

function tocChildren(b) {
  const out = [];
  walk(kids(b), x => {
    if ((x.type === 'sub' || x.type === 'extra') && x.id && x.toc && x.toc.show)
      out.push({ id: x.id, label: x.toc.label || plain(x.title) });
  });
  return out;
}

function tocEntries(doc) {
  return (doc.blocks || []).filter(b => (b.type === 'part' || b.type === 'hero') && b.id && b.toc && b.toc.show)
    .map(b => ({
      id: b.id, group: b.toc.group || '', num: b.toc.num || '',
      label: b.toc.label || plain(b.title) || b.id, children: tocChildren(b)
    }));
}

/* ---------- CSS generated from the model ---------- */

function pageCss(doc, css) {
  const marks = [];
  (doc.blocks || []).forEach(p => {
    if (p.type !== 'part' || !p.id) return;
    walk(kids(p), x => { if (x.type === 'done' && x.id) marks.push(`body:has(#${x.id}:checked) .toc a[href="#${p.id}"]::after`); });
  });
  const starts = new Set();
  walk(doc.blocks, x => {
    const n = parseInt(x.start, 10);
    if (x.type === 'list' && x.style === 'steps' && n > 1) starts.add(n);
  });
  const doneCss = marks.length ? marks.join(',\n') + '{content:"\\2713";color:var(--done);font-weight:700}' : '';
  const startCss = [...starts].sort((a, b) => a - b).map(n => `ol.steps[start="${n}"]{counter-reset:step ${n - 1}}`).join('\n');
  return String(css || '')
    .replace(/\/\*@DONE_MARKS@\*\/\n?/, doneCss ? doneCss + '\n' : '')
    .replace(/\/\*@STEP_STARTS@\*\/\n?/, startCss ? startCss + '\n' : '');
}

/* ---------- HTML rendering ---------- */
// ctx.edit adds data-* hooks and contenteditable for the editor canvas; the export has none of them.

function U(ctx, b) { return ctx.edit ? ` data-u="${b._u}" data-t="${b.type}"` : ''; }
function C(ctx, b, key) { return ctx.edit ? ` data-c="${b._u}:${key}"` : ''; }
function F(ctx, b, path, ph, plainText) {
  if (!ctx.edit) return '';
  return ` data-fu="${b._u}" data-f="${path}" contenteditable="${plainText ? 'plaintext-only' : 'true'}"` +
    (ph ? ` data-ph="${attr(ph)}"` : '');
}
const idA = id => id ? ` id="${attr(id)}"` : '';
const MAP_URL = 'https://checkpointsw-devsec.github.io/DemoLab-Guides/PlayBooks/Shared-Books/index.html';

function renderBlocks(list, ctx, ind) {
  return (list || []).map(b => renderBlock(b, ctx, ind)).filter(Boolean).join('\n');
}

function body(list, ctx, ind) {
  const s = renderBlocks(list, ctx, ind);
  return s ? s + '\n' : '';
}

function renderList(b, ctx, ind) {
  const tag = b.style === 'ul' ? 'ul' : 'ol';
  const cls = b.style === 'steps' ? ' class="steps"' : '';
  const n = parseInt(b.start, 10);
  const start = tag === 'ol' && n > 1 ? ` start="${n}"` : '';
  const items = (b.items || []).map((it, i) => {
    const text = ctx.edit ? `<span${F(ctx, it, 'html', 'List item')}>${inl(it.html)}</span>` : inl(it.html);
    const ch = (it.children || []).length ? '\n' + renderBlocks(it.children, ctx, ind + '    ') + '\n' + ind + '  ' : '';
    return `${ind}  <li${ctx.edit ? ` data-li="${it._u}"` : ''}${C(ctx, it, 'children')}>${text}${ch}</li>`;
  }).join('\n');
  return `${ind}<${tag}${cls}${start}${U(ctx, b)}>\n${items}\n${ind}</${tag}>`;
}

function renderTable(b, ctx, ind) {
  const head = (b.head || []).length
    ? `${ind}  <thead><tr>${b.head.map((h, c) => `<th${F(ctx, b, `head.${c}`)}>${inl(h)}</th>`).join('')}</tr></thead>\n` : '';
  const rows = (b.rows || []).map((r, ri) =>
    `${ind}    <tr>${r.map((cell, c) => `<td${F(ctx, b, `rows.${ri}.${c}`)}>${inl(cell)}</td>`).join('')}</tr>`).join('\n');
  return `${ind}<div class="table-wrap"${U(ctx, b)}><table>\n${head}${ind}  <tbody>\n${rows}\n${ind}  </tbody>\n${ind}</table></div>`;
}

function figureHref(b) {
  if (b.link === false) return '';
  for (const candidate of [b.link, b.src]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const url = candidate.trim();
    const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(url);
    if (!/[\x00-\x1f\x7f]/.test(url) && (!scheme || /^(https?|mailto|ftp):$/i.test(scheme[0]))) return url;
  }
  return '';
}

function renderFigure(b, ctx, ind) {
  const cap = b.caption || ctx.edit ? `<figcaption${F(ctx, b, 'caption', 'Caption (optional)')}>${inl(b.caption)}</figcaption>` : '';
  if (ctx.edit) {
    const img = b.src ? `<img src="${attr(b.src)}" alt="${attr(b.alt)}">` : '<span class="mc-ph">Drop an image here, paste one, or pick a file in the properties panel</span>';
    return `${ind}<figure${U(ctx, b)}><a>${img}</a>${cap}</figure>`;
  }
  if (!b.src) return '';
  const img = `<img src="${attr(b.src)}" alt="${attr(b.alt)}" loading="lazy">`;
  const href = figureHref(b);
  return `${ind}<figure>${href ? `<a href="${attr(href)}" target="_blank">${img}</a>` : img}${cap}</figure>`;
}

function renderBlock(b, ctx, ind) {
  ind = ind || '';
  const i2 = ind + '  ';
  switch (b.type) {
    case 'hero': {
      const lead = b.lead || ctx.edit ? `${i2}<p class="lead"${F(ctx, b, 'lead', 'Lead text')}>${inl(b.lead)}</p>\n` : '';
      const eyebrow = ctx.manual ? `${i2}<p class="label"${F(ctx, b, 'eyebrow', 'Manual label')}>${inl(b.eyebrow)}</p>\n` : '';
      return `${ind}<header class="hero"${idA(b.id)}${U(ctx, b)}${C(ctx, b, 'children')}>\n` +
        `${eyebrow}${i2}<h1${F(ctx, b, 'title', 'Page title')}>${inl(b.title)}</h1>\n${lead}${body(b.children, ctx, i2)}${ind}</header>`;
    }
    case 'part': {
      if (ctx.manual) {
        return `${ind}<section class="chapter"${idA(b.id)}${U(ctx, b)}${C(ctx, b, 'children')}>\n` +
          `${i2}<p class="tag"${F(ctx, b, 'num', 'Chapter label')}>${inl(b.num)}</p>\n` +
          `${i2}<h2${F(ctx, b, 'title', 'Chapter title')}>${inl(b.title)}</h2>\n${body(b.children, ctx, i2)}${ind}</section>`;
      }
      const num = b.num ? `<span class="num">${inl(b.num)}</span>` : '';
      const time = b.time ? `<span class="time">${inl(b.time)}</span>` : '';
      const open = ctx.edit || b.open !== false ? ' open' : '';
      const title = ctx.edit ? `<span${F(ctx, b, 'title', 'Part title')}>${inl(b.title)}</span>` : inl(b.title);
      return `${ind}<section class="part"${idA(b.id)}${U(ctx, b)}>\n` +
        `${i2}<details${open}>\n` +
        `${i2}  <summary><span class="chev"></span><h2>${num}${title}</h2>${time}</summary>\n` +
        `${i2}  <div class="body"${C(ctx, b, 'children')}>\n${body(b.children, ctx, i2 + '    ')}${i2}  </div>\n` +
        `${i2}</details>\n${ind}</section>`;
    }
    case 'sub': {
      const open = ctx.edit || b.open !== false ? ' open' : '';
      return `${ind}<details class="sub"${idA(b.id)}${open}${U(ctx, b)}>\n` +
        `${i2}<summary><span class="chev"></span><h3${F(ctx, b, 'title', 'Section title')}>${inl(b.title)}</h3></summary>\n` +
        `${i2}<div class="inner"${C(ctx, b, 'children')}>\n${body(b.children, ctx, i2 + '  ')}${i2}</div>\n${ind}</details>`;
    }
    case 'extra': {
      const open = ctx.edit || b.open ? ' open' : '';
      const tag = b.tag ? `<span class="tag">${inl(b.tag)}</span>` : '';
      const title = ctx.edit ? `<span${F(ctx, b, 'title', 'Title')}>${inl(b.title)}</span>` : inl(b.title);
      return `${ind}<details class="extra"${idA(b.id)}${open}${U(ctx, b)}>\n` +
        `${i2}<summary><span class="chev"></span>${tag}${title}</summary>\n` +
        `${i2}<div class="inner"${C(ctx, b, 'children')}>\n${body(b.children, ctx, i2 + '  ')}${i2}</div>\n${ind}</details>`;
    }
    case 'heading': {
      const h = b.level === 3 ? 'h3' : 'h4';
      return `${ind}<${h}${U(ctx, b)}${F(ctx, b, 'html', 'Heading')}>${inl(b.html)}</${h}>`;
    }
    case 'p': {
      const cls = ['lead', 'note', 'links'].includes(b.style) ? ` class="${b.style}"` : '';
      return `${ind}<p${cls}${U(ctx, b)}${F(ctx, b, 'html', 'Type text...')}>${inl(b.html)}</p>`;
    }
    case 'topology':
      if (ctx.edit) return `${ind}<div class="note"${U(ctx, b)}><strong>Live network map</strong><p>Edit its title in Properties. Use Preview to interact with the published map.</p></div>`;
      return `${ind}<iframe data-live-map title="${attr(b.title)}" src="${MAP_URL}" referrerpolicy="no-referrer" sandbox="allow-scripts"></iframe>\n` +
        `${ind}<div class="map-foot"><p data-map-status>Live map from GitHub Pages; internet connection required.</p><div class="links"><a href="${MAP_URL}" target="_blank" rel="noopener noreferrer">Open published map</a><a href="PlayBooks/Shared-Books/index.html">Offline copy</a></div></div>`;
    case 'list':
      return renderList(b, ctx, ind);
    case 'code': {
      const lang = b.lang ? ` data-lang="${attr(b.lang)}"` : '';
      return `${ctx.edit ? ind : ''}<pre${lang}${U(ctx, b)}><code${F(ctx, b, 'code', 'code', true)}>${esc(b.code)}</code></pre>`;
    }
    case 'table':
      return renderTable(b, ctx, ind);
    case 'figure':
      return renderFigure(b, ctx, ind);
    case 'callout': {
      const cls = b.variant ? ` ${b.variant}` : '';
      const label = b.label ? `<span class="label"${F(ctx, b, 'label', 'Label')}>${inl(b.label)}</span>` : '';
      return `${ind}<div class="callout${cls}"${U(ctx, b)}${C(ctx, b, 'children')}>${label}\n${body(b.children, ctx, i2)}${ind}</div>`;
    }
    case 'questions':
      return `${ind}<div class="questions"${U(ctx, b)}${C(ctx, b, 'children')}><span class="label"${F(ctx, b, 'label', 'Label')}>${inl(b.label)}</span>\n` +
        `${body(b.children, ctx, i2)}${ind}</div>`;
    case 'facts':
      return `${ind}<div class="facts"${U(ctx, b)}>\n` + (b.items || []).map((f, i) =>
        `${i2}<div class="fact"><b${F(ctx, b, `items.${i}.label`, 'Label')}>${inl(f.label)}</b>` +
        (ctx.edit ? `<span${F(ctx, b, `items.${i}.html`, 'Value')}>${inl(f.html)}</span>` : inl(f.html)) + '</div>').join('\n') +
        `\n${ind}</div>`;
    case 'done':
      return `${ind}<label class="done-box"${U(ctx, b)}><input type="checkbox"${idA(b.id)}> ${inl(b.label)}</label>`;
    case 'hr':
      return `${ind}<hr${U(ctx, b)}>`;
    case 'html':
      return ctx.edit ? `${ind}<div class="mc-raw"${U(ctx, b)}>${cleanRaw(b.html) || '<em>Empty HTML block</em>'}</div>` : `${ind}${cleanRaw(b.html)}`;
    default:
      return '';
  }
}

function renderToc(doc, ctx) {
  if (doc.layout === 'manual') {
    let group = '';
    return tocEntries(doc).map(e => {
      const heading = e.group && group !== e.group ? `<p class="group label">${esc(e.group)}</p>` : '';
      group = e.group;
      return `${heading}<a href="#${attr(e.id)}"><span class="number">${esc(e.num)}</span> ${esc(e.label)}</a>` +
        e.children.map(c => `<a class="sub-link" href="#${attr(c.id)}">${esc(c.label)}</a>`).join('');
    }).join('\n');
  }
  const ind = '    ';
  const out = [];
  let group = null;
  tocEntries(doc).forEach(e => {
    if (group === null || (e.group && e.group !== group)) {
      if (group !== null) out.push(`${ind}</ol>`);
      group = e.group || group || '';
      if (e.group) out.push(`${ind}<p class="group">${esc(e.group)}</p>`);
      out.push(`${ind}<ol>`);
    }
    const a = `<a href="#${attr(e.id)}"><span class="num">${esc(e.num)}</span>${esc(e.label)}</a>`;
    if (!e.children.length) { out.push(`${ind}  <li>${a}</li>`); return; }
    out.push(`${ind}  <li><details>`);
    out.push(`${ind}    <summary>${a}<span class="tchev" aria-hidden="true"></span></summary>`);
    out.push(`${ind}    <ol>`);
    e.children.forEach(c => out.push(`${ind}      <li><a href="#${attr(c.id)}">${esc(c.label)}</a></li>`));
    out.push(`${ind}    </ol>`);
    out.push(`${ind}  </details></li>`);
  });
  if (group !== null) out.push(`${ind}</ol>`);
  return out.join('\n');
}

function renderQuick(doc, ctx) {
  const q = doc.quick;
  if (!q || !(q.rows || []).length) return '';
  const pg = { _u: 'page' };
  const rows = q.rows.map((r, ri) =>
    `          <tr>${r.map((c, ci) => `<td${F(ctx, pg, `quick.rows.${ri}.${ci}`)}>${inl(c)}</td>`).join('')}</tr>`).join('\n');
  return `\n  <details class="quick"${ctx.edit ? ' open' : ''}>\n    <summary>${esc(q.summary || 'Quick values')}</summary>\n` +
    `    <div class="wrap table-wrap">\n      <table>\n        <tbody>\n${rows}\n        </tbody>\n      </table>\n    </div>\n  </details>`;
}

function renderSidebar(doc, ctx) {
  const pg = { _u: 'page' };
  if (doc.layout === 'manual') {
    return `<p class="label"${F(ctx, pg, 'sideTitle', 'Menu title')}>${inl(doc.sideTitle)}</p>` +
      `<nav class="toc" aria-label="Chapters">${renderToc(doc, ctx)}</nav>${renderQuick(doc, ctx)}`;
  }
  return `  <label for="nav-hide" class="nav-btn hide-btn" title="Hide the menu">&#171; Hide</label>\n` +
    `  <p class="brand"${F(ctx, pg, 'brand', 'Brand')}>${inl(doc.brand)}</p>\n` +
    `  <p class="side-title"${F(ctx, pg, 'sideTitle', 'Menu title')}>${inl(doc.sideTitle)}</p>\n` +
    `  <nav class="toc" aria-label="Lab sections">\n${renderToc(doc, ctx)}\n  </nav>\n${renderQuick(doc, ctx)}\n`;
}

function renderMain(doc, ctx) {
  ctx = { ...ctx, manual: doc.layout === 'manual' };
  return (doc.blocks || []).map(b => renderBlock(b, ctx, '')).filter(Boolean).join('\n\n');
}

const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600;700&family=Barlow+Semi+Condensed:wght@500;600;700&display=swap" rel="stylesheet">`;

// Full standalone page. ctx.edit = true is used for the editor canvas shell.
function renderPage(doc, css, ctx) {
  ctx = ctx || { edit: false };
  const desc = doc.description ? `\n<meta name="description" content="${attr(doc.description)}">` : '';
  if (doc.layout === 'manual') {
    let hasMap = false;
    walk(doc.blocks, b => { if (b.type === 'topology') hasMap = true; });
    const refresh = hasMap && !ctx.edit && ctx.mapScript ? `\n<script>\n${ctx.mapScript}\n</script>` : '';
    const brand = ctx.edit ? `<span${F(ctx, {_u:'page'}, 'brand', 'Brand')}>${inl(doc.brand)}</span>` : inl(doc.brand);
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(doc.title)}</title>${desc}
${ctx.head || ''}<style>${pageCss(doc, css)}</style></head>
<body>
<a class="skip" href="#guide">Skip to guide</a>
<header class="bar"><div class="bar-inner"><span class="brand"><span class="mark" aria-hidden="true">D</span> ${brand}</span>
<nav class="switcher" aria-label="Compare designs"><a href="#guide" aria-current="page">Manual</a><a href="demolab-runbook.html">Runbook</a><a href="demolab-atlas.html">Atlas</a></nav></div></header>
<main class="manual" id="guide"><aside class="rail">${renderSidebar(doc, ctx)}</aside>
<article${ctx.edit ? ' data-c="root:blocks"' : ''}>${renderMain(doc, ctx)}</article></main>
<footer>DemoLab / Field manual <a href="#guide">Back to start</a></footer>${refresh}
</body></html>\n`;
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(doc.title || plain((doc.blocks || [])[0] && doc.blocks[0].title) || 'Untitled')}</title>${desc}
${ctx.head || ''}${FONTS}
<style>
${pageCss(doc, css)}</style>
</head>
<body>
<input type="checkbox" id="nav-hide" class="nav-toggle" aria-label="Hide the menu">
<label for="nav-hide" class="nav-btn show-btn" title="Show the menu">&#9776; Menu</label>
<div class="layout">

<!-- ================= SIDEBAR ================= -->
<aside class="sidebar" id="toc">
${renderSidebar(doc, ctx)}</aside>

<!-- ================= MAIN ================= -->
<main${ctx.edit ? ' data-c="root:blocks"' : ''}>

${renderMain(doc, ctx)}

</main>
</div>

<a class="to-top" href="#toc">&#9776; Contents</a>
</body>
</html>
`;
}

/* ---------- Markdown ---------- */

function inlineMd(html, opts) {
  const s = cleanInline(html);
  let out = '';
  const links = [];
  let inCode = false;
  let code = '';
  const re = /<(\/?)([a-z]+)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[4] != null) {
      if (inCode) code += m[4];
      else {
        let text = decode(m[4]).replace(/</g, '&lt;');
        if (links.length) text = text.replace(/[\[\]\\]/g, '\\$&');
        out += opts && opts.table ? text.replace(/\|/g, '\\|') : text;
      }
      continue;
    }
    const close = m[1] === '/', tag = m[2];
    if (tag === 'code') {
      if (!close) { inCode = true; code = ''; continue; }
      inCode = false;
      const txt = decode(code);
      const tick = txt.includes('`') ? '``' : '`';
      out += tick + (tick === '``' ? ' ' + txt + ' ' : txt) + tick;
      continue;
    }
    if (inCode) continue;
    if (tag === 'br') out += '<br>';
    else if (tag === 'strong' || tag === 'b') out += '**';
    else if (tag === 'em' || tag === 'i') out += '*';
    else if (tag === 's') out += '~~';
    else if (tag === 'u') out += close ? '</ins>' : '<ins>';   // Markdown has no underline; GitHub renders <ins>
    // span (font switch): Markdown has no fonts, the text is kept as it is
    else if (tag === 'a') {
      if (!close) {
        const h = /href="([^"]*)"/.exec(m[3]);
        links.push(h ? decode(h[1]) : '');
        out += '[';
      } else out += `](${markdownDestination(links.pop() || '#')})`;
    }
  }
  return out.replace(/[ \t]+/g, ' ').trim();
}

const indent = (text, pad) => text.split('\n').map(l => l ? pad + l : l).join('\n');
const quote = text => text.split('\n').map(l => l ? '> ' + l : '>').join('\n');
const anchor = id => id ? `<a id="${attr(id)}"></a>\n\n` : '';
const hashes = n => '#'.repeat(Math.min(6, Math.max(1, n)));

function mdTable(head, rows) {
  const width = Math.max(head.length, ...rows.map(r => r.length), 1);
  const cell = c => inlineMd(c, { table: true }) || ' ';
  const line = cells => '| ' + Array.from({ length: width }, (_, i) => cell(cells[i] || '')).join(' | ') + ' |';
  const top = head.length ? line(head) : '|' + ' |'.repeat(width);
  return [top, '|' + '---|'.repeat(width), ...rows.map(line)].join('\n');
}

function mdBlocks(list, level) {
  return (list || []).map(b => mdBlock(b, level)).filter(s => s !== '').join('\n\n');
}

function mdBlock(b, level) {
  switch (b.type) {
    case 'hero': {
      const parts = [`${anchor(b.id)}# ${inlineMd(b.title)}`];
      if (b.lead) parts.push(inlineMd(b.lead));
      const rest = mdBlocks(b.children, 2);
      if (rest) parts.push(rest);
      return parts.join('\n\n');
    }
    case 'part': {
      const title = (b.num ? plain(b.num) + ': ' : '') + inlineMd(b.title);
      const parts = ['---', `${anchor(b.id)}## ${title}`];
      if (b.time) parts.push(`*Time: ${plain(b.time)}*`);
      const rest = mdBlocks(b.children, 3);
      if (rest) parts.push(rest);
      return parts.join('\n\n');
    }
    case 'sub':
    case 'extra': {
      const parts = [`${anchor(b.id)}${hashes(level)} ${inlineMd(b.title)}`];
      if (b.type === 'extra' && b.tag) parts.push(`*${plain(b.tag)}*`);
      const rest = mdBlocks(b.children, level + 1);
      if (rest) parts.push(rest);
      return parts.join('\n\n');
    }
    case 'heading':
      return `${b.level === 3 ? '###' : '####'} ${inlineMd(b.html)}`;
    case 'p':
      return inlineMd(b.html);
    case 'list': {
      let n = parseInt(b.start, 10) > 1 ? parseInt(b.start, 10) : 1;
      return (b.items || []).map(it => {
        const mark = b.style === 'ul' ? '- ' : `${n++}. `;
        const ch = mdBlocks(it.children, level);
        return mark + inlineMd(it.html) + (ch ? '\n\n' + indent(ch, ' '.repeat(mark.length)) + '\n' : '');
      }).join('\n').replace(/\n+$/, '');
    }
    case 'code':
      return '```' + (b.lang || '') + '\n' + String(b.code || '').replace(/\n$/, '') + '\n```';
    case 'table':
      return mdTable(b.head || [], b.rows || []);
    case 'figure': {
      if (!b.src) return '';
      const cap = b.caption ? `\n\n*${inlineMd(b.caption)}*` : '';
      const img = `![${String(b.alt || '').replace(/[\[\]]/g, '')}](${b.src})`;
      const href = figureHref(b);
      const dest = markdownDestination(href);
      const linked = href && href !== b.src ? `[${img}](${dest})` : img;
      return `<div align="center">\n\n${linked}${cap}\n\n</div>`;
    }
    case 'topology':
      return `[${String(b.title || 'Lab network topology').replace(/[[\]]/g, '')}](${MAP_URL})`;
    case 'callout':
    case 'questions': {
      const label = inlineMd(b.label);
      const inner = mdBlocks(b.children, level);
      const text = label ? `**${label}**` + (inner ? '\n\n' + inner : '') : inner;
      return text ? quote(text) : '';
    }
    case 'facts':
      return mdTable([], (b.items || []).map(f => [`<strong>${f.label}</strong>`, f.html]));
    case 'done':
      return `- [ ] ${inlineMd(b.label)}`;
    case 'hr':
      return '---';
    case 'html':
      return cleanRaw(b.html).trim();
    default:
      return '';
  }
}

function renderMarkdown(doc) {
  const blocks = doc.blocks || [];
  const out = [];
  const heroIdx = blocks.findIndex(b => b.type === 'hero');
  if (heroIdx >= 0) out.push(mdBlock(blocks[heroIdx], 1));
  else if (doc.title) out.push(`# ${esc(doc.title)}`);
  const toc = tocEntries(doc).filter(e => blocks[heroIdx] == null || e.id !== blocks[heroIdx].id);
  if (toc.length) {
    out.push('## Contents\n\n' + toc.map(e => {
      const prefix = doc.layout === 'manual' ? 'Chapter ' : 'Part ';
      const head = `- [${e.num && !/^\d/.test(e.label) ? prefix + e.num + ': ' : ''}${e.label}](#${e.id})`;
      return [head, ...e.children.map(c => `  - [${c.label}](#${c.id})`)].join('\n');
    }).join('\n'));
  }
  blocks.forEach((b, i) => { if (i !== heroIdx) out.push(mdBlock(b, 2)); });
  return out.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

/* ---------- block factory (palette) ---------- */

function newBlock(type, opts) {
  opts = opts || {};
  switch (type) {
    case 'part': return { type, id: '', open: true, num: '', title: 'New part', time: '', toc: { show: true, label: '', num: '', group: '' }, children: [{ type: 'p', html: '' }] };
    case 'sub': return { type, id: '', open: true, title: 'New section', toc: { show: true, label: '' }, children: [{ type: 'p', html: '' }] };
    case 'extra': return { type, id: '', open: false, tag: 'Optional', title: 'Extra content', toc: { show: false, label: '' }, children: [{ type: 'p', html: '' }] };
    case 'hero': return { type, id: 'overview', title: 'Page title', lead: '', toc: { show: true, label: 'Overview', num: '', group: '' }, children: [] };
    case 'h4': return { type: 'heading', level: 4, html: '' };
    case 'h3': return { type: 'heading', level: 3, html: '' };
    case 'p': return { type, html: '' };
    case 'ul': return { type: 'list', style: 'ul', start: null, items: [{ html: '', children: [] }] };
    case 'ol': return { type: 'list', style: 'ol', start: null, items: [{ html: '', children: [] }] };
    case 'steps': return { type: 'list', style: 'steps', start: null, items: [{ html: '', children: [] }] };
    case 'code': return { type, lang: 'bash', code: '' };
    case 'table': return { type, head: ['Column 1', 'Column 2'], rows: [['', '']] };
    case 'topology': return { type, title: 'Interactive lab network topology and device credentials' };
    case 'figure': return { type, src: opts.src || '', alt: opts.alt || '', link: true, caption: '' };
    case 'note': return { type: 'callout', variant: '', label: 'Note', children: [{ type: 'p', html: '' }] };
    case 'result': return { type: 'callout', variant: 'result', label: 'Expected result', children: [{ type: 'p', html: '' }] };
    case 'warn': return { type: 'callout', variant: 'warn', label: 'Warning', children: [{ type: 'p', html: '' }] };
    case 'tip': return { type: 'callout', variant: 'tip', label: 'Tip', children: [{ type: 'p', html: '' }] };
    case 'questions': return { type, label: 'Answer these questions', children: [{ type: 'list', style: 'ul', start: null, items: [{ html: '', children: [] }] }] };
    case 'facts': return { type, items: [{ label: 'Label', html: 'Value' }, { label: 'Label', html: 'Value' }] };
    case 'done': return { type, id: '', label: 'Mark this part as done' };
    case 'hr': return { type };
    case 'html': return { type, html: '' };
    default: return null;
  }
}

function newDocument() {
  return {
    version: 1, title: 'New Lab Guide', description: '', brand: 'Check Point Demo Lab', sideTitle: 'Hands-On Lab',
    quick: null,
    blocks: [
      { type: 'hero', id: 'overview', title: 'New Lab Guide', lead: 'One sentence about what this lab covers.', toc: { show: true, label: 'Overview', num: '', group: 'Start here' }, children: [] },
      { type: 'part', id: 'part-1', open: true, num: 'Part 1', title: 'First part', time: '15 min', toc: { show: true, label: 'First part', num: '1', group: 'Lab parts' },
        children: [{ type: 'p', html: 'Drag components from the left into this part.' }, { type: 'done', id: 'done-1', label: 'Mark Part 1 as done' }] }
    ]
  };
}

const MC = { esc, attr, linkHref, cleanInline, cleanRaw, decode, plain, slug, kids, walk, tocEntries, pageCss, renderBlock, renderBlocks,
  renderToc, renderSidebar, renderMain, renderPage, renderMarkdown, inlineMd, newBlock, newDocument };
if (typeof module !== 'undefined' && module.exports) module.exports = MC;
else root.MC = MC;
})(typeof window !== 'undefined' ? window : globalThis);
