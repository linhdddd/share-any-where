'use strict';
/**
 * Platform-neutral input backend for the software-KVM feature.
 * Returns a helper with: start(), stop(), setCapture(on), inject(ev), warp(x,y),
 * and events: ready, pos{x,y}, move{dx,dy}, button{button,down}, scroll{dx,dy},
 * key{key,down}, capture{on,ok}, exit, log.
 *
 * Throws on unsupported platforms, and the helper's start() rejects if the native
 * binary is missing (not built yet) — callers surface that to the user.
 */
const fs = require('fs');

function createInputBackend() {
  if (process.platform === 'darwin') {
    const { MacInput, helperPath } = require('./mac-input');
    return { helper: new MacInput(), path: helperPath(), built: fs.existsSync(helperPath()) };
  }
  if (process.platform === 'win32') {
    const { WinInput, helperPath } = require('./win-input');
    return { helper: new WinInput(), path: helperPath(), built: fs.existsSync(helperPath()) };
  }
  return { helper: null, path: null, built: false, unsupported: true };
}

module.exports = { createInputBackend };
