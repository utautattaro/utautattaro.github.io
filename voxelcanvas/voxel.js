// VOXELCANVAS revival: voxel model, isometric renderer, procedural generator, STL export.
// Model format: { name, author, tags, createdAt, view, favorite, voxels: [[x,y,z,"#rrggbb"], ...] }
// y is up. This is also the migration schema for legacy public models (GLB kept as reference).

function shade(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.min(255, Math.round(((n >> 16) & 255) * f));
  const g = Math.min(255, Math.round(((n >> 8) & 255) * f));
  const b = Math.min(255, Math.round((n & 255) * f));
  return `rgb(${r},${g},${b})`;
}

// Isometric render. rot: 0..3 (90deg steps). Returns hit map for editing.
function renderVoxels(canvas, voxels, rot = 0, scale = null) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  if (!voxels.length) return [];
  const rotPt = ([x, y, z, c]) => {
    for (let i = 0; i < rot; i++) { const t = x; x = z; z = -t; }
    return [x, y, z, c];
  };
  const pts = voxels.map(rotPt);
  const xs = pts.map(p => p[0] - p[2]), ys = pts.map(p => (p[0] + p[2]) / 2 - p[1]);
  const spanX = Math.max(...xs) - Math.min(...xs) + 2;
  const spanY = Math.max(...ys) - Math.min(...ys) + 2;
  const s = scale || Math.min(W / (spanX * 1.05), H / (spanY * 1.05));
  const ox = W / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * s;
  const oy = H / 2 - ((Math.max(...ys) + Math.min(...ys)) / 2) * s;
  const sorted = pts.map((p, i) => [p, i]).sort((a, b) => (a[0][0] + a[0][2]) - (b[0][0] + b[0][2]) || a[0][1] - b[0][1]);
  const hits = [];
  const face = (cx, cy, dx1, dy1, dx2, dy2, fill) => {
    ctx.beginPath();
    ctx.moveTo(cx, cy); ctx.lineTo(cx + dx1, cy + dy1);
    ctx.lineTo(cx + dx1 + dx2, cy + dy1 + dy2); ctx.lineTo(cx + dx2, cy + dy2);
    ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
  };
  for (const [[x, y, z, c], idx] of sorted) {
    const cx = ox + (x - z) * s, cy = oy + ((x + z) / 2 - y) * s;
    face(cx, cy, s, s / 2, 0, s, shade(c, 0.72));          // right
    face(cx, cy, -s, s / 2, 0, s, shade(c, 0.52));         // left
    face(cx, cy, s, s / 2, -s, s / 2, shade(c, 1.0));      // top
    hits.push({ cx, cy, s, idx });
  }
  return hits;
}

// ---- Procedural "AI" generator (local, zero marginal cost) ----
// Keyword templates + seeded variation. Deterministic per prompt, so results cache perfectly.
function hashStr(str) { let h = 2166136261; for (const ch of str) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) { let a = seed; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

const PALETTES = [
  ['#e74c3c', '#f39c12', '#ecf0f1', '#2c3e50'], ['#3498db', '#1abc9c', '#ecf0f1', '#34495e'],
  ['#9b59b6', '#e91e63', '#f8bbd0', '#4a235a'], ['#27ae60', '#f1c40f', '#ecf0f1', '#145a32'],
  ['#ff7675', '#fdcb6e', '#dfe6e9', '#2d3436'], ['#00cec9', '#0984e3', '#dfe6e9', '#0a3d62'],
];

function box(v, x0, y0, z0, x1, y1, z1, c) {
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) v.push([x, y, z, c]);
}

const TEMPLATES = [
  { keys: ['ねこ', '猫', 'cat'], build(v, p) {
    box(v, -2, 0, -1, 2, 2, 1, p[0]); box(v, -2, 3, -1, 1, 5, 1, p[0]);
    v.push([-2, 6, -1, p[0]], [-2, 6, 1, p[0]], [1, 6, -1, p[0]], [1, 6, 1, p[0]]);
    v.push([-1, 4, 2, p[3]], [0, 4, 2, p[3]], [-1, 3, 2, '#e91e63']);
    box(v, 3, 1, 0, 5, 1, 0, p[0]); v.push([5, 2, 0, p[0]], [5, 3, 0, p[1]]);
    v.push([-2, 0, 2, p[2]], [2, 0, 2, p[2]], [-2, 0, -2, p[2]], [2, 0, -2, p[2]]);
  } },
  { keys: ['ロケット', 'rocket', '宇宙'], build(v, p) {
    for (let y = 0; y <= 7; y++) { const r = y > 5 ? 0 : 1; box(v, -r, y, -r, r, y, r, y % 2 ? p[2] : p[0]); }
    v.push([0, 8, 0, p[0]], [0, 4, 2, p[1]], [0, 4, -2, p[1]]);
    v.push([-2, 0, 0, p[0]], [2, 0, 0, p[0]], [0, 0, -2, p[0]], [0, 0, 2, p[0]]);
    v.push([0, -1, 0, '#f39c12'], [0, -2, 0, '#e74c3c']);
  } },
  { keys: ['家', 'いえ', 'house', 'home'], build(v, p) {
    box(v, -3, 0, -2, 3, 3, 2, p[2]);
    for (let i = 0; i <= 3; i++) box(v, -3 + i, 4 + i, -2, 3 - i, 4 + i, 2, p[0]);
    box(v, -1, 0, 3, 0, 2, 3, p[3]); v.push([-3, 2, 3, p[1]], [2, 2, 3, p[1]], [3, 5, -1, '#95a5a6'], [3, 6, -1, '#95a5a6']);
  } },
  { keys: ['木', 'tree', '森'], build(v, p) {
    box(v, 0, 0, 0, 0, 3, 0, '#8d6e63');
    box(v, -2, 4, -2, 2, 6, 2, p[0]); box(v, -1, 7, -1, 1, 8, 1, p[0]); v.push([0, 9, 0, p[0]]);
    v.push([-2, 5, 2, p[1]], [2, 6, 1, p[1]], [1, 4, -2, p[1]]);
  } },
  { keys: ['ハート', 'heart', '愛'], build(v, p) {
    const rows = ['.XX.XX.', 'XXXXXXX', 'XXXXXXX', '.XXXXX.', '..XXX..', '...X...'];
    rows.forEach((row, i) => [...row].forEach((ch, j) => { if (ch === 'X') { v.push([j - 3, 5 - i, 0, p[0]], [j - 3, 5 - i, 1, p[0]]); } }));
  } },
  { keys: ['車', 'くるま', 'car'], build(v, p) {
    box(v, -4, 1, -1, 4, 2, 1, p[0]); box(v, -2, 3, -1, 1, 4, 1, p[1]);
    [[-3, 2], [3, 2], [-3, -2], [3, -2]].forEach(([x, z]) => v.push([x, 0, z, p[3]]));
    v.push([5, 2, 1, '#f1c40f'], [5, 2, -1, '#f1c40f']);
  } },
];

function generateFromText(prompt) {
  const seed = hashStr(prompt.trim().toLowerCase());
  const rand = rng(seed);
  const palette = PALETTES[seed % PALETTES.length];
  const lower = prompt.toLowerCase();
  const tpl = TEMPLATES.find(t => t.keys.some(k => lower.includes(k)));
  const v = [];
  if (tpl) {
    tpl.build(v, palette);
  } else {
    // Abstract sculpture: seeded stacked forms, always something plausible.
    const layers = 4 + Math.floor(rand() * 4);
    for (let y = 0; y < layers; y++) {
      const r = Math.max(0, 3 - Math.floor(y / 2) + (rand() > 0.7 ? 1 : 0));
      const c = palette[y % palette.length];
      for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) {
        if (Math.abs(x) === r && Math.abs(z) === r && rand() > 0.5) continue;
        if (y > 0 && rand() > 0.92) continue;
        v.push([x, y, z, c]);
      }
    }
    v.push([0, layers, 0, palette[1]]);
  }
  // Dedupe, last wins.
  const map = new Map(v.map(p => [p.slice(0, 3).join(','), p]));
  return [...map.values()];
}

// Image -> voxel relief (browser canvas sampling, local).
function generateFromImageData(imgData, size = 24, depth = 6) {
  const { data, width, height } = imgData;
  const v = [];
  for (let gy = 0; gy < size; gy++) for (let gx = 0; gx < size; gx++) {
    const px = Math.floor(gx / size * width), py = Math.floor(gy / size * height);
    const i = (py * width + px) * 4;
    const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
    if (a < 40) continue;
    const lum = (r + g + b) / 765;
    const d = 1 + Math.round((1 - lum) * depth);
    const hex = '#' + [r, g, b].map(n => n.toString(16).padStart(2, '0')).join('');
    for (let z = 0; z < d; z++) v.push([gx - size / 2, size - 1 - gy, z, hex]);
  }
  return v;
}

// Binary STL export (for 3D printing), exposed faces only.
function voxelsToSTL(voxels) {
  const set = new Set(voxels.map(p => p.slice(0, 3).join(',')));
  const dirs = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
  const tris = [];
  const quad = (a, b, c, d, n) => { tris.push([a, b, c, n], [a, c, d, n]); };
  for (const [x, y, z] of voxels) {
    for (const [dx, dy, dz] of dirs) {
      if (set.has([x + dx, y + dy, z + dz].join(','))) continue;
      const c = [[x,y,z],[x+1,y,z],[x+1,y+1,z],[x,y+1,z],[x,y,z+1],[x+1,y,z+1],[x+1,y+1,z+1],[x,y+1,z+1]];
      if (dx === 1) quad(c[1], c[5], c[6], c[2], [1,0,0]);
      if (dx === -1) quad(c[4], c[0], c[3], c[7], [-1,0,0]);
      if (dy === 1) quad(c[3], c[2], c[6], c[7], [0,1,0]);
      if (dy === -1) quad(c[0], c[4], c[5], c[1], [0,-1,0]);
      if (dz === 1) quad(c[5], c[4], c[7], c[6], [0,0,1]);
      if (dz === -1) quad(c[0], c[1], c[2], c[3], [0,0,-1]);
    }
  }
  const buf = new ArrayBuffer(84 + tris.length * 50);
  const dv = new DataView(buf);
  dv.setUint32(80, tris.length, true);
  tris.forEach(([a, b, c, n], i) => {
    const o = 84 + i * 50;
    [...n, ...a, ...b, ...c].forEach((f, j) => dv.setFloat32(o + j * 4, f, true));
  });
  return new Blob([buf], { type: 'model/stl' });
}

if (typeof module !== 'undefined') module.exports = { renderVoxels, generateFromText, generateFromImageData, voxelsToSTL, hashStr };
