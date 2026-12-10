'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = async (ch, ...args) => {
  const r = await ipcRenderer.invoke(ch, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

const EVENTS = ['devices', 'pair-request', 'pair-request-end', 'pair-outgoing', 'pair-result', 'transfer', 'transfer-request', 'clipboard', 'clipboard-files', 'log', 'kvm'];

contextBridge.exposeInMainWorld('api', {
  state: () => invoke('state'),
  pair: (id) => invoke('pair', id),
  cancelPair: () => invoke('cancel-pair'),
  respondPair: (reqId, accept) => invoke('respond-pair', reqId, accept),
  unpair: (id) => invoke('unpair', id),
  addAddress: (host, port) => invoke('add-address', host, port),
  // File.path is gone in modern Electron; resolve real paths here.
  sendFiles: (id, files) => invoke('send-paths', id, files.map((f) => webUtils.getPathForFile(f)).filter(Boolean)),
  pickAndSend: (id, folders) => invoke('pick-and-send', id, folders),
  cancelTransfer: (tid) => invoke('cancel-transfer', tid),
  respondTransfer: (tid, accept) => invoke('respond-transfer', tid, accept),
  setName: (n) => invoke('set-name', n),
  updateSettings: (p) => invoke('update-settings', p),
  chooseDownloadDir: () => invoke('choose-download-dir'),
  openDownloads: () => invoke('open-downloads'),
  showItem: (p) => invoke('show-item', p),
  sendClipboardNow: () => invoke('send-clipboard-now'),
  clipHistory: () => invoke('clip-history'),
  recopyClip: (id) => invoke('clip-recopy', id),
  resendClip: (id) => invoke('clip-resend', id),
  kvmState: () => invoke('kvm-state'),
  kvmEnable: (peerId, side) => invoke('kvm-enable', peerId, side),
  kvmDisable: () => invoke('kvm-disable'),
  kvmSetSide: (side) => invoke('kvm-set-side', side),
  kvmOpenAccessibility: () => invoke('kvm-open-accessibility'),
  miniHide: () => invoke('mini-hide'),
  showMain: () => invoke('show-main'),
  toggleMini: () => invoke('toggle-mini'),
  on: (ev, cb) => {
    if (!EVENTS.includes(ev)) throw new Error('unknown event ' + ev);
    ipcRenderer.on(ev, (_e, payload) => cb(payload));
  },
});
