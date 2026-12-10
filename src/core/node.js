'use strict';
/**
 * ShareNode: everything except UI and OS clipboard access.
 * Events:
 *   'devices'          (list)                         device list changed
 *   'pair-request'     { reqId, id, name, platform, code }
 *   'pair-request-end' { reqId }
 *   'pair-outgoing'    { id, name, code }             show code while waiting for the other side
 *   'pair-result'      { id, ok, error? }
 *   'clipboard'        { from, clip }
 *   'transfer'         progress object
 *   'transfer-request' { tid, from, name, total, files }
 *   'log'              string
 */
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Store } = require('./store');
const { Discovery, DISCOVERY_PORT, localAddresses } = require('./discovery');
const { clientHandshake, serverHandshake } = require('./secure-channel');
const { FileSender, FileReceiver, newTid, batchLabel, collectItems } = require('./transfer');

const TCP_PORT = 47821;
const ONLINE_MS = 9000;
const PROBE_MS = 6000;
const MAX_CLIP = 40 * 1024 * 1024;

const platformName = () => ({ darwin: 'mac', win32: 'windows', linux: 'linux' }[process.platform] || process.platform);

function connect(host, port, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); reject(new Error(`timeout connecting to ${host}:${port}`)); }, timeout);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

class ShareNode extends EventEmitter {
  constructor({ dataDir, tcpPort = TCP_PORT, discoveryPort = DISCOVERY_PORT, discovery = true } = {}) {
    super();
    this.store = new Store(dataDir);
    this.wantPort = tcpPort;
    this.discoveryPort = discoveryPort;
    this.useDiscovery = discovery;
    this.port = 0;
    this.seen = new Map();          // id -> { id, name, platform, addr, port, lastSeen }
    this.manual = new Map();        // id -> { addr, port }  (added by IP, not paired)
    this.links = new Map();         // peerId -> Promise<SecureSocket>
    this.pendingPairs = new Map();  // reqId -> { ss, peer }
    this.pendingTransfers = new Map(); // tid -> { ss, offer, peerId }
    this.activeTransfers = new Map();  // tid -> { ctl, ss }
    this.outgoingPair = null;
    this.clipInbox = path.join(os.tmpdir(), 'ShareAnw-clip');
    this.clipFilesCap = 300 * 1024 * 1024; // don't auto-ship huge copies over the network
    this.incoming = new Map();          // tid -> { receiver, peerId, timer } (survives a drop, for resume)
    this.resumeWindowMs = 2 * 60 * 1000; // how long to keep retrying/holding a dropped transfer
  }

  // ---------- identity ----------
  get identity() {
    const i = this.store.identity;
    return { id: i.id, name: i.name, pub: i.pub, privKey: this.store.privKey, platform: platformName(), port: this.port };
  }
  get settings() { return this.store.settings; }
  info() {
    const i = this.identity;
    return { id: i.id, name: i.name, platform: i.platform, port: this.port, addresses: localAddresses(), fingerprint: i.pub.slice(0, 12) };
  }

  // ---------- lifecycle ----------
  async start() {
    this.server = net.createServer((sock) => this._onIncoming(sock));
    this.port = await new Promise((resolve, reject) => {
      const tryListen = (p) => {
        this.server.once('error', (e) => {
          if (e.code === 'EADDRINUSE' && p !== 0) { this.emit('log', `port ${p} busy, using random port`); tryListen(0); }
          else reject(e);
        });
        this.server.listen(p, '0.0.0.0', () => resolve(this.server.address().port));
      };
      tryListen(this.wantPort);
    });

    if (this.useDiscovery) {
      this.discovery = new Discovery(() => ({ id: this.identity.id, name: this.identity.name, platform: this.identity.platform, port: this.port }), this.discoveryPort);
      this.discovery.on('device', (d) => this._sawDevice(d));
      this.discovery.on('warn', (m) => this.emit('log', m));
      this.discovery.start();
    }
    this.probeTimer = setInterval(() => this._probeAll(), PROBE_MS);
    this.tickTimer = setInterval(() => this._emitDevices(), 3000);
    setTimeout(() => this._probeAll(), 300);
    return this.port;
  }

  stop() {
    clearInterval(this.probeTimer);
    clearInterval(this.tickTimer);
    this.discovery?.stop();
    for (const p of this.links.values()) p.then((ss) => ss.destroy()).catch(() => {});
    this.server?.close();
  }

  // ---------- devices ----------
  _sawDevice(d) {
    const prev = this.seen.get(d.id);
    this.seen.set(d.id, { ...prev, ...d, lastSeen: Date.now() });
    this.store.updatePeerAddr(d.id, d.addr, d.port, d.name);
    if (!prev || Date.now() - prev.lastSeen > ONLINE_MS || prev.name !== d.name) this._emitDevices();
  }

  listDevices() {
    const now = Date.now();
    const out = new Map();
    for (const d of this.seen.values()) {
      out.set(d.id, { id: d.id, name: d.name, platform: d.platform, addr: d.addr, port: d.port, online: now - d.lastSeen < ONLINE_MS, paired: false });
    }
    for (const p of Object.values(this.store.peers)) {
      const s = out.get(p.id);
      out.set(p.id, { ...(s || { id: p.id, name: p.name, platform: p.platform, addr: p.addr, port: p.port, online: false }), paired: true, name: s?.name || p.name });
    }
    for (const d of out.values()) if (!d.online && !d.paired && !this.manual.has(d.id) && now - (this.seen.get(d.id)?.lastSeen || 0) > 60000) out.delete(d.id);
    return [...out.values()].sort((a, b) => (b.paired - a.paired) || (b.online - a.online) || a.name.localeCompare(b.name));
  }

  _emitDevices() { this.emit('devices', this.listDevices()); }

  _target(id) {
    const s = this.seen.get(id);
    const p = this.store.peers[id];
    if (s && Date.now() - s.lastSeen < ONLINE_MS) return { addr: s.addr, port: s.port };
    if (p) return { addr: p.addr, port: p.port };
    if (s) return { addr: s.addr, port: s.port };
    throw new Error('unknown device');
  }

  /** Add a device by IP (when broadcast is blocked, e.g. different subnets / VPN). */
  async addByAddress(host, port = TCP_PORT) {
    const sock = await connect(host, port);
    const { peer } = await clientHandshake(sock, this.identity, 'info');
    if (peer.id === this.identity.id) throw new Error('that is this device');
    this.manual.set(peer.id, { addr: host, port: Number(peer.port) || port });
    this._sawDevice({ id: peer.id, name: peer.name, platform: peer.platform, addr: host, port: Number(peer.port) || port });
    return { id: peer.id, name: peer.name };
  }

  async _probeAll() {
    const now = Date.now();
    const targets = new Map();
    for (const p of Object.values(this.store.peers)) targets.set(p.id, { addr: p.addr, port: p.port });
    for (const [id, m] of this.manual) targets.set(id, m);
    await Promise.all([...targets].map(async ([id, t]) => {
      const s = this.seen.get(id);
      if (s && now - s.lastSeen < PROBE_MS || !t.addr) return; // discovery already covers it
      try {
        const sock = await connect(t.addr, t.port, 2500);
        const { peer } = await clientHandshake(sock, this.identity, 'info');
        if (peer.id !== id) return;
        this._sawDevice({ id, name: peer.name, platform: peer.platform, addr: t.addr, port: Number(peer.port) || t.port });
      } catch { /* offline */ }
    }));
  }

  // ---------- incoming connections ----------
  async _onIncoming(sock) {
    sock.on('error', () => {});
    let res;
    try {
      res = await serverHandshake(sock, this.identity, (h) => this._authorize(h));
    } catch (e) {
      sock.destroy();
      return;
    }
    if (!res) return; // info probe or rejected
    const { ss, peer, purpose, code } = res;
    const addr = ss.remoteAddress;

    if (purpose === 'pair') {
      const reqId = newTid();
      this.pendingPairs.set(reqId, { ss, peer: { ...peer, addr, port: Number(peer.port) } });
      ss.on('close', () => {
        if (this.pendingPairs.delete(reqId)) this.emit('pair-request-end', { reqId });
      });
      this.emit('pair-request', { reqId, id: peer.id, name: peer.name, platform: peer.platform, addr, code });
      return;
    }

    // session from a paired peer
    this.store.updatePeerAddr(peer.id, addr, Number(peer.port), peer.name);
    this._sawDevice({ id: peer.id, name: peer.name, platform: peer.platform, addr, port: Number(peer.port) });
    ss.on('message', (m) => this._onSessionMessage(peer.id, ss, m));
    ss.on('error', () => {});
  }

  _authorize(h) {
    if (h.id === this.identity.id) return { ok: false, reason: 'self' };
    if (h.purpose === 'info') return { ok: true };
    if (h.purpose === 'pair') {
      if (this.pendingPairs.size >= 3) return { ok: false, reason: 'busy' };
      return { ok: true };
    }
    if (h.purpose === 'session') {
      const p = this.store.peers[h.id];
      if (!p) return { ok: false, reason: 'not paired' };
      if (p.pub !== h.pub) return { ok: false, reason: 'key mismatch' };
      return { ok: true };
    }
    return { ok: false, reason: 'bad purpose' };
  }

  _onSessionMessage(peerId, ss, m) {
    switch (m.t) {
      case 'clip':
        if (this.settings.clipboardSync) this.emit('clipboard', { from: peerId, clip: m.clip });
        break;
      case 'unpair':
        this.store.removePeer(peerId);
        this._dropLink(peerId);
        this._emitDevices();
        this.emit('log', `${m.name || peerId} unpaired`);
        break;
      case 'files':
        this._onOffer(peerId, ss, m);
        break;
      case 'ping':
        ss.send({ t: 'pong' });
        break;
      default:
        if (typeof m.t === 'string' && m.t.startsWith('ik.')) this.emit('input', { from: peerId, msg: m });
    }
  }

  /** Send a KVM control message to a paired peer over the persistent session link. */
  async sendInput(peerId, msg) {
    const ss = await this._link(peerId);
    ss.send(msg);
  }

  _onOffer(peerId, ss, offer) {
    const files = (offer.items || []).filter((i) => !i.dir).length;
    const name = this.store.peers[peerId]?.name || 'device';
    const tid = offer.tid || ('in-' + newTid());

    // A re-offer with the same tid is a reconnect: resume the held receiver on the new socket.
    const held = this.incoming.get(tid);
    if (held) { clearTimeout(held.timer); held.timer = null; this.emit('log', `transfer ${tid}: resuming`); return this._attach(held, ss); }

    // Clipboard files are a paste action: always auto-receive into the clip inbox.
    if (offer.clip) return this._startReceive(tid, peerId, ss, offer, true);
    if (this.settings.autoAccept) return this._startReceive(tid, peerId, ss, offer, false);

    this.pendingTransfers.set(tid, { ss, offer, peerId });
    ss.once('close', () => {
      if (this.pendingTransfers.delete(tid)) this.emit('transfer', { tid, direction: 'in', peerId, peerName: name, name: offer.name, total: offer.total, bytes: 0, files, state: 'cancelled' });
    });
    this.emit('transfer-request', { tid, from: peerId, fromName: name, name: offer.name, total: offer.total, files });
    this.emit('transfer', { tid, direction: 'in', peerId, peerName: name, name: offer.name, total: offer.total, bytes: 0, files, state: 'waiting' });
  }

  respondTransfer(tid, accept) {
    const p = this.pendingTransfers.get(tid);
    if (!p) return;
    this.pendingTransfers.delete(tid);
    if (!accept) {
      p.ss.send({ t: 'reject', reason: 'declined' });
      p.ss.end();
      this.emit('transfer', { tid, direction: 'in', peerId: p.peerId, name: p.offer.name, total: p.offer.total, bytes: 0, state: 'declined' });
      return;
    }
    this._startReceive(tid, p.peerId, p.ss, p.offer, false);
  }

  _startReceive(tid, peerId, ss, offer, clip) {
    const base = { tid, direction: 'in', peerId, peerName: this.store.peers[peerId]?.name, clip };
    const emit = (p) => this.emit('transfer', p);
    // Clipboard files land in a fresh subfolder of the clip inbox so a paste gets exactly this set.
    const dest = clip ? path.join(this.clipInbox, String(Date.now())) : this.settings.downloadDir;
    let receiver;
    try { receiver = new FileReceiver(offer, dest, emit, base); }
    catch (e) { this.emit('log', `receive rejected: ${e.message}`); ss.destroy(); return; }
    const entry = { receiver, peerId, clip, cancelled: false, timer: null };
    this.incoming.set(tid, entry);
    this._attach(entry, ss);
  }

  /** Drive a receiver over one socket; on a drop hold it for the resume window, else finish. */
  _attach(entry, ss) {
    const tid = [...this.incoming].find(([, v]) => v === entry)?.[0];
    this.activeTransfers.set(tid, { ss, ctl: null }); // incoming cancel goes through entry.cancelled + ss.destroy()
    entry.receiver.receive(ss)
      .then((res) => {
        this.incoming.delete(tid); this.activeTransfers.delete(tid);
        if (entry.clip && res?.paths?.length) this.emit('clipboard-files-in', { from: entry.peerId, paths: res.paths });
      })
      .catch((e) => {
        this.activeTransfers.delete(tid);
        if (e?.disconnect && !entry.cancelled) {
          // Keep the partial files and wait for the sender to reconnect with the same tid.
          entry.timer = setTimeout(() => {
            if (this.incoming.delete(tid)) { entry.receiver.cleanup(); this.emit('transfer', { ...entry.receiver.base, state: 'failed', error: 'timed out', bytes: 0, total: entry.receiver.total }); }
          }, this.resumeWindowMs);
        } else {
          this.incoming.delete(tid);
          if (!e?.fatal) this.emit('log', `receive failed: ${e.message}`);
        }
      });
  }

  // ---------- pairing ----------
  async pair(id) {
    const t = this._target(id);
    const sock = await connect(t.addr, t.port);
    const { ss, peer, code } = await clientHandshake(sock, this.identity, 'pair');
    this.outgoingPair = { ss, id };
    this.emit('pair-outgoing', { id: peer.id, name: peer.name, code });
    try {
      await ss.waitFor('pair-ok', 3 * 60 * 1000);
      this.store.addPeer({ id: peer.id, name: peer.name, platform: peer.platform, pub: peer.pub, addr: t.addr, port: Number(peer.port) || t.port });
      ss.end();
      this._emitDevices();
      this.emit('pair-result', { id: peer.id, ok: true });
      return true;
    } catch (e) {
      ss.destroy();
      this.emit('pair-result', { id: peer.id, ok: false, error: e.message === 'connection closed' ? 'cancelled' : e.message });
      return false;
    } finally {
      this.outgoingPair = null;
    }
  }

  cancelPair() { this.outgoingPair?.ss.destroy(); }

  respondPair(reqId, accept) {
    const p = this.pendingPairs.get(reqId);
    if (!p) return false;
    this.pendingPairs.delete(reqId);
    if (accept) {
      this.store.addPeer({ id: p.peer.id, name: p.peer.name, platform: p.peer.platform, pub: p.peer.pub, addr: p.peer.addr, port: p.peer.port });
      this._dropLink(p.peer.id);
      p.ss.send({ t: 'pair-ok' });
      this._emitDevices();
      this.emit('pair-result', { id: p.peer.id, ok: true });
    } else {
      p.ss.send({ t: 'reject', reason: 'declined' });
    }
    p.ss.end();
    return true;
  }

  async unpair(id) {
    try {
      const ss = await Promise.race([this._link(id), new Promise((_, rej) => setTimeout(() => rej(new Error('t')), 1500))]);
      ss.send({ t: 'unpair', name: this.identity.name });
    } catch { /* offline: they will be rejected next time anyway */ }
    this.store.removePeer(id);
    this._dropLink(id);
    this._emitDevices();
  }

  // ---------- session links ----------
  async _openSession(id) {
    const peer = this.store.peers[id];
    if (!peer) throw new Error('not paired');
    const t = this._target(id);
    const sock = await connect(t.addr, t.port);
    const { ss } = await clientHandshake(sock, this.identity, 'session', peer.pub);
    ss.on('error', () => {});
    return ss;
  }

  _link(id) {
    const existing = this.links.get(id);
    if (existing) return existing;
    const p = this._openSession(id).then((ss) => {
      ss.on('close', () => { if (this.links.get(id) === p) this.links.delete(id); });
      return ss;
    });
    p.catch(() => { if (this.links.get(id) === p) this.links.delete(id); });
    this.links.set(id, p);
    return p;
  }

  _dropLink(id) {
    const p = this.links.get(id);
    this.links.delete(id);
    p?.then((ss) => ss.destroy()).catch(() => {});
  }

  // ---------- clipboard ----------
  async broadcastClipboard(clip) {
    if (!this.settings.clipboardSync) return;
    const size = (clip.data || '').length;
    if (size > MAX_CLIP) { this.emit('log', 'clipboard item too large to sync'); return; }
    const online = this.listDevices().filter((d) => d.paired && d.online);
    await Promise.all(online.map(async (d) => {
      try {
        const ss = await this._link(d.id);
        ss.send({ t: 'clip', clip });
      } catch (e) {
        this.emit('log', `clipboard → ${d.name}: ${e.message}`);
      }
    }));
  }

  // ---------- files ----------
  sendFiles(id, paths, opts = {}) {
    const tid = (opts.clip ? 'clip-out-' : 'out-') + newTid();
    const ctl = { cancelled: false };
    const peerName = this.store.peers[id]?.name;
    const base = { tid, direction: 'out', peerId: id, peerName, clip: !!opts.clip };
    const emit = (p) => this.emit('transfer', p);
    const entry = { ctl, ss: null };
    this.activeTransfers.set(tid, entry);
    const sender = new FileSender(paths, emit, base, opts);
    (async () => {
      // Resume loop: a dropped connection isn't fatal — reconnect and continue from
      // where the receiver got to, until it succeeds, is cancelled, or the window elapses.
      const deadline = Date.now() + this.resumeWindowMs;
      let attempt = 0;
      for (;;) {
        let ss = null;
        try {
          ss = await this._openSession(id);
          entry.ss = ss;
          if (ctl.cancelled) throw new Error('cancelled');
          await sender.send(ss, ctl);
          break; // success
        } catch (e) {
          ss?.destroy();
          if (ctl.cancelled || e?.cancel) { emit({ ...base, name: sender.label || batchLabel(paths), state: 'cancelled', error: 'cancelled', bytes: 0, total: sender.total || 0 }); break; }
          const canRetry = (e?.disconnect || /ECONN|EPIPE|closed|timed out|disconnect|offline|no route/i.test(e?.message || '')) && Date.now() < deadline;
          if (canRetry) {
            attempt++;
            emit({ ...base, name: sender.label || batchLabel(paths), total: sender.total || 0, state: 'reconnecting', attempt });
            this.emit('log', `transfer ${tid}: reconnecting (attempt ${attempt})…`);
            await new Promise((r) => setTimeout(r, Math.min(1000 * attempt, 5000)));
            continue;
          }
          emit({ ...base, name: sender.label || batchLabel(paths), state: 'failed', error: e.message, bytes: 0, total: sender.total || 0 });
          break;
        }
      }
      this.activeTransfers.delete(tid);
    })();
    return tid;
  }

  /** Send files that were copied to the clipboard to all online paired peers. */
  async sendClipboardFiles(paths) {
    const items = await collectItems(paths);
    const total = items.filter((i) => !i.dir).reduce((a, f) => a + f.size, 0);
    if (total > this.clipFilesCap) { this.emit('log', `clipboard file(s) too large (${Math.round(total / 1048576)}MB) — use drag & drop`); return 0; }
    const online = this.listDevices().filter((d) => d.paired && d.online);
    for (const d of online) this.sendFiles(d.id, paths, { clip: true });
    return online.length;
  }

  cancelTransfer(tid) {
    if (this.pendingTransfers.has(tid)) return this.respondTransfer(tid, false);
    // Incoming transfer: tell the sender, drop the hold, delete partial files.
    const inc = this.incoming.get(tid);
    if (inc) {
      inc.cancelled = true;
      clearTimeout(inc.timer);
      this.incoming.delete(tid);
      if (inc.receiver.live) inc.receiver._cancelNow(); // notifies the sender + emits 'cancelled' + cleans up
      else { inc.receiver.cleanup(); this.emit('transfer', { ...inc.receiver.base, state: 'cancelled', error: 'cancelled', bytes: 0, total: inc.receiver.total }); }
      this.activeTransfers.delete(tid);
      return;
    }
    // Outgoing transfer: flag cancel (stops the resume loop) and notify the receiver.
    const t = this.activeTransfers.get(tid);
    if (!t) return;
    if (t.ctl) t.ctl.cancelled = true;
    if (t.ss && !t.ss.closed) { try { t.ss.send({ t: 'cancel' }); } catch { /* socket gone */ } }
    setTimeout(() => t.ss?.destroy(), 50);
  }

  setName(name) { this.store.setName(name); this.discovery?.announce(); }
  updateSettings(patch) { this.store.updateSettings(patch); }
}

module.exports = { ShareNode, TCP_PORT, hostname: os.hostname };
