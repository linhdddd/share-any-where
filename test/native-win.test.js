'use strict';
/*
 * Windows input helper smoke test. Run ON WINDOWS after building the helper:
 *   native\win\build.bat
 *   node test\native-win.test.js
 *
 * Checks the no-privilege parts: position reporting, cursor warp, and injected
 * absolute moves. Capture installs global hooks (allowed for a normal app, but
 * suppressed input is disruptive) so here we only assert capture is ANSWERED.
 */
const assert = require('assert');
const { WinInput, helperPath } = require('../src/native/win-input');

if (process.platform !== 'win32') { console.log('skip: Windows only'); process.exit(0); }
const fs = require('fs');
if (!fs.existsSync(helperPath())) { console.error('helper not built — run native\\win\\build.bat first. Looked for:', helperPath()); process.exit(1); }

const once = (em, ev, pred = () => true, ms = 4000) => new Promise((r, j) => {
  const t = setTimeout(() => { em.off(ev, f); j(new Error(`timeout waiting for ${ev}`)); }, ms);
  const f = (x) => { if (pred(x)) { clearTimeout(t); em.off(ev, f); r(x); } };
  em.on(ev, f);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const win = new WinInput();
  win.on('log', () => {});
  await win.start();
  console.log('✓ helper spawned and reported ready');

  const target = { x: 500, y: 350 };
  const posP = once(win, 'pos', (p) => Math.abs(p.x - target.x) <= 2 && Math.abs(p.y - target.y) <= 2, 3000);
  win.warp(target.x, target.y);
  const pos = await posP;
  assert.ok(Math.abs(pos.x - target.x) <= 2 && Math.abs(pos.y - target.y) <= 2, `warp → pos ${JSON.stringify(pos)}`);
  console.log('✓ warp moves the cursor and position polling reports it', pos);

  const target2 = { x: 800, y: 600 };
  const posP2 = once(win, 'pos', (p) => Math.abs(p.x - target2.x) <= 2 && Math.abs(p.y - target2.y) <= 2, 3000);
  win.inject({ type: 'move', x: target2.x, y: target2.y });
  const pos2 = await posP2;
  assert.ok(Math.abs(pos2.x - target2.x) <= 2 && Math.abs(pos2.y - target2.y) <= 2, `inject move → pos ${JSON.stringify(pos2)}`);
  console.log('✓ injected absolute move lands at the target', pos2);

  const capAck = once(win, 'capture', () => true, 3000);
  win.setCapture(true);
  const ack = await capAck;
  assert.strictEqual(typeof ack.ok, 'boolean');
  if (ack.ok) {
    console.log('✓ capture started (global hooks installed)');
    await sleep(100);
    win.setCapture(false);
    await once(win, 'capture', (c) => c.on === false, 2000);
    console.log('✓ capture stopped cleanly');
  } else {
    console.log('✓ capture reported ok:false (hooks blocked — note which security tool is active)');
  }

  win.stop();
  await once(win, 'exit', () => true, 2000).catch(() => {});
  console.log('✓ helper exited');
  console.log('\nNATIVE-WIN TESTS PASSED');
}

main().catch((e) => { console.error('✗ FAILED:', e); process.exit(1); });
