'use strict';
/*
 * KVM manager glue test: two managers with fake input backends, wired peer-to-peer
 * like the real app wires them over the encrypted session. Exercises screen
 * exchange, edge crossing, injection on the controlled side, and return — the whole
 * integration minus the OS hooks. Run: node test/kvm.test.js
 */
const assert = require('assert');
const { EventEmitter } = require('events');
const { KvmManager } = require('../src/core/kvm');

// Fake backend: records injects, lets the test feed synthetic local input.
class FakeBackend extends EventEmitter {
  constructor(screen) { super(); this.screen = screen; this.injected = []; this.captured = false; this.warps = []; this.started = false; }
  start() { this.started = true; return Promise.resolve(this.screen); }
  stop() { this.started = false; }
  setCapture(on) { this.captured = on; this.emit('capture', { on, ok: true }); }
  inject(ev) { this.injected.push(ev); }
  warp(x, y) { this.warps.push({ x, y }); }
  // helpers to simulate hardware
  pos(x, y) { this.emit('pos', { x, y }); }
  moveBy(dx, dy) { this.emit('move', { dx, dy }); }
  button(b, down) { this.emit('button', { button: b, down }); }
  key(k, down) { this.emit('key', { key: k, down }); }
}

const MAC = { w: 1440, h: 900 };
const WIN = { w: 1920, h: 1080 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const macB = new FakeBackend(MAC);
  const winB = new FakeBackend(WIN);
  // Mac: peer (win) to the right. Win: peer (mac) to the left.
  const mac = new KvmManager(macB, { side: 'right' });
  const win = new KvmManager(winB, { side: 'left' });

  // Wire the two managers together exactly like main.js does over the session link.
  mac.on('send', (m) => win.handlePeer(m));
  win.on('send', (m) => mac.handlePeer(m));
  const states = { mac: [], win: [] };
  mac.on('state', (s) => states.mac.push(s));
  win.on('state', (s) => states.win.push(s));

  await mac.enable();
  await win.enable();
  await sleep(10); // let the ik.screen exchange settle
  assert.deepStrictEqual(mac.peerScreen, WIN, 'mac learned win screen');
  assert.deepStrictEqual(win.peerScreen, MAC, 'win learned mac screen');
  console.log('✓ both managers started and exchanged screen sizes');

  // Mac cursor hits its right edge → control crosses to Windows.
  macB.pos(100, 450); // middle, no cross
  assert.strictEqual(mac.state, 'local');
  macB.pos(1439, 450); // right edge, vertical middle
  assert.strictEqual(mac.state, 'controlling');
  assert.strictEqual(win.state, 'controlled');
  assert.strictEqual(macB.captured, true, 'mac backend told to capture+suppress');
  // Windows backend injected a move at its LEFT edge, same vertical fraction (→540).
  assert.deepStrictEqual(winB.injected.at(-1), { type: 'move', x: 1, y: 540 });
  console.log('✓ edge crossing: mac captures, windows receives injected entry');

  // Drive around + type on Windows.
  macB.moveBy(300, 100);
  assert.deepStrictEqual(winB.injected.at(-1), { type: 'move', x: 300, y: 640 });
  macB.button('left', true); macB.button('left', false);
  macB.key('KeyH', true); macB.key('KeyH', false);
  assert.deepStrictEqual(winB.injected.slice(-4), [
    { type: 'button', button: 'left', down: true },
    { type: 'button', button: 'left', down: false },
    { type: 'key', key: 'KeyH', down: true },
    { type: 'key', key: 'KeyH', down: false },
  ]);
  console.log('✓ mouse + clicks + keystrokes injected on the controlled machine');

  // Push back past the Windows left edge → control returns to Mac.
  macB.moveBy(-5000, 0);
  assert.strictEqual(mac.state, 'local');
  assert.strictEqual(win.state, 'local');
  assert.strictEqual(macB.captured, false, 'mac stops capturing on return');
  assert.deepStrictEqual(winB.injected.at(-1), { type: 'release-all' });
  console.log('✓ return crossing: capture released, held keys released on peer');

  // Symmetric direction: Windows drives Mac via its own left edge.
  winB.pos(960, 540); // move clear of the edge first so hysteresis re-arms
  winB.pos(0, 540);
  assert.strictEqual(win.state, 'controlling');
  assert.strictEqual(mac.state, 'controlled');
  assert.deepStrictEqual(macB.injected.at(-1), { type: 'move', x: MAC.w - 2, y: 450 });
  console.log('✓ symmetric: windows drives mac');

  // Disable mid-control hands back cleanly.
  win.disable();
  assert.strictEqual(win.state, 'local');
  await sleep(5);
  assert.strictEqual(mac.state, 'local', 'peer released when controller disables');
  console.log('✓ disabling the controller releases the controlled machine');

  mac.disable();
  console.log('\nKVM TESTS PASSED');
}

main().catch((e) => { console.error('✗ FAILED:', e); process.exit(1); });
