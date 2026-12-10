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

const PART = '.shareanw-part';
function markDisconnect(e) { e.disconnect = true; return e; }
function markFatal(e) { e.fatal = true; return e; }
function markCancel(e) { e.cancel = true; return e; }
function partSize(p) { try { return fs.statSync(p).size; } catch { return 0; } }

// ---------- sender ----------
/**
 * Streams a set of paths over one or more sockets. On a dropped connection the
 * caller retries send() with a fresh socket; the receiver reports how much it
 * already has (accept {done, offset}) and we resume from there.
 */
class FileSender {
  constructor(paths, emit, base, opts = {}) {
    this.paths = paths; this.emit = emit; this.base = base; this.opts = opts;
    this.started = 0;
  }

  async prepare() {
    if (this.items) return;
    this.items = await collectItems(this.paths);
    this.files = this.items.filter((i) => !i.dir);
    this.total = this.files.reduce((a, f) => a + f.size, 0);
    this.label = batchLabel(this.paths);
    this.progress = makeProgress(this.emit, { ...this.base, name: this.label, total: this.total, files: this.files.length });
  }

  async send(ss, ctl = {}) {
    await this.prepare();
    const { files, progress } = this;
    if (!this.started) { this.started = Date.now(); progress(0, { state: 'waiting' }, true); }
    const started = this.started;

    // The receiver can cancel the whole transfer with a {t:'cancel'} message.
    let peerCancel = false;
    const onMsg = (m) => { if (m.t === 'cancel') { peerCancel = true; ss.destroy(); } };
    ss.on('message', onMsg);
    const wrap = (e) => (peerCancel ? markCancel(e) : (ss.closed ? markDisconnect(e) : e));
    try {
      ss.send({ t: 'files', tid: this.base.tid, name: this.label, total: this.total, clip: !!this.opts.clip,
        items: this.items.map(({ rel, size, dir, mtime }) => ({ rel, size, dir, mtime })) });
      let accept;
      try { accept = await ss.waitFor('accept', 5 * 60 * 1000); } catch (e) { throw wrap(e); }

      const startIdx = Math.min(Number(accept.done) || 0, files.length);
      const startOffset = Number(accept.offset) || 0;
      let sent = files.slice(0, startIdx).reduce((a, f) => a + f.size, 0) + startOffset;
      progress(sent, { state: 'active', started }, true);

      for (let i = startIdx; i < files.length; i++) {
        const f = files[i];
        const seek = i === startIdx ? Math.min(startOffset, f.size) : 0;
        const fh = await fsp.open(f.abs, 'r');
        try {
          let pos = seek;
          while (pos < f.size) {
            if (ctl.cancelled) throw new Error('cancelled');
            if (peerCancel) throw markCancel(new Error('cancelled by peer'));
            if (ss.closed) throw markDisconnect(new Error('disconnected'));
            const buf = Buffer.allocUnsafe(Math.min(CHUNK, f.size - pos));
            const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
            if (!bytesRead) throw new Error(`file changed while sending: ${f.rel}`);
            try { await ss.sendChunk(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead)); } catch (e) { throw wrap(e); }
            pos += bytesRead; sent += bytesRead;
            progress(sent, { state: 'active', started, current: f.rel });
          }
        } finally { await fh.close(); }
        ss.send({ t: 'eof' });
      }
      try { await ss.waitFor('done', 5 * 60 * 1000); } catch (e) { throw wrap(e); }
      progress(sent, { state: 'done', started, finished: Date.now() }, true);
      ss.end();
    } finally { ss.off('message', onMsg); }
  }
}

// ---------- receiver ----------
/**
 * Receives a transfer across one or more sockets. Created once per tid; receive()
 * can be called again with a new socket to resume after a drop. Completed files are
 * renamed to their final name; the in-progress file lives in a `.part` that survives
 * disconnects so a reconnect continues from its current size.
 */
class FileReceiver {
  constructor(offer, destDir, emit, base) {
    this.destDir = destDir; this.emit = emit; this.base = base; this.offerName = offer.name;
    fs.mkdirSync(destDir, { recursive: true });
    const items = Array.isArray(offer.items) ? offer.items : [];
    const topMap = new Map(); const taken = new Set(); this.savedTop = [];
    const mapPath = (rel) => {
      const segs = safeRel(rel);
      if (!segs.length) segs.push('file');
      if (!topMap.has(segs[0])) { const u = uniqueName(destDir, segs[0], taken); topMap.set(segs[0], u); this.savedTop.push(path.join(destDir, u)); }
      segs[0] = topMap.get(segs[0]);
      const full = path.join(destDir, ...segs);
      if (!full.startsWith(path.resolve(destDir) + path.sep)) throw markFatal(new Error('unsafe path'));
      return full;
    };
    this.plan = items.map((it) => ({ ...it, size: Number(it.size) || 0, full: mapPath(it.rel) }));
    for (const d of this.plan.filter((p) => p.dir)) fs.mkdirSync(d.full, { recursive: true });
    this.files = this.plan.filter((p) => !p.dir);
    this.total = this.files.reduce((a, f) => a + f.size, 0);
    this.progress = makeProgress(emit, { ...base, name: offer.name, total: this.total, files: this.files.length });
    this.doneForever = false;
  }

  /** files already fully on disk (final name exists), and the current file's partial size */
  _resume() {
    let i = 0;
    while (i < this.files.length && fs.existsSync(this.files[i].full)) i++;
    const offset = i < this.files.length ? partSize(this.files[i].full + PART) : 0;
    return { done: i, offset };
  }

  cleanup() {
    for (const f of this.files) fs.rm(f.full + PART, { force: true }, () => {});
  }

  receive(ss) {
    return new Promise((resolve, reject) => {
      const { files, progress } = this;
      const { done: startIdx, offset } = this._resume();
      // Pin the partial file to exactly `offset` bytes so the resumed stream never duplicates.
      if (startIdx < files.length && offset > 0) { try { fs.truncateSync(files[startIdx].full + PART, offset); } catch { /* fresh */ } }

      let idx = startIdx;
      let cur = null; // { ws, written, part, file, onDrain }
      let received = files.slice(0, startIdx).reduce((a, f) => a + f.size, 0) + offset;
      const started = Date.now();
      let settled = false;
      const pending = [];
      this.live = true;

      const cleanupListeners = () => { this.live = false; ss.off('chunk', onChunk); ss.off('message', onMsg); ss.off('close', onClose); };

      const endCancelled = (notifyPeer) => { // the user cancelled (here or on the sender): drop .part, report cancelled
        if (settled) return; settled = true;
        cleanupListeners();
        if (notifyPeer) { try { ss.send({ t: 'cancel' }); } catch { /* socket gone */ } }
        if (cur) { try { cur.ws.destroy(); } catch { /* ignore */ } }
        this.cleanup();
        progress(received, { state: 'cancelled', error: 'cancelled' }, true);
        if (notifyPeer) {
          // Close gracefully so the cancel message is delivered before the socket goes away:
          // an immediate destroy() resets the connection (notably on Windows), the peer never
          // sees {t:'cancel'}, mistakes it for a network drop and tries to resume.
          ss.socket.resume?.();
          try { ss.end(); } catch { /* ignore */ }
          setTimeout(() => ss.destroy(), 500).unref?.();
        } else {
          ss.destroy();
        }
        reject(markCancel(new Error('cancelled')));
      };
      this._cancelNow = () => endCancelled(true);

      const openCur = () => {
        const f = files[idx];
        fs.mkdirSync(path.dirname(f.full), { recursive: true });
        const part = f.full + PART;
        const resuming = idx === startIdx && offset > 0;
        const ws = fs.createWriteStream(part, resuming ? { flags: 'a' } : { flags: 'w' });
        ws.on('error', (e) => fatal(e));
        cur = { ws, written: resuming ? offset : 0, part, file: f, onDrain: null };
      };

      const fatal = (err) => { // protocol/corruption/disk error: give up and remove .part
        if (settled) return; settled = true;
        cleanupListeners();
        if (cur) { try { cur.ws.destroy(); } catch { /* ignore */ } }
        this.cleanup();
        progress(received, { state: 'failed', error: String(err?.message || err) }, true);
        ss.destroy();
        reject(markFatal(err));
      };

      const onClose = () => { // network drop: keep .part, let the caller resume later
        if (settled) return; settled = true;
        cleanupListeners();
        if (cur && cur.onDrain) { cur.ws.off('drain', cur.onDrain); ss.socket.resume?.(); }
        if (cur) cur.ws.end(); // flush partial bytes to disk for the next attempt
        progress(received, { state: 'reconnecting' }, true);
        reject(markDisconnect(new Error('connection dropped')));
      };

      const onChunk = (chunk) => {
        if (settled) return;
        if (!cur) { if (idx >= files.length) return fatal(new Error('unexpected data')); openCur(); }
        cur.written += chunk.length; received += chunk.length;
        if (cur.written > cur.file.size) return fatal(new Error('size mismatch'));
        if (!cur.ws.write(chunk) && !cur.onDrain) {
          const c = cur; ss.socket.pause();
          c.onDrain = () => { c.onDrain = null; ss.socket.resume(); };
          c.ws.once('drain', c.onDrain);
        }
        progress(received, { state: 'active', started, current: cur.file.rel });
      };

      const onMsg = (m) => {
        if (settled) return;
        if (m.t === 'cancel') return endCancelled(false);
        if (m.t !== 'eof') return;
        if (!cur) { if (idx >= files.length) return fatal(new Error('unexpected eof')); openCur(); }
        const c = cur; cur = null; idx++;
        if (c.onDrain) { c.ws.off('drain', c.onDrain); c.onDrain(); }
        if (c.written !== c.file.size) return fatal(new Error(`incomplete file ${c.file.rel}`));
        const p = new Promise((res, rej) => {
          c.ws.end(() => {
            fs.rename(c.part, c.file.full, (err) => {
              if (err) return rej(err);
              if (c.file.mtime) { const t = new Date(c.file.mtime); fs.utimes(c.file.full, t, t, () => res()); } else res();
            });
          });
        });
        p.catch(() => {});
        pending.push(p);
        if (idx === files.length) complete();
      };

      const complete = async () => {
        try {
          await Promise.all(pending);
          if (settled) return; settled = true;
          this.doneForever = true;
          cleanupListeners();
          ss.send({ t: 'done' });
          progress(received, { state: 'done', started, finished: Date.now(), savedTo: this.savedTop }, true);
          resolve({ dir: this.destDir, paths: this.savedTop });
        } catch (e) { fatal(e); }
      };

      ss.on('chunk', onChunk);
      ss.on('message', onMsg);
      ss.on('close', onClose);

      progress(received, { state: 'active', started }, true);
      ss.send({ t: 'accept', done: startIdx, offset });
      if (idx === files.length) complete();
    });
  }
}

function batchLabel(paths) {
  const first = path.basename(paths[0]);
  return paths.length === 1 ? first : `${first} + ${paths.length - 1} mục khác`;
}

function newTid() { return crypto.randomBytes(8).toString('hex'); }

module.exports = { FileSender, FileReceiver, collectItems, safeRel, newTid, batchLabel };
