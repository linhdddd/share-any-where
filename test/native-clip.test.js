'use strict';
/*
 * Clipboard-file round trip through the native helper (macOS here; same protocol on Windows).
 * Writes real file paths onto the OS clipboard, reads them back, and checks a copy is detected.
 * Run: node test/native-clip.test.js   (macOS)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { MacInput, helperPath } = require('../src/native/mac-input');

if (process.platform !== 'darwin') { console.log('skip: macOS only'); process.exit(0); }
if (!fs.existsSync(helperPath())) { console.error('helper not built:', helperPath()); process.exit(1); }

const once = (em, ev, pred = () => true, ms = 4000) => new Promise((r, j) => {
  const t = setTimeout(() => { em.off(ev, f); j(new Error(`timeout waiting for ${ev}`)); }, ms);
  const f = (x) => { if (pred(x)) { clearTimeout(t); em.off(ev, f); r(x); } };
  em.on(ev, f);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
  const f1 = path.join(tmp, 'tài liệu.txt');
  const f2 = path.join(tmp, 'ảnh.png');
  fs.writeFileSync(f1, 'hello');
  fs.writeFileSync(f2, 'world');

  const m = new MacInput();
  m.on('log', () => {});
  await m.start({ poll: false });
  m.clipStart();
  console.log('✓ helper started in clipboard mode');

  // write file refs to the clipboard, then read them back
  m.clipWrite([f1, f2]);
  await once(m, 'clip-written');
  const rd = once(m, 'clip-files');
  m.clipRead();
  const paths = (await rd).paths.map((p) => p.normalize('NFC'));
  assert.deepStrictEqual(paths.sort(), [f1, f2].map((p) => p.normalize('NFC')).sort(), 'read back the paths we wrote');
  console.log('✓ clipWrite → clipRead round-trips file paths (incl. Unicode names)');

  // a NEW copy (different file) is detected by polling
  const f3 = path.join(tmp, 'third.bin');
  fs.writeFileSync(f3, 'x');
  const detected = once(m, 'clip-files', (e) => e.paths.some((p) => p.endsWith('third.bin')), 5000);
  // emulate the user copying a file in Finder: put a file URL on the pasteboard via osascript
  execSync(`osascript -e 'set the clipboard to (POSIX file "${f3}")' `);
  const ev = await detected;
  assert.ok(ev.paths.some((p) => p.endsWith('third.bin')), 'polling detected a newly copied file');
  console.log('✓ polling detects a file copied by another app');

  m.stop();
  await once(m, 'exit', () => true, 2000).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nNATIVE-CLIP TESTS PASSED');
}
main().catch((e) => { console.error('✗ FAILED:', e); process.exit(1); });
