'use strict';
/**
 * Software-KVM manager: binds a native input backend (mac/win helper, or a fake in
 * tests) to an InputRouter, and bridges control messages to/from the peer.
 *
 * Events:
 *   'send'(msg)         forward this control message to the peer (over the secure link)
 *   'state'(state)      'local' | 'controlling' | 'controlled' (for the UI)
 *   'capture-failed'()  the OS refused input capture (missing permission)
 *   'log'(msg)
 *
 * The two machines exchange screen sizes once (ik.screen) so absolute coordinates
 * line up; each helper reports its own screen in its own coordinate unit, and the
 * controlling side computes peer coordinates in the peer's unit.
 */
const { EventEmitter } = require('events');
const { InputRouter } = require('./input-share');

class KvmManager extends EventEmitter {
  constructor(backend, { side = 'right', localScreen = null } = {}) {
    super();
    this.backend = backend;
    this.side = side;
    this.localScreen = localScreen;
    this.peerScreen = null;
    this.router = null;
    this.enabled = false;
    this._wired = false;
  }

  _wireBackend() {
    if (this._wired) return;
    this._wired = true;
    const b = this.backend;
    b.on('pos', (p) => this.router && this.router.onLocalPosition(p.x, p.y));
    b.on('move', (m) => this.router && this.router.onLocalMouseMove(m.dx, m.dy));
    b.on('button', (m) => this.router && this.router.onLocalMouseButton(m.button, m.down));
    b.on('scroll', (m) => this.router && this.router.onLocalScroll(m.dx, m.dy));
    b.on('key', (m) => this.router && this.router.onLocalKey(m.key, m.down));
    b.on('capture', (c) => { this.emit('log', `capture on=${c && c.on} ok=${c && c.ok}`); if (c && c.ok === false) { this.emit('capture-failed'); this.emit('log', 'input capture refused (permission?)'); } });
    b.on('log', (m) => this.emit('log', String(m)));
  }

  _buildRouter() {
    const router = new InputRouter(
      { side: this.side, screen: this.localScreen, peerScreen: this.peerScreen },
      {
        send: (m) => this.emit('send', m),
        inject: (ev) => this.backend.inject(ev),
        setCapture: (on) => this.backend.setCapture(on),
        warpLocal: (x, y) => this.backend.warp(x, y),
      });
    router.on('state', (s) => this.emit('state', s));
    router.on('log', (m) => this.emit('log', m));
    this.router = router;
  }

  /** Turn sharing on. Resolves once the backend is running; peerScreen may arrive later. */
  async enable() {
    if (this.enabled) return;
    this._wireBackend();
    // Build the router BEFORE starting the backend, so the very first position samples
    // the helper emits aren't dropped by the `this.router && ...` guard in _wireBackend.
    if (!this.router) this._buildRouter();
    const screen = await this.backend.start(); // resolves to {w,h} or null
    if (screen) this.localScreen = screen;
    if (!this.localScreen) throw new Error('không xác định được kích thước màn hình');
    this.router.screen = this.localScreen;
    this.router.enable(true);
    this.enabled = true;
    this.emit('send', { t: 'ik.screen', w: this.localScreen.w, h: this.localScreen.h });
  }

  disable() {
    if (!this.enabled) return;
    this.enabled = false;
    if (this.router) this.router.enable(false);
    this.backend.stop();
  }

  /** Emergency release: hand input back to this machine no matter the current state. */
  panic() { if (this.router) this.router.forceLocal(); }

  setSide(side) {
    this.side = side;
    if (this.router) this.router.side = side;
  }

  /** A control message arrived from the peer. */
  handlePeer(msg) {
    if (!msg || typeof msg.t !== 'string') return;
    if (msg.t === 'ik.screen') {
      this.peerScreen = { w: msg.w, h: msg.h };
      this.emit('log', `peer screen ${msg.w}x${msg.h} received${msg.reply ? ' (reply)' : ''}`);
      if (this.router) this.router.setPeerScreen(this.peerScreen);
      if (!msg.reply && this.enabled && this.localScreen) {
        this.emit('send', { t: 'ik.screen', reply: true, w: this.localScreen.w, h: this.localScreen.h });
      }
      return;
    }
    if (this.router) this.router.handleMessage(msg);
  }

  get state() { return this.router ? this.router.state : 'local'; }
}

module.exports = { KvmManager };
