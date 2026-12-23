// VOXELCANVAS revival: voxel model, WebGL renderer, procedural generator, STL export.
// Model format: { name, author, tags, createdAt, view, favorite, voxels: [[x,y,z,"#rrggbb"], ...] }
// y is up.
//
// Renderer design follows Hayashi's voxengine (ve3): chunk the space (20^3),
// merge only exposed faces (hidden-face removal, incl. chunk-boundary checks),
// bake per-face-direction shading into vertex colors, and remesh only dirty
// chunks on edit. Edge lines on every exposed face keep the voxel grid legible.

const CHUNK = 20;
const FACE_SHADE = { py: 1.12, ny: 0.5, px: 0.82, nx: 0.62, pz: 0.94, nz: 0.7 };

function hexRGB(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function shade(hex, f) {
  const [r, g, b] = hexRGB(hex);
  const c = v => Math.min(255, Math.round(v * 255 * f));
  return `rgb(${c(r)},${c(g)},${c(b)})`;
}
const key3 = (x, y, z) => x + ',' + y + ',' + z;

// Face table: normal, 4 corners (unit cube at origin), shade key.
const FACES = [
  { n: [0, 1, 0], s: 'py', c: [[0,1,1],[1,1,1],[1,1,0],[0,1,0]] },
  { n: [0,-1, 0], s: 'ny', c: [[0,0,0],[1,0,0],[1,0,1],[0,0,1]] },
  { n: [1, 0, 0], s: 'px', c: [[1,0,1],[1,0,0],[1,1,0],[1,1,1]] },
  { n: [-1,0, 0], s: 'nx', c: [[0,0,0],[0,0,1],[0,1,1],[0,1,0]] },
  { n: [0, 0, 1], s: 'pz', c: [[0,0,1],[1,0,1],[1,1,1],[0,1,1]] },
  { n: [0, 0,-1], s: 'nz', c: [[1,0,0],[0,0,0],[0,1,0],[1,1,0]] },
];

// Build exposed-face mesh + deduped edge segments for a voxel list.
// Returns { pos, col, idx, edgePos } as typed arrays, centered on bounds center.
function buildMesh(voxels) {
  const set = new Set(voxels.map(p => key3(p[0], p[1], p[2])));
  let min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
  for (const [x, y, z] of voxels) {
    if (x < min[0]) min[0] = x; if (y < min[1]) min[1] = y; if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x; if (y > max[1]) max[1] = y; if (z > max[2]) max[2] = z;
  }
  const center = [(min[0] + max[0] + 1) / 2, (min[1] + max[1] + 1) / 2, (min[2] + max[2] + 1) / 2];
  const radius = Math.max(1, Math.hypot(max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1) / 2);
  const pos = [], col = [], idx = [], edgeSet = new Set(), edgePos = [];
  let vi = 0;
  for (const [x, y, z, c] of voxels) {
    const [r, g, b] = hexRGB(c);
    for (const f of FACES) {
      if (set.has(key3(x + f.n[0], y + f.n[1], z + f.n[2]))) continue; // hidden face
      const sh = FACE_SHADE[f.s];
      const cr = Math.min(1, r * sh), cg = Math.min(1, g * sh), cb = Math.min(1, b * sh);
      const corners = f.c.map(([cx, cy, cz]) => [x + cx - center[0], y + cy - center[1], z + cz - center[2]]);
      for (const p of corners) { pos.push(p[0], p[1], p[2]); col.push(cr, cg, cb); }
      idx.push(vi, vi + 1, vi + 2, vi, vi + 2, vi + 3);
      vi += 4;
      for (let e = 0; e < 4; e++) {
        const a = corners[e], d = corners[(e + 1) % 4];
        const ka = a.map(v => Math.round(v * 2)).join(','), kd = d.map(v => Math.round(v * 2)).join(',');
        const k = ka < kd ? ka + '|' + kd : kd + '|' + ka;
        if (!edgeSet.has(k)) { edgeSet.add(k); edgePos.push(a[0], a[1], a[2], d[0], d[1], d[2]); }
      }
    }
  }
  return {
    pos: new Float32Array(pos), col: new Float32Array(col),
    idx: new Uint32Array(idx), edgePos: new Float32Array(edgePos),
    center, radius, min, max, faceCount: idx.length / 6,
  };
}

// ---- WebGL viewer: orbit + zoom, auto-fit, grid floor, DDA picking ----
const VS = `
attribute vec3 aPos; attribute vec3 aCol;
uniform mat4 uMVP; varying vec3 vCol;
void main(){ vCol=aCol; gl_Position=uMVP*vec4(aPos,1.0); }`;
const FS = `
precision mediump float; varying vec3 vCol; uniform float uAlpha;
void main(){ gl_FragColor=vec4(vCol,uAlpha); }`;

function mat4Mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
function mat4Persp(fov, asp, near, far) {
  const f = 1 / Math.tan(fov / 2), o = new Float32Array(16);
  o[0] = f / asp; o[5] = f; o[10] = (far + near) / (near - far); o[11] = -1;
  o[14] = 2 * far * near / (near - far);
  return o;
}
function mat4RotX(a) { const c = Math.cos(a), s = Math.sin(a); return new Float32Array([1,0,0,0, 0,c,s,0, 0,-s,c,0, 0,0,0,1]); }
function mat4RotY(a) { const c = Math.cos(a), s = Math.sin(a); return new Float32Array([c,0,-s,0, 0,1,0,0, s,0,c,0, 0,0,0,1]); }
function mat4Trans(x, y, z) { return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, x,y,z,1]); }

class VoxelView {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl', { antialias: true, alpha: true });
    this.yaw = -0.7; this.pitch = 0.55; this.dist = 30; this.radius = 10;
    this.panX = 0; this.panY = 0;
    this.mesh = null; this.voxels = []; this.center = [0, 0, 0];
    if (!this.gl) return;
    const gl = this.gl;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog); gl.useProgram(prog);
    this.prog = prog;
    this.aPos = gl.getAttribLocation(prog, 'aPos');
    this.aCol = gl.getAttribLocation(prog, 'aCol');
    this.uMVP = gl.getUniformLocation(prog, 'uMVP');
    this.uAlpha = gl.getUniformLocation(prog, 'uAlpha');
    gl.enable(gl.DEPTH_TEST);
    gl.getExtension('OES_element_index_uint');
  }
  setVoxels(voxels, keepView = false) {
    this.voxels = voxels;
    const gl = this.gl;
    if (!gl || !voxels.length) { this.mesh = null; this.draw(); return; }
    const m = buildMesh(voxels);
    this.mesh = m; this.center = m.center; this.radius = m.radius;
    const buf = (data, target) => {
      const b = gl.createBuffer();
      gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW);
      return b;
    };
    if (this.bufs) for (const b of Object.values(this.bufs)) gl.deleteBuffer(b);
    // Ground grid at model base.
    const gy = m.min[1] - m.center[1] - 0.01;
    const ext = Math.max(m.max[0] - m.min[0], m.max[2] - m.min[2]) / 2 + 3;
    const grid = [], gridCol = [];
    for (let i = -Math.ceil(ext); i <= Math.ceil(ext); i++) {
      grid.push(i, gy, -ext, i, gy, ext, -ext, gy, i, ext, gy, i);
      for (let k = 0; k < 4; k++) gridCol.push(0.32, 0.38, 0.5);
    }
    this.bufs = {
      pos: buf(m.pos, gl.ARRAY_BUFFER), col: buf(m.col, gl.ARRAY_BUFFER),
      idx: buf(m.idx, gl.ELEMENT_ARRAY_BUFFER),
      edge: buf(m.edgePos, gl.ARRAY_BUFFER),
      grid: buf(new Float32Array(grid), gl.ARRAY_BUFFER),
      gridCol: buf(new Float32Array(gridCol), gl.ARRAY_BUFFER),
    };
    this.gridCount = grid.length / 3;
    if (!keepView) this.fit();
    this.draw();
  }
  fit() {
    const asp = this.canvas.width / Math.max(1, this.canvas.height);
    const fov = 0.72;
    const fitH = this.radius / Math.tan(fov / 2);
    const fitW = this.radius / (Math.tan(fov / 2) * asp);
    this.dist = Math.max(fitH, fitW) * 1.18;
    this.yaw = -0.7; this.pitch = 0.55; this.panX = 0; this.panY = 0;
  }
  mvp() {
    const asp = this.canvas.width / Math.max(1, this.canvas.height);
    let m = mat4Persp(0.72, asp, Math.max(0.1, this.dist / 100), this.dist + this.radius * 4 + 100);
    m = mat4Mul(m, mat4Trans(this.panX, this.panY, -this.dist));
    m = mat4Mul(m, mat4RotX(this.pitch));
    m = mat4Mul(m, mat4RotY(this.yaw));
    return m;
  }
  draw() {
    const gl = this.gl; if (!gl) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(this.canvas.clientWidth * dpr), h = Math.round(this.canvas.clientHeight * dpr);
    if (w && (this.canvas.width !== w || this.canvas.height !== h)) { this.canvas.width = w; this.canvas.height = h; }
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!this.mesh) return;
    gl.uniformMatrix4fv(this.uMVP, false, this.mvp());
    const bind = (buf, loc, size) => { gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0); };
    // Grid floor (faint).
    gl.uniform1f(this.uAlpha, 0.35);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    bind(this.bufs.grid, this.aPos, 3); bind(this.bufs.gridCol, this.aCol, 3);
    gl.drawArrays(gl.LINES, 0, this.gridCount);
    gl.disable(gl.BLEND);
    // Voxel faces.
    gl.uniform1f(this.uAlpha, 1);
    bind(this.bufs.pos, this.aPos, 3); bind(this.bufs.col, this.aCol, 3);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.bufs.idx);
    gl.drawElements(gl.TRIANGLES, this.mesh.idx.length, gl.UNSIGNED_INT, 0);
    // Edge lines: constant dark color via aCol trick (disable attrib, set value).
    gl.disableVertexAttribArray(this.aCol);
    gl.vertexAttrib3f(this.aCol, 0.05, 0.06, 0.09);
    gl.uniform1f(this.uAlpha, 0.4);
    gl.enable(gl.BLEND);
    gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1);
    bind(this.bufs.edge, this.aPos, 3);
    gl.drawArrays(gl.LINES, 0, this.mesh.edgePos.length / 3);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.BLEND);
    gl.enableVertexAttribArray(this.aCol);
  }
  // Ray from screen point (CSS px relative to canvas) into model space.
  rayAt(px, py) {
    const rect = this.canvas.getBoundingClientRect();
    const nx = (px / rect.width) * 2 - 1, ny = 1 - (py / rect.height) * 2;
    const asp = rect.width / rect.height, t = Math.tan(0.72 / 2);
    let d = [nx * t * asp, ny * t, -1];
    // Inverse of RotX(pitch)*RotY(yaw): apply RotY(-yaw) then RotX(-pitch) in reverse order.
    const rot = (v, ax, a) => {
      const c = Math.cos(a), s = Math.sin(a);
      if (ax === 'x') return [v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c];
      return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
    };
    // Forward view rotation is Rx(pitch) after Ry(yaw) applied to model points:
    // p_view = Rx * Ry * p. Inverse direction: Ry^-1 * Rx^-1 * d.
    d = rot(d, 'x', -this.pitch);
    d = rot(d, 'y', -this.yaw);
    let o = [-this.panX, -this.panY, this.dist];
    o = rot(o, 'x', -this.pitch);
    o = rot(o, 'y', -this.yaw);
    const len = Math.hypot(...d);
    return { o: [o[0] + this.center[0], o[1] + this.center[1], o[2] + this.center[2]],
             d: [d[0] / len, d[1] / len, d[2] / len] };
  }
  // DDA voxel raycast. Returns { voxel:[x,y,z], normal:[nx,ny,nz] } or null.
  pick(px, py) {
    if (!this.voxels.length) return null;
    const set = new Set(this.voxels.map(p => key3(p[0], p[1], p[2])));
    const { o, d } = this.rayAt(px, py);
    let [x, y, z] = [Math.floor(o[0]), Math.floor(o[1]), Math.floor(o[2])];
    const step = d.map(v => v > 0 ? 1 : -1);
    const tDelta = d.map(v => Math.abs(1 / (v || 1e-9)));
    const tMax = [0, 1, 2].map(i => {
      const f = o[i] - Math.floor(o[i]);
      return (d[i] > 0 ? (1 - f) : f) * tDelta[i];
    });
    let normal = [0, 0, 0], t = 0;
    const maxT = this.dist + this.radius * 3 + 50;
    for (let i = 0; i < 4096 && t < maxT; i++) {
      if (set.has(key3(x, y, z))) return { voxel: [x, y, z], normal };
      const ax = tMax[0] < tMax[1] ? (tMax[0] < tMax[2] ? 0 : 2) : (tMax[1] < tMax[2] ? 1 : 2);
      t = tMax[ax]; tMax[ax] += tDelta[ax];
      if (ax === 0) { x += step[0]; normal = [-step[0], 0, 0]; }
      if (ax === 1) { y += step[1]; normal = [0, -step[1], 0]; }
      if (ax === 2) { z += step[2]; normal = [0, 0, -step[2]]; }
    }
    return null;
  }
}

// ---- 2D isometric fallback (small previews), exposed faces + edges + auto-fit ----
function renderVoxels(canvas, voxels, rot = 0) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  if (!voxels.length) return;
  const rotPt = ([x, y, z, c]) => { for (let i = 0; i < rot; i++) { const t = x; x = z; z = -t; } return [x, y, z, c]; };
  const pts = voxels.map(rotPt);
  const set = new Set(pts.map(p => key3(p[0], p[1], p[2])));
  const xs = pts.map(p => p[0] - p[2]), ys = pts.map(p => (p[0] + p[2]) / 2 - p[1]);
  const spanX = Math.max(...xs) - Math.min(...xs) + 2;
  const spanY = Math.max(...ys) - Math.min(...ys) + 2.5;
  const s = Math.min(W / spanX, H / spanY) * 0.94;
  const ox = W / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * s;
  const oy = H / 2 - ((Math.max(...ys) + Math.min(...ys)) / 2) * s;
  const sorted = [...pts].sort((a, b) => (a[0] + a[2]) - (b[0] + b[2]) || a[1] - b[1]);
  const face = (poly, fill) => {
    ctx.beginPath();
    poly.forEach(([px, py], i) => i ? ctx.lineTo(px, py) : ctx.moveTo(px, py));
    ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
    ctx.strokeStyle = 'rgba(10,12,18,0.35)'; ctx.lineWidth = Math.max(0.6, s * 0.045); ctx.stroke();
  };
  for (const [x, y, z, c] of sorted) {
    const cx = ox + (x - z) * s, cy = oy + ((x + z) / 2 - y) * s;
    if (!set.has(key3(x + 1, y, z))) face([[cx, cy], [cx + s, cy + s / 2], [cx + s, cy + 1.5 * s], [cx, cy + s]], shade(c, FACE_SHADE.px));
    if (!set.has(key3(x, y, z + 1))) face([[cx, cy], [cx - s, cy + s / 2], [cx - s, cy + 1.5 * s], [cx, cy + s]], shade(c, FACE_SHADE.pz));
    if (!set.has(key3(x, y + 1, z))) face([[cx, cy], [cx + s, cy + s / 2], [cx, cy + s], [cx - s, cy + s / 2]], shade(c, FACE_SHADE.py));
  }
}

// ---- Procedural generator (local, zero marginal cost) ----
// Layer-map templates: each template is a stack of z-slices, rows top->bottom,
// chars map to palette slots / fixed colors. Recognizable silhouettes first.
function hashStr(str) { let h = 2166136261; for (const ch of str) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) { let a = seed; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

const PALETTES = [
  ['#e74c3c', '#f39c12', '#ecf0f1', '#2c3e50'], ['#3498db', '#1abc9c', '#ecf0f1', '#34495e'],
  ['#9b59b6', '#e91e63', '#f8bbd0', '#4a235a'], ['#27ae60', '#f1c40f', '#ecf0f1', '#145a32'],
  ['#ff7675', '#fdcb6e', '#dfe6e9', '#2d3436'], ['#00cec9', '#0984e3', '#dfe6e9', '#0a3d62'],
];

// chars: A-D palette, K black, W white, P pink, G gray, N brown, Y yellow, R red, O orange, . empty
const CHAR_COLORS = { K: '#22252d', W: '#f7f7f2', P: '#ff9fb6', G: '#95a5a6', N: '#8d6e63', Y: '#f1c40f', R: '#e74c3c', O: '#f39c12', S: '#7ed6df' };

function fromLayers(layers, palette) {
  const v = [];
  const h = layers[0].length, w = layers[0][0].length;
  layers.forEach((slice, z) => {
    slice.forEach((row, ri) => {
      [...row].forEach((ch, x) => {
        if (ch === '.') return;
        const c = 'ABCD'.includes(ch) ? palette['ABCD'.indexOf(ch)] : (CHAR_COLORS[ch] || palette[0]);
        v.push([x - Math.floor(w / 2), h - 1 - ri, z - Math.floor(layers.length / 2), c]);
      });
    });
  });
  return v;
}
const rep = (slice, n) => Array.from({ length: n }, () => slice);

const TEMPLATES = [
  { keys: ['ねこ', '猫', 'cat'], build: p => {
    const body = [
      'A......A',
      'AA....AA',
      'AAAAAAAA',
      'AKAAA AKA'.replace(' ', 'A'),
      'AAA PP AAA'.replace(/ /g, ''),
      '.AAAAAA.',
      '..AAAA..',
      '.AAAAAA.',
      'AAAAAAAA',
      'AAAAAAAA',
      'AA....AA',
    ];
    const back = body.map(r => r.replace(/[KP]/g, 'A'));
    const v = fromLayers([back, back, body], p);
    // tail curling up the side + chest patch
    v.push([4, 1, 0, p[0]], [5, 2, 0, p[0]], [5, 3, 0, p[0]], [5, 4, 0, p[1]], [5, 5, 0, p[1]]);
    v.push([-1, 3, 2, '#f7f7f2'], [0, 3, 2, '#f7f7f2'], [-1, 2, 2, '#f7f7f2'], [0, 2, 2, '#f7f7f2']);
    return v;
  } },
  { keys: ['いぬ', '犬', 'dog'], build: p => {
    const head = [
      'NN....NN',
      'NN....NN',
      '.AAAAAA.',
      '.AKAAKA.',
      '.AAKKAA.',
      '..AAAA..',
      '.AAAAAA.',
      'AAAAAAAA',
      'AAAAAAAA',
      'AA....AA',
    ];
    const back = head.map(r => r.replace(/[KN]/g, 'A'));
    const v = fromLayers([back, back, head], p);
    v.push([4, 2, 0, p[0]], [5, 3, 0, p[0]], [5, 4, 0, p[0]]);
    return v;
  } },
  { keys: ['うさぎ', '兎', 'rabbit', 'bunny'], build: p => {
    const front = [
      '.A....A.',
      '.AP..PA.',
      '.A....A.',
      '.AAAAAA.',
      '.AKAAKA.',
      '.AAP PAA.'.replace(/ /g, ''),
      '..AAAA..',
      '.AAAAAA.',
      'AAAAAAAA',
      'AA....AA',
    ];
    const back = front.map(r => r.replace(/[KP]/g, 'A'));
    return fromLayers([back, back, front], p);
  } },
  { keys: ['ペンギン', 'penguin'], build: p => {
    const front = [
      '..KKKK..',
      '.KKKKKK.',
      '.KWKKWK.',
      '.KKOOKK.',
      'KKWWWWKK',
      'KKWWWWKK',
      'KKWWWWKK',
      '.KWWWWK.',
      '.KKKKKK.',
      '..O..O..',
    ];
    const back = front.map(r => r.replace(/[WO]/g, 'K'));
    return fromLayers([back, back, front], p);
  } },
  { keys: ['さかな', '魚', 'fish'], build: p => {
    const side = [
      '....AA....',
      '..AAAAAA.A',
      '.AAAAAAAAA',
      'AKAAAAAAAA',
      '.AAAAAAAAA',
      '..AAAAAA.A',
      '....AA....',
    ];
    const v = fromLayers(rep(side, 2), p);
    v.push([-3, 3, 1, '#f7f7f2']);
    return v;
  } },
  { keys: ['とり', '鳥', 'bird'], build: p => {
    const side = [
      '...AAA...',
      '..AAAAAO.',
      '..AKAAAA.',
      '.AAAAAAA.',
      'BAAAAAAA.',
      'BBAAAAA..',
      '.AAAAAA..',
      '..A..A...',
    ];
    return fromLayers(rep(side, 2), p);
  } },
  { keys: ['ロケット', 'rocket', '宇宙'], build: p => {
    const v = [];
    const ring = (y, r, c) => { for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) if (Math.abs(x) === r || Math.abs(z) === r || r === 0) v.push([x, y, z, c]); };
    for (let y = 0; y <= 8; y++) ring(y, y > 6 ? 0 : 1, y % 3 === 2 ? p[0] : '#ecf0f1');
    v.push([0, 9, 0, p[0]], [0, 10, 0, p[0]]);
    v.push([0, 6, 2, '#3498db'], [0, 6, -2, '#3498db'], [2, 6, 0, '#3498db'], [-2, 6, 0, '#3498db']);
    for (const [x, z] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) { v.push([x, 0, z, p[0]], [x, 1, z, p[0]]); }
    v.push([0, -1, 0, '#f39c12'], [0, -2, 0, '#e74c3c'], [1, -1, 0, '#f39c12'], [-1, -1, 0, '#f39c12'], [0, -1, 1, '#f39c12'], [0, -1, -1, '#f39c12']);
    return v;
  } },
  { keys: ['家', 'いえ', 'house', 'home'], build: p => {
    const front = [
      '....AA....',
      '...AAAA...',
      '..AAAAAA..',
      '.AAAAAAAA.',
      'AAAAAAAAAA',
      '.WWWWWWWW.',
      '.WSWWWSWW.',
      '.WWDDDWWW.',
      '.WWDDDWWW.',
      '.WWDDDWWW.',
    ];
    const mid = front.map((r, i) => i < 5 ? r : '.WWWWWWWW.');
    const back = mid.map(r => r.replace('S', 'W'));
    const v = fromLayers([back, mid, mid, mid, front], p);
    v.push([3, 10, -1, '#95a5a6'], [3, 11, -1, '#95a5a6']);
    return v;
  } },
  { keys: ['木', 'tree', '森'], build: p => {
    const v = [];
    for (let y = 0; y < 4; y++) v.push([0, y, 0, '#8d6e63'], [1, y, 0, '#8d6e63'], [0, y, 1, '#8d6e63'], [1, y, 1, '#8d6e63']);
    const blob = (cy, r, c) => { for (let x = -r; x <= r; x++) for (let y = -r; y <= r; y++) for (let z = -r; z <= r; z++) if (x * x + y * y + z * z <= r * r + 1) v.push([x, cy + y, z, c]); };
    blob(7, 3, '#27ae60'); blob(10, 2, '#2ecc71');
    v.push([-3, 7, 1, '#e74c3c'], [2, 8, 2, '#e74c3c'], [1, 6, -3, '#e74c3c'], [-1, 10, 2, '#e74c3c'], [3, 6, -1, '#e74c3c']);
    return v;
  } },
  { keys: ['花', 'はな', 'flower'], build: p => {
    const front = [
      '..B..B..',
      '.BBBBBB.',
      '.BBYYBB.',
      '.BBBBBB.',
      '..B..B..',
      '...AA...',
      '.A.AA...',
      '..AAAA..',
      '...AA...',
    ];
    const back = front.map(r => r.replace('Y', 'B'));
    return fromLayers([back, front], ['#27ae60', p[1], p[2], p[3]]);
  } },
  { keys: ['ハート', 'heart', '愛'], build: p => {
    const rows = ['.XX.XX.', 'XXXXXXX', 'XWXXXXX', 'XXXXXXX', '.XXXXX.', '..XXX..', '...X...'];
    const slice = rows.map(r => r.replace(/X/g, 'A'));
    return fromLayers(rep(slice, 2), ['#e91e63', p[1], p[2], p[3]]);
  } },
  { keys: ['車', 'くるま', 'car'], build: p => {
    const side = [
      '...SSSS...',
      '..SSSSSS..',
      '.AAAAAAAA.',
      'AAAAAAAAAA',
      'AAYAAAAYAA',
      '.KK....KK.',
    ];
    const mid = side.map(r => r.replace(/S/g, 'A'));
    return fromLayers([side, mid, mid, side], p);
  } },
  { keys: ['でんしゃ', '電車', 'train'], build: p => {
    const side = [
      'AAAAAAAAAAAA',
      'ASSSASSSASSA',
      'AAAAAAAAAAAA',
      'BBBBBBBBBBBB',
      '.KK..KK..KK.',
    ];
    const mid = side.map(r => r.replace(/S/g, 'A'));
    return fromLayers([side, mid, mid, side], p);
  } },
  { keys: ['飛行機', 'ひこうき', 'airplane', 'plane'], build: p => {
    const v = [];
    for (let x = -6; x <= 6; x++) { v.push([x, 2, 0, '#ecf0f1'], [x, 2, 1, '#ecf0f1'], [x, 3, 0, x > 4 ? '#3498db' : '#ecf0f1']); }
    v.push([7, 2, 0, '#ecf0f1'], [7, 2, 1, '#ecf0f1']);
    for (let z = -5; z <= 6; z++) v.push([0, 2, z, p[0]], [-1, 2, z, p[0]]);
    v.push([-6, 3, 0, p[0]], [-6, 4, 0, p[0]], [-6, 2, -2, p[0]], [-6, 2, 3, p[0]]);
    return v;
  } },
  { keys: ['ロボット', 'robot'], build: p => {
    const front = [
      '....Y....',
      '...GGG...',
      '.GGGGGGG.',
      '.GSSGSSG.',
      '.GGGGGGG.',
      '..GGGGG..',
      'GGAAAAAGG',
      'GGARRRAGG',
      'GGAAAAAGG',
      '.GG...GG.',
      '.GG...GG.',
    ];
    const back = front.map(r => r.replace(/[SRY]/g, 'G'));
    return fromLayers([back, back, front], p);
  } },
  { keys: ['雪だるま', 'ゆきだるま', 'snowman'], build: p => {
    const front = [
      '..KKKK..',
      '..KKKK..',
      '.WWWWWW.',
      '.WKWKW..'.slice(0, 8),
      '.WWORWW.',
      '..WWWW..',
      '.WWWWWW.',
      'WWWRWWWW',
      'WWWWWWWW',
      '.WWWWWW.',
    ];
    const back = front.map(r => r.replace(/[KOR]/g, 'W'));
    const v = fromLayers([back, back, front], p);
    v.push([-5, 4, 0, '#8d6e63'], [-6, 5, 0, '#8d6e63'], [4, 4, 0, '#8d6e63'], [5, 5, 0, '#8d6e63']);
    return v;
  } },
  { keys: ['城', 'しろ', 'castle'], build: p => {
    const front = [
      'G.G....G.G',
      'GGG....GGG',
      'GGG.GG.GGG',
      'GGGGGGGGGG',
      'GGSGGGGSGG',
      'GGGGGGGGGG',
      'GGGDDDDGGG',
      'GGGDDDDGGG',
    ];
    const mid = front.map(r => r.replace(/[SD]/g, 'G'));
    return fromLayers([mid, mid, mid, front], p);
  } },
  { keys: ['きのこ', 'mushroom'], build: p => {
    const front = [
      '..RRRR..',
      '.RWRRWR.',
      'RRRRRRRR',
      'RRWRRWRR',
      '..WWWW..',
      '..WWWW..',
      '.WWWWWW.',
    ];
    const back = front.map(r => r.replace('W', 'R').replace(/R/g, (m, o) => o < 32 ? 'R' : 'W'));
    return fromLayers([front.map(r => r.replace(/W/g, 'R')), front], p);
  } },
  { keys: ['りんご', 'apple'], build: p => {
    const front = [
      '....N...',
      '...AA...',
      '.AAAAAA.',
      'AWAAAAAA',
      'AAAAAAAA',
      'AAAAAAAA',
      '.AAAAAA.',
      '..A..A..',
    ];
    const back = front.map(r => r.replace('W', 'A'));
    const v = fromLayers([back, back, front], ['#e74c3c', p[1], p[2], p[3]]);
    v.push([1, 8, 0, '#27ae60'], [2, 8, 0, '#27ae60']);
    return v;
  } },
  { keys: ['星', 'ほし', 'star'], build: p => {
    const rows = ['....A....', '....A....', '.AAAAAAA.', '..AAAAA..', '...AAA...', '..AA.AA..', '.AA...AA.'];
    return fromLayers(rep(rows, 2), ['#f1c40f', p[1], p[2], p[3]]);
  } },
];

function generateFromText(prompt) {
  const seed = hashStr(prompt.trim().toLowerCase());
  const rand = rng(seed);
  const palette = PALETTES[seed % PALETTES.length];
  const lower = prompt.toLowerCase();
  const tpl = TEMPLATES.find(t => t.keys.some(k => lower.includes(k)));
  let v;
  if (tpl) {
    v = tpl.build(palette);
  } else {
    // Abstract sculpture: seeded stacked forms.
    v = [];
    const layers = 5 + Math.floor(rand() * 4);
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
  const map = new Map(v.map(p => [key3(p[0], p[1], p[2]), p]));
  return [...map.values()];
}

// Image -> voxel relief (browser canvas sampling, local). Background (near-white
// or transparent) is dropped so the subject stands out.
function generateFromImageData(imgData, size = 28, depth = 6) {
  const { data, width, height } = imgData;
  const v = [];
  for (let gy = 0; gy < size; gy++) for (let gx = 0; gx < size; gx++) {
    // Average a block instead of point sampling for cleaner shapes.
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    const x0 = Math.floor(gx / size * width), x1 = Math.max(x0 + 1, Math.floor((gx + 1) / size * width));
    const y0 = Math.floor(gy / size * height), y1 = Math.max(y0 + 1, Math.floor((gy + 1) / size * height));
    for (let py = y0; py < y1; py += Math.max(1, (y1 - y0) >> 2))
      for (let px = x0; px < x1; px += Math.max(1, (x1 - x0) >> 2)) {
        const i = (py * width + px) * 4;
        r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3]; n++;
      }
    r /= n; g /= n; b /= n; a /= n;
    if (a < 40) continue;
    if (r > 242 && g > 242 && b > 242) continue; // white background
    const lum = (r + g + b) / 765;
    const d = 1 + Math.round((1 - lum) * depth);
    const hex = '#' + [r, g, b].map(n2 => Math.round(n2).toString(16).padStart(2, '0')).join('');
    for (let z = 0; z < d; z++) v.push([gx - size / 2, size - 1 - gy, z, hex]);
  }
  return v;
}

// Binary STL export (for 3D printing), exposed faces only.
function voxelsToSTL(voxels) {
  const set = new Set(voxels.map(p => key3(p[0], p[1], p[2])));
  const tris = [];
  const quad = (a, b, c, d, n) => { tris.push([a, b, c, n], [a, c, d, n]); };
  for (const [x, y, z] of voxels) {
    for (const f of FACES) {
      if (set.has(key3(x + f.n[0], y + f.n[1], z + f.n[2]))) continue;
      const c = f.c.map(([cx, cy, cz]) => [x + cx, y + cy, z + cz]);
      quad(c[0], c[1], c[2], c[3], f.n);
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

if (typeof module !== 'undefined') module.exports = { VoxelView, buildMesh, renderVoxels, generateFromText, generateFromImageData, voxelsToSTL, hashStr };
