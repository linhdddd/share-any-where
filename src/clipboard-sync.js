'use strict';
/**
 * Watches the OS clipboard and applies remote clipboard items without echo loops.
 * Uses Electron's async (W3C-style) clipboard API: read()/readText()/write()/has().
 */
const crypto = require('crypto');
const { clipboard, ClipboardItem } = require('electron');

const POLL_MS = 500;
const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');

class ClipboardSync {
  constructor({ onLocalChange }) {
    this.onLocalChange = onLocalChange;
    this.last = undefined;
    this.timer = null;
    this.busy = false;
  }

  /** -> { sig, clip } or { sig: null } */
  async _current() {
    let text = '';
    try { text = await clipboard.readText(); } catch { /* no text */ }
    if (text) return { sig: 't:' + sha1(text), clip: { kind: 'text', data: text } };
    if (await clipboard.has('image/png').catch(() => false)) {
      for (const item of await clipboard.read()) {
        if (!item.types.includes('image/png')) continue;
        const blob = await item.getType('image/png');
        const buf = Buffer.from(await blob.arrayBuffer());
        if (buf.length) return { sig: 'i:' + sha1(buf), clip: { kind: 'image', data: buf.toString('base64') } };
      }
    }
    return { sig: null };
  }

  async start() {
    if (this.timer) return;
    // Don't push whatever was already on the clipboard when sync is turned on.
    try { this.last = (await this._current()).sig; } catch { this.last = null; }
    this.timer = setInterval(() => this._tick(), POLL_MS);
  }

  async _tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const cur = await this._current();
      if (cur.sig && cur.sig !== this.last) {
        this.last = cur.sig;
        this.onLocalChange(cur.clip);
      }
    } catch { /* clipboard locked by another app (Windows) — try next tick */ }
    finally { this.busy = false; }
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  /** Current clipboard content for "send now". */
  async snapshot() {
    const cur = await this._current();
    if (cur.sig) this.last = cur.sig;
    return cur.clip || null;
  }

  /** Write a remote item and remember its signature so we don't send it back. */
  async apply(clip) {
    this.busy = true; // keep the poller from racing our write
    try {
      if (clip.kind === 'text' && typeof clip.data === 'string') {
        await clipboard.writeText(clip.data);
      } else if (clip.kind === 'image' && typeof clip.data === 'string') {
        const buf = Buffer.from(clip.data, 'base64');
        if (!buf.length) return false;
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([buf], { type: 'image/png' }) })]);
      } else return false;
      // The OS may re-encode images; remember what it actually holds now.
      this.last = (await this._current()).sig;
      return true;
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { ClipboardSync };
