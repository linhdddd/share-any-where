'use strict';
/*
 * macOS input helper smoke test. Exercises the parts that need no special permission:
 * position reporting, cursor warp, and injected absolute moves (warp + synthesized event).
 * Capture needs Accessibility/Input Monitoring; here we only assert the helper ANSWERS the
 * capture request (ok:true if granted, ok:false if not) instead of hanging.
 * Run: node test/native-mac.test.js   (macOS only)
 */
const assert = require('assert');
const { MacInput, helperPath } = require('../src/native/mac-input');

if (process.platform !== 'darwin') { console.log('skip: macOS only'); process.exit(0); }
const fs = require('fs');
if (!fs.existsSync(helperPath())) { console.error('helper not built:', helperPath()); process.exit(1); }

const once = (em, ev, pred = () => true, ms = 4000) => new Promise((r, j) => {
  const t = setTimeout(() => { em.off(ev, f); j(new Error(`timeout waiting for ${ev}`)); }, ms);
  const f = (x) => { if (pred(x)) { clearTimeout(t); em.off(ev, f); r(x); } };
  em.on(ev, f);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mac = new MacInput();
  mac.on('log', () => {});
  await mac.start();
  console.log('✓ helper spawned and reported ready');

  // Warp the cursor somewhere known, then confirm the helper reports that position.
  const target = { x: 500, y: 350 };
  const posP = once(mac, 'pos', (p) => Math.abs(p.x - target.x) <= 2 && Math.abs(p.y - target.y) <= 2, 3000);
  mac.warp(target.x, target.y);
  const pos = await posP;
  assert.ok(Math.abs(pos.x - target.x) <= 2 && Math.abs(pos.y - target.y) <= 2, `warp → pos ${JSON.stringify(pos)}`);
  console.log('✓ warp moves the cursor and position polling reports it', pos);

  // Injected absolute move (what the CONTROLLED machine does on each remote move).
  const target2 = { x: 800, y: 600 };
  const posP2 = once(mac, 'pos', (p) => Math.abs(p.x - target2.x) <= 2 && Math.abs(p.y - target2.y) <= 2, 3000);
  mac.inject({ type: 'move', x: target2.x, y: target2.y });
  const pos2 = await posP2;
  assert.ok(Math.abs(pos2.x - target2.x) <= 2 && Math.abs(pos2.y - target2.y) <= 2, `inject move → pos ${JSON.stringify(pos2)}`);
  console.log('✓ injected absolute move lands at the target', pos2);

  // Capture must be ANSWERED (not hang), whether or not permission is granted.
  const capAck = once(mac, 'capture', () => true, 3000);
  mac.setCapture(true);
  const ack = await capAck;
  assert.strictEqual(typeof ack.ok, 'boolean');
  if (ack.ok) {
    console.log('✓ capture started (Accessibility granted to this terminal)');
    await sleep(100);
    mac.setCapture(false);
    await once(mac, 'capture', (c) => c.on === false, 2000);
    console.log('✓ capture stopped cleanly');
  } else {
    console.log('✓ capture correctly reports ok:false (no Accessibility/Input Monitoring permission here — expected)');
  }

  mac.stop();
  await once(mac, 'exit', () => true, 2000).catch(() => {});
  console.log('✓ helper exited');
  console.log('\nNATIVE-MAC TESTS PASSED');
}

main().catch((e) => { console.error('✗ FAILED:', e); process.exit(1); });
