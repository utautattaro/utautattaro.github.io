// Gallery + viewer + generation UI. Static hosting friendly: data/models.json + localStorage.
const $ = s => document.querySelector(s);
let models = [];
let current = null;      // model being viewed/edited
let rot = 0;
let hits = [];

// Credits: free daily allowance, cache hits are free. Prototype keeps this client-side;
// production moves the ledger server-side (see README).
const DAILY_FREE = 10;
function creditState() {
  const today = new Date().toISOString().slice(0, 10);
  let s = JSON.parse(localStorage.getItem('vc-credits') || '{}');
  if (s.date !== today) s = { date: today, left: DAILY_FREE };
  return s;
}
function spendCredit() {
  const s = creditState();
  if (s.left <= 0) return false;
  s.left--; localStorage.setItem('vc-credits', JSON.stringify(s));
  $('#creditCount').textContent = s.left;
  return true;
}
function genCache() { return JSON.parse(localStorage.getItem('vc-gen-cache') || '{}'); }

const PAGE = 60;
let shown = PAGE;

async function loadModels() {
  const res = await fetch('data/models.json');
  const data = await res.json();
  const mine = JSON.parse(localStorage.getItem('vc-my-models') || '[]');
  // Legacy models with no voxel payload (12 of 936) stay in the data but off the gallery.
  models = [...mine, ...data.models.filter(m => m.voxelCount > 0)];
  renderGallery();
}

function renderGallery() {
  const q = $('#search').value.trim().toLowerCase();
  const sort = $('#sort').value;
  let list = models.filter(m => !q || (m.name + ' ' + m.author + ' ' + (m.tags || []).join(' ')).toLowerCase().includes(q));
  list.sort((a, b) => sort === 'view' ? b.view - a.view : sort === 'fav' ? b.favorite - a.favorite : sort === 'fork' ? (b.fork||0) - (a.fork||0) : (b.createdAt || '').localeCompare(a.createdAt || ''));
  const grid = $('#grid');
  grid.innerHTML = '';
  $('#emptyMsg').hidden = list.length > 0;
  $('#countMsg').textContent = `${list.length} 件のモデル`;
  $('#moreBtn').hidden = list.length <= shown;
  for (const m of list.slice(0, shown)) {
    const card = document.createElement('div');
    card.className = 'card';
    let visual;
    if (m.thumb) {
      visual = document.createElement('img');
      fetch('data/' + m.thumb).then(r => r.text()).then(t => {
        const bin = atob(t.trim()); const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        visual.src = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      }).catch(() => {});
      visual.alt = m.name;
      visual.loading = 'lazy';
    } else {
      visual = document.createElement('canvas');
      visual.width = 440; visual.height = 340;
    }
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `<div class="name"></div><div class="sub"></div>`;
    meta.querySelector('.name').textContent = m.name;
    meta.querySelector('.sub').textContent = `by ${m.author} ・ 👁 ${m.view} ・ ♥ ${m.favorite} ・ 🍴 ${m.fork||0}`;
    card.append(visual, meta);
    card.onclick = () => openViewer(structuredClone(m));
    grid.append(card);
    if (!m.thumb) renderVoxels(visual, m.voxels || [], 0);
  }
}

async function ensureVoxels(model) {
  if (model.voxels) return model.voxels;
  const res = await fetch('data/' + model.voxelsFile);
  let data;
  if (model.voxelsFile.endsWith('.gz.b64')) {
    const bin = atob((await res.text()).trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    data = await new Response(stream).json();
  } else data = await res.json();
  const voxels = [];
  for (let i = 0; i < data.v.length; i += 4)
    voxels.push([data.v[i], data.v[i + 1], data.v[i + 2], data.c[data.v[i + 3]]]);
  model.voxels = voxels;
  return voxels;
}

async function openViewer(model) {
  current = model; rot = 0;
  $('#viewerSection').hidden = false;
  $('#viewerTitle').textContent = model.name;
  $('#viewerMeta').textContent = `by ${model.author} ・ 読み込み中…`;
  $('#viewerSection').scrollIntoView({ behavior: 'smooth' });
  await ensureVoxels(model);
  if (current !== model) return;
  $('#viewerMeta').textContent = `by ${model.author} ・ ${model.voxels.length} voxels ・ 👁 ${model.view} ・ ♥ ${model.favorite} ・ 🍴 ${model.fork||0}`;
  renderLineage(model);
  drawViewer();
}
function modelById(id) { return models.find(m => m.id === id); }
function lineageLink(id, label) {
  const t = modelById(id); if (!t) return null;
  const a = document.createElement('a'); a.href = '#viewerSection';
  a.textContent = `${label}: ${t.name} (by ${t.author})`;
  a.onclick = e => { e.preventDefault(); openViewer(structuredClone(t)); };
  return a;
}
function renderLineage(model) {
  const el = $('#lineage'); el.innerHTML = '';
  const parts = [];
  if (model.originalOf && model.originalOf !== model.forkOf) parts.push(lineageLink(model.originalOf, 'Original'));
  if (model.forkOf) parts.push(lineageLink(model.forkOf, 'Ancestor'));
  else if (model.ancestorPrivate) { const sp = document.createElement('span'); sp.textContent = 'Ancestor: 非公開の祖先'; parts.push(sp); }
  for (const cid of (model.children || [])) parts.push(lineageLink(cid, 'Derivation'));
  parts.filter(Boolean).forEach((node, i) => { if (i) el.append(document.createElement('br')); el.append(node); });
  if (!parts.filter(Boolean).length) el.textContent = '系譜: なし（オリジナル）';
}
$('#forkBtn').onclick = () => {
  if (!current || !current.voxels) return;
  const fork = { ...structuredClone(current), id: 'fork-' + Date.now(),
    name: current.name + ' のフォーク', author: 'you', view: 0, favorite: 0, fork: 0,
    forkOf: current.id && !String(current.id).startsWith('mine-') ? current.id : null,
    originalOf: current.originalOf || (current.forkOf ? null : current.id),
    children: [], thumb: null, voxelsFile: null, source: 'fork',
    createdAt: new Date().toISOString() };
  openViewer(fork);
  alert('フォークしました。編集して「ギャラリーに保存」で系譜を引き継いで保存できます');
};
function drawViewer() { hits = renderVoxels($('#viewer'), current.voxels, rot); }

$('#rotateBtn').onclick = () => { rot = (rot + 1) % 4; drawViewer(); };
$('#downloadBtn').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(voxelsToSTL(current.voxels));
  a.download = (current.name || 'voxel') + '.stl';
  a.click();
};
$('#saveBtn').onclick = () => {
  const mine = JSON.parse(localStorage.getItem('vc-my-models') || '[]');
  mine.unshift({ ...current, id: 'mine-' + Date.now(), createdAt: new Date().toISOString(), source: 'generated' });
  localStorage.setItem('vc-my-models', JSON.stringify(mine));
  loadModels();
  alert('ギャラリーに保存しました（このブラウザ内）');
};

// Simple editing: click adds on top of the front-most voxel under cursor, right-click removes it.
$('#viewer').addEventListener('click', e => editAt(e, false));
$('#viewer').addEventListener('contextmenu', e => { e.preventDefault(); editAt(e, true); });
function editAt(e, remove) {
  if (!current) return;
  const rect = e.target.getBoundingClientRect();
  const mx = (e.clientX - rect.left) * (e.target.width / rect.width);
  const my = (e.clientY - rect.top) * (e.target.height / rect.height);
  let best = null, bestD = 1e9;
  for (const h of hits) {
    const d = (h.cx - mx) ** 2 + (h.cy - my) ** 2;
    if (d < bestD) { bestD = d; best = h; }
  }
  if (!best || bestD > (best.s * 1.4) ** 2) return;
  const [x, y, z] = current.voxels[best.idx];
  if (remove) current.voxels.splice(best.idx, 1);
  else if (!current.voxels.some(p => p[0] === x && p[1] === y + 1 && p[2] === z))
    current.voxels.push([x, y + 1, z, $('#colorPick').value]);
  drawViewer();
}

function generate(prompt) {
  const key = 'text:' + prompt.trim().toLowerCase();
  const cache = genCache();
  if (cache[key]) return { voxels: cache[key], cached: true };
  if (!spendCredit()) { alert('本日の無料生成枠を使い切りました。明日またどうぞ。'); return null; }
  const voxels = generateFromText(prompt);
  cache[key] = voxels;
  localStorage.setItem('vc-gen-cache', JSON.stringify(cache));
  return { voxels, cached: false };
}

$('#genBtn').onclick = () => {
  const prompt = $('#prompt').value.trim();
  if (!prompt) return;
  const r = generate(prompt);
  if (!r) return;
  openViewer({ id: 'gen-' + Date.now(), name: prompt, author: 'you', tags: ['generated'], view: 0, favorite: 0, voxels: r.voxels });
};
$('#prompt').addEventListener('keydown', e => { if (e.key === 'Enter') $('#genBtn').click(); });

$('#imgInput').addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => {
    const cv = document.createElement('canvas');
    cv.width = img.width; cv.height = img.height;
    const ctx = cv.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const voxels = generateFromImageData(ctx.getImageData(0, 0, img.width, img.height));
    openViewer({ id: 'img-' + Date.now(), name: file.name.replace(/\.[^.]+$/, ''), author: 'you', tags: ['image'], view: 0, favorite: 0, voxels });
  };
  img.src = URL.createObjectURL(file);
});

$('#search').addEventListener('input', () => { shown = PAGE; renderGallery(); });
$('#sort').addEventListener('change', () => { shown = PAGE; renderGallery(); });
$('#moreBtn').onclick = () => { shown += PAGE; renderGallery(); };
$('#creditCount').textContent = creditState().left;
loadModels();
