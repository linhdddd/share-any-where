'use strict';
/**
 * Encrypted, length-prefixed framing over a TCP socket.
 *
 * Wire format (both phases): [u32 BE length][payload]
 *  - Handshake phase: payload is plaintext JSON (hello messages).
 *  - Secure phase:    payload is AES-256-GCM(ciphertext || 16-byte tag),
 *                     nonce = 4 zero bytes || u64 BE frame counter (per direction).
 *                     Plaintext = [1 byte type][body]; type 1 = JSON, type 2 = binary chunk.
 *
 * Key agreement: static X25519 (identity, authenticates the peer) + ephemeral X25519
 * (forward secrecy), mixed through HKDF-SHA256 with both random nonces.
 */
const crypto = require('crypto');
const { EventEmitter } = require('events');

const MAX_FRAME = 64 * 1024 * 1024;
const T_JSON = 1;
const T_CHUNK = 2;
const PROTO = 'shareanw-v1';

// ---------- key helpers ----------
function generateIdentityKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    pub: publicKey.export({ format: 'jwk' }).x, // base64url, 32 bytes raw
    priv: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

function pubFromB64(x) {
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });
}

function dh(privKey, pubB64) {
  return crypto.diffieHellman({ privateKey: privKey, publicKey: pubFromB64(pubB64) });
}

function b64u(buf) { return Buffer.from(buf).toString('base64url'); }
function unb64u(s) { return Buffer.from(String(s || ''), 'base64url'); }

/** 6-digit code both screens show; differs on every attempt and if anyone is in the middle. */
function pairingCode(c, s) {
  const h = crypto.createHash('sha256')
    .update(PROTO + '|pair|')
    .update(unb64u(c.pub)).update(unb64u(s.pub))
    .update(unb64u(c.epub)).update(unb64u(s.epub))
    .update(unb64u(c.nonce)).update(unb64u(s.nonce))
    .digest();
  return String(h.readUInt32BE(0) % 1000000).padStart(6, '0');
}

function deriveKeys(staticShared, ephShared, c, s) {
  const ikm = Buffer.concat([staticShared, ephShared]);
  const salt = Buffer.concat([unb64u(c.nonce), unb64u(s.nonce)]);
  const info = Buffer.concat([Buffer.from(PROTO), unb64u(c.pub), unb64u(s.pub), unb64u(c.epub), unb64u(s.epub)]);
  const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 64));
  return { c2s: okm.subarray(0, 32), s2c: okm.subarray(32, 64) };
}

// ---------- framed socket ----------
class SecureSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.bufs = [];
    this.buffered = 0;
    this.sendKey = null;
    this.recvKey = null;
    this.sendCtr = 0n;
    this.recvCtr = 0n;
    this.closed = false;
    this._rawWaiters = [];
    this._rawQueue = [];
    this._hold = false; // stop parsing after a plaintext frame until keys are set / next read

    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('error', (e) => this._close(e));
    socket.on('close', () => this._close());
  }

  get remoteAddress() { return (this.socket.remoteAddress || '').replace(/^::ffff:/, ''); }

  _close(err) {
    if (this.closed) return;
    this.closed = true;
    for (const w of this._rawWaiters) w.reject(err || new Error('connection closed'));
    this._rawWaiters = [];
    this.emit('close', err);
  }

  destroy() { this.socket.destroy(); this._close(); }

  end() { this.socket.end(); }

  _onData(d) {
    this.bufs.push(d);
    this.buffered += d.length;
    this._pump();
  }

  _pump() {
    try {
      while (!this._hold && this.buffered >= 4) {
        const head = this._peek(4);
        const len = head.readUInt32BE(0);
        if (len > MAX_FRAME) throw new Error('frame too large');
        if (this.buffered < 4 + len) break;
        this._take(4);
        this._handleFrame(this._take(len));
        if (this.closed) return;
      }
    } catch (e) {
      if (this.listenerCount('error')) this.emit('error', e);
      this.destroy();
    }
  }

  _peek(n) {
    if (this.bufs[0].length >= n) return this.bufs[0].subarray(0, n);
    return Buffer.concat(this.bufs).subarray(0, n);
  }

  _take(n) {
    if (this.bufs[0].length === n) { this.buffered -= n; return this.bufs.shift(); }
    if (this.bufs[0].length > n) {
      const out = this.bufs[0].subarray(0, n);
      this.bufs[0] = this.bufs[0].subarray(n);
      this.buffered -= n;
      return out;
    }
    const all = Buffer.concat(this.bufs);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.bufs = rest.length ? [rest] : [];
    this.buffered -= n;
    return out;
  }

  _handleFrame(payload) {
    if (!this.recvKey) {
      const msg = JSON.parse(payload.toString('utf8'));
      this._hold = true;
      const w = this._rawWaiters.shift();
      if (w) w.resolve(msg); else this._rawQueue.push(msg);
      return;
    }
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(this.recvCtr++, 4);
    const tag = payload.subarray(payload.length - 16);
    const ct = payload.subarray(0, payload.length - 16);
    const dec = crypto.createDecipheriv('aes-256-gcm', this.recvKey, nonce);
    dec.setAuthTag(tag);
    const pt = Buffer.concat([dec.update(ct), dec.final()]); // throws on tamper
    const type = pt[0];
    const body = pt.subarray(1);
    if (type === T_JSON) this.emit('message', JSON.parse(body.toString('utf8')));
    else if (type === T_CHUNK) this.emit('chunk', body);
  }

  /** Wait for next plaintext handshake frame. */
  readRaw(timeoutMs = 15000) {
    if (this._hold && !this._rawQueue.length) { this._hold = false; setImmediate(() => this._pump()); }
    if (this._rawQueue.length) return Promise.resolve(this._rawQueue.shift());
    if (this.closed) return Promise.reject(new Error('connection closed'));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('handshake timeout')), timeoutMs);
      this._rawWaiters.push({
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
    });
  }

  writeRaw(obj) {
    const body = Buffer.from(JSON.stringify(obj));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    this.socket.write(Buffer.concat([head, body]));
  }

  setKeys(sendKey, recvKey) {
    this.sendKey = sendKey; this.recvKey = recvKey;
    this._hold = false;
    setImmediate(() => this._pump()); // decrypt anything that arrived together with the hello
  }

  _writeSecure(type, body) {
    if (this.closed) throw new Error('connection closed');
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(this.sendCtr++, 4);
    const c = crypto.createCipheriv('aes-256-gcm', this.sendKey, nonce);
    const ct1 = c.update(Buffer.from([type]));
    const ct2 = c.update(body);
    const ct3 = c.final();
    const tag = c.getAuthTag();
    const len = ct1.length + ct2.length + ct3.length + 16;
    const head = Buffer.alloc(4);
    head.writeUInt32BE(len);
    // single write keeps frames atomic
    return this.socket.write(Buffer.concat([head, ct1, ct2, ct3, tag]));
  }

  send(obj) { return this._writeSecure(T_JSON, Buffer.from(JSON.stringify(obj))); }

  /** Send binary chunk, resolving once the socket can take more (backpressure). */
  sendChunk(buf) {
    const ok = this._writeSecure(T_CHUNK, buf);
    if (ok) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onDrain = () => { cleanup(); resolve(); };
      const onClose = () => { cleanup(); reject(new Error('connection closed')); };
      const cleanup = () => { this.socket.off('drain', onDrain); this.off('close', onClose); };
      this.socket.on('drain', onDrain);
      this.on('close', onClose);
    });
  }

  /** Wait for a specific JSON message type. */
  waitFor(type, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const t = timeoutMs ? setTimeout(() => { cleanup(); reject(new Error(`timeout waiting for ${type}`)); }, timeoutMs) : null;
      const onMsg = (m) => {
        if (m.t === type) { cleanup(); resolve(m); }
        else if (m.t === 'error' || m.t === 'reject') { cleanup(); reject(new Error(m.reason || m.t)); }
      };
      const onClose = () => { cleanup(); reject(new Error('connection closed')); };
      const cleanup = () => { if (t) clearTimeout(t); this.off('message', onMsg); this.off('close', onClose); };
      this.on('message', onMsg);
      this.on('close', onClose);
    });
  }
}

// ---------- handshakes ----------
function makeHello(identity, purpose) {
  const eph = crypto.generateKeyPairSync('x25519');
  return {
    eph,
    hello: {
      t: 'hello', proto: PROTO, purpose,
      id: identity.id, name: identity.name, platform: identity.platform, port: identity.port,
      pub: identity.pub,
      epub: eph.publicKey.export({ format: 'jwk' }).x,
      nonce: b64u(crypto.randomBytes(32)),
    },
  };
}

function validHello(h) {
  return h && h.t === 'hello' && h.proto === PROTO && typeof h.id === 'string' &&
    unb64u(h.pub).length === 32 && unb64u(h.epub).length === 32 && unb64u(h.nonce).length === 32;
}

/**
 * Client side. `expectedPub` (if set) must match server's static key (already paired).
 * Returns { ss, peer, code }.
 */
async function clientHandshake(socket, identity, purpose, expectedPub) {
  const ss = new SecureSocket(socket);
  const { eph, hello } = makeHello(identity, purpose);
  ss.writeRaw(hello);
  const sh = await ss.readRaw();
  if (sh.t === 'reject') { ss.destroy(); throw new Error(sh.reason || 'rejected'); }
  if (!validHello(sh)) { ss.destroy(); throw new Error('bad server hello'); }
  if (expectedPub && sh.pub !== expectedPub) { ss.destroy(); throw new Error('peer key mismatch (device was reset or impersonated) — pair again'); }
  if (purpose === 'info') { ss.destroy(); return { ss: null, peer: sh }; }

  const keys = deriveKeys(dh(identity.privKey, sh.pub), dh(eph.privateKey, sh.epub), hello, sh);
  ss.setKeys(keys.c2s, keys.s2c);
  return { ss, peer: sh, code: pairingCode(hello, sh) };
}

/**
 * Server side. `authorize(clientHello)` returns { ok, reason }.
 * Returns { ss, peer, purpose, code } or null for info probes.
 */
async function serverHandshake(socket, identity, authorize) {
  const ss = new SecureSocket(socket);
  const ch = await ss.readRaw();
  if (!validHello(ch)) { ss.destroy(); throw new Error('bad client hello'); }
  const auth = authorize(ch);
  if (!auth.ok) { ss.writeRaw({ t: 'reject', reason: auth.reason }); ss.end(); return null; }

  const { eph, hello } = makeHello(identity, ch.purpose);
  ss.writeRaw(hello);
  if (ch.purpose === 'info') { ss.end(); return null; }

  const keys = deriveKeys(dh(identity.privKey, ch.pub), dh(eph.privateKey, ch.epub), ch, hello);
  ss.setKeys(keys.s2c, keys.c2s);
  return { ss, peer: ch, purpose: ch.purpose, code: pairingCode(ch, hello) };
}

module.exports = {
  SecureSocket, generateIdentityKeys, clientHandshake, serverHandshake, PROTO,
};
