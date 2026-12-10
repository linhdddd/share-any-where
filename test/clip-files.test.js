'use strict';
/* Clipboard-file transfer over the wire (no native needed): two paired nodes. Run: node test/clip-files.test.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ShareNode } = require('../src/core/node');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shareanw-clipf-'));
const once = (em, ev, pred = () => true, ms = 20000) => new Promise((r, j) => {
  const t = setTimeout(() => { em.off(ev, f); j(new Error(`timeout ${ev}`)); }, ms);
  const f = (x) => { if (pred(x)) { clearTimeout(t); em.off(ev, f); r(x); } };
  em.on(ev, f);
});
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function main() {
  const mk = (n) => {
    const node = new ShareNode({ dataDir: path.join(tmp, n), tcpPort: 0, discovery: false });
    node.store.updateSettings({ downloadDir: path.join(tmp, n, 'dl'), autoAccept: false }); // clip must bypass this
    return node;
  };
  const a = mk('A');
  const b = mk('B');
  await a.start();
  const bPort = await b.start();
  const { id: bId } = await a.addByAddress('127.0.0.1', bPort);
  b.once('pair-request', (e) => b.respondPair(e.reqId, true));
  assert.ok(await a.pair(bId));
  a._sawDevice({ id: bId, name: 'B', platform: 'windows', addr: '127.0.0.1', port: bPort });

  // Files "copied to the clipboard" on A.
  const src = path.join(tmp, 'copied');
  fs.mkdirSync(src, { recursive: true });
  const f1 = path.join(src, 'báo cáo.txt');
  const f2 = path.join(src, 'data.bin');
  fs.writeFileSync(f1, 'xin chào clipboard');
  fs.writeFileSync(f2, crypto.randomBytes(2 * 1024 * 1024));

  const got = once(b, 'clipboard-files-in');
  const n = await a.sendClipboardFiles([f1, f2]);
  assert.strictEqual(n, 1, 'sent to the one online paired peer');
  const ev = await got;
  assert.strictEqual(ev.from, a.identity.id);
  assert.strictEqual(ev.paths.length, 2, 'receiver got both files');
  // Files are in B's clip inbox (NOT the normal download dir), content intact.
  const byName = Object.fromEntries(ev.paths.map((p) => [path.basename(p), p]));
  assert.ok(byName['báo cáo.txt'] && byName['data.bin']);
  assert.strictEqual(fs.readFileSync(byName['báo cáo.txt'], 'utf8'), 'xin chào clipboard');
  assert.strictEqual(sha(byName['data.bin']), sha(f2));
  assert.ok(ev.paths[0].startsWith(b.clipInbox), 'landed in the clip inbox, not Downloads');
  assert.ok(!fs.existsSync(path.join(tmp, 'B', 'dl', 'data.bin')), 'not written to the normal download dir');
  console.log('✓ clipboard files transfer into the inbox and fire clipboard-files-in (bypassing the accept prompt)');

  // Oversize copy is skipped (cap), not shipped.
  a.clipFilesCap = 1024; // 1 KB
  const big = path.join(tmp, 'big.bin');
  fs.writeFileSync(big, crypto.randomBytes(5000));
  let fired = false;
  const onIn = () => { fired = true; };
  b.on('clipboard-files-in', onIn);
  const n2 = await a.sendClipboardFiles([big]);
  assert.strictEqual(n2, 0, 'over the cap: nothing sent');
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(fired, false, 'receiver got nothing');
  console.log('✓ oversize clipboard copy is skipped (use drag & drop instead)');

  a.stop(); b.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nCLIP-FILES TESTS PASSED');
}
main().catch((e) => { console.error('✗ FAILED:', e); process.exit(1); });
