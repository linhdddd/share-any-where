'use strict';
/* global api */
const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v; // CSSOM, allowed under CSP
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
};

const S = { me: null, settings: null, devices: [], transfers: new Map(), feed: [], modal: null };
const PLATFORM_ICON = { mac: '🍎', windows: '🪟', linux: '🐧' };

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}
function toast(msg, ms = 2800) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}
async function run(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (e) { toast('Lỗi: ' + e.message, 4500); return undefined; }
}

// ---------- header ----------
function renderMe() {
  $('meName').textContent = S.me.name + (S.profile ? ` · ${S.profile}` : '');
  const addrs = S.me.addresses.map((a) => a.address).join(', ') || 'không có mạng';
  $('meSub').textContent = `${addrs} · cổng ${S.me.port} · ${S.me.fingerprint}`;
  $('clipToggle').checked = !!S.settings.clipboardSync;
}

$('meName').addEventListener('click', () => {
  const cur = S.me.name;
  const input = el('input', { value: cur, maxlength: 64 });
  openModal(el('div', {},
    el('h3', {}, 'Tên thiết bị'),
    el('p', {}, 'Tên hiển thị trên máy kia.'),
    input,
    el('div', { class: 'actions' },
      el('button', { class: 'ghost', onclick: closeModal }, 'Huỷ'),
      el('button', { onclick: async () => { const s = await run(() => api.setName(input.value.trim())); if (s) applyState(s); closeModal(); } }, 'Lưu'))));
  input.focus(); input.select();
});

$('clipToggle').addEventListener('change', async (e) => {
  const s = await run(() => api.updateSettings({ clipboardSync: e.target.checked }), e.target.checked ? 'Đã bật đồng bộ clipboard' : 'Đã tắt đồng bộ clipboard');
  if (s) applyState(s);
});
const sendNow = () => run(() => api.sendClipboardNow(), 'Đã gửi clipboard');
$('clipNow').addEventListener('click', sendNow);
$('clipNow2').addEventListener('click', sendNow);
$('openDl').addEventListener('click', () => run(() => api.openDownloads()));
$('miniBtn').addEventListener('click', () => run(() => api.toggleMini()));
$('settingsBtn').addEventListener('click', openSettings);

function openSettings() {
  const body = $('settingsTpl').content.cloneNode(true);
  const q = (n) => body.querySelector(`[name="${n}"]`);
  const auto = q('autoAccept');
  auto.checked = !!S.settings.autoAccept;
  auto.addEventListener('change', async () => { const s = await run(() => api.updateSettings({ autoAccept: auto.checked })); if (s) applyState(s); });
  const dir = q('downloadDir');
  dir.textContent = S.settings.downloadDir;
  q('chooseDir').addEventListener('click', async () => { const s = await run(() => api.chooseDownloadDir()); if (s) { applyState(s); dir.textContent = s.settings.downloadDir; } });
  q('addrs').textContent = S.me.addresses.map((a) => `${a.address}:${S.me.port} (${a.name})`).join('\n') || '—';
  q('close').addEventListener('click', closeModal);
  openModal(el('div', {}, body));
}

// ---------- devices ----------
function deviceSub(d) {
  if (!d.online) return 'Ngoại tuyến';
  return `Trực tuyến · ${d.addr || ''}`;
}

function renderDevices() {
  const paired = S.devices.filter((d) => d.paired);
  const nearby = S.devices.filter((d) => !d.paired && d.online);
  $('pairedEmpty').classList.toggle('hidden', paired.length > 0);
  $('nearbyEmpty').classList.toggle('hidden', nearby.length > 0);

  $('paired').replaceChildren(...paired.map((d) => {
    const card = el('div', { class: `card ${d.online ? 'online' : ''}`, 'data-id': d.id, title: d.online ? 'Kéo thả file / thư mục vào đây để gửi' : '' },
      el('div', { class: 'top' },
        el('div', { class: 'icon' }, PLATFORM_ICON[d.platform] || '💻'),
        el('div', { class: 'grow' },
          el('div', { class: 'name', title: d.name }, d.name),
          el('div', { class: 'status' }, el('span', { class: 'dot' }), deviceSub(d))),
        el('button', { class: 'iconbtn', title: 'Huỷ ghép đôi', onclick: () => confirmUnpair(d) }, '✕')),
      el('div', { class: 'btns' },
        el('button', { class: 'small', disabled: !d.online, onclick: () => run(() => api.pickAndSend(d.id, false)) }, 'Gửi file…'),
        el('button', { class: 'small ghost', disabled: !d.online, onclick: () => run(() => api.pickAndSend(d.id, true)) }, 'Thư mục…')));
    wireDrop(card, d);
    return card;
  }));

  $('nearby').replaceChildren(...nearby.map((d) => el('div', { class: 'row-device online' },
    el('div', { class: 'icon' }, PLATFORM_ICON[d.platform] || '💻'),
    el('div', { class: 'grow' },
      el('div', { class: 'name' }, d.name),
      el('div', { class: 'status' }, el('span', { class: 'dot' }), d.addr)),
    el('button', { class: 'small', onclick: () => startPair(d) }, 'Ghép đôi'))));
}

function confirmUnpair(d) {
  openModal(el('div', {},
    el('h3', {}, `Huỷ ghép đôi “${d.name}”?`),
    el('p', {}, 'Hai máy sẽ không gửi file hay clipboard cho nhau nữa cho tới khi ghép đôi lại.'),
    el('div', { class: 'actions' },
      el('button', { class: 'ghost', onclick: closeModal }, 'Không'),
      el('button', { class: 'danger', onclick: async () => { closeModal(); await run(() => api.unpair(d.id), 'Đã huỷ ghép đôi'); } }, 'Huỷ ghép đôi'))));
}

$('addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const host = $('addHost').value.trim();
  if (!host) return;
  const r = await run(() => api.addAddress(host, $('addPort').value));
  if (r) { toast(`Đã tìm thấy ${r.name}`); $('addHost').value = ''; }
});

// ---------- drag & drop ----------
let dragDepth = 0;
function onlinePaired() { return S.devices.filter((d) => d.paired && d.online); }

function wireDrop(card, d) {
  let depth = 0;
  card.addEventListener('dragenter', (e) => { e.preventDefault(); if (!d.online) return; depth++; card.classList.add('drag'); });
  card.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; card.classList.remove('drag'); } });
  card.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = d.online ? 'copy' : 'none'; });
  card.addEventListener('drop', (e) => {
    e.preventDefault(); e.stopPropagation();
    depth = 0; card.classList.remove('drag'); hideOverlay();
    if (!d.online) return toast(`${d.name} đang ngoại tuyến`);
    sendDropped(d, e.dataTransfer.files);
  });
}

function sendDropped(d, files) {
  if (!files || !files.length) return toast('Không có file nào');
  // FileList can't cross the contextBridge; an array of File objects can.
  run(() => api.sendFiles(d.id, Array.from(files)));
}

// Drop anywhere in the window when exactly one paired device is online.
function hideOverlay() { dragDepth = 0; $('dropOverlay').classList.add('hidden'); }
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  dragDepth++;
  const on = onlinePaired();
  if (on.length === 1 && !e.target.closest?.('.card')) {
    $('dropTarget').textContent = on[0].name;
    $('dropOverlay').classList.remove('hidden');
  }
});
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) hideOverlay(); });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  hideOverlay();
  const on = onlinePaired();
  if (on.length === 1) sendDropped(on[0], e.dataTransfer.files);
  else if (on.length > 1) toast('Thả vào đúng thẻ thiết bị muốn gửi');
  else toast('Chưa có thiết bị đã ghép đôi nào trực tuyến');
});

// ---------- pairing ----------
function startPair(d) {
  openModal(el('div', {},
    el('h3', {}, `Ghép đôi với ${d.name}`),
    el('p', {}, 'Đang kết nối…'),
    el('div', { class: 'actions' }, el('button', { class: 'ghost', onclick: () => { api.cancelPair(); closeModal(); } }, 'Huỷ'))), 'pair-out');
  api.pair(d.id).catch((e) => { if (S.modal === 'pair-out') closeModal(); toast('Lỗi: ' + e.message, 4500); });
}

api.on('pair-outgoing', (r) => {
  openModal(el('div', {},
    el('h3', {}, `Ghép đôi với ${r.name}`),
    el('p', {}, 'Kiểm tra máy kia hiện đúng mã này rồi bấm “Đồng ý” trên máy kia:'),
    el('div', { class: 'code' }, r.code.slice(0, 3) + ' ' + r.code.slice(3)),
    el('div', { class: 'actions' }, el('button', { class: 'ghost', onclick: () => { api.cancelPair(); closeModal(); } }, 'Huỷ'))), 'pair-out');
});

api.on('pair-result', (r) => {
  if (S.modal === 'pair-out' || S.modal === 'pair-in') closeModal();
  if (r.ok) toast('Ghép đôi thành công 🎉');
  else if (r.error !== 'cancelled') toast(r.error === 'declined' ? 'Máy kia đã từ chối' : 'Ghép đôi thất bại: ' + r.error, 4500);
});

const pairQueue = [];
api.on('pair-request', (r) => { pairQueue.push(r); if (S.modal !== 'pair-in') showNextPairRequest(); });
api.on('pair-request-end', (r) => {
  const i = pairQueue.findIndex((x) => x.reqId === r.reqId);
  if (i >= 0) pairQueue.splice(i, 1);
  if (S.modal === 'pair-in' && S.modalRef === r.reqId) { closeModal(); toast('Máy kia đã huỷ ghép đôi'); showNextPairRequest(); }
});
function showNextPairRequest() {
  const r = pairQueue[0];
  if (!r) return;
  const answer = async (ok) => {
    pairQueue.shift();
    closeModal();
    await run(() => api.respondPair(r.reqId, ok));
    showNextPairRequest();
  };
  openModal(el('div', {},
    el('h3', {}, `${r.name} muốn ghép đôi`),
    el('p', {}, `${r.addr} · ${r.platform}`),
    el('p', {}, 'Chỉ đồng ý nếu máy kia hiện CÙNG mã:'),
    el('div', { class: 'code' }, r.code.slice(0, 3) + ' ' + r.code.slice(3)),
    el('div', { class: 'actions' },
      el('button', { class: 'ghost', onclick: () => answer(false) }, 'Từ chối'),
      el('button', { onclick: () => answer(true) }, 'Đồng ý'))), 'pair-in', r.reqId);
}

// ---------- incoming transfer confirmation ----------
api.on('transfer-request', (r) => {
  openModal(el('div', {},
    el('h3', {}, `${r.fromName} gửi file`),
    el('p', {}, `${r.name} · ${r.files} file · ${fmtBytes(r.total)}`),
    el('div', { class: 'actions' },
      el('button', { class: 'ghost', onclick: () => { closeModal(); run(() => api.respondTransfer(r.tid, false)); } }, 'Từ chối'),
      el('button', { onclick: () => { closeModal(); run(() => api.respondTransfer(r.tid, true)); } }, 'Nhận'))), 'xfer', r.tid);
});

// ---------- activity feed ----------
const STATE_LABEL = { waiting: 'Đang chờ', active: 'Đang truyền', done: 'Xong', failed: 'Lỗi', cancelled: 'Đã huỷ', declined: 'Đã từ chối' };

api.on('transfer', (p) => {
  const prev = S.transfers.get(p.tid) || { tid: p.tid, firstAt: Date.now() };
  const merged = { ...prev, ...p };
  if (!p.total && prev.total) merged.total = prev.total; // failure events carry no totals
  if (!p.bytes && prev.bytes) merged.bytes = prev.bytes;
  if (p.state === 'failed' && /cancel/i.test(p.error || '')) merged.state = 'cancelled';
  if (S.modal === 'xfer' && S.modalRef === p.tid && p.state !== 'waiting') closeModal();
  S.transfers.set(p.tid, merged);
  if (!S.feed.includes(p.tid)) S.feed.unshift(p.tid);
  scheduleFeed();
});

// ---------- clipboard history ----------
S.clips = [];
api.on('clipboard', (c) => {
  S.clips = [c, ...S.clips.filter((x) => x.id !== c.id)].slice(0, 40);
  renderClips();
});

function timeAgo(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'vừa xong';
  if (s < 3600) return `${Math.floor(s / 60)} phút trước`;
  if (s < 86400) return `${Math.floor(s / 3600)} giờ trước`;
  return new Date(ts).toLocaleDateString('vi-VN');
}

function renderClips() {
  $('clipsEmpty').classList.toggle('hidden', S.clips.length > 0);
  $('clips').replaceChildren(...S.clips.map((c) => {
    const where = c.direction === 'in' ? `từ ${c.from || 'thiết bị'}` : 'của bạn';
    const kind = c.kind === 'image' ? `ảnh · ${fmtBytes(c.bytes)}` : 'văn bản';
    return el('div', { class: 'item clip' },
      el('div', { class: 't' },
        el('b', {}, c.kind === 'image' ? '🖼 Ảnh' : (c.preview || '(trống)')),
        el('span', { class: 'meta' }, timeAgo(c.at))),
      el('div', { class: 'meta' }, `${kind} · ${where}`),
      el('div', { class: 'acts' },
        el('button', { class: 'small', title: 'Copy về máy này để dán', onclick: () => run(() => api.recopyClip(c.id), 'Đã copy — giờ bạn dán được') }, 'Dùng lại'),
        el('button', { class: 'small ghost', title: 'Gửi lại sang (các) máy đã ghép đôi', onclick: () => run(() => api.resendClip(c.id), 'Đã gửi lại') }, 'Gửi lại')));
  }));
}

// ---------- software KVM ----------
S.kvm = null;
const KVM_STATE_TEXT = {
  local: { t: 'Sẵn sàng · chuột/phím đang ở máy này', c: '' },
  controlling: { t: '→ Đang điều khiển máy kia', c: 'on' },
  controlled: { t: '← Máy kia đang điều khiển máy này', c: 'on' },
};

api.on('kvm', (s) => { S.kvm = s; renderKvm(); if (s.captureFailed) toast('Không bắt được chuột/phím — kiểm tra quyền', 5000); });

function renderKvm() {
  const box = $('kvm');
  const k = S.kvm;
  if (!k) { box.replaceChildren(el('p', { class: 'empty' }, 'Đang kiểm tra…')); return; }
  if (k.unsupported) { box.replaceChildren(el('p', { class: 'empty' }, 'Hệ điều hành này chưa hỗ trợ.')); return; }
  if (!k.built) {
    box.replaceChildren(
      el('p', { class: 'empty' }, 'Chưa cài bộ điều khiển cho máy này.'),
      el('p', { class: 'empty' }, 'Build theo hướng dẫn trong native/README.md rồi mở lại app.'));
    return;
  }

  const onlinePeers = S.devices.filter((d) => d.paired && d.online);
  const kids = [];

  // state line
  const st = KVM_STATE_TEXT[k.state] || KVM_STATE_TEXT.local;
  kids.push(el('div', { class: `kvm-state ${k.enabled ? st.c : ''}` },
    el('span', { class: 'dot' }),
    k.enabled ? st.t : 'Đang tắt'));

  if (k.enabled) {
    const peer = S.devices.find((d) => d.id === k.peerId);
    kids.push(el('div', { class: 'kvm-row' },
      el('span', { class: 'muted' }, `Với ${peer ? peer.name : 'thiết bị'} · máy kia ở bên ${k.side === 'left' ? 'trái' : 'phải'}`),
      el('button', { class: 'small danger', onclick: () => run(() => api.kvmDisable()) }, 'Tắt')));
    kids.push(el('p', { class: 'empty' }, 'Di chuột kịch mép ' + (k.side === 'left' ? 'trái' : 'phải') + ' để sang máy kia; kịch mép kia để quay về.'));
    kids.push(el('p', { class: 'empty' }, '⎋ Thoát khẩn cấp: nhấn Ctrl + Alt + Esc để lấy lại chuột/phím về máy này bất cứ lúc nào.'));
  } else if (!onlinePeers.length) {
    kids.push(el('p', { class: 'empty' }, 'Cần một thiết bị đã ghép đôi đang trực tuyến.'));
  } else {
    const peerSel = el('select', { class: 'kvm-select' },
      ...onlinePeers.map((d) => el('option', { value: d.id }, d.name)));
    const sideSel = el('select', { class: 'kvm-select' },
      el('option', { value: 'right', selected: k.side !== 'left' }, 'Máy kia ở bên phải'),
      el('option', { value: 'left', selected: k.side === 'left' }, 'Máy kia ở bên trái'));
    kids.push(el('div', { class: 'kvm-row' }, peerSel, sideSel));
    kids.push(el('div', { class: 'kvm-row' },
      el('button', { class: 'small', onclick: () => run(() => api.kvmEnable(peerSel.value, sideSel.value)) }, 'Bật điều khiển chung')));
  }

  if (k.platform === 'darwin' && !k.permission) {
    kids.push(el('div', { class: 'kvm-warn' },
      el('span', {}, 'macOS cần quyền Accessibility + Input Monitoring cho ShareAnw.'),
      el('button', { class: 'small ghost', onclick: () => run(() => api.kvmOpenAccessibility()) }, 'Mở cài đặt quyền')));
  }

  box.replaceChildren(...kids);
}

api.on('clipboard-files', (c) => toast(`📋 ${c.count} file từ ${c.from} đã vào clipboard — Ctrl/Cmd+V để dán`, 4500));

api.on('log', (m) => console.log('[shareanw]', m));

let feedQueued = false;
function scheduleFeed() { if (!feedQueued) { feedQueued = true; requestAnimationFrame(() => { feedQueued = false; renderFeed(); }); } }

function renderFeed() {
  S.feed = S.feed.slice(0, 60);
  $('activityEmpty').classList.toggle('hidden', S.feed.length > 0);
  $('activity').replaceChildren(...S.feed.map((id) => {
    const t = S.transfers.get(id);
    if (!t) return null;
    const pct = t.total ? Math.min(100, (t.bytes / t.total) * 100) : (t.state === 'done' ? 100 : 0);
    const elapsed = ((t.finished || Date.now()) - (t.started || Date.now())) / 1000;
    const speed = elapsed > 0.3 ? t.bytes / elapsed : 0;
    const arrow = t.direction === 'out' ? `→ ${t.peerName || ''}` : `← ${t.peerName || ''}`;
    let meta = `${arrow} · ${STATE_LABEL[t.state] || t.state}`;
    if (t.state === 'active') meta += ` · ${fmtBytes(t.bytes)} / ${fmtBytes(t.total)} · ${fmtBytes(speed)}/s`;
    else if (t.state === 'done') meta += ` · ${fmtBytes(t.total)}${speed ? ` · ${fmtBytes(speed)}/s` : ''}`;
    else if (t.error && t.state !== 'cancelled') meta += ` · ${t.error}`;
    const acts = [];
    if (t.state === 'active' || t.state === 'waiting') acts.push(el('button', { class: 'small ghost', onclick: () => run(() => api.cancelTransfer(t.tid)) }, 'Huỷ'));
    if (t.state === 'done' && t.direction === 'in' && t.savedTo?.[0]) acts.push(el('button', { class: 'small ghost', onclick: () => run(() => api.showItem(t.savedTo[0])) }, 'Hiện trong thư mục'));
    return el('div', { class: `item ${t.state}` },
      el('div', { class: 't' }, el('b', { title: t.name }, t.name || '…'), el('span', { class: 'meta' }, t.files ? `${t.files} file` : '')),
      el('div', { class: 'meta' }, meta),
      el('div', { class: 'bar' }, el('i', { style: `width:${pct.toFixed(1)}%` })),
      acts.length ? el('div', { class: 'acts' }, acts) : null);
  }));
}

// ---------- modal ----------
function openModal(content, kind = 'generic', ref = null) {
  const m = $('modal');
  $('modalBody').replaceChildren(content);
  S.modal = kind; S.modalRef = ref;
  if (!m.open) m.showModal();
}
function closeModal() {
  S.modal = null; S.modalRef = null;
  if ($('modal').open) $('modal').close();
}
$('modal').addEventListener('cancel', (e) => {
  // Esc on a pairing prompt = decline/cancel, not a silent dismiss
  if (S.modal === 'pair-in') { e.preventDefault(); const r = pairQueue.shift(); closeModal(); if (r) api.respondPair(r.reqId, false); showNextPairRequest(); }
  else if (S.modal === 'pair-out') { api.cancelPair(); S.modal = null; }
  else S.modal = null;
});

// ---------- boot ----------
function applyState(s) {
  S.me = s.me; S.settings = s.settings; S.devices = s.devices; S.profile = s.profile;
  renderMe(); renderDevices();
}
api.on('devices', (d) => { S.devices = d; renderDevices(); renderKvm(); });
api.state().then(applyState).catch((e) => toast('Lỗi: ' + e.message));
api.clipHistory().then((h) => { S.clips = h || []; renderClips(); }).catch(() => {});
api.kvmState().then((s) => { S.kvm = s; renderKvm(); }).catch(() => {});
setInterval(renderFeed, 1000); // keep speed / elapsed text fresh
setInterval(renderClips, 30000); // refresh "time ago" labels
renderFeed();
renderClips();
