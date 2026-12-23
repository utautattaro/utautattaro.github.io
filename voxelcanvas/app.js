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
let historyPos = 0, savedPos = 0;
const SINGLE_ID = window.VC_MODEL_ID || null;
const HOME_URL = new URL('./', document.baseURI).href;
const thumbCache = new Map();
const ICON = {
  view: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg>',
  like: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5S3.5 15.5 3.5 9.3A4.6 4.6 0 0 1 12 6a4.6 4.6 0 0 1 8.5 3.3c0 6.2-8.5 11.2-8.5 11.2Z" fill="currentColor"/></svg>',
  fork: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="5" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="18" cy="5" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="19" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M6 7.6v3.9a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7.6M12 14.5v1.9" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  cube: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5 21 7.5v9L12 21.5 3 16.5v-9Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M3 7.5 12 12.5 21 7.5M12 12.5v9" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
};
function statIcons(m) {
  return `<span class="statIco" title="view">${ICON.view}${m.view || 0}</span>` +
    `<span class="statIco" title="like">${ICON.like}${m.favorite || 0}</span>` +
    `<span class="statIco" title="fork">${ICON.fork}${m.fork || 0}</span>`;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(t._timer); t._timer = setTimeout(() => { t.hidden = true; }, 2600);
}
function thumbURL(m) {
  if (!m.thumb) return Promise.resolve(null);
  if (!thumbCache.has(m.id)) {
    thumbCache.set(m.id, fetch('data/' + m.thumb).then(async r => {
      if (m.thumb.endsWith('.b64')) {
        const bin = atob((await r.text()).trim());
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      }
      return URL.createObjectURL(await r.blob());
    }).catch(() => null));
  }
  return thumbCache.get(m.id);
}
function modelPageURL(id) { return new URL('model/' + encodeURIComponent(id) + '/', HOME_URL).href; }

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
const GEN_CACHE_KEY = 'vc-gen-cache-v3';
function genCache() { return JSON.parse(localStorage.getItem(GEN_CACHE_KEY) || '{}'); }

// ---- Display title: legacy names are often the author name or the default
// "voxelover". Prefer a meaningful tag, keep the original name visible in meta.
function displayTitle(m) {
  const name = (m.name || '').trim();
  const generic = !name || name === 'voxelover' || name === m.author;
  if (!generic) return name;
  const tag = (m.tags || []).find(t => t && t !== name && t !== m.author);
  if (tag) return tag;
  return name && name !== 'voxelover' ? name : 'untitled voxel';
}
function authorLabel(m) {
  return m.author && m.author !== '作者不明' ? m.author : 'unknown author';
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
  if (SINGLE_ID) {
    document.body.classList.add('single');
    const m = modelById(SINGLE_ID);
    if (m) { openViewer(structuredClone(m)); return; }
    $('#viewerSection').hidden = false;
    $('#viewerTitle').textContent = 'voxel is not found.';
    return;
  }
  const shared = await decodeShareHash();
  if (shared) { openViewer(shared); return; }
  const params = new URLSearchParams(location.search);
  if (params.get('q')) { $('#prompt').value = params.get('q'); $('#genBtn').click(); }
  else if (params.get('model')) {
    const m = modelById(params.get('model'));
    if (m) location.replace(modelPageURL(m.id));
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
      thumbURL(m).then(u => { if (u) visual.src = u; });
    } else {
      visual = document.createElement('canvas');
      visual.width = 440; visual.height = 330;
    }
    thumbBox.append(visual);
    const meta = document.createElement('div');
    meta.className = 'meta';
    const title = displayTitle(m);
    const author = authorLabel(m);
    const showAuthor = author !== title && author !== 'unknown author';
    meta.innerHTML = `<div class="nameRow"><span class="avatar"></span><span class="name"></span></div><div class="stats"></div>`;
    const av = meta.querySelector('.avatar');
    av.textContent = (showAuthor ? author : title).slice(0, 1).toUpperCase();
    av.title = showAuthor ? `created by ${author}` : title;
    meta.querySelector('.name').textContent = title;
    meta.querySelector('.name').title = showAuthor ? `${title} — created by ${author}` : title;
    meta.querySelector('.stats').innerHTML = statIcons(m);
    if (sort === 'rank' && !q && !activeTag && rankPos <= 10) {
      const badge = document.createElement('span');
      badge.className = 'rankBadge'; badge.textContent = rankPos;
      card.append(badge);
    }
    card.append(thumbBox, meta);
    card.onclick = () => {
      if (String(m.id).startsWith('legacy-')) location.href = modelPageURL(m.id);
      else openViewer(structuredClone(m));
    };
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
  undoStack = []; redoStack = []; dirty = false; historyPos = 0; savedPos = 0;
  updateUndoBtns();
  $('#viewerSection').hidden = false;
  $('#viewerTitle').textContent = displayTitle(model);
  $('#viewerMeta').textContent = `created by ${authorLabel(model)} ・ loading...`;
  if (!SINGLE_ID) $('#viewerSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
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
  const author = authorLabel(m);
  const who = author !== displayTitle(m) && author !== 'unknown author'
    ? `<span class="avatar big">${escapeHtml(author.slice(0, 1).toUpperCase())}</span> ${escapeHtml(author)}` : '';
  $('#viewerMeta').innerHTML =
    (who ? who + '<br>' : '') +
    `<span class="statIco" title="voxels">${ICON.cube}${m.voxels.length.toLocaleString()}</span>` +
    statIcons(m) +
    (dirty ? ' <span class="dirtyDot" title="未保存の編集あり">●</span>' : '');
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function modelById(id) { return models.find(m => m.id === id); }
function lineageLink(id, label) {
  const t = modelById(id); if (!t) return null;
  const a = document.createElement('a'); a.href = modelPageURL(t.id);
  a.textContent = `${label}: ${displayTitle(t)}`;
  return a;
}
function familyOf(model) {
  // Climb to the public root, then collect the whole descendant tree.
  let root = model, guard = 0;
  while (root.forkOf && modelById(root.forkOf) && guard++ < 64) root = modelById(root.forkOf);
  const nodes = new Map();
  const walk = (m, depth) => {
    if (!m || nodes.has(m.id)) return;
    nodes.set(m.id, { m, depth, kids: [] });
    for (const cid of (m.children || [])) {
      const c = modelById(cid);
      if (c) { walk(c, depth + 1); nodes.get(m.id).kids.push(cid); }
    }
  };
  walk(root, 0);
  // A shared/forked model may not be in the legacy tree yet: attach it.
  if (!nodes.has(model.id)) {
    const parentId = model.forkOf && nodes.has(model.forkOf) ? model.forkOf : null;
    const depth = parentId ? nodes.get(parentId).depth + 1 : 0;
    nodes.set(model.id, { m: model, depth, kids: [] });
    if (parentId) nodes.get(parentId).kids.push(model.id);
    else root = model;
  }
  return { root, nodes };
}
function renderLineage(model) {
  const el = $('#lineage'); el.innerHTML = '';
  const parts = [];
  if (model.originalOf && model.originalOf !== model.forkOf) parts.push(lineageLink(model.originalOf, 'original'));
  if (model.forkOf) parts.push(lineageLink(model.forkOf, 'parent'));
  else if (model.ancestorPrivate) { const sp = document.createElement('span'); sp.textContent = 'parent: private'; parts.push(sp); }
  const kids = (model.children || []).length;
  if (kids) { const sp = document.createElement('span'); sp.innerHTML = `${ICON.fork} ${kids}`; sp.className = 'statIco'; parts.push(sp); }
  parts.filter(Boolean).forEach((node, i) => { if (i) el.append(' · '); el.append(node); });
  renderTree(model);
}
function renderTree(model) {
  const wrap = $('#lineageTreeWrap'), box = $('#lineageTree');
  if (!wrap || !box) return;
  const { root, nodes } = familyOf(model);
  const hasPrivateRoot = !!(root.ancestorPrivate && !root.forkOf);
  wrap.hidden = false;
  box.innerHTML = '';
  if (nodes.size === 1 && !hasPrivateRoot) {
    box.innerHTML = '<div class="treeEmpty">まだフォークされていません。最初のフォークを作ろう。</div>';
    return;
  }
  // Tidy layout: leaves get sequential x, parents center over children.
  const NW = 132, NH = 118, GX = 20, GY = 56;
  let leaf = 0, maxDepth = 0;
  const place = id => {
    const n = nodes.get(id);
    maxDepth = Math.max(maxDepth, n.depth);
    if (!n.kids.length) { n.x = leaf++; }
    else { n.kids.forEach(place); n.x = (nodes.get(n.kids[0]).x + nodes.get(n.kids[n.kids.length - 1]).x) / 2; }
  };
  place(root.id);
  const depthOff = hasPrivateRoot ? 1 : 0;
  const width = Math.max(leaf, 1) * (NW + GX) + GX;
  const height = (maxDepth + depthOff + 1) * (NH + GY) + 16;
  const pos = id => {
    const n = nodes.get(id);
    return { x: GX + n.x * (NW + GX), y: 8 + (n.depth + depthOff) * (NH + GY) };
  };
  // Path from root to current, for edge highlighting.
  const onPath = new Set([model.id]);
  let cur = model, guard = 0;
  while (cur && cur.forkOf && guard++ < 64) { onPath.add(cur.forkOf); cur = modelById(cur.forkOf); }
  const inner = document.createElement('div');
  inner.className = 'treeInner';
  inner.style.width = width + 'px'; inner.style.height = height + 'px';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', width); svg.setAttribute('height', height);
  const edge = (x1, y1, x2, y2, hot) => {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const my = (y1 + y2) / 2;
    p.setAttribute('d', `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`);
    p.setAttribute('class', 'treeEdge' + (hot ? ' onPath' : ''));
    svg.append(p);
  };
  if (hasPrivateRoot) {
    const rp = pos(root.id);
    edge(rp.x + NW / 2, 8 + NH, rp.x + NW / 2, rp.y, onPath.has(root.id));
    const priv = document.createElement('div');
    priv.className = 'treeNode privateNode';
    priv.style.left = rp.x + 'px'; priv.style.top = '8px'; priv.style.height = NH + 'px';
    priv.innerHTML = '<div class="tnThumb">?</div><div class="tnMeta"><div class="tnName">private ancestor</div><div class="tnSub">非公開の祖先</div></div>';
    inner.append(priv);
  }
  for (const [id, n] of nodes) {
    const p = pos(id);
    for (const cid of n.kids) {
      const cp = pos(cid);
      edge(p.x + NW / 2, p.y + NH, cp.x + NW / 2, cp.y, onPath.has(id) && onPath.has(cid));
    }
  }
  inner.append(svg);
  for (const [id, n] of nodes) {
    const m = n.m, p = pos(id);
    const node = document.createElement('button');
    node.className = 'treeNode' + (id === model.id ? ' current' : '');
    node.style.left = p.x + 'px'; node.style.top = p.y + 'px'; node.style.height = NH + 'px';
    node.title = `${displayTitle(m)} — created by ${authorLabel(m)}`;
    const isOriginal = model.originalOf === id || (!m.forkOf && !m.ancestorPrivate && id === root.id);
    node.innerHTML = `<div class="tnThumb"></div>` +
      (id === model.id ? '<span class="tnBadge here">you are here</span>'
        : isOriginal ? '<span class="tnBadge">original</span>' : '') +
      `<div class="tnMeta"><div class="tnName"></div><div class="tnSub"></div></div>`;
    node.querySelector('.tnName').textContent = displayTitle(m);
    node.querySelector('.tnSub').innerHTML =
      `${escapeHtml(authorLabel(m))} <span class="statIco">${ICON.fork}${m.fork || 0}</span>`;
    const thumbBox = node.querySelector('.tnThumb');
    if (m.thumb) {
      const img = document.createElement('img'); img.alt = ''; img.loading = 'lazy';
      thumbURL(m).then(u => { if (u) img.src = u; });
      thumbBox.append(img);
    } else if (m.voxels) {
      const cv = document.createElement('canvas'); cv.width = 264; cv.height = 148;
      thumbBox.append(cv); renderVoxels(cv, m.voxels, 0);
    }
    if (id !== model.id && String(id).startsWith('legacy-'))
      node.onclick = () => { location.href = modelPageURL(id); };
    inner.append(node);
  }
  box.append(inner);
  // Fit-to-width scale for wide families, keep nodes tappable.
  const avail = box.clientWidth - 8;
  if (width > avail && avail > 0) {
    const scale = Math.max(0.55, avail / width);
    inner.style.transform = `scale(${scale})`;
    box.style.height = Math.ceil(height * scale) + 18 + 'px';
  } else box.style.height = '';
}

$('#closeViewer').onclick = () => {
  if (SINGLE_ID) { location.href = HOME_URL + '#gallery'; return; }
  $('#viewerSection').hidden = true; current = null;
  history.replaceState(null, '', HOME_URL);
  document.title = 'VOXELCANVAS — ボクセルを作って、共有しよう';
};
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
  savedPos = historyPos; dirty = false; updateMeta();
  toast('保存しました');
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
    b.className = 'tagChip';
    const rep = models.find(m => m.thumb && (m.tags || []).some(t => t.trim().toLowerCase() === tag));
    if (rep) {
      const img = document.createElement('img'); img.alt = ''; img.loading = 'lazy';
      thumbURL(rep).then(u => { if (u) img.src = u; });
      b.append(img);
    }
    const label = document.createElement('span');
    label.textContent = `${tag} ${n}`;
    b.append(label);
    b.classList.toggle('active', activeTag === tag);
    b.onclick = () => { activeTag = activeTag === tag ? null : tag; shown = PAGE; buildTagChips(); renderGallery(); };
    box.append(b);
  }
}

// ---- Share URL: model encoded into the URL hash (no server) ----
// Format: #m=<base64url(gzip(JSON {n,a,f,o,v:[[x,y,z,colorIndex]...],c:[colors]}))>
// f/o carry fork lineage (forkOf / originalOf legacy ids) across sharing.
async function encodeShare(model) {
  // v2: sorted voxels as zigzag-varint deltas + color index, gzipped.
  // Much shorter than the v1 JSON form for the same model.
  const colors = [...new Set(model.voxels.map(p => p[3]))];
  const ci = new Map(colors.map((c, i) => [c, i]));
  const sorted = [...model.voxels].sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const bytes = [];
  const varint = n => { let v = n < 0 ? -n * 2 - 1 : n * 2; do { let b = v % 128; v = Math.floor(v / 128); if (v) b += 128; bytes.push(b); } while (v); };
  let px = 0, py = 0, pz = 0;
  for (const p of sorted) {
    varint(p[0] - px); varint(p[1] - py); varint(p[2] - pz);
    bytes.push(ci.get(p[3]) % 256);
    px = p[0]; py = p[1]; pz = p[2];
  }
  const head = new TextEncoder().encode(JSON.stringify(
    { n: displayTitle(model), a: authorLabel(model), f: model.forkOf || null,
      o: model.originalOf || null, c: colors }) + '\n');
  const raw = new Uint8Array(head.length + bytes.length);
  raw.set(head); raw.set(bytes, head.length);
  let out = raw, gz = 0;
  if (typeof CompressionStream !== 'undefined') {
    const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'));
    out = new Uint8Array(await new Response(stream).arrayBuffer()); gz = 1;
  }
  let bin = ''; out.forEach(b => bin += String.fromCharCode(b));
  return '#m=' + (gz ? '3' : '2') + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function decodeShareHash() {
  const m = location.hash.match(/^#m=([0123])([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  try {
    const bin = atob(m[2].replace(/-/g, '+').replace(/_/g, '/'));
    let bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    if (m[1] === '1' || m[1] === '3') {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    if (m[1] === '0' || m[1] === '1') { // v1 JSON form
      const p = JSON.parse(new TextDecoder().decode(bytes));
      return { id: 'shared-' + Date.now(), name: p.n || '共有モデル', author: p.a || 'you',
        tags: ['shared'], view: 0, favorite: 0, fork: 0,
        forkOf: p.f || null, originalOf: p.o || null, children: [], source: 'shared',
        voxels: p.v.map(q => [q[0], q[1], q[2], p.c[q[3]]]) };
    }
    const nl = bytes.indexOf(10);
    const p = JSON.parse(new TextDecoder().decode(bytes.slice(0, nl)));
    const body = bytes.slice(nl + 1);
    const voxels = [];
    let i = 0, x = 0, y = 0, z = 0;
    const varint = () => { let v = 0, shift = 1, b; do { b = body[i++]; v += (b % 128) * shift; shift *= 128; } while (b >= 128); return v % 2 ? -(v + 1) / 2 : v / 2; };
    while (i < body.length) {
      x += varint(); y += varint(); z += varint();
      voxels.push([x, y, z, p.c[body[i++]]]);
    }
    return { id: 'shared-' + Date.now(), name: p.n || '共有モデル', author: p.a || 'you',
      tags: ['shared'], view: 0, favorite: 0, fork: 0,
      forkOf: p.f || null, originalOf: p.o || null, children: [], source: 'shared', voxels };
  } catch (e) { return null; }
}
$('#shareBtn').onclick = async () => {
  if (!current || !current.voxels) return;
  const url = String(current.id).startsWith('legacy-') && !dirty
    ? modelPageURL(current.id)
    : HOME_URL + await encodeShare(current);
  try { await navigator.clipboard.writeText(url); toast('リンクをコピーしました'); }
  catch (e) { prompt('リンクをコピーしてください', url); }
};
function updatePermalink(model) {
  if (!SINGLE_ID && !(model.id && String(model.id).startsWith('legacy-')))
    history.replaceState(null, '', HOME_URL);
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
  if (record) { undoStack.push(op); redoStack = []; historyPos++; }
  dirty = historyPos !== savedPos;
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
  historyPos--; applyEdit(invert(op), false); redoStack.push(op); updateUndoBtns();
};
$('#redoBtn').onclick = () => {
  const op = redoStack.pop(); if (!op) return;
  historyPos++; applyEdit(op, false); undoStack.push(op); updateUndoBtns();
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
        view.pitch = Math.max(-0.12, Math.min(1.12, view.pitch + dy * 0.008));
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
  try { localStorage.setItem(GEN_CACHE_KEY, JSON.stringify(cache)); } catch (e) { /* cache is optional */ }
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
  b.className = 'promptChip';
  const cv = document.createElement('canvas'); cv.width = 96; cv.height = 72;
  try { renderVoxels(cv, generateFromText(word), 0); } catch (e) { /* preview optional */ }
  const label = document.createElement('span'); label.textContent = word;
  b.append(cv, label);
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
localStorage.removeItem('vc-gen-cache');
buildPalette();
loadModels();
