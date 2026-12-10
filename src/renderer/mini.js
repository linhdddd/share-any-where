'use strict';
/* global api */
const $ = (id) => document.getElementById(id);
let devices = [];
let chosen = null; // peer id the user picked when several are online

function onlinePaired() { return devices.filter((d) => d.paired && d.online); }

function target() {
  const on = onlinePaired();
  if (!on.length) return null;
  if (on.length === 1) return on[0];
  return on.find((d) => d.id === chosen) || on[0];
}

function render() {
  const on = onlinePaired();
  const pick = $('pick');
  const t = target();
  if (on.length > 1) {
    pick.style.display = '';
    pick.replaceChildren(...on.map((d) => {
      const o = document.createElement('option');
      o.value = d.id; o.textContent = d.name; if (t && d.id === t.id) o.selected = true;
      return o;
    }));
  } else {
    pick.style.display = 'none';
  }
  $('target').textContent = t ? t.name : 'Chưa có máy nào';
  $('hint').textContent = t ? 'Kéo file / thư mục vào đây' : 'Ghép đôi & mở máy kia';
}

$('pick').addEventListener('change', (e) => { chosen = e.target.value; render(); });
$('hide').addEventListener('click', () => api.miniHide());
$('openMain').addEventListener('click', () => api.showMain());

function foot(msg, ok = false) {
  const f = $('foot');
  f.textContent = msg;
  f.classList.toggle('ok', ok);
}

// drag & drop
const zone = $('zone');
let depth = 0;
['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => {
  e.preventDefault();
  if (ev === 'dragenter') { depth++; zone.classList.add('drag'); }
  e.dataTransfer.dropEffect = target() ? 'copy' : 'none';
}));
zone.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; zone.classList.remove('drag'); } });
zone.addEventListener('drop', (e) => {
  e.preventDefault();
  depth = 0; zone.classList.remove('drag');
  const t = target();
  if (!t) { foot('Chưa có máy nào trực tuyến'); return; }
  const files = Array.from(e.dataTransfer.files);
  if (!files.length) { foot('Không có file'); return; }
  api.sendFiles(t.id, files).then(() => foot(`Đang gửi tới ${t.name}…`)).catch((err) => foot('Lỗi: ' + err.message));
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

// transfer progress (only for sends initiated here or anywhere — show outgoing)
const bar = $('pbar'), barI = $('pbarI');
api.on('transfer', (p) => {
  if (p.direction !== 'out') return;
  if (p.state === 'active') {
    bar.classList.add('show');
    barI.style.width = (p.total ? Math.min(100, p.bytes / p.total * 100) : 0).toFixed(0) + '%';
    foot(`${p.name || ''}`);
  } else if (p.state === 'done') {
    barI.style.width = '100%'; foot('Đã gửi ✓', true);
    setTimeout(() => { bar.classList.remove('show'); foot(''); }, 1800);
  } else if (['failed', 'cancelled', 'declined'].includes(p.state)) {
    bar.classList.remove('show');
    foot(p.state === 'declined' ? 'Máy kia từ chối' : 'Lỗi gửi');
  }
});

api.on('devices', (d) => { devices = d; render(); });
api.state().then((s) => { devices = s.devices; render(); }).catch(() => {});
render();
