'use strict';
/** Tiny JSON persistence: identity, paired peers, settings. */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { generateIdentityKeys } = require('./secure-channel');

const DEFAULT_SETTINGS = {
  clipboardSync: true,
  autoAccept: true,
  downloadDir: path.join(os.homedir(), 'Downloads', 'ShareAnw'),
  kvmSide: 'right', // where the peer screen sits relative to this one: 'left' | 'right'
};

class Store {
  constructor(dir) {
    this.file = path.join(dir, 'shareanw.json');
    fs.mkdirSync(dir, { recursive: true });
    let data = {};
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }

    if (!data.identity || !data.identity.priv) {
      const keys = generateIdentityKeys();
      data.identity = {
        id: crypto.randomUUID(),
        name: os.hostname().replace(/\.local$/, ''),
        pub: keys.pub,
        priv: keys.priv,
      };
    }
    data.peers = data.peers || {};
    data.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
    this.data = data;
    this.privKey = crypto.createPrivateKey(data.identity.priv);
    this.save();
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get identity() { return this.data.identity; }
  get settings() { return this.data.settings; }
  get peers() { return this.data.peers; }

  setName(name) { this.data.identity.name = String(name).slice(0, 64) || os.hostname(); this.save(); }
  updateSettings(patch) { Object.assign(this.data.settings, patch); this.save(); }

  addPeer(p) {
    this.data.peers[p.id] = { id: p.id, name: p.name, platform: p.platform, pub: p.pub, addr: p.addr, port: p.port, pairedAt: Date.now() };
    this.save();
  }
  updatePeerAddr(id, addr, port, name) {
    const p = this.data.peers[id];
    if (!p) return;
    if (p.addr === addr && p.port === port && (!name || p.name === name)) return;
    p.addr = addr; p.port = port; if (name) p.name = name;
    this.save();
  }
  removePeer(id) { delete this.data.peers[id]; this.save(); }
}

module.exports = { Store };
