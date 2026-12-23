// Gallery + viewer + editor + generation UI. Static hosting friendly.
const $ = s => document.querySelector(s);
let models = [];
let current = null;
let view = null;
let tool = 'orbit';
let paintColor = '#e74c3c';
let undoStack = [], redoStack = [];
let dirty = false;
let activeTag = null;

// ---- Credits ----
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

// ---- Display title: legacy names are often the author name or the default
// "voxelover". Prefer a meaningful tag, keep the original name visible in meta.
function displayTitle(m) {
  const name = (m.name || '').trim();
  const generic = !name || name === 'voxelover' || name === m.author;
  if (!generic) return name;
  const tag = (m.tags || []).find(t => t && t !== name && t !== m.author);
  if (tag) return tag;
  return name && name !== 'voxelover' ? name : '無題のモデル';
}
function authorLabel(m) {
  return m.author && m.author !== '作者不明' ? m.author : '作者不明';
}

const PAGE = 60;
let shown = PAGE;

async function loadModels() {
  const res = await fetch('data/models.json');
  const data = await res.json();
  const mine = JSON.parse(localStorage.getItem('vc-my-models') || '[]');
  models = [...mine, ...data.models.filter(m => m.voxelCount > 0)];
  buildTagChips();
  renderGallery();
  const shared = await decodeShareHash();
  if (shared) { openViewer(shared); return; }
  const params = new URLSearchParams(location.search);
  if (params.get('q')) { $('#prompt').value = params.get('q'); $('#genBtn').click(); }
  else if (params.get('model')) {
    const m = modelById(params.get('model'));
    if (m) openViewer(structuredClone(m));
  }
}

function searchScore(m, tokens) {
  const title = displayTitle(m).toLowerCase();
  const name = (m.name || '').toLowerCase();
  const author = (m.author || '').toLowerCase();
  const tags = (m.tags || []).map(t => t.toLowerCase());
  let score = 0;
  for (const tok of tokens) {
    if (title === tok) score += 100;
    else if (title.startsWith(tok)) score += 60;
    else if (title.includes(tok)) score += 40;
    else if (tags.some(t => t === tok)) score += 50;
    else if (tags.some(t => t.includes(tok))) score += 30;
    else if (author === tok) score += 45;
    else if (author.includes(tok)) score += 25;
    else if (name.includes(tok) && name !== 'voxelover') score += 20;
    else return -1; // every token must match something real
  }
  return score;
}

function renderGallery() {
  const sort0 = $('#sort').value;
  $('#galleryTitle').textContent = sort0 === 'rank' ? 'Weekly Ranking' : sort0 === 'new' ? 'Recently' : 'Pickup';
  const q = $('#search').value.trim().toLowerCase();
  const tokens = q ? q.split(/\s+/) : [];
  const sort = $('#sort').value;
  let list = models.map(m => ({ m, s: tokens.length ? searchScore(m, tokens) : 0 }))
    .filter(x => x.s >= 0)
    .filter(x => !activeTag || (x.m.tags || []).some(t => t.trim().toLowerCase() === activeTag));
  const rankScore = m => (m.view || 0) + (m.favorite || 0) * 10 + (m.fork || 0) * 20;
  const bySort = (a, b) => sort === 'rank' ? rankScore(b.m) - rankScore(a.m)
    : sort === 'view' ? b.m.view - a.m.view
    : sort === 'fav' ? b.m.favorite - a.m.favorite
    : sort === 'fork' ? (b.m.fork || 0) - (a.m.fork || 0)
    : (b.m.createdAt || '').localeCompare(a.m.createdAt || '');
  list.sort((a, b) => (tokens.length && b.s !== a.s) ? b.s - a.s : bySort(a, b));
  list = list.map(x => x.m);
  const grid = $('#grid');
  grid.innerHTML = '';
  $('#emptyMsg').hidden = list.length > 0;
  $('#countMsg').textContent = (activeTag ? `タグ「${activeTag}」・` : '') +
    (q ? `「${$('#search').value.trim()}」の検索結果 ${list.length} 件` : `${list.length} 件のモデル`);
  $('#moreBtn').hidden = list.length <= shown;
  let rankPos = 0;
  for (const m of list.slice(0, shown)) {
    rankPos++;
    const card = document.createElement('button');
    card.className = 'card';
    const thumbBox = document.createElement('div');
    thumbBox.className = 'thumb';
    let visual;
    if (m.thumb) {
      visual = document.createElement('img');
      visual.alt = displayTitle(m);
      visual.loading = 'lazy';
      fetch('data/' + m.thumb).then(r => r.text()).then(t => {
        const bin = atob(t.trim()); const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        visual.src = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      }).catch(() => {});
    } else {
      visual = document.createElement('canvas');
      visual.width = 440; visual.height = 330;
    }
    thumbBox.append(visual);
    const meta = document.createElement('div');
    meta.className = 'meta';
    const title = displayTitle(m);
    const origNote = title !== m.name && m.name && m.name !== 'voxelover' ? `（${m.name}）` : '';
    meta.innerHTML = `<div class="name"></div><div class="sub"></div><div class="stats"></div>`;
    meta.querySelector('.name').textContent = title;
    meta.querySelector('.sub').textContent = `created by ${authorLabel(m)}${origNote}`;
    meta.querySelector('.stats').textContent =
      '' +
      `view ${m.view || 0} / like ${m.favorite || 0} / fork ${m.fork || 0}`;
    if (sort === 'rank' && !q && !activeTag && rankPos <= 10) {
      const badge = document.createElement('span');
      badge.className = 'rankBadge'; badge.textContent = rankPos;
      card.append(badge);
    }
    card.append(thumbBox, meta);
    card.onclick = () => openViewer(structuredClone(m));
    grid.append(card);
    if (!m.thumb && m.voxels) renderVoxels(visual, m.voxels, 0);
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
  current = model;
  undoStack = []; redoStack = []; dirty = false;
  updateUndoBtns();
  $('#viewerSection').hidden = false;
  $('#viewerTitle').textContent = displayTitle(model);
  $('#viewerMeta').textContent = `created by ${authorLabel(model)} ・ loading...`;
  $('#viewerSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
  await ensureVoxels(model);
  if (current !== model) return;
  updateMeta();
  renderLineage(model);
  updatePermalink(model);
  updateStlDims();
  if (!view) view = new VoxelView($('#viewer'));
  view.setVoxels(model.voxels);
}
function updateMeta() {
  const m = current;
  const orig = displayTitle(m) !== m.name && m.name ? ` ・ 元の名前: ${m.name}` : '';
  $('#viewerMeta').innerHTML =
    `created by ${escapeHtml(authorLabel(m))}${escapeHtml(orig)}<br>` +
    `<span class="stat">${m.voxels.length.toLocaleString()} voxels</span> / ` +
    `<span class="stat">view ${m.view || 0}</span> / ` +
    `<span class="stat">like ${m.favorite || 0}</span> / ` +
    `<span class="stat">fork ${m.fork || 0}</span>` +
    (dirty ? ' ・ <span class="stat">未保存の編集あり</span>' : '');
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function modelById(id) { return models.find(m => m.id === id); }
function lineageLink(id, label) {
  const t = modelById(id); if (!t) return null;
  const a = document.createElement('a'); a.href = '#viewerSection';
  a.textContent = `${label}: ${displayTitle(t)} (by ${authorLabel(t)})`;
  a.onclick = e => { e.preventDefault(); openViewer(structuredClone(t)); };
  return a;
}
function renderLineage(model) {
  const el = $('#lineage'); el.innerHTML = '';
  const parts = [];
  if (model.originalOf && model.originalOf !== model.forkOf) parts.push(lineageLink(model.originalOf, 'Original'));
  if (model.forkOf) parts.push(lineageLink(model.forkOf, 'Ancestor'));
  else if (model.ancestorPrivate) { const sp = document.createElement('span'); sp.textContent = 'Ancestor: private'; parts.push(sp); }
  for (const cid of (model.children || [])) parts.push(lineageLink(cid, 'Derivation'));
  const nodes = parts.filter(Boolean);
  nodes.forEach((node, i) => { if (i) el.append(document.createElement('br')); el.append(node); });
  if (!nodes.length) el.textContent = 'Original: none';
}

$('#closeViewer').onclick = () => { $('#viewerSection').hidden = true; current = null; history.replaceState(null, '', location.pathname); document.title = 'VOXELCANVAS — ボクセルを作って、共有しよう'; };
$('#fitBtn').onclick = () => { if (view) { view.fit(); view.draw(); } };
$('#forkBtn').onclick = () => {
  if (!current || !current.voxels) return;
  const fork = { ...structuredClone(current), id: 'fork-' + Date.now(),
    name: displayTitle(current) + ' のフォーク', author: 'you', view: 0, favorite: 0, fork: 0,
    forkOf: current.id && !String(current.id).startsWith('mine-') ? current.id : null,
    originalOf: current.originalOf || (current.forkOf ? null : current.id),
    children: [], thumb: null, voxelsFile: null, source: 'fork',
    createdAt: new Date().toISOString() };
  openViewer(fork);
};
function updateStlDims() {
  if (!current || !current.voxels) return;
  const sizeMm = parseInt($('#stlSize').value, 10);
  const [w, h, d] = modelSizeMm(current.voxels, sizeMm);
  $('#stlDims').textContent = `実寸目安: 幅 ${w}mm × 高さ ${h}mm × 奥行き ${d}mm`;
}
$('#stlSize').addEventListener('change', updateStlDims);
// Palette PNG (old exporter style): power-of-two grid, one texel per color.
async function palettePNG(voxels) {
  const { colors, size } = paletteGrid(voxels);
  const cv = document.createElement('canvas'); cv.width = cv.height = size;
  const ctx = cv.getContext('2d');
  colors.forEach((c, i) => { ctx.fillStyle = c; ctx.fillRect(i % size, Math.floor(i / size), 1, 1); });
  const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
  return blob;
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
$('#glbBtn').onclick = async () => {
  if (!current) return;
  const png = new Uint8Array(await (await palettePNG(current.voxels)).arrayBuffer());
  download(voxelsToGLB(current.voxels, png), (displayTitle(current) || 'voxel') + '.glb');
};
$('#objBtn').onclick = async () => {
  if (!current) return;
  const name = (displayTitle(current) || 'voxel').replace(/[^\w-]+/g, '_');
  const { obj, mtl } = voxelsToOBJ(current.voxels, name);
  download(new Blob([obj], { type: 'text/plain' }), name + '.obj');
  download(new Blob([mtl], { type: 'text/plain' }), name + '.mtl');
  download(await palettePNG(current.voxels), name + '.png');
};
$('#downloadBtn').onclick = () => {
  if (!current) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(voxelsToSTL(current.voxels, {
    sizeMm: parseInt($('#stlSize').value, 10),
    keyholder: $('#stlKeyholder').checked,
    base: $('#stlBase').checked,
  }));
  a.download = (displayTitle(current) || 'voxel') + '.stl';
  a.click();
};
$('#saveBtn').onclick = () => {
  if (!current) return;
  const mine = JSON.parse(localStorage.getItem('vc-my-models') || '[]');
  mine.unshift({ ...current, id: 'mine-' + Date.now(), createdAt: new Date().toISOString(),
    voxelCount: current.voxels.length, source: current.source || 'generated' });
  try {
    localStorage.setItem('vc-my-models', JSON.stringify(mine));
  } catch (e) {
    alert('保存容量を超えました。大きなモデルはSTL書き出しで保存してください。');
    return;
  }
  dirty = false; updateMeta();
  loadModels();
  alert('ギャラリーに保存しました（このブラウザ内）');
};


// ---- Tag filter chips (top tags from the gallery) ----
function buildTagChips() {
  const counts = new Map();
  for (const m of models) for (const t of (m.tags || [])) {
    const k = t.trim().toLowerCase();
    if (k && k.length <= 24) counts.set(k, (counts.get(k) || 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14);
  const box = $('#tagChips'); box.innerHTML = '';
  const all = document.createElement('button');
  all.textContent = 'すべて'; all.classList.toggle('active', !activeTag);
  all.onclick = () => { activeTag = null; shown = PAGE; buildTagChips(); renderGallery(); };
  box.append(all);
  for (const [tag, n] of top) {
    const b = document.createElement('button');
    b.textContent = `${tag} (${n})`;
    b.classList.toggle('active', activeTag === tag);
    b.onclick = () => { activeTag = activeTag === tag ? null : tag; shown = PAGE; buildTagChips(); renderGallery(); };
    box.append(b);
  }
}

// ---- Share URL: model encoded into the URL hash (no server) ----
// Format: #m=<base64url(gzip(JSON {n,a,f,o,v:[[x,y,z,colorIndex]...],c:[colors]}))>
// f/o carry fork lineage (forkOf / originalOf legacy ids) across sharing.
async function encodeShare(model) {
  const colors = [...new Set(model.voxels.map(p => p[3]))];
  const ci = new Map(colors.map((c, i) => [c, i]));
  const payload = { n: displayTitle(model), a: authorLabel(model),
    f: model.forkOf || null, o: model.originalOf || null,
    c: colors, v: model.voxels.map(p => [p[0], p[1], p[2], ci.get(p[3])]) };
  const raw = new TextEncoder().encode(JSON.stringify(payload));
  let bytes = raw, gz = 0;
  if (typeof CompressionStream !== 'undefined') {
    const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer()); gz = 1;
  }
  let bin = ''; bytes.forEach(b => bin += String.fromCharCode(b));
  return '#m=' + gz + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function decodeShareHash() {
  const m = location.hash.match(/^#m=([01])([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  try {
    const bin = atob(m[2].replace(/-/g, '+').replace(/_/g, '/'));
    let bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    if (m[1] === '1') {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    const p = JSON.parse(new TextDecoder().decode(bytes));
    return { id: 'shared-' + Date.now(), name: p.n || '共有モデル', author: p.a || 'you',
      tags: ['shared'], view: 0, favorite: 0, fork: 0,
      forkOf: p.f || null, originalOf: p.o || null, children: [], source: 'shared',
      voxels: p.v.map(q => [q[0], q[1], q[2], p.c[q[3]]]) };
  } catch (e) { return null; }
}
$('#shareBtn').onclick = async () => {
  if (!current || !current.voxels) return;
  const hash = await encodeShare(current);
  const url = location.origin + location.pathname + hash;
  history.replaceState(null, '', hash);
  try { await navigator.clipboard.writeText(url); alert('共有リンクをコピーしました。開いた人はこのモデルをフォークして編集できます。'); }
  catch (e) { prompt('共有リンクをコピーしてください', url); }
};
function updatePermalink(model) {
  if (model.id && String(model.id).startsWith('legacy-'))
    history.replaceState(null, '', '?model=' + encodeURIComponent(model.id));
  document.title = `${displayTitle(model)} — VOXELCANVAS`;
  const og = document.querySelector('meta[property="og:title"]');
  if (og) og.content = `${displayTitle(model)} by ${authorLabel(model)} — VOXELCANVAS`;
}

// ---- Editor: tools, palette, undo/redo, touch ----
const PALETTE_COLORS = ['#e74c3c', '#f39c12', '#f1c40f', '#27ae60', '#1abc9c', '#3498db',
  '#9b59b6', '#e91e63', '#ff9fb6', '#ecf0f1', '#95a5a6', '#2c3e50', '#8d6e63', '#22252d'];
function buildPalette() {
  const box = $('#palette');
  for (const c of PALETTE_COLORS) {
    const b = document.createElement('button');
    b.style.background = c;
    b.title = c;
    if (c === paintColor) b.classList.add('active');
    b.onclick = () => {
      paintColor = c;
      box.querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b));
      if (tool === 'orbit') setTool('paint');
    };
    box.append(b);
  }
  const input = document.createElement('input');
  input.type = 'color'; input.value = paintColor; input.title = '自由な色';
  input.oninput = () => { paintColor = input.value; box.querySelectorAll('button').forEach(x => x.classList.remove('active')); };
  box.append(input);
}
function setTool(t) {
  tool = t;
  document.querySelectorAll('#toolRow .tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  $('#canvasHint').textContent = t === 'orbit'
    ? 'ドラッグで回転 ／ ホイール・ピンチで拡大'
    : 'モデルをタップ／クリックして編集 ／ ドラッグで回転';
  $('#viewer').style.cursor = t === 'orbit' ? 'grab' : 'crosshair';
}
document.querySelectorAll('#toolRow .tool').forEach(b => b.onclick = () => setTool(b.dataset.tool));

function applyEdit(op, record = true) {
  // op: {type:'add'|'remove'|'paint', pos:[x,y,z], color, prev}
  const v = current.voxels;
  const i = v.findIndex(p => p[0] === op.pos[0] && p[1] === op.pos[1] && p[2] === op.pos[2]);
  if (op.type === 'add' && i < 0) v.push([...op.pos, op.color]);
  if (op.type === 'remove' && i >= 0) { op.prev = v[i][3]; v.splice(i, 1); }
  if (op.type === 'paint' && i >= 0) { op.prev = v[i][3]; v[i][3] = op.color; }
  if (record) { undoStack.push(op); redoStack = []; }
  dirty = true;
  updateUndoBtns(); updateMeta(); updateStlDims();
  // Chunk-dirty remesh only (voxengine style), not a full rebuild.
  if (op.type === 'remove') view.updateVoxel(op.pos, null);
  else view.updateVoxel(op.pos, op.color);
}
function invert(op) {
  if (op.type === 'add') return { type: 'remove', pos: op.pos };
  if (op.type === 'remove') return { type: 'add', pos: op.pos, color: op.prev };
  return { type: 'paint', pos: op.pos, color: op.prev };
}
function updateUndoBtns() {
  $('#undoBtn').disabled = !undoStack.length;
  $('#redoBtn').disabled = !redoStack.length;
}
$('#undoBtn').onclick = () => {
  const op = undoStack.pop(); if (!op) return;
  applyEdit(invert(op), false); redoStack.push(op); updateUndoBtns();
};
$('#redoBtn').onclick = () => {
  const op = redoStack.pop(); if (!op) return;
  applyEdit(op, false); undoStack.push(op); updateUndoBtns();
};

function editAt(px, py) {
  if (!current || !view || tool === 'orbit') return;
  const hit = view.pick(px, py);
  if (!hit) return;
  if (tool === 'erase') applyEdit({ type: 'remove', pos: hit.voxel });
  else if (tool === 'paint') applyEdit({ type: 'paint', pos: hit.voxel, color: paintColor });
  else if (tool === 'add') {
    const pos = hit.voxel.map((v, i) => v + hit.normal[i]);
    if (!current.voxels.some(p => p[0] === pos[0] && p[1] === pos[1] && p[2] === pos[2]))
      applyEdit({ type: 'add', pos, color: paintColor });
  }
}

// Pointer handling: drag = orbit, tap/click (small movement) = edit, pinch = zoom.
(function initPointer() {
  const cv = $('#viewer');
  const pointers = new Map();
  let moved = 0, lastPinch = 0;
  cv.addEventListener('pointerdown', e => {
    cv.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved = 0;
  });
  cv.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId) || !view) return;
    const prev = pointers.get(e.pointerId);
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (lastPinch) {
        view.dist = clampDist(view.dist * lastPinch / d);
        const scale = view.dist / cv.clientHeight * 0.7; // two-finger pan
        view.panX += dx * scale;
        view.panY -= dy * scale;
        view.draw();
      }
      lastPinch = d; moved += 10;
      return;
    }
    moved += Math.abs(dx) + Math.abs(dy);
    if (moved > 4) {
      if (e.buttons === 2 || e.buttons === 4 || e.shiftKey) {
        // Pan: right/middle-drag or shift-drag, in screen space.
        const scale = view.dist / cv.clientHeight * 1.4;
        view.panX += dx * scale;
        view.panY -= dy * scale;
      } else {
        view.yaw += dx * 0.008;
        view.pitch = Math.max(-1.45, Math.min(1.45, view.pitch + dy * 0.008));
      }
      view.draw();
    }
  });
  const end = e => {
    const wasTap = pointers.size === 1 && moved <= 4;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) lastPinch = 0;
    if (wasTap && e.type === 'pointerup') {
      const rect = cv.getBoundingClientRect();
      editAt(e.clientX - rect.left, e.clientY - rect.top);
    }
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('wheel', e => {
    e.preventDefault();
    if (!view) return;
    view.dist = clampDist(view.dist * (e.deltaY > 0 ? 1.1 : 0.9));
    view.draw();
  }, { passive: false });
  cv.addEventListener('contextmenu', e => e.preventDefault());
  window.addEventListener('resize', () => { if (view && current) view.draw(); });
  function clampDist(d) { return Math.max(view.radius * 1.2, Math.min(view.radius * 12, d)); }
})();

// ---- Generation ----
function generate(prompt) {
  const key = 'text:' + prompt.trim().toLowerCase();
  const cache = genCache();
  if (cache[key]) return { voxels: cache[key], cached: true };
  if (!spendCredit()) { alert('本日の無料生成枠を使い切りました。明日またどうぞ。'); return null; }
  const voxels = generateFromText(prompt);
  cache[key] = voxels;
  try { localStorage.setItem('vc-gen-cache', JSON.stringify(cache)); } catch (e) { /* cache is optional */ }
  return { voxels, cached: false };
}
$('#genBtn').onclick = () => {
  const prompt = $('#prompt').value.trim();
  if (!prompt) return;
  const r = generate(prompt);
  if (!r) return;
  openViewer({ id: 'gen-' + Date.now(), name: prompt, author: 'you', tags: ['generated'],
    view: 0, favorite: 0, fork: 0, voxels: structuredClone(r.voxels) });
};
$('#prompt').addEventListener('keydown', e => { if (e.key === 'Enter') $('#genBtn').click(); });
for (const word of ['ねこ', '赤いねこ', '帽子のペンギン', 'ロケット', '大きい城', 'くま', 'ドラゴン', '虹色のうさぎ', '雪だるま', '飛行機']) {
  const b = document.createElement('button');
  b.textContent = word;
  b.onclick = () => { $('#prompt').value = word; $('#genBtn').click(); };
  $('#promptChips').append(b);
}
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
    if (!voxels.length) { alert('モデルを作れませんでした。別の画像で試してください。'); return; }
    openViewer({ id: 'img-' + Date.now(), name: file.name.replace(/\.[^.]+$/, ''), author: 'you',
      tags: ['image'], view: 0, favorite: 0, fork: 0, voxels });
  };
  img.src = URL.createObjectURL(file);
});

$('#search').addEventListener('input', () => { shown = PAGE; renderGallery(); });
$('#sort').addEventListener('change', () => { shown = PAGE; renderGallery(); });
$('#moreBtn').onclick = () => { shown += PAGE; renderGallery(); };
$('#creditCount').textContent = creditState().left;
buildPalette();
loadModels();
