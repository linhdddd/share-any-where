'use strict';
/** Node side of the macOS input helper: spawns the Swift binary, bridges stdio. */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');

function helperPath() {
  // packaged: resources/native/mac/shareanw-input ; dev: native/mac/build/shareanw-input
  const candidates = [
    path.join(process.resourcesPath || '', 'native', 'mac', 'shareanw-input'),
    path.join(__dirname, '..', '..', 'native', 'mac', 'build', 'shareanw-input'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || candidates[candidates.length - 1];
}

class MacInput extends EventEmitter {
  constructor(bin = helperPath()) { super(); this.bin = bin; this.proc = null; this.buf = ''; }

  start(opts = {}) {
    const poll = opts.poll !== false;
    if (this.proc) return Promise.resolve(this.screen);
    return new Promise((resolve, reject) => {
      const proc = spawn(this.bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      this.proc = proc;
      proc.on('error', reject);
      proc.stderr.on('data', (d) => this.emit('log', `[mac-input] ${d}`));
      proc.stdout.on('data', (d) => this._onData(d));
      proc.on('exit', (code) => { this.proc = null; this.emit('exit', code); });
      this.once('ready', (m) => { this.screen = (m && m.w && m.h) ? { w: m.w, h: m.h } : null; if (poll) this.send({ c: 'start' }); resolve(this.screen); });
      setTimeout(() => reject(new Error('mac-input helper did not become ready')), 4000);
    });
  }

  _onData(d) {
    this.buf += d.toString('utf8');
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      this.emit(m.e, m);
      this.emit('event', m);
    }
  }

  send(obj) { if (this.proc) this.proc.stdin.write(JSON.stringify(obj) + '\n'); }

  setCapture(on) { this.send({ c: 'capture', on: !!on }); }
  clipStart() { this.send({ c: 'clip-start' }); }
  clipStop() { this.send({ c: 'clip-stop' }); }
  clipRead() { this.send({ c: 'clip-read' }); }
  clipWrite(paths) { this.send({ c: 'clip-write', paths }); }
  inject(ev) { this.send({ c: 'inject', ev }); }
  warp(x, y) { this.send({ c: 'warp', x: Math.round(x), y: Math.round(y) }); }

  stop() {
    if (!this.proc) return;
    this.send({ c: 'quit' });
    const p = this.proc;
    setTimeout(() => { try { p.kill(); } catch { /* already gone */ } }, 300);
    this.proc = null;
  }
}

module.exports = { MacInput, helperPath };
