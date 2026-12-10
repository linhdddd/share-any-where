'use strict';
/**
 * Input sharing (software KVM): one keyboard+mouse drives both machines.
 * Push the cursor past the shared edge and control crosses to the peer; push
 * back past the peer's opposite edge and control returns.
 *
 * This module is the transport-agnostic state machine only. The OS-specific
 * capture (reading + suppressing local input) and injection (synthesizing input
 * on the controlled machine) are supplied as callbacks, so it can be unit-tested
 * on one machine without any native hooks.
 *
 * Geometry is linear, left-to-right. `side` is where the PEER sits relative to
 * this machine: 'right' means the peer's screen is to my right, so I cross to it
 * at my right edge and it appears at the peer's LEFT edge. Vertical position is
 * carried as a fraction so screens of different heights line up.
 *
 * Roles (driven entirely by the physical cursor; only one person is moving it):
 *   LOCAL      — I own my own input; nothing is forwarded.
 *   CONTROLLING — my input drives the peer; local input suppressed & forwarded.
 *   CONTROLLED — the peer drives me; I inject what I receive.
 */
const { EventEmitter } = require('events');

const LOCAL = 'local';
const CONTROLLING = 'controlling';
const CONTROLLED = 'controlled';
const OPPOSITE = { left: 'right', right: 'left' };
// The OS clamps the cursor inside the screen (macOS parks it at x=1 / w-2, never 0 / w-1),
// so detect the edge within a small margin instead of at the exact pixel.
const EDGE = 1;

class InputRouter extends EventEmitter {
  /**
   * @param cfg.side      'left' | 'right' — where the peer is relative to me
   * @param cfg.screen    { w, h } my screen size in px
   * @param cfg.peerScreen{ w, h } peer screen size in px (from handshake)
   * @param cb.send(msg)        send a control message to the peer
   * @param cb.inject(ev)       apply an input event to THIS machine (when CONTROLLED)
   * @param cb.setCapture(on)   start/stop suppressing & capturing local input (when CONTROLLING)
   * @param cb.warpLocal(x,y)   move this machine's own cursor (to park it / to re-enter)
   */
  constructor(cfg, cb) {
    super();
    this.side = cfg.side || 'right';
    this.screen = cfg.screen;
    this.peerScreen = cfg.peerScreen;
    this.cb = cb;
    this.enabled = false;
    this.state = LOCAL;
    this.v = { x: 0, y: 0 };   // virtual cursor on the peer while CONTROLLING
    this.lastEnterYf = 0.5;
    this.armed = true;         // hysteresis: must leave the edge zone before it can trigger again
    this._pressed = new Set(); // keys currently held (for the panic combo)
  }

  get controllingPeer() { return this.state === CONTROLLING; }
  get controlledByPeer() { return this.state === CONTROLLED; }

  setPeerScreen(s) { if (s && s.w && s.h) this.peerScreen = s; }

  enable(on) {
    this.enabled = !!on;
    if (!on && this.state !== LOCAL) this._goLocal(true);
  }

  // ---------- local input, reported by the capture layer ----------

  /**
   * Absolute cursor position on my screen, sampled by the capture layer while I'm
   * LOCAL. Used only to detect an edge crossing.
   */
  onLocalPosition(x, y) {
    if (!this.enabled || this.state !== LOCAL) return;
    const w = this.screen.w;
    const leftEdge = x <= EDGE;
    const rightEdge = x >= w - 1 - EDGE;
    // Re-arm only once the cursor has moved clear of both edges, so landing on the
    // edge after a return (or the peer parking me there) doesn't instantly re-cross.
    if (!this.armed) { if (!leftEdge && !rightEdge) this.armed = true; return; }
    const atEdge = this.side === 'right' ? rightEdge : leftEdge;
    if (!atEdge) return;
    this.armed = false;
    const yf = clamp(y / this.screen.h, 0, 1);
    this._enterPeer(yf);
  }

  /** Relative mouse motion while CONTROLLING; forwarded as absolute peer coords. */
  onLocalMouseMove(dx, dy) {
    if (this.state !== CONTROLLING) return;
    this.v.x += dx;
    this.v.y = clamp(this.v.y + dy, 0, this.peerScreen.h - 1);
    // Returning: crossed back past the peer's entry edge.
    const peerEntry = OPPOSITE[this.side]; // edge on the peer where I entered
    const returning = peerEntry === 'left' ? this.v.x < 0 : this.v.x > this.peerScreen.w - 1;
    if (returning) { this._returnToLocal(); return; }
    this.v.x = clamp(this.v.x, 0, this.peerScreen.w - 1);
    this.cb.send({ t: 'ik.move', x: Math.round(this.v.x), y: Math.round(this.v.y) });
  }

  onLocalMouseButton(button, down) {
    if (this.state !== CONTROLLING) return;
    this.cb.send({ t: 'ik.button', button, down: !!down });
  }

  onLocalScroll(dx, dy) {
    if (this.state !== CONTROLLING) return;
    this.cb.send({ t: 'ik.scroll', dx, dy });
  }

  /** key: a stable cross-platform code; down: boolean. Returns true if swallowed. */
  onLocalKey(key, down) {
    if (down) this._pressed.add(key); else this._pressed.delete(key);
    // Emergency escape: Ctrl+Alt+Esc on the controlling machine always releases control
    // back to local, no matter what the peer is doing. Never forwarded.
    if (this.state === CONTROLLING && down && key === 'Escape'
        && (this._pressed.has('ControlLeft') || this._pressed.has('ControlRight'))
        && (this._pressed.has('AltLeft') || this._pressed.has('AltRight'))) {
      this.emit('log', 'panic key: releasing control to local');
      this._pressed.clear();
      this._returnToLocal();
      return true;
    }
    if (this.state !== CONTROLLING) return false;
    this.cb.send({ t: 'ik.key', key, down: !!down });
    return true;
  }

  /** Force this machine back to LOCAL and release everything (panic / UI "stop"). */
  forceLocal() {
    if (this.state === CONTROLLING) { this.emit('log', 'force local (was controlling)'); this._returnToLocal(); }
    else if (this.state === CONTROLLED) { this.emit('log', 'force local (was controlled)'); this.cb.inject({ type: 'release-all' }); this.state = LOCAL; this.armed = false; this.emit('state', this.state); }
  }

  // ---------- messages from the peer ----------

  handleMessage(m) {
    switch (m.t) {
      case 'ik.enter': {
        if (!this.enabled) { this.cb.send({ t: 'ik.reject' }); return; }
        if (this.state === CONTROLLING) { this.cb.send({ t: 'ik.reject' }); return; } // both edges at once
        this.state = CONTROLLED;
        this.armed = false; // the peer may leave me near an edge; don't bounce straight back
        // The peer entered at edge m.edge (on MY screen) at fraction m.yf.
        const x = m.edge === 'left' ? 1 : this.screen.w - 2;
        const y = clamp(Math.round(m.yf * this.screen.h), 0, this.screen.h - 1);
        this.cb.inject({ type: 'move', x, y });
        this.emit('state', this.state);
        break;
      }
      case 'ik.move':
        if (this.state === CONTROLLED) this.cb.inject({ type: 'move', x: m.x, y: m.y });
        break;
      case 'ik.button':
        if (this.state === CONTROLLED) this.cb.inject({ type: 'button', button: m.button, down: m.down });
        break;
      case 'ik.scroll':
        if (this.state === CONTROLLED) this.cb.inject({ type: 'scroll', dx: m.dx, dy: m.dy });
        break;
      case 'ik.key':
        if (this.state === CONTROLLED) this.cb.inject({ type: 'key', key: m.key, down: m.down });
        break;
      case 'ik.leave':
        if (this.state === CONTROLLED) { this.state = LOCAL; this.cb.inject({ type: 'release-all' }); this.emit('state', this.state); }
        break;
      case 'ik.reject':
        this.emit('log', 'peer rejected the crossing (is KVM enabled on the other side?)');
        if (this.state === CONTROLLING) this._goLocal(false);
        break;
      default:
    }
  }

  // ---------- transitions ----------

  _enterPeer(yf) {
    if (!this.peerScreen) { this.emit('log', 'cross aborted: peer screen size unknown — is KVM on both machines?'); return; }
    this.emit('log', 'crossing to peer');
    this.state = CONTROLLING;
    this.lastEnterYf = yf;
    const peerEntry = OPPOSITE[this.side];
    this.v.x = peerEntry === 'left' ? 0 : this.peerScreen.w - 1;
    this.v.y = clamp(yf * this.peerScreen.h, 0, this.peerScreen.h - 1);
    this.cb.setCapture(true);
    // Park my own cursor in the middle and decouple it so it stops moving my screen.
    this.cb.warpLocal(Math.round(this.screen.w / 2), Math.round(this.screen.h / 2));
    this.cb.send({ t: 'ik.enter', edge: peerEntry, yf });
    this.emit('state', this.state);
  }

  _returnToLocal() {
    const yf = clamp(this.v.y / this.peerScreen.h, 0, 1);
    this.cb.send({ t: 'ik.leave' });
    this.cb.setCapture(false);
    // Put my cursor back on the edge I left from, just inside the screen.
    const x = this.side === 'right' ? this.screen.w - 2 : 1;
    this.cb.warpLocal(x, clamp(Math.round(yf * this.screen.h), 0, this.screen.h - 1));
    this.state = LOCAL;
    this.emit('state', this.state);
  }

  _goLocal(tellPeer) {
    if (this.state === CONTROLLING) { if (tellPeer) this.cb.send({ t: 'ik.leave' }); this.cb.setCapture(false); }
    this.state = LOCAL;
    this.emit('state', this.state);
  }
}

function clamp(n, lo, hi) { return n < lo ? lo : n > hi ? hi : n; }

module.exports = { InputRouter, LOCAL, CONTROLLING, CONTROLLED };
