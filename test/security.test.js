'use strict';
/* Hostile-input tests: path traversal, reserved names, tampering, impersonation. Run: node test/security.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { ShareNode } = require('../src/core/node');
const { clientHandshake } = require('../src/core/secure-channel');
const { safeRel } = require('../src/core/transfer');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shareanw-sec-'));
const once = (em, ev, pred = () => true, ms = 15000) => new Promise((r, j) => {
  const t = setTimeout(() => { em.off(ev, f); j(new Error(`timeout waiting for ${ev}`)); }, ms);
  const f = (x) => { if (pred(x)) { clearTimeout(t); em.off(ev, f); r(x); } };
  em.on(ev, f);
});
const connect = (port) => new Promise((r, j) => { const s = net.connect(port, '127.0.0.1', () => r(s)); s.on('error', j); });

async function main() {
  // --- pure sanitizer ---
  for (const win of [true, false]) {
    assert.deepStrictEqual(safeRel('../../etc/passwd', win), ['etc', 'passwd']);
    assert.deepStrictEqual(safeRel('..\\..\\Windows\\System32\\x.dll', win), ['Windows', 'System32', 'x.dll']);
    assert.deepStrictEqual(safeRel('/abs/olute', win), ['abs', 'olute']);
    const nfd = 'tiếng Việt.txt'.normalize('NFD');
    assert.strictEqual(safeRel(nfd, win)[0], 'tiếng Việt.txt'.normalize('NFC'));
  }
  // receiving on Windows: reserved names / chars are rewritten
  assert.deepStrictEqual(safeRel('C:\\evil', true), ['C_', 'evil']);
  assert.deepStrictEqual(safeRel('dir/CON', true), ['dir', '_CON']);
  assert.deepStrictEqual(safeRel('dir/nul.txt', true), ['dir', '_nul.txt']);
  assert.deepStrictEqual(safeRel('a:b*c?.txt', true), ['a_b_c_.txt']);
  assert.deepStrictEqual(safeRel('trailing. ', true), ['trailing']);
  // receiving on macOS: names that are fine there are kept as-is
  assert.deepStrictEqual(safeRel('con/a?b.txt', false), ['con', 'a?b.txt']);
  console.log('✓ path sanitizer (traversal, absolute, drive letters, reserved names, NFD→NFC)');

  // --- set up a paired pair ---
  const mk = (n) => {
    const node = new ShareNode({ dataDir: path.join(tmp, n, 'data'), tcpPort: 0, discovery: false });
    node.store.updateSettings({ downloadDir: path.join(tmp, n, 'dl') });
    return node;
  };
  const a = mk('a');
  const b = mk('b');
  await a.start();
  const bPort = await b.start();
  const { id: bId } = await a.addByAddress('127.0.0.1', bPort);
  b.once('pair-request', (e) => b.respondPair(e.reqId, true));
  assert.ok(await a.pair(bId));

  // --- malicious offer from a paired peer cannot escape the download dir ---
  const ss = await a._openSession(bId);
  ss.send({ t: 'files', tid: 'x', name: 'evil', total: 4, items: [{ rel: '../../../escape.txt', size: 2 }, { rel: '/etc/../../abs.txt', size: 2 }] });
  await ss.waitFor('accept');
  await ss.sendChunk(Buffer.from('hi')); ss.send({ t: 'eof' });
  await ss.sendChunk(Buffer.from('yo')); ss.send({ t: 'eof' });
  await ss.waitFor('done');
  ss.end();
  const dl = b.settings.downloadDir;
  assert.ok(!fs.existsSync(path.join(tmp, 'escape.txt')) && !fs.existsSync(path.join(tmp, 'b', 'escape.txt')));
  assert.strictEqual(fs.readFileSync(path.join(dl, 'escape.txt'), 'utf8'), 'hi');
  assert.strictEqual(fs.readFileSync(path.join(dl, 'etc', 'abs.txt'), 'utf8'), 'yo');
  console.log('✓ traversal paths from a peer stay inside the download folder');

  // --- peer sending more bytes than announced is cut off ---
  const ss2 = await a._openSession(bId);
  ss2.send({ t: 'files', tid: 'y', name: 'liar', total: 2, items: [{ rel: 'liar.txt', size: 2 }] });
  await ss2.waitFor('accept');
  const failed = once(b, 'transfer', (p) => p.name === 'liar' && p.state === 'failed');
  await ss2.sendChunk(Buffer.from('way more than two bytes'));
  assert.match((await failed).error, /size mismatch/);
  assert.ok(!fs.existsSync(path.join(dl, 'liar.txt')));
  console.log('✓ oversize data rejected, nothing written');

  // --- tampered ciphertext kills the connection ---
  const ss3 = await a._openSession(bId);
  const closed = new Promise((r) => ss3.on('close', r));
  const origWrite = ss3.socket.write.bind(ss3.socket);
  ss3.socket.write = (buf) => { const c = Buffer.from(buf); c[c.length - 20] ^= 0xff; return origWrite(c); };
  ss3.send({ t: 'ping' });
  await closed;
  console.log('✓ tampered frame → receiver drops connection');

  // --- impersonation: knows the paired id, but not the private key ---
  const fakeKeys = require('../src/core/secure-channel').generateIdentityKeys();
  const fake = { ...a.identity, pub: fakeKeys.pub, privKey: crypto.createPrivateKey(fakeKeys.priv) };
  await assert.rejects(clientHandshake(await connect(bPort), fake, 'session'), /key mismatch|closed/);
  console.log('✓ impersonating a paired device id with another key is refused');

  // --- garbage / oversized frame on the port doesn't crash the server ---
  const g = await connect(bPort);
  g.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 1, 2, 3]));
  await new Promise((r) => g.on('close', r));
  const g2 = await connect(bPort);
  g2.write(Buffer.concat([Buffer.from([0, 0, 0, 5]), Buffer.from('nojsn')]));
  await new Promise((r) => g2.on('close', r));
  // still alive?
  const info = await clientHandshake(await connect(bPort), a.identity, 'info');
  assert.strictEqual(info.peer.id, bId);
  console.log('✓ garbage input closes that socket, server keeps running');

  a.stop(); b.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nSECURITY TESTS PASSED');
}
main().catch((e) => { console.error('✗ FAILED:', e); process.exit(1); });
