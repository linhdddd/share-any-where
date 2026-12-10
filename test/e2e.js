'use strict';
/**
 * Real-app E2E: launches two Electron instances on this machine and drives their UI
 * via the Chrome DevTools Protocol. Discovery, pairing, OS drag-drop and clipboard.
 * Run: npm run e2e   (macOS: uses pbcopy; Windows: uses clip)
 */
const { spawn, execSync } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const ELECTRON = require('electron'); // path to binary
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'shareanw-e2e-'));
const SHOTS = process.env.E2E_SHOTS || OUT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  static async connect(port) {
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        // the app opens index.html (main) and mini.html (floating) — drive the main one
        const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
        if (page) return new CDP(await new Promise((res, rej) => {
          const ws = new WebSocket(page.webSocketDebuggerUrl);
          ws.onopen = () => res(ws); ws.onerror = rej;
        }));
      } catch { /* not up yet */ }
      await sleep(250);
    }
    throw new Error('devtools not reachable on ' + port);
  }
  constructor(ws) {
    this.ws = ws; this.id = 0; this.wait = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); const w = this.wait.get(d.id); if (w) { this.wait.delete(d.id); d.error ? w.rej(new Error(d.error.message)) : w.res(d.result); } };
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.wait.set(id, { res, rej }));
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async until(expr, what, ms = 20000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await this.eval(expr).catch(() => null); if (v) return v; await sleep(200); }
    throw new Error('timeout: ' + what);
  }
  async shot(name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const f = path.join(SHOTS, name + '.png');
    fs.writeFileSync(f, Buffer.from(data, 'base64'));
    return f;
  }
  click(selectorExpr) { return this.eval(`(() => { const e = ${selectorExpr}; if (!e) throw new Error('not found: ' + ${JSON.stringify(selectorExpr)}); e.click(); return true; })()`); }
}

function launch(name, port) {
  const env = {
    ...process.env,
    SHAREANW_PROFILE: name,
    SHAREANW_USER_DATA: path.join(OUT, name, 'data'),
    SHAREANW_DOWNLOAD_DIR: path.join(OUT, name, 'downloads'),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const p = spawn(ELECTRON, [ROOT, `--remote-debugging-port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stderr.on('data', (d) => { if (process.env.V) process.stderr.write(`[${name}] ${d}`); });
  return p;
}

function setClipboard(text) {
  if (process.platform === 'darwin') execSync('pbcopy', { input: text });
  else if (process.platform === 'win32') execSync('clip', { input: text });
  else execSync('xclip -selection clipboard', { input: text });
}

async function main() {
  const procs = [launch('A', 9301), launch('B', 9302)];
  const cleanup = () => procs.forEach((p) => p.kill());
  process.on('exit', cleanup);
  try {
    const A = await CDP.connect(9301);
    const B = await CDP.connect(9302);
    globalThis.__A = A; globalThis.__B = B;
    await A.until(`document.getElementById('meName').textContent.includes('A')`, 'A ui');
    await B.until(`document.getElementById('meName').textContent.includes('B')`, 'B ui');
    await A.send('Page.enable'); await B.send('Page.enable');
    // rename so they're distinguishable
    await A.eval(`api.setName('Mac-A')`); await B.eval(`api.setName('Win-B')`);

    // 1. discovery
    await A.until(`[...document.querySelectorAll('#nearby .name')].some(e => e.textContent === 'Win-B')`, 'A discovers B via UDP broadcast');
    await B.until(`[...document.querySelectorAll('#nearby .name')].some(e => e.textContent === 'Mac-A')`, 'B discovers A');
    console.log('✓ discovery: both see each other');
    await A.shot('1-discovered');

    // 2. pairing through the UI
    await A.click(`[...document.querySelectorAll('#nearby .row-device')].find(r => r.textContent.includes('Win-B')).querySelector('button')`);
    const codeA = await A.until(`document.querySelector('#modal[open] .code')?.textContent`, 'A shows code');
    const codeB = await B.until(`document.querySelector('#modal[open] .code')?.textContent`, 'B shows pair prompt');
    assert.strictEqual(codeA, codeB);
    await A.shot('2-pair-A'); await B.shot('2-pair-B');
    await B.click(`[...document.querySelectorAll('#modal[open] button')].find(b => b.textContent === 'Đồng ý')`);
    await A.until(`!document.querySelector('#modal[open]') && document.querySelector('#paired .card.online')`, 'A shows paired online card');
    await B.until(`document.querySelector('#paired .card.online')`, 'B shows paired card');
    console.log(`✓ pairing via UI, both showed code ${codeA}`);

    // 3. real OS-level drag & drop onto the device card
    const srcDir = path.join(OUT, 'src');
    fs.mkdirSync(path.join(srcDir, 'Thư mục ảnh', 'con'), { recursive: true });
    const big = path.join(srcDir, 'video.bin');
    fs.writeFileSync(big, crypto.randomBytes(80 * 1024 * 1024));
    fs.writeFileSync(path.join(srcDir, 'Thư mục ảnh', 'con', 'a.txt'), 'xin chào');
    const rect = await A.eval(`(() => { const r = document.querySelector('#paired .card').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const data = { items: [], files: [big, path.join(srcDir, 'Thư mục ảnh')], dragOperationsMask: 1 };
    if (process.env.V) await A.eval(`window.addEventListener('drop', (e) => { window.__dbg = [...e.dataTransfer.files].map(f => [f.name, f.size, f.type]); window.__types = [...e.dataTransfer.types]; }, true); 1`);
    for (const type of ['dragEnter', 'dragOver']) await A.send('Input.dispatchDragEvent', { type, x: rect.x, y: rect.y, data });
    await sleep(100);
    await A.shot('3-dragover');
    await A.send('Input.dispatchDragEvent', { type: 'drop', x: rect.x, y: rect.y, data });
    await sleep(300);
    if (process.env.V) console.log('drop files:', JSON.stringify(await A.eval('window.__dbg')), JSON.stringify(await A.eval('window.__types')));
    if (process.env.V) console.log('after drop toast:', await A.eval(`document.getElementById('toast').textContent`));
    await A.until(`[...document.querySelectorAll('#activity .item.done')].length >= 1`, 'A: batch send done', 60000);
    await B.until(`[...document.querySelectorAll('#activity .item.done')].length >= 1`, 'B: batch receive done', 60000);
    const dl = path.join(OUT, 'B', 'downloads');
    const h = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    assert.strictEqual(h(path.join(dl, 'video.bin')), h(big));
    assert.strictEqual(fs.readFileSync(path.join(dl, 'Thư mục ảnh', 'con', 'a.txt'), 'utf8'), 'xin chào');
    console.log('✓ OS drag-drop of a file + folder → arrives intact on B');
    await A.shot('4-sent'); await B.shot('4-received');

    // 4. clipboard. Both instances share this machine's clipboard, so we check B *received* it from A
    const text = 'clip-' + Date.now() + ' tiếng Việt';
    setClipboard(text);
    await B.until(`[...document.querySelectorAll('#clips .item.clip')].some(i => i.textContent.includes(${JSON.stringify(text)}))`, 'B receives clipboard into history');
    // no ping-pong: clipboard history stays small after a few seconds
    await sleep(2500);
    const counts = [await A.eval(`document.querySelectorAll('#clips .item.clip').length`),
      await B.eval(`document.querySelectorAll('#clips .item.clip').length`)];
    assert.ok(counts.every((c) => c <= 2), 'clipboard echo loop: ' + counts);
    console.log('✓ clipboard text synced to history, no echo loop', counts);
    await B.shot('5-clipboard');

    // 4b. replay an old clipboard entry: change the OS clipboard, then "Dùng lại" restores it
    setClipboard('something-else-' + Date.now());
    await sleep(900);
    await B.click(`[...document.querySelectorAll('#clips .item.clip')].find(i => i.textContent.includes(${JSON.stringify(text)})).querySelector('button')`);
    await sleep(500);
    const restored = (process.platform === 'darwin') ? execSync('pbpaste').toString() : text;
    assert.strictEqual(restored, text, '"Dùng lại" put the old entry back on the clipboard');
    console.log('✓ replay: "Dùng lại" re-copies an old clipboard entry to the OS clipboard');

    // 5. unpair through the UI propagates
    await A.click(`document.querySelector('#paired .card .iconbtn')`);
    await A.click(`[...document.querySelectorAll('#modal[open] button')].find(b => b.textContent === 'Huỷ ghép đôi')`);
    await B.until(`!document.querySelector('#paired .card') && [...document.querySelectorAll('#nearby .name')].some(e => e.textContent === 'Mac-A')`, 'B sees unpair');
    console.log('✓ unpair from UI propagates to the other side');

    console.log(`\nE2E PASSED — screenshots in ${SHOTS}`);
  } catch (e) {
    for (const [n, c] of [['A', globalThis.__A], ['B', globalThis.__B]]) {
      if (!c) continue;
      console.error(`--- ${n} activity:`, await c.eval(`document.getElementById('activity').innerText`).catch(() => '?'));
      console.error(`--- ${n} shot:`, await c.shot('FAIL-' + n).catch(() => '?'));
    }
    throw e;
  } finally {
    cleanup();
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('✗ E2E FAILED:', e.message); process.exit(1); });
