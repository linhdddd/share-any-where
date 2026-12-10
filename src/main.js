'use strict';
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, nativeTheme, screen, systemPreferences, globalShortcut } = require('electron');
const { ShareNode } = require('./core/node');
const { ClipboardSync } = require('./clipboard-sync');
const { KvmManager } = require('./core/kvm');
const { createInputBackend } = require('./native');

// Optional second profile for testing two instances on one machine: SHAREANW_PROFILE=second npm start
const profile = process.env.SHAREANW_PROFILE;
if (process.env.SHAREANW_USER_DATA) app.setPath('userData', process.env.SHAREANW_USER_DATA);
else if (profile) app.setPath('userData', path.join(app.getPath('appData'), `ShareAnw-${profile}`));
else if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let node = null;
let clip = null;
let kvm = null;            // KvmManager, created on first enable
let kvmBackend = null;     // { helper, path, built, unsupported }
let kvmPeerId = null;      // the device we share input with
let kvmState = 'local';
let clipHelper = null;     // separate native instance for clipboard-file bridge

// Clipboard history kept in the main process (full content stays here; the UI only
// gets metadata + an id, so large images don't cross the bridge until replayed).
const CLIP_HISTORY_MAX = 40;
const clipHistory = [];
let clipSeq = 0;

function clipMeta(e) {
  return {
    id: e.id, kind: e.kind, direction: e.direction, from: e.from || null, at: e.at,
    preview: e.kind === 'text' ? e.data.slice(0, 280) : null,
    bytes: e.kind === 'image' ? Math.floor(e.data.length * 3 / 4) : e.data.length,
  };
}

function pushClip({ direction, kind, data, from }) {
  // Collapse an immediate duplicate (e.g. our own change echoed back).
  const last = clipHistory[0];
  if (last && last.kind === kind && last.data === data && Date.now() - last.at < 1500) return;
  const e = { id: 'c' + (++clipSeq), direction, kind, data, from, at: Date.now() };
  clipHistory.unshift(e);
  if (clipHistory.length > CLIP_HISTORY_MAX) clipHistory.length = CLIP_HISTORY_MAX;
  send('clipboard', clipMeta(e));
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  if (miniWin && !miniWin.isDestroyed()) miniWin.webContents.send(channel, payload);
}

// ---------- software KVM ----------
function kvmHasPermission() {
  if (process.platform !== 'darwin') return true; // windows needs no prior grant
  try { return systemPreferences.isTrustedAccessibilityClient(false); } catch { return true; }
}

function kvmInfo() {
  return {
    available: !!(kvmBackend && kvmBackend.built && !kvmBackend.unsupported),
    built: !!(kvmBackend && kvmBackend.built),
    unsupported: !!(kvmBackend && kvmBackend.unsupported),
    platform: process.platform,
    permission: kvmHasPermission(),
    enabled: !!(kvm && kvm.enabled),
    peerId: kvmPeerId,
    side: node ? node.settings.kvmSide : 'right',
    state: kvmState,
    peerScreen: (kvm && kvm.peerScreen) || null,
    localScreen: (kvm && kvm.localScreen) || null,
  };
}

function setupKvm() {
  kvmBackend = createInputBackend();
  node.on('input', ({ from, msg }) => { if (kvm && from === kvmPeerId) kvm.handlePeer(msg); });
  // Stop sharing input if the partner is unpaired.
  node.on('devices', (list) => {
    if (kvm && kvm.enabled && kvmPeerId && !list.some((d) => d.id === kvmPeerId && d.paired)) kvmDisable();
  });
}

async function kvmEnable(peerId, side) {
  if (!kvmBackend || !kvmBackend.built) throw new Error('bộ điều khiển chưa được build cho máy này (xem native/README.md)');
  if (kvmBackend.unsupported) throw new Error('hệ điều hành này chưa hỗ trợ');
  const peer = node.store.peers[peerId];
  if (!peer) throw new Error('hãy ghép đôi thiết bị trước');

  // Idempotent: a repeat click with the same peer + side is a no-op, so it never tears
  // down a session that is mid-crossing. Only a real change rebuilds.
  if (kvm && kvm.enabled && kvmPeerId === peerId && (!side || side === node.settings.kvmSide)) {
    return kvmInfo();
  }
  if (side) node.updateSettings({ kvmSide: side });

  if (kvm) { kvm.removeAllListeners(); kvm.disable(); }
  const disp = screen.getPrimaryDisplay();
  kvm = new KvmManager(kvmBackend.helper, {
    side: node.settings.kvmSide,
    localScreen: { w: disp.size.width, h: disp.size.height }, // fallback; helper reports exact
  });
  kvmPeerId = peerId;
  kvm.on('send', (m) => node.sendInput(peerId, m).catch(() => {}));
  kvm.on('state', (s) => { kvmState = s; send('kvm', kvmInfo()); });
  kvm.on('capture-failed', () => {
    send('kvm', { ...kvmInfo(), captureFailed: true });
    notify('Không bắt được chuột/phím', process.platform === 'darwin'
      ? 'Hãy cấp quyền Accessibility + Input Monitoring cho ShareAnw.'
      : 'Có thể một phần mềm bảo mật đang chặn.');
  });
  kvm.on('log', (m) => send('log', `kvm: ${m}`));
  await kvm.enable();
  // Global panic key. On the machine that is CONTROLLING, the capture layer swallows keys
  // (so the router's own Ctrl+Alt+Esc handler fires); on the controlled/idle machine this
  // global shortcut is what catches it. Either way: release input back to this machine.
  try {
    globalShortcut.register('Control+Alt+Escape', () => { kvm?.panic(); send('kvm', kvmInfo()); });
  } catch { /* some platforms may refuse the combo */ }
  kvmState = kvm.state;
  send('kvm', kvmInfo());
}

function kvmDisable() {
  try { globalShortcut.unregister('Control+Alt+Escape'); } catch { /* ignore */ }
  if (kvm) kvm.disable();
  kvmState = 'local';
  send('kvm', kvmInfo());
}

// ---------- clipboard-file bridge ----------
// Copy a file on one machine, paste it on the other: the native helper detects files
// on the clipboard, we ship the bytes, and set the peer's clipboard to the received copies.
function clipFilesAvailable() { return !!(kvmBackend && kvmBackend.built && !kvmBackend.unsupported); }

async function startClipFiles() {
  if (clipHelper || !clipFilesAvailable()) return;
  const b = createInputBackend(); // a SEPARATE helper instance from the KVM one
  clipHelper = b.helper;
  clipHelper.on('log', (m) => send('log', `clip-native: ${m}`));
  clipHelper.on('clip-files', (m) => {
    if (node.settings.clipboardSync && Array.isArray(m.paths) && m.paths.length) {
      node.sendClipboardFiles(m.paths).catch((e) => send('log', `clip files: ${e.message}`));
    }
  });
  clipHelper.on('exit', () => { clipHelper = null; });
  try { await clipHelper.start({ poll: false }); clipHelper.clipStart(); }
  catch (e) { send('log', `clip-native start: ${e.message}`); clipHelper = null; }
}

function stopClipFiles() { if (clipHelper) { clipHelper.stop(); clipHelper = null; } }

function setupClipFiles() {
  node.on('clipboard-files-in', async ({ from, paths }) => {
    if (!paths || !paths.length) return;
    try { await startClipFiles(); if (clipHelper) clipHelper.clipWrite(paths); } catch { /* ignore */ }
    const name = node.store.peers[from]?.name || 'thiết bị';
    notify('File đã vào clipboard', `${paths.length} mục từ ${name} — bấm Ctrl/Cmd+V để dán`, () => win?.show());
    send('clipboard-files', { from: name, count: paths.length });
  });
  if (node.settings.clipboardSync) startClipFiles();
}

function notify(title, body, onClick) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  if (onClick) n.on('click', onClick);
  n.show();
}

function createWindow() {
  win = new BrowserWindow({
    width: 900,
    height: 640,
    minWidth: 720,
    minHeight: 480,
    title: profile ? `ShareAnw (${profile})` : 'ShareAnw',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181d' : '#f6f7f9',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.removeMenu?.();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Dropping a file outside a drop zone must not navigate the window away.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

let miniWin = null;
function createMiniWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const w = 212, h = 196, margin = 22;
  miniWin = new BrowserWindow({
    width: w, height: h,
    x: wa.x + wa.width - w - margin,
    y: wa.y + wa.height - h - margin,
    frame: false, transparent: true, hasShadow: false,
    resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  miniWin.removeMenu?.();
  miniWin.setAlwaysOnTop(true, 'floating');
  miniWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  miniWin.loadFile(path.join(__dirname, 'renderer', 'mini.html'));
  miniWin.webContents.on('will-navigate', (e) => e.preventDefault());
  miniWin.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); miniWin.hide(); } });
}
function showMini() { if (!miniWin || miniWin.isDestroyed()) createMiniWindow(); miniWin.show(); }
function toggleMini() { if (miniWin && miniWin.isVisible()) miniWin.hide(); else showMini(); }

function state() {
  return { me: node.info(), settings: node.settings, devices: node.listDevices(), profile: profile || null };
}

async function boot() {
  node = new ShareNode({ dataDir: app.getPath('userData'), tcpPort: profile ? 0 : undefined });
  if (process.env.SHAREANW_DOWNLOAD_DIR) node.updateSettings({ downloadDir: process.env.SHAREANW_DOWNLOAD_DIR });
  await node.start();

  node.on('devices', (d) => send('devices', d));
  node.on('pair-request', (r) => {
    send('pair-request', r);
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    notify('Yêu cầu ghép đôi', `${r.name} muốn ghép đôi — mã ${r.code}`);
  });
  node.on('pair-request-end', (r) => send('pair-request-end', r));
  node.on('pair-outgoing', (r) => send('pair-outgoing', r));
  node.on('pair-result', (r) => send('pair-result', r));
  node.on('transfer-request', (r) => {
    send('transfer-request', r);
    notify('Có file gửi đến', `${r.fromName}: ${r.name}`, () => win?.show());
  });
  node.on('transfer', (p) => {
    send('transfer', p);
    if (p.direction === 'in' && p.state === 'done') {
      notify('Đã nhận', `${p.name} từ ${p.peerName || 'thiết bị'}`, () => p.savedTo?.[0] && shell.showItemInFolder(p.savedTo[0]));
    }
  });
  node.on('log', (m) => send('log', m));

  clip = new ClipboardSync({
    onLocalChange: (c) => {
      node.broadcastClipboard(c).catch(() => {});
      pushClip({ direction: 'out', kind: c.kind, data: c.data });
    },
  });
  node.on('clipboard', async ({ from, clip: c }) => {
    if (await clip.apply(c).catch(() => false)) {
      const name = node.store.peers[from]?.name || 'thiết bị';
      pushClip({ direction: 'in', from: name, kind: c.kind, data: c.data });
    }
  });
  if (node.settings.clipboardSync) clip.start();

  // ---------- software KVM (mouse/keyboard sharing) ----------
  setupKvm();
  setupClipFiles();

  // ---------- IPC ----------
  const h = (ch, fn) => ipcMain.handle(ch, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (e) { return { ok: false, error: e.message }; }
  });
  h('state', () => state());
  h('pair', (id) => node.pair(id));
  h('cancel-pair', () => node.cancelPair());
  h('respond-pair', (reqId, accept) => node.respondPair(reqId, accept));
  h('unpair', (id) => node.unpair(id));
  h('add-address', (host, port) => node.addByAddress(String(host).trim(), Number(port) || undefined));
  h('send-paths', (id, paths) => {
    if (!Array.isArray(paths) || !paths.length) throw new Error('no files');
    return node.sendFiles(id, paths);
  });
  h('pick-and-send', async (id, folders) => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Chọn để gửi',
      properties: folders ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return node.sendFiles(id, r.filePaths);
  });
  h('cancel-transfer', (tid) => node.cancelTransfer(tid));
  h('respond-transfer', (tid, accept) => node.respondTransfer(tid, accept));
  h('set-name', (name) => { node.setName(name); return state(); });
  h('update-settings', async (patch) => {
    const allowed = {};
    for (const k of ['clipboardSync', 'autoAccept']) if (k in patch) allowed[k] = !!patch[k];
    node.updateSettings(allowed);
    if ('clipboardSync' in allowed) {
      clip.stop(); if (allowed.clipboardSync) await clip.start();
      if (allowed.clipboardSync) startClipFiles(); else stopClipFiles();
    }
    return state();
  });
  h('choose-download-dir', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: node.settings.downloadDir });
    if (!r.canceled && r.filePaths[0]) node.updateSettings({ downloadDir: r.filePaths[0] });
    return state();
  });
  h('open-downloads', () => shell.openPath(node.settings.downloadDir));
  h('show-item', (p) => shell.showItemInFolder(p));
  h('mini-hide', () => { miniWin?.hide(); return true; });
  h('show-main', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } return true; });
  h('toggle-mini', () => { toggleMini(); return true; });
  h('clip-history', () => clipHistory.map(clipMeta));
  h('clip-recopy', async (id) => {
    const e = clipHistory.find((x) => x.id === id);
    if (!e) throw new Error('mục clipboard không còn');
    if (!await clip.apply({ kind: e.kind, data: e.data })) throw new Error('không ghi được vào clipboard');
    return true;
  });
  h('kvm-state', () => kvmInfo());
  h('kvm-enable', (peerId, side) => kvmEnable(peerId, side));
  h('kvm-disable', () => kvmDisable());
  h('kvm-set-side', (side) => {
    node.updateSettings({ kvmSide: side });
    if (kvm) kvm.setSide(side);
    return kvmInfo();
  });
  h('kvm-open-accessibility', () => {
    if (process.platform === 'darwin') {
      systemPreferences.isTrustedAccessibilityClient(true); // triggers the prompt
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    }
    return true;
  });
  h('clip-resend', async (id) => {
    const e = clipHistory.find((x) => x.id === id);
    if (!e) throw new Error('mục clipboard không còn');
    const online = node.listDevices().filter((d) => d.paired && d.online);
    if (!online.length) throw new Error('chưa có thiết bị đã ghép đôi nào trực tuyến');
    await clip.apply({ kind: e.kind, data: e.data }); // put it on our clipboard too, so it's consistent
    const was = node.settings.clipboardSync;
    node.settings.clipboardSync = true;
    try { await node.broadcastClipboard({ kind: e.kind, data: e.data }); } finally { node.settings.clipboardSync = was; }
    return true;
  });
  h('send-clipboard-now', async () => {
    const c = await clip.snapshot();
    if (!c) throw new Error('clipboard trống');
    const online = node.listDevices().filter((d) => d.paired && d.online);
    if (!online.length) throw new Error('chưa có thiết bị đã ghép đôi nào trực tuyến');
    const was = node.settings.clipboardSync;
    // "send now" works even when auto-sync is off
    node.settings.clipboardSync = true;
    try { await node.broadcastClipboard(c); } finally { node.settings.clipboardSync = was; }
  });

  createWindow();
  createMiniWindow();
  showMini(); // the small drag-drop window is visible by default
}

app.whenReady().then(boot).catch((e) => {
  console.error('[shareanw] startup failed:', e);
  dialog.showErrorBox('ShareAnw', `Không khởi động được: ${e.message}`);
  app.quit();
});

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
app.on('activate', () => { if (!win || win.isDestroyed()) createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { app.isQuitting = true; kvm?.disable(); stopClipFiles(); clip?.stop(); node?.stop(); });
