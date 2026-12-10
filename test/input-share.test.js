'use strict';
/* State-machine test for input sharing: two routers wired together, no native hooks. Run: node test/input-share.test.js */
const assert = require('assert');
const { InputRouter, LOCAL, CONTROLLING, CONTROLLED } = require('../src/core/input-share');

// Mac on the left (1440x900), Windows on the right (1920x1080).
const MAC = { w: 1440, h: 900 };
const WIN = { w: 1920, h: 1080 };

function wire() {
  const log = { mac: [], win: [] };
  const injected = { mac: [], win: [] };
  const captured = { mac: false, win: false };
  const warps = { mac: [], win: [] };
  let mac, win;
  const mk = (name, side, screen, peerScreen, injKey, capKey, warpKey) => new InputRouter(
    { side, screen, peerScreen },
    {
      send: (m) => { log[name].push(m); (name === 'mac' ? win : mac).handleMessage(m); },
      inject: (ev) => injected[injKey].push(ev),
      setCapture: (on) => { captured[capKey] = on; },
      warpLocal: (x, y) => warps[warpKey].push({ x, y }),
    });
  mac = mk('mac', 'right', MAC, WIN, 'mac', 'mac', 'mac'); // peer (win) is to mac's right
  win = mk('win', 'left', WIN, MAC, 'win', 'win', 'win');  // peer (mac) is to win's left
  mac.enable(true); win.enable(true);
  return { mac, win, log, injected, captured, warps };
}

function main() {
  // --- cross from Mac to Windows at the right edge ---
  let t = wire();
  t.mac.onLocalPosition(100, 450); // middle, no cross
  assert.strictEqual(t.mac.state, LOCAL);
  t.mac.onLocalPosition(1439, 450); // hit right edge at vertical middle
  assert.strictEqual(t.mac.state, CONTROLLING);
  assert.strictEqual(t.win.state, CONTROLLED);
  assert.strictEqual(t.captured.mac, true, 'mac suppresses its own input while controlling');
  assert.deepStrictEqual(t.warps.mac[0], { x: 720, y: 450 }, 'mac parks its cursor centre');
  // Win cursor injected at its LEFT edge, same vertical fraction (0.5 → 540)
  assert.deepStrictEqual(t.injected.win.at(-1), { type: 'move', x: 1, y: 540 });
  console.log('✓ cross Mac→Win at right edge; control + capture handed over');

  // --- move around on Windows; absolute coords, clamped ---
  t.mac.onLocalMouseMove(300, 100);
  assert.deepStrictEqual(t.injected.win.at(-1), { type: 'move', x: 300, y: 640 });
  t.mac.onLocalMouseMove(0, 100000); // way past bottom
  assert.deepStrictEqual(t.injected.win.at(-1), { type: 'move', x: 300, y: 1079 }, 'clamped to peer height');
  t.mac.onLocalMouseButton('left', true);
  t.mac.onLocalMouseButton('left', false);
  t.mac.onLocalScroll(0, -3);
  assert.deepStrictEqual(t.injected.win.slice(-3), [
    { type: 'button', button: 'left', down: true },
    { type: 'button', button: 'left', down: false },
    { type: 'scroll', dx: 0, dy: -3 },
  ]);
  assert.ok(t.mac.onLocalKey('a', true), 'key is swallowed while controlling');
  assert.deepStrictEqual(t.injected.win.at(-1), { type: 'key', key: 'a', down: true });
  console.log('✓ mouse (clamped) + buttons + scroll + keys forwarded and injected');

  // --- return to Mac by pushing back past Windows left edge ---
  t.mac.onLocalMouseMove(-5000, 0); // shove left past x=0
  assert.strictEqual(t.mac.state, LOCAL);
  assert.strictEqual(t.win.state, LOCAL);
  assert.strictEqual(t.captured.mac, false, 'mac stops capturing after return');
  assert.deepStrictEqual(t.injected.win.at(-1), { type: 'release-all' }, 'win releases held keys/buttons');
  const back = t.warps.mac.at(-1);
  assert.strictEqual(back.x, MAC.w - 2, 'mac cursor comes back just inside its right edge');
  console.log('✓ return Win→Mac past left edge; keys released, nothing left stuck');

  // --- symmetric: Windows drives Mac by crossing its own left edge ---
  t = wire();
  t.win.onLocalPosition(0, 540); // win hits left edge at middle
  assert.strictEqual(t.win.state, CONTROLLING);
  assert.strictEqual(t.mac.state, CONTROLLED);
  // mac cursor injected at its RIGHT edge
  assert.deepStrictEqual(t.injected.mac.at(-1), { type: 'move', x: MAC.w - 2, y: 450 });
  t.win.onLocalMouseMove(-200, 0); // moving left = deeper into mac
  // virtual cursor starts at the true edge (w-1); the enter injection was nudged 1px inside
  assert.deepStrictEqual(t.injected.mac.at(-1), { type: 'move', x: MAC.w - 1 - 200, y: 450 });
  t.win.onLocalMouseMove(5000, 0); // shove right, back to win
  assert.strictEqual(t.win.state, LOCAL);
  console.log('✓ symmetric Win→Mac control and return');

  // --- guards ---
  t = wire();
  t.mac.enable(false);
  t.mac.onLocalPosition(1439, 450);
  assert.strictEqual(t.mac.state, LOCAL, 'disabled router never crosses');

  t = wire();
  // peer rejects an enter when it has input sharing turned off
  t.win.enable(false);
  t.mac.onLocalPosition(1439, 450);
  assert.strictEqual(t.mac.state, LOCAL, 'enter rejected → stays local, no half-captured state');
  assert.strictEqual(t.captured.mac, false);
  console.log('✓ guards: disabled side does not cross; rejected enter unwinds cleanly');

  // --- toggling off mid-control hands control back ---
  t = wire();
  t.mac.onLocalPosition(1439, 450);
  assert.strictEqual(t.win.state, CONTROLLED);
  t.mac.enable(false); // user turned the feature off while driving the peer
  assert.strictEqual(t.mac.state, LOCAL);
  assert.strictEqual(t.win.state, LOCAL, 'peer told to stop being controlled');
  assert.strictEqual(t.captured.mac, false);
  console.log('✓ disabling mid-control releases the peer');

  // --- regression: the OS clamps the cursor to x=1 / w-2, so detection must use a margin ---
  t = wire();
  t.mac.onLocalPosition(1438, 450); // w-2, the furthest-right the OS ever reports — must still cross
  assert.strictEqual(t.mac.state, CONTROLLING, 'crosses at w-2 (cursor never reaches w-1)');
  // Windows side: it crosses to Mac at x=1 (never 0).
  let u = wire();
  u.win.onLocalPosition(1, 540); // win side 'left'; furthest-left the OS reports
  assert.strictEqual(u.win.state, CONTROLLING, 'crosses at x=1 (cursor never reaches 0)');
  console.log('✓ edge detection tolerates the OS 1px cursor clamp (x=1 / w-2)');

  // --- hysteresis: after returning, sitting on the edge must NOT instantly re-cross ---
  t = wire();
  t.mac.onLocalPosition(1439, 450);            // cross to Win
  assert.strictEqual(t.mac.state, CONTROLLING);
  t.mac.onLocalMouseMove(-5000, 0);            // push back past Win's left edge → return
  assert.strictEqual(t.mac.state, LOCAL);
  t.mac.onLocalPosition(1439, 450);            // still parked at the edge: must NOT re-cross
  assert.strictEqual(t.mac.state, LOCAL, 'does not bounce straight back while still on the edge');
  t.mac.onLocalPosition(700, 450);             // move clear → re-arm
  t.mac.onLocalPosition(1439, 450);            // now a deliberate push crosses again
  assert.strictEqual(t.mac.state, CONTROLLING, 'crosses again after leaving and re-approaching the edge');
  console.log('✓ hysteresis: no re-cross until the cursor leaves the edge zone');

  // --- emergency escape: Ctrl+Alt+Esc releases control back to local ---
  t = wire();
  t.mac.onLocalPosition(1439, 450);
  assert.strictEqual(t.mac.state, CONTROLLING);
  t.mac.onLocalKey('ControlLeft', true);
  t.mac.onLocalKey('AltLeft', true);
  const swallowed = t.mac.onLocalKey('Escape', true);
  assert.strictEqual(swallowed, true, 'panic key is swallowed, not forwarded');
  assert.strictEqual(t.mac.state, LOCAL, 'Ctrl+Alt+Esc returns control to local');
  assert.strictEqual(t.captured.mac, false, 'capture released on panic');
  assert.deepStrictEqual(t.injected.win.at(-1), { type: 'release-all' }, 'peer told to release held keys');
  // a lone Esc (no modifiers) is still forwarded normally
  t.mac.onLocalPosition(700, 450); t.mac.onLocalPosition(1439, 450);
  assert.strictEqual(t.mac.state, CONTROLLING);
  t.mac.onLocalKey('Escape', true);
  assert.deepStrictEqual(t.injected.win.at(-1), { type: 'key', key: 'Escape', down: true }, 'plain Esc still forwarded');
  console.log('✓ panic key Ctrl+Alt+Esc force-releases control (plain Esc unaffected)');

  // --- forceLocal() works from the controlled side too (panic on the machine being driven) ---
  t = wire();
  t.mac.onLocalPosition(1439, 450);         // mac controls win → win is CONTROLLED
  assert.strictEqual(t.win.state, CONTROLLED);
  t.win.forceLocal();                        // person at the Windows box hits panic
  assert.strictEqual(t.win.state, LOCAL, 'controlled machine can force itself back to local');
  assert.deepStrictEqual(t.injected.win.at(-1), { type: 'release-all' }, 'held keys released locally');
  console.log('✓ forceLocal releases a machine that was being controlled');

  console.log('\nINPUT-SHARE TESTS PASSED');
}

main();
