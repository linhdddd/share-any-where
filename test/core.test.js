'use strict';
/* End-to-end test of the core: two nodes on localhost. Run: npm test */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { ShareNode } = require('../src/core/node');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shareanw-test-'));
const once = (em, ev, pred = () => true, ms = 30000) => new Promise((r, j) => {
  const t = setTimeout(() => { em.off(ev, f); j(new Error(`timeout waiting for ${ev}`)); }, ms);
  const f = (x) => { if (pred(x)) { clearTimeout(t); em.off(ev, f); r(x); } };
  em.on(ev, f);
});
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function main() {
  const mk = (n) => {
    const node = new ShareNode({ dataDir: path.join(tmp, n, 'data'), tcpPort: 0, discovery: false });
    node.store.updateSettings({ downloadDir: path.join(tmp, n, 'downloads') });
    node.setName(n);
    return node;
  };
  const a = mk('mac-A');
  const b = mk('win-B');
  await a.start();
  const bPort = await b.start();

  // --- add by IP + pair (numeric comparison) ---
  const { id: bId } = await a.addByAddress('127.0.0.1', bPort);
  const codes = {};
  a.once('pair-outgoing', (e) => { codes.a = e.code; });
  b.once('pair-request', (e) => { codes.b = e.code; b.respondPair(e.reqId, true); });
  assert.strictEqual(await a.pair(bId), true);
  assert.strictEqual(codes.a, codes.b, 'both sides must show the same code');
  assert.ok(b.store.peers[a.identity.id] && a.store.peers[bId], 'both sides stored the pairing');
  console.log('✓ paired, code', codes.a);

  // --- declined pairing does not store ---
  const c = mk('C');
  await c.start();
  await c.addByAddress('127.0.0.1', bPort);
  b.once('pair-request', (e) => b.respondPair(e.reqId, false));
  assert.strictEqual(await c.pair(bId), false);
  assert.ok(!b.store.peers[c.identity.id]);
  console.log('✓ declined pairing rejected');

  // --- unpaired device cannot open a session ---
  c.store.addPeer({ id: bId, name: 'B', pub: b.identity.pub, addr: '127.0.0.1', port: bPort });
  await assert.rejects(c._openSession(bId), /not paired/);
  console.log('✓ unpaired session refused');

  // --- folder transfer ---
  const src = path.join(tmp, 'src', 'Project Folder');
  fs.mkdirSync(path.join(src, 'sub', 'deeper'), { recursive: true });
  fs.mkdirSync(path.join(src, 'empty'), { recursive: true });
  fs.writeFileSync(path.join(src, 'a.txt'), 'hello ✓ tiếng Việt');
  fs.writeFileSync(path.join(src, 'zero.bin'), '');
  fs.writeFileSync(path.join(src, 'sub', 'deeper', 'big.bin'), crypto.randomBytes(200 * 1024 * 1024 + 123));
  const single = path.join(tmp, 'src', 'photo.jpg');
  fs.writeFileSync(single, crypto.randomBytes(3 * 1024 * 1024));

  const t0 = Date.now();
  a.sendFiles(bId, [src, single]);
  const outDone = await once(a, 'transfer', (p) => p.direction === 'out' && ['done', 'failed'].includes(p.state));
  assert.strictEqual(outDone.state, 'done', outDone.error);
  const secs = (Date.now() - t0) / 1000;
  const dl = b.settings.downloadDir;
  for (const rel of ['Project Folder/a.txt', 'Project Folder/zero.bin', 'Project Folder/sub/deeper/big.bin']) {
    assert.strictEqual(sha(path.join(dl, rel)), sha(path.join(tmp, 'src', rel)), rel);
  }
  assert.strictEqual(sha(path.join(dl, 'photo.jpg')), sha(single));
  assert.ok(fs.statSync(path.join(dl, 'Project Folder', 'empty')).isDirectory());
  assert.ok(!fs.readdirSync(path.join(dl, 'Project Folder', 'sub', 'deeper')).some((n) => n.endsWith('part')));
  console.log(`✓ folder + file transfer verified (${(outDone.total / 1048576).toFixed(0)} MB in ${secs.toFixed(2)}s = ${(outDone.total / 1048576 / secs).toFixed(0)} MB/s encrypted, localhost)`);

  // --- name collision ---
  a.sendFiles(bId, [single]);
  await once(a, 'transfer', (p) => p.direction === 'out' && p.state === 'done');
  assert.ok(fs.existsSync(path.join(dl, 'photo (1).jpg')));
  console.log('✓ duplicate name → "photo (1).jpg"');

  // --- manual accept / decline ---
  b.updateSettings({ autoAccept: false });
  b.once('transfer-request', (r) => b.respondTransfer(r.tid, false));
  a.sendFiles(bId, [single]);
  const declined = await once(a, 'transfer', (p) => p.direction === 'out' && ['done', 'failed'].includes(p.state));
  assert.strictEqual(declined.state, 'failed');
  assert.match(declined.error, /declined/);
  b.updateSettings({ autoAccept: true });
  console.log('✓ manual decline');

  // --- cancel mid-transfer (sender side, then receiver side) leaves no partial files ---
  const listParts = () => fs.readdirSync(dl, { recursive: true }).filter((n) => String(n).endsWith('.shareanw-part'));
  const hookFirstChunk = (fn) => {
    b.updateSettings({ autoAccept: false });
    b.once('transfer-request', (r) => {
      const { ss } = b.pendingTransfers.get(r.tid);
      ss.once('chunk', () => fn(r.tid));
      b.respondTransfer(r.tid, true);
    });
  };
  let outTid;
  hookFirstChunk(() => a.cancelTransfer(outTid));
  outTid = a.sendFiles(bId, [src]);
  const [sc1, sc2] = await Promise.all([
    once(a, 'transfer', (p) => p.tid === outTid && ['done', 'failed', 'cancelled'].includes(p.state)),
    once(b, 'transfer', (p) => p.direction === 'in' && ['done', 'failed', 'cancelled'].includes(p.state)),
  ]);
  assert.strictEqual(sc1.state, 'cancelled');
  assert.strictEqual(sc2.state, 'cancelled');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(listParts(), []);
  console.log('✓ sender cancel: receiver stops cleanly, no .part files');

  hookFirstChunk((tid) => b.cancelTransfer(tid));
  outTid = a.sendFiles(bId, [src]);
  const [rc1, rc2] = await Promise.all([
    once(a, 'transfer', (p) => p.tid === outTid && ['done', 'failed', 'cancelled'].includes(p.state)),
    once(b, 'transfer', (p) => p.direction === 'in' && ['done', 'failed', 'cancelled'].includes(p.state)),
  ]);
  assert.strictEqual(rc1.state, 'cancelled');
  assert.strictEqual(rc2.state, 'cancelled');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(listParts(), []);
  b.updateSettings({ autoAccept: true });
  console.log('✓ receiver cancel: sender stops cleanly, no .part files');

  // --- clipboard (both directions) ---
  // mark peers online for broadcast (normally discovery does this)
  a._sawDevice({ id: bId, name: 'win-B', platform: 'windows', addr: '127.0.0.1', port: bPort });
  b._sawDevice({ id: a.identity.id, name: 'mac-A', platform: 'mac', addr: '127.0.0.1', port: a.port });
  const gotB = once(b, 'clipboard');
  await a.broadcastClipboard({ kind: 'text', data: 'xin chào 👋' });
  assert.deepStrictEqual((await gotB).clip, { kind: 'text', data: 'xin chào 👋' });
  const img = crypto.randomBytes(5 * 1024 * 1024).toString('base64');
  const gotA = once(a, 'clipboard');
  await b.broadcastClipboard({ kind: 'image', data: img });
  assert.strictEqual((await gotA).clip.data, img);
  console.log('✓ clipboard text + 5MB image both directions');

  // --- unpair propagates ---
  await a.unpair(bId);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!a.store.peers[bId] && !b.store.peers[a.identity.id]);
  console.log('✓ unpair removes pairing on both sides');

  a.stop(); b.stop(); c.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nALL TESTS PASSED');
}

main().catch((e) => { console.error('✗ FAILED:', e); process.exit(1); });
