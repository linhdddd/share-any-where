'use strict';
/** LAN discovery via UDP broadcast announcements. */
const dgram = require('dgram');
const os = require('os');
const { EventEmitter } = require('events');

const DISCOVERY_PORT = 47820;
const ANNOUNCE_MS = 2500;

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

function localAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
  }
  return out;
}

class Discovery extends EventEmitter {
  /** getInfo() -> { id, name, platform, port } */
  constructor(getInfo, port = DISCOVERY_PORT) {
    super();
    this.getInfo = getInfo;
    this.port = port;
    this.sock = null;
    this.timer = null;
    this.known = new Set();
  }

  start() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock = sock;
    sock.on('error', (e) => this.emit('warn', `discovery: ${e.message}`));
    sock.on('message', (buf, rinfo) => this._onMessage(buf, rinfo));
    sock.bind(this.port, () => {
      try { sock.setBroadcast(true); } catch { /* ignore */ }
      this.announce();
      this.timer = setInterval(() => this.announce(), ANNOUNCE_MS);
    });
  }

  stop() {
    clearInterval(this.timer);
    try { this.sock?.close(); } catch { /* ignore */ }
  }

  _payload(kind) {
    return Buffer.from(JSON.stringify({ app: 'shareanw', v: 1, kind, ...this.getInfo() }));
  }

  announce() {
    if (!this.sock) return;
    const msg = this._payload('announce');
    for (const addr of broadcastAddresses()) {
      this.sock.send(msg, this.port, addr, () => {});
    }
  }

  _onMessage(buf, rinfo) {
    let m;
    try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (m.app !== 'shareanw' || !m.id || m.id === this.getInfo().id) return;
    const addr = rinfo.address;
    // Reply directly to newcomers so they see us without waiting a full interval.
    if (m.kind === 'announce' && !this.known.has(m.id)) {
      this.known.add(m.id);
      this.sock.send(this._payload('reply'), this.port, addr, () => {});
    }
    this.emit('device', {
      id: m.id, name: String(m.name || '').slice(0, 64), platform: m.platform,
      port: Number(m.port), addr, lastSeen: Date.now(),
    });
  }
}

module.exports = { Discovery, DISCOVERY_PORT, localAddresses };
