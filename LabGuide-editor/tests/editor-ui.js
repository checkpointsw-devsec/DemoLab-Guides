// Optional browser regression: node tests/editor-ui.js (Node 22+, Python and Chrome/Chromium).
// CHROME_BIN and PYTHON can override executable locations. All documents and profiles are temporary.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const TIMEOUT = 15000;

async function until(read, description) {
  const deadline = Date.now() + TIMEOUT;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close', { signal: AbortSignal.timeout(5000) });
  child.kill();
  await closed;
}

async function run() {
  const chrome = [
    process.env.CHROME_BIN,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'
  ].find(exe => exe && existsSync(exe));
  assert.ok(chrome, 'Set CHROME_BIN to your Chrome or Chromium executable.');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'guide-editor-ui-'));
  const source = path.join(folder, 'Example.md');
  const dest = path.join(folder, 'export', 'index.html');
  const profile = path.join(folder, 'browser');
  let server, browser, socket;
  try {
    await fs.writeFile(source, '# Workshop\n\n## Setup\n\nAlpha **Beta** Omega\n\n## Verify\n\nReview the configuration.\n');
    // Begin without a Field Manual starter and install the fixture later in this run.
    const manual = path.join(folder, 'demolab-manual.html');
    const assets = path.join(folder, 'guide-assets');
    const manualStyle = '.manual { --fixture-guide-color: #376384; }';
    const mapScript = '/* field manual browser fixture map updater */';
    // Use the real server/handler on a free port, isolated from the user's staged images.
    server = spawn(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [
      '-B', '-u', '-c', [
        'import sys, server',
        'from pathlib import Path',
        'from http.server import ThreadingHTTPServer',
        'server.DEFAULT_BROWSE = Path(sys.argv[1])',
        'server.STAGING = server.DEFAULT_BROWSE / "staging"',
        'server.FIELD_MANUAL = server.DEFAULT_BROWSE / "demolab-manual.html"',
        'server.GUIDE_ASSETS = server.DEFAULT_BROWSE / "guide-assets"',
        'http = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)',
        'server.State.port = http.server_port',
        'print(f"http://127.0.0.1:{http.server_port}/?token={server.State.token}")',
        'http.serve_forever()'
      ].join('\n'), folder
    ], { cwd: path.join(__dirname, '..'), windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '', launchError;
    server.on('error', error => { launchError = error; });
    server.stdout.on('data', data => { output += data.toString(); });
    const url = await until(() => {
      if (launchError) throw launchError;
      if (server.exitCode !== null) throw new Error('Editor server exited before starting');
      return output.includes('\n') && output.split('\n')[0].trim();
    }, 'editor server');
    browser = spawn(chrome, ['--headless', '--disable-gpu', '--no-proxy-server', '--no-first-run',
      '--disable-background-networking', '--no-default-browser-check', '--remote-debugging-port=0',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    browser.on('error', error => { launchError = error; });
    const portFile = path.join(profile, 'DevToolsActivePort');
    const port = await until(async () => {
      if (launchError) throw launchError;
      if (browser.exitCode !== null) throw new Error('Browser exited before starting');
      return existsSync(portFile) && (await fs.readFile(portFile, 'utf8')).split('\n')[0];
    }, 'Chrome');
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(TIMEOUT) })).json();
    socket = new WebSocket(pages.find(p => p.type === 'page' && p.url === 'about:blank').webSocketDebuggerUrl);
    await once(socket, 'open', { signal: AbortSignal.timeout(TIMEOUT) });
    let id = 0;
    const requests = new Map();
    const exceptions = [];
    let confirmNewManual = false;
    socket.addEventListener('close', () => {
      for (const { reject, timer } of requests.values()) {
        clearTimeout(timer);
        reject(new Error('Browser connection closed'));
      }
      requests.clear();
    });
    socket.addEventListener('message', e => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description);
      if (m.method === 'Page.javascriptDialogOpening' && confirmNewManual && m.params.type === 'confirm') {
        confirmNewManual = false;
        cdp('Page.handleJavaScriptDialog', { accept: true }).catch(error => exceptions.push(error.message));
      }
      if (!requests.has(m.id)) return;
      const { resolve, reject, timer } = requests.get(m.id);
      clearTimeout(timer);
      requests.delete(m.id);
      if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
    });
    function cdp(method, params = {}) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => {
          requests.delete(requestId);
          reject(new Error('Browser timed out during ' + method));
        }, TIMEOUT);
        requests.set(requestId, { resolve, reject, timer });
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    }
    async function evaluate(fn, ...args) {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    }
    await cdp('Runtime.enable');
    await cdp('Page.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1360, height: 850, deviceScaleFactor: 1, mobile: false });
    await cdp('Page.navigate', { url });
    await until(() => evaluate(() => document.querySelector('#dlg-open')?.open), 'Open dialog');
    const click = selector => evaluate(s => document.querySelector(s).click(), selector);
    await evaluate(file => {
      document.querySelector('#open-path').value = file;
      document.querySelector('#open-load').click();
    }, source);
    await until(() => evaluate(() => document.querySelector('#canvas').contentDocument?.querySelector('h1')?.textContent === 'Workshop'), 'Markdown import');
    const state = () => evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      return [...d.querySelectorAll('section.part')].map(s => [...s.querySelectorAll('p[data-u]')].map(p => p.innerHTML));
    });
    await evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      const el = d.querySelector('section.part p[data-u]');
      el.click(); el.focus();
      const range = d.createRange();
      range.setStart(el.querySelector('strong').firstChild, 2);
      range.collapse(true);
      d.getSelection().removeAllRanges(); d.getSelection().addRange(range);
    });
    async function key(key, code, windowsVirtualKeyCode) {
      const params = { key, code, windowsVirtualKeyCode };
      await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...params });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
    }
    await key('Enter', 'Enter', 13);
    let blocks = await state();
    assert.match(blocks[0][0], /Alpha <strong>Be<\/strong>/);
    assert.match(blocks[0][1], /<strong>ta<\/strong> Omega/);
    await key('Backspace', 'Backspace', 8);
    assert.equal((await state())[0].length, 1, 'Backspace at the start rejoins split paragraphs');
    await click('#btn-undo');
    assert.equal((await state())[0].length, 2);
    await click('#btn-redo');
    assert.equal((await state())[0].length, 1);
    await evaluate(() => {
      const el = document.querySelector('#canvas').contentDocument.querySelector('section.part p[data-u]');
      el.click();
      const position = document.querySelector('#insert-position');
      position.value = 'before'; position.dispatchEvent(new Event('change'));
      document.querySelector('[data-add="p"]').click();
    });
    assert.equal((await state())[0].length, 2);
    await evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      const field = d.querySelector('section.part p[data-u]');
      field.click(); field.focus();
      const range = d.createRange(); range.selectNodeContents(field);
      const selection = d.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      const data = new DataTransfer();
      data.setData('text/html', '<p>Read the <a href="https://example.org/setup?a=1&amp;b=2">setup notes</a>.</p>');
      data.setData('text/plain', 'Read the setup notes.');
      field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    assert.match((await state())[0][0], /<a [^>]*href="https:\/\/example.org\/setup\?a=1&amp;b=2"[^>]*>setup notes<\/a>/);
    await click('#props [data-act="drag"]');
    await evaluate(() => {
      const dest = document.querySelector('#move-container');
      dest.selectedIndex = [...dest.options].findIndex(o => o.textContent.includes('Verify'));
      if (dest.selectedIndex === -1) throw Error('Missing destination section');
      dest.dispatchEvent(new Event('change'));
      document.querySelector('#move-position').selectedIndex = 0;
      document.querySelector('#move-position').dispatchEvent(new Event('change'));
      document.querySelector('#move-apply').click();
    });
    assert.match((await state())[1][0], /setup notes/);
    async function exportGuide(file, markdownName) {
      // The chooser's folder request is asynchronous each time the dialog opens.
      await evaluate(() => document.querySelector('#exp-browser').replaceChildren());
      await click('#btn-export');
      await until(() => evaluate(() => document.querySelector('#exp-browser .cur')?.textContent), 'Export browser');
      await evaluate((target, md) => {
        document.querySelector('#exp-path').value = target;
        document.querySelector('#exp-md').value = md;
        document.querySelector('#exp-do').click();
      }, file, markdownName);
      await until(() => evaluate(() => !document.querySelector('#dlg-export').open), 'export');
    }
    await exportGuide(dest, 'guide.md');
    const html = await fs.readFile(dest, 'utf8');
    assert.ok(html.includes('class="part"') && html.includes('class="sidebar"') && html.includes('<style>'));
    assert.ok(!html.includes('contenteditable=') && !html.includes('mc-tools'));
    assert.match(await fs.readFile(path.join(path.dirname(dest), 'guide.md'), 'utf8'), /\[setup notes\]\(https:\/\/example.org\/setup\?a=1&b=2\)/);
    await cdp('Page.reload');
    await until(() => evaluate(() => document.querySelector('#canvas').contentDocument?.querySelector('h1')?.textContent === 'Workshop'), 'restored draft');
    assert.equal(await evaluate(() => document.querySelector('#dlg-open').open), false);
    await cdp('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
    await until(() => evaluate(() => document.querySelector('#palette').hidden), 'compact workspace');
    await click('#toggle-palette');
    assert.equal(await evaluate(() => document.querySelector('#palette').hidden), false);
    await click('#toggle-props');
    assert.equal(await evaluate(() => document.querySelector('#palette').hidden && !document.querySelector('#props').hidden), true);
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1360, height: 850, deviceScaleFactor: 1, mobile: false });
    await evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      const title = d.querySelector('section.part [data-f="title"]');
      title.click(); title.focus();
      const range = d.createRange();
      range.setStart(title.firstChild, 2); range.collapse(true);
      d.getSelection().removeAllRanges(); d.getSelection().addRange(range);
    });
    await key('Enter', 'Enter', 13);
    const split = await evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      const first = d.querySelector('section.part p[data-u]');
      return [d.querySelector('section.part [data-f="title"]').textContent, first.textContent, d.activeElement === first];
    });
    assert.deepEqual(split, ['Se', 'tup', true], 'Enter splits a section title and focuses its first paragraph');
    // Drag that paragraph below its neighbor using real pointer coordinates in the canvas.
    const points = await evaluate(async () => {
      const frame = document.querySelector('#canvas');
      const d = frame.contentDocument;
      const handle = d.querySelector('.mc-tools [data-a="drag"]');
      handle.scrollIntoView({ block: 'center', behavior: 'instant' });
      await d.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const origin = frame.getBoundingClientRect();
      function point(el, fraction) {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height * fraction;
        if (!el.contains(d.elementFromPoint(x, y))) throw new Error('Drag target obscured: ' + el.outerHTML.slice(0, 100));
        return { x: origin.left + frame.clientLeft + x, y: origin.top + frame.clientTop + y };
      }
      return [point(handle, 0.5), point(d.querySelectorAll('section.part p[data-u]')[1], 0.8)];
    });
    async function mouse(type, point, button, buttons) {
      await cdp('Input.dispatchMouseEvent', { type, ...point, button, buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
    }
    const [start, end] = points;
    await mouse('mouseMoved', start, 'none', 0);
    await mouse('mousePressed', start, 'left', 1);
    await mouse('mouseMoved', { x: start.x - 16, y: start.y + 2 }, 'left', 1);
    await mouse('mouseMoved', end, 'left', 1);
    assert.ok(await evaluate(() => {
      const line = document.querySelector('#canvas').contentDocument.querySelector('.mc-drop');
      return line.style.display === 'block' && !!line.dataset.label;
    }), 'Pointer drag previews the destination');
    await mouse('mouseReleased', end, 'left', 0);
    assert.equal((await state())[0][1], 'tup', 'Releasing the drag moves the paragraph below its neighbor');
    await evaluate(() => {
      const position = document.querySelector('#insert-position');
      position.value = 'after'; position.dispatchEvent(new Event('change'));
      document.querySelector('[data-add="ul"]').click();
    });
    await cdp('Input.insertText', { text: 'First item' });
    await key('Enter', 'Enter', 13);
    assert.equal(await evaluate(() => document.querySelector('#canvas').contentDocument.activeElement.closest('li')?.previousElementSibling?.textContent.trim()), 'First item');
    await key('Enter', 'Enter', 13);
    assert.deepEqual(await evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      const list = d.querySelector('section.part ul[data-u]');
      const after = list.nextElementSibling;
      return [list.children.length, after.matches('p[data-u]'), after.textContent, after === d.activeElement];
    }), [1, true, '', true], 'Enter on the last empty bullet continues in a paragraph outside the list');
    // Install a template and load it using the same "New manual" action as the editor.
    await fs.copyFile(path.join(__dirname, 'fixtures', 'field-manual.html'), manual);
    await fs.mkdir(assets);
    await fs.writeFile(path.join(assets, 'demolab.css'), manualStyle);
    await fs.writeFile(path.join(assets, 'live-map.js'), mapScript);
    await evaluate(() => { window.beforeManualReload = true; });
    await cdp('Page.reload');
    await until(() => evaluate(() => !window.beforeManualReload && !!document.querySelector('#canvas')?.contentDocument?.querySelector('section.part')), 'updated templates and restored standard draft');
    confirmNewManual = true;
    await click('#btn-new');
    await until(() => evaluate(() => document.querySelector('#canvas')?.contentDocument?.querySelector('main.manual h1')?.textContent === 'Field notes'), 'Field Manual starter');
    assert.equal(confirmNewManual, false, 'New manual confirmation was accepted');
    await evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      const chapterTitle = d.querySelector('section.chapter [data-f="title"]');
      chapterTitle.focus(); chapterTitle.click();
      const position = document.querySelector('#insert-position');
      position.value = 'inside'; position.dispatchEvent(new Event('change'));
      document.querySelector('[data-add="p"]').click();
    });
    await cdp('Input.insertText', { text: 'Edited in the Field Manual.' });
    await click('[data-add="part"]');
    assert.equal(await evaluate(() => document.querySelector('#canvas').contentDocument.activeElement.dataset.f), 'title');
    const manualFile = path.join(path.dirname(dest), 'manual.html');
    await exportGuide(manualFile, 'manual.md');
    const manualHtml = await fs.readFile(manualFile, 'utf8');
    assert.equal((manualHtml.match(/<section class="chapter"/g) || []).length, 2);
    assert.ok(manualHtml.includes('class="rail"') && manualHtml.includes('Edited in the Field Manual.'));
    assert.ok(manualHtml.includes(manualStyle) && manualHtml.includes('Chapter 02'));
    assert.equal((manualHtml.match(/<iframe data-live-map/g) || []).length, 1);
    assert.deepEqual([...manualHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1].trim()), [mapScript]);
    assert.ok(!manualHtml.includes('contenteditable=') && !manualHtml.includes('mc-tools'));
    assert.match(await fs.readFile(path.join(path.dirname(dest), 'manual.md'), 'utf8'), /Edited in the Field Manual/);

    // Work on a saved HTML guide in an isolated folder, as when adding an Explorer image to IPv6/index.html.
    const ipv6 = path.join(folder, 'IPv6', 'index.html');
    await fs.mkdir(path.dirname(ipv6));
    await fs.writeFile(ipv6, html);
    await click('#btn-open');
    await evaluate(file => {
      document.querySelector('#open-path').value = file;
      document.querySelector('#open-load').click();
    }, ipv6);
    await until(() => evaluate(() => !!document.querySelector('#canvas').contentDocument?.querySelector('section.part .body p[data-u]')), 'saved HTML guide');
    await evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      d.querySelector('section.part .body p[data-u]').click();
      document.querySelector('[data-add="figure"]').click();
    });
    const point = await evaluate(() => {
      const frame = document.querySelector('#canvas');
      const d = frame.contentDocument;
      const empty = d.querySelector('figure .mc-ph');
      empty.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = empty.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (!empty.contains(d.elementFromPoint(x, y))) throw new Error('Empty image drop target obscured');
      const origin = frame.getBoundingClientRect();
      return { x: origin.left + frame.clientLeft + x, y: origin.top + frame.clientTop + y };
    });
    const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
    const sourceImage = path.join(folder, 'Scope diagram.png');
    await fs.writeFile(sourceImage, pixels);
    async function dropFile(file, target) {
      const data = { items: [], files: [file], dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await cdp('Input.dispatchDragEvent', { type, ...target, data });
      }
    }
    await dropFile(sourceImage, point);
    const imageRef = await until(() => evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      const img = d.querySelector('figure img');
      return d.querySelectorAll('figure').length === 1 && img?.complete && img.naturalWidth === 1 && img.getAttribute('src');
    }), 'dropped file to appear in the existing figure');
    assert.match(imageRef, /^\.\/images\/[^/]+\.png$/i);
    // Explorer may supply BMP bytes with a .png filename. A 2x1, 24-bit BMP holds red and green pixels.
    const bmp = Buffer.alloc(62);
    bmp.write('BM'); bmp.writeUInt32LE(62, 2); bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(2, 18); bmp.writeInt32LE(1, 22);
    bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28); bmp.writeUInt32LE(8, 34);
    bmp.set([0, 0, 255, 0, 255, 0], 54);
    const misnamed = path.join(folder, 'scope.png');
    await fs.writeFile(misnamed, bmp);
    await click('[data-add="figure"]');
    const properties = await evaluate(() => {
      const field = document.querySelector('#pf-src');
      field.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = field.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await dropFile(misnamed, properties);
    const convertedRef = await until(() => evaluate(() => {
      const d = document.querySelector('#canvas').contentDocument;
      const img = [...d.querySelectorAll('figure img')].find(el => el.naturalWidth === 2);
      if (!img || !img.complete || img.naturalHeight !== 1) return false;
      const canvas = d.createElement('canvas');
      canvas.width = 2; canvas.height = 1;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return { path: img.getAttribute('src'), rgba: [...ctx.getImageData(0, 0, 2, 1).data] };
    }), 'mislabeled BMP to appear in the second figure');
    assert.deepEqual(convertedRef.rgba, [255, 0, 0, 255, 0, 255, 0, 255]);
    assert.match(convertedRef.path, /^\.\/images\/[^/]+\.png$/i);
    const imageExport = path.join(folder, 'export-ipv6', 'index.html');
    await exportGuide(imageExport, '');
    assert.ok((await fs.readFile(imageExport, 'utf8')).includes('src="' + imageRef + '"'));
    assert.deepEqual(await fs.readFile(path.join(path.dirname(imageExport), imageRef)), pixels);
    const normalized = await fs.readFile(path.join(path.dirname(imageExport), convertedRef.path));
    assert.equal(normalized.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.deepEqual(exceptions, []);
    console.log('Passed Markdown open, split/merge, section and list Enter, undo/redo, insertion, linked paste, pointer and dialog moves, standard and Field Manual exports, draft recovery, compact workspace and Explorer image drops.');
    await cdp('Browser.close').catch(() => {});
  } finally {
    socket?.close();
    try {
      await Promise.all([stopChild(browser), stopChild(server)]);
    } finally {
      await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

run().catch(err => { console.error(err.message); process.exitCode = 1; });
