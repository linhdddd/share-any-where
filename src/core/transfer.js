'use strict';
/** File / folder transfer over an established SecureSocket. */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const CHUNK = 1024 * 1024;
const PROGRESS_MS = 150;

// ---------- helpers ----------
async function collectItems(paths) {
  const items = [];
  async function walk(abs, rel) {
    const st = await fsp.lstat(abs);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      const names = await fsp.readdir(abs);
      if (!names.length) items.push({ rel, dir: true });
      for (const n of names.sort()) {
        if (n === '.DS_Store' || n === 'Thumbs.db' || n === 'desktop.ini') continue;
        await walk(path.join(abs, n), `${rel}/${n}`);
      }
    } else if (st.isFile()) {
      items.push({ rel, size: st.size, mtime: st.mtimeMs, abs });
    }
  }
  for (const p of paths) await walk(p, path.basename(p));
  return items;
}

const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const IS_WIN = process.platform === 'win32';
/** Make one path segment safe for the *receiving* OS (Windows rules only apply on Windows). */
function safeSegment(s, win = IS_WIN) {
  let out = String(s).normalize('NFC'); // macOS gives NFD names; Windows expects NFC
  if (win) {
    out = out.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
    if (WIN_RESERVED.test(out)) out = '_' + out;
  } else {
    out = out.replace(/[/\\\x00]/g, '_');
  }
  if (!out || out === '.' || out === '..') out = '_';
  return out.slice(0, 200);
}
function safeRel(rel, win = IS_WIN) {
  return String(rel).split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..').map((x) => safeSegment(x, win));
}

function uniqueName(dir, name, taken) {
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  let cand = name;
  for (let i = 1; fs.existsSync(path.join(dir, cand)) || taken.has(cand.toLowerCase()); i++) {
    cand = `${base} (${i})${ext}`;
  }
  taken.add(cand.toLowerCase());
  return cand;
}

function makeProgress(emit, base) {
  let last = 0;
  return (bytes, extra = {}, force = false) => {
    const now = Date.now();
    if (!force && now - last < PROGRESS_MS) return;
    last = now;
    emit({ ...base, bytes, ...extra });
  };
}

// ---------- sender ----------
/**
 * @param ss SecureSocket (session)
 * @param paths absolute file/folder paths
 * @param emit progress callback
 * @param ctl { cancelled:boolean } shared cancel flag
 */
async function sendFiles(ss, paths, emit, base, ctl = {}, opts = {}) {
  const items = await collectItems(paths);
  const files = items.filter((i) => !i.dir);
  const total = files.reduce((a, f) => a + f.size, 0);
  const label = batchLabel(paths);
  const progress = makeProgress(emit, { ...base, name: label, total, files: files.length });

  progress(0, { state: 'waiting' }, true);
  ss.send({ t: 'files', tid: base.tid, name: label, total, clip: !!opts.clip, items: items.map(({ rel, size, dir, mtime }) => ({ rel, size, dir, mtime })) });
  await ss.waitFor('accept', 5 * 60 * 1000);

  let sent = 0;
  const started = Date.now();
  progress(0, { state: 'active', started }, true);
  for (const f of files) {
    const fh = await fsp.open(f.abs, 'r');
    try {
      let remaining = f.size;
      while (remaining > 0) {
        if (ctl.cancelled || ss.closed) throw new Error('cancelled');
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, remaining));
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (!bytesRead) throw new Error(`file changed while sending: ${f.rel}`);
        await ss.sendChunk(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
        remaining -= bytesRead;
        sent += bytesRead;
        progress(sent, { state: 'active', started, current: f.rel });
      }
    } finally {
      await fh.close();
    }
    ss.send({ t: 'eof' });
  }
  await ss.waitFor('done', 5 * 60 * 1000);
  progress(sent, { state: 'done', started, finished: Date.now() }, true);
  ss.end();
}

// ---------- receiver ----------
/**
 * Called after the 'files' offer was accepted. Resolves with { dir, paths } when all files are on disk.
 */
function receiveFiles(ss, offer, destDir, emit, base) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const items = Array.isArray(offer.items) ? offer.items : [];
    const topMap = new Map();
    const taken = new Set();
    const savedTop = [];

    const mapPath = (rel) => {
      const segs = safeRel(rel);
      if (!segs.length) segs.push('file');
      if (!topMap.has(segs[0])) {
        const u = uniqueName(destDir, segs[0], taken);
        topMap.set(segs[0], u);
        savedTop.push(path.join(destDir, u));
      }
      segs[0] = topMap.get(segs[0]);
      const full = path.join(destDir, ...segs);
      if (!full.startsWith(path.resolve(destDir) + path.sep)) throw new Error('unsafe path');
      return full;
    };

    let plan;
    try {
      plan = items.map((it) => ({ ...it, size: Number(it.size) || 0, full: mapPath(it.rel) }));
    } catch (e) { reject(e); return; }

    for (const d of plan.filter((p) => p.dir)) fs.mkdirSync(d.full, { recursive: true });
    const files = plan.filter((p) => !p.dir);
    const total = files.reduce((a, f) => a + f.size, 0);
    const progress = makeProgress(emit, { ...base, name: offer.name, total, files: files.length });

    let idx = 0;
    let cur = null; // { ws, written, part, file }
    let received = 0;
    const pending = [];
    const parts = new Map(); // part path -> write stream
    const started = Date.now();
    let finished = false;

    const openNext = () => {
      // skip nothing: zero-size files still get an 'eof'
      const f = files[idx];
      fs.mkdirSync(path.dirname(f.full), { recursive: true });
      const part = f.full + '.shareanw-part';
      const ws = fs.createWriteStream(part);
      parts.set(part, ws);
      ws.on('error', fail);
      cur = { ws, written: 0, part, file: f };
    };

    const fail = (err) => {
      if (finished) return;
      finished = true;
      ss.off('chunk', onChunk); ss.off('message', onMsg);
      // Delete only after each stream is closed: the async open could otherwise re-create the file.
      for (const [p, ws] of parts) {
        const rm = () => fs.rm(p, { force: true }, () => {});
        if (ws.closed) rm(); else { ws.once('close', rm); ws.destroy(); }
      }
      progress(received, { state: 'failed', error: String(err?.message || err) }, true);
      ss.destroy();
      reject(err);
    };

    const onChunk = (chunk) => {
      if (finished) return;
      if (!cur) { if (idx >= files.length) return fail(new Error('unexpected data')); openNext(); }
      cur.written += chunk.length;
      received += chunk.length;
      if (cur.written > cur.file.size) return fail(new Error('size mismatch'));
      if (!cur.ws.write(chunk) && !cur.onDrain) {
        const c = cur;
        ss.socket.pause();
        c.onDrain = () => { c.onDrain = null; ss.socket.resume(); };
        c.ws.once('drain', c.onDrain);
      }
      progress(received, { state: 'active', started, current: cur.file.rel });
    };

    const onMsg = (m) => {
      if (finished || m.t !== 'eof') return;
      if (!cur) { if (idx >= files.length) return fail(new Error('unexpected eof')); openNext(); }
      const c = cur;
      cur = null;
      idx++;
      // A stream that is ending never emits 'drain': resume the socket ourselves.
      if (c.onDrain) { c.ws.off('drain', c.onDrain); c.onDrain(); }
      if (c.written !== c.file.size) return fail(new Error(`incomplete file ${c.file.rel}`));
      const done = new Promise((res, rej) => {
        c.ws.end(() => {
          if (finished) return res(); // transfer already failed/cancelled; .part was cleaned up
          fs.rename(c.part, c.file.full, (err) => {
            if (err) return finished ? res() : rej(err);
            parts.delete(c.part);
            if (c.file.mtime) {
              const t = new Date(c.file.mtime);
              fs.utimes(c.file.full, t, t, () => res());
            } else res();
          });
        });
      });
      done.catch(() => {}); // surfaced via complete(); never an unhandled rejection
      pending.push(done);
      if (idx === files.length) complete();
    };

    const complete = async () => {
      try {
        await Promise.all(pending);
        finished = true;
        ss.off('chunk', onChunk); ss.off('message', onMsg);
        ss.send({ t: 'done' });
        progress(received, { state: 'done', started, finished: Date.now(), savedTo: savedTop }, true);
        resolve({ dir: destDir, paths: savedTop });
      } catch (e) { fail(e); }
    };

    ss.on('chunk', onChunk);
    ss.on('message', onMsg);
    ss.once('close', () => { if (!finished) fail(new Error('connection closed by sender')); });

    progress(0, { state: 'active', started }, true);
    ss.send({ t: 'accept' });
    if (!files.length) complete();
  });
}

function batchLabel(paths) {
  const first = path.basename(paths[0]);
  return paths.length === 1 ? first : `${first} + ${paths.length - 1} mục khác`;
}

function newTid() { return crypto.randomBytes(8).toString('hex'); }

module.exports = { sendFiles, receiveFiles, collectItems, safeRel, newTid, batchLabel };
