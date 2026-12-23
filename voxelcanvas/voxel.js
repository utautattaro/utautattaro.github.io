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

// Cheap ambient occlusion: darken a face by how many voxels crowd the
// layer just outside it (crevices and contact areas read as shadowed).
function faceAO(has, x, y, z, n) {
  const ax = n[0] !== 0 ? 0 : n[1] !== 0 ? 1 : 2;
  const t1 = (ax + 1) % 3, t2 = (ax + 2) % 3;
  const base = [x + n[0], y + n[1], z + n[2]];
  let crowd = 0;
  for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
    if (!a && !b) continue;
    const q = [...base]; q[t1] += a; q[t2] += b;
    if (has(q[0], q[1], q[2])) crowd++;
  }
  return 1 - Math.min(0.4, crowd * 0.075);
}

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
      const sh = FACE_SHADE[f.s] * faceAO((a,b,c)=>set.has(key3(a,b,c)), x, y, z, f.n);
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

// ---- Chunked meshing (voxengine ve3 style): 20^3 chunks, dirty remesh only ----
const chunkKeyOf = (x, y, z) => Math.floor(x / CHUNK) + ',' + Math.floor(y / CHUNK) + ',' + Math.floor(z / CHUNK);

// Build exposed-face mesh for the voxels of ONE chunk. `map` is the global
// key->color map so faces on chunk boundaries check the neighbouring chunk.
function buildChunkMesh(map, chunkVoxels, center) {
  const pos = [], col = [], idx = [], edgeSet = new Set(), edgePos = [];
  let vi = 0;
  for (const [x, y, z, c] of chunkVoxels) {
    const [r, g, b] = hexRGB(c);
    for (const f of FACES) {
      if (map.has(key3(x + f.n[0], y + f.n[1], z + f.n[2]))) continue;
      const sh = FACE_SHADE[f.s] * faceAO((a,b,c)=>map.has(key3(a,b,c)), x, y, z, f.n);
      const cr = Math.min(1, r * sh), cg = Math.min(1, g * sh), cb = Math.min(1, b * sh);
      const corners = f.c.map(([cx, cy, cz]) => [x + cx - center[0], y + cy - center[1], z + cz - center[2]]);
      for (const q of corners) { pos.push(q[0], q[1], q[2]); col.push(cr, cg, cb); }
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
  return { pos: new Float32Array(pos), col: new Float32Array(col),
           idx: new Uint32Array(idx), edgePos: new Float32Array(edgePos) };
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
    this.map = new Map(); this.chunks = new Map(); this.bounds = null; this.lastRemeshChunks = 0;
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
    this.map = new Map(voxels.map(p => [key3(p[0], p[1], p[2]), p[3]]));
    if (!gl || !voxels.length) { this.mesh = null; this.chunks.clear(); this.draw(); return; }
    let min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
    for (const [x, y, z] of voxels) for (let i = 0; i < 3; i++) {
      const v = [x, y, z][i]; if (v < min[i]) min[i] = v; if (v > max[i]) max[i] = v;
    }
    this.bounds = { min, max };
    this.center = [(min[0] + max[0] + 1) / 2, (min[1] + max[1] + 1) / 2, (min[2] + max[2] + 1) / 2];
    this.radius = Math.max(1, Math.hypot(max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1) / 2);
    this.mesh = { min, max, center: this.center, radius: this.radius };
    for (const ch of this.chunks.values()) this._freeChunk(ch);
    this.chunks.clear();
    const byChunk = new Map();
    for (const p of voxels) {
      const ck = chunkKeyOf(p[0], p[1], p[2]);
      if (!byChunk.has(ck)) byChunk.set(ck, []);
      byChunk.get(ck).push(p);
    }
    for (const [ck, list] of byChunk) this.chunks.set(ck, { list, bufs: null, counts: null, dirty: true });
    this._remeshDirty();
    this._buildGrid();
    if (!keepView) this.fit();
    this.draw();
  }
  _freeChunk(ch) {
    if (!ch.bufs || !this.gl) return;
    for (const b of Object.values(ch.bufs)) this.gl.deleteBuffer(b);
    ch.bufs = null;
  }
  _remeshDirty() {
    const gl = this.gl; let n = 0;
    const buf = (data, target) => {
      const b = gl.createBuffer();
      gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW);
      return b;
    };
    for (const ch of this.chunks.values()) {
      if (!ch.dirty) continue;
      n++;
      this._freeChunk(ch);
      if (!ch.list.length) { ch.counts = { idx: 0, edge: 0 }; ch.dirty = false; continue; }
      const m = buildChunkMesh(this.map, ch.list, this.center);
      ch.bufs = { pos: buf(m.pos, gl.ARRAY_BUFFER), col: buf(m.col, gl.ARRAY_BUFFER),
                  idx: buf(m.idx, gl.ELEMENT_ARRAY_BUFFER), edge: buf(m.edgePos, gl.ARRAY_BUFFER) };
      ch.counts = { idx: m.idx.length, edge: m.edgePos.length / 3 };
      ch.dirty = false;
    }
    this.lastRemeshChunks = n;
  }
  // Single-voxel edit: update map + mark only the touched chunk (and the
  // neighbour chunk when on a boundary) dirty, then remesh just those.
  // Returns how many chunks were remeshed.
  updateVoxel(pos, color) {
    const [x, y, z] = pos, k = key3(x, y, z);
    if (color === null) this.map.delete(k); else this.map.set(k, color);
    const touched = new Set([chunkKeyOf(x, y, z)]);
    const local = [x, y, z].map(v => ((v % CHUNK) + CHUNK) % CHUNK);
    for (let i = 0; i < 3; i++) {
      if (local[i] === 0) { const q = [x, y, z]; q[i]--; touched.add(chunkKeyOf(...q)); }
      if (local[i] === CHUNK - 1) { const q = [x, y, z]; q[i]++; touched.add(chunkKeyOf(...q)); }
    }
    for (const ck of touched) {
      let ch = this.chunks.get(ck);
      if (!ch) { ch = { list: [], bufs: null, counts: null, dirty: true }; this.chunks.set(ck, ch); }
      ch.dirty = true;
    }
    // Refresh voxel lists of touched chunks from the map entries they own.
    for (const ck of touched) {
      const ch = this.chunks.get(ck);
      ch.list = ch.list.filter(p => !(p[0] === x && p[1] === y && p[2] === z));
      if (color !== null && ck === chunkKeyOf(x, y, z)) ch.list.push([x, y, z, color]);
      else if (color !== null) {
        // neighbour chunk: its list may contain stale color for boundary voxel? No,
        // the voxel belongs to exactly one chunk; neighbours only need remesh.
      }
      // paint: update color in owning chunk list
      if (color !== null && ck === chunkKeyOf(x, y, z)) {
        const e = ch.list.find(p => p[0] === x && p[1] === y && p[2] === z);
        if (e) e[3] = color;
      }
    }
    if (this.gl) { this._remeshDirty(); this.draw(); }
    return this.lastRemeshChunks;
  }
  _buildGrid() {
    const gl = this.gl, { min, max } = this.bounds;
    const buf = (data, target) => {
      const b = gl.createBuffer();
      gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW);
      return b;
    };
    const gy = min[1] - this.center[1] - 0.01;
    const ext = Math.max(max[0] - min[0], max[2] - min[2]) / 2 + 3;
    const grid = [], gridCol = [];
    for (let i = -Math.ceil(ext); i <= Math.ceil(ext); i++) {
      grid.push(i, gy, -ext, i, gy, ext, -ext, gy, i, ext, gy, i);
      for (let k2 = 0; k2 < 4; k2++) gridCol.push(0.72, 0.72, 0.74);
    }
    if (this.gridBufs) for (const b of Object.values(this.gridBufs)) gl.deleteBuffer(b);
    this.gridBufs = { grid: buf(new Float32Array(grid), gl.ARRAY_BUFFER),
                      gridCol: buf(new Float32Array(gridCol), gl.ARRAY_BUFFER) };
    this.gridCount = grid.length / 3;
    // Contact shadow: soft dark ellipse under the footprint (grounding).
    const sx = (max[0] - min[0] + 1) / 2 + 1.2, sz = (max[2] - min[2] + 1) / 2 + 1.2;
    const cx = (min[0] + max[0] + 1) / 2 - this.center[0];
    const cz = (min[2] + max[2] + 1) / 2 - this.center[2];
    const shPos = [], shCol = [], SEG = 40;
    for (let i = 0; i < SEG; i++) {
      const a0 = i / SEG * Math.PI * 2, a1 = (i + 1) / SEG * Math.PI * 2;
      shPos.push(cx, gy + 0.02, cz,
        cx + Math.cos(a0) * sx, gy + 0.02, cz + Math.sin(a0) * sz,
        cx + Math.cos(a1) * sx, gy + 0.02, cz + Math.sin(a1) * sz);
      for (let k = 0; k < 3; k++) shCol.push(0.16, 0.13, 0.2);
    }
    if (this.shadowBufs) for (const b of Object.values(this.shadowBufs)) gl.deleteBuffer(b);
    this.shadowBufs = { pos: buf(new Float32Array(shPos), gl.ARRAY_BUFFER),
                        col: buf(new Float32Array(shCol), gl.ARRAY_BUFFER) };
    this.shadowCount = shPos.length / 3;
  }
  fit() {
    this.yaw = -0.7; this.pitch = 0.5; this.panX = 0; this.panY = 0;
    const asp = (this.canvas.clientWidth || this.canvas.width) / Math.max(1, this.canvas.clientHeight || this.canvas.height);
    const t = Math.tan(0.72 / 2);
    if (!this.bounds) { this.dist = this.radius / t * 1.05; return; }
    // Project the 8 bounds corners at the initial angle and fit those,
    // so flat or elongated models fill the frame instead of floating far.
    const { min, max } = this.bounds, c = this.center;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    let ex = 0, ey = 0, ez = 0;
    for (const x of [min[0], max[0] + 1]) for (const y of [min[1], max[1] + 1]) for (const z of [min[2], max[2] + 1]) {
      const px = x - c[0], py = y - c[1], pz = z - c[2];
      const rx = px * cy + pz * sy, rz = -px * sy + pz * cy;
      const ry = py * cp - rz * sp, rz2 = py * sp + rz * cp;
      ex = Math.max(ex, Math.abs(rx)); ey = Math.max(ey, Math.abs(ry)); ez = Math.max(ez, Math.abs(rz2));
    }
    this.dist = Math.max(ey / t, ex / (t * asp)) * 1.12 + ez;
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
    // Contact shadow, then grid floor (faint).
    if (this.shadowBufs) {
      gl.uniform1f(this.uAlpha, 0.22);
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      bind(this.shadowBufs.pos, this.aPos, 3); bind(this.shadowBufs.col, this.aCol, 3);
      gl.drawArrays(gl.TRIANGLES, 0, this.shadowCount);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }
    gl.uniform1f(this.uAlpha, 0.28);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    bind(this.gridBufs.grid, this.aPos, 3); bind(this.gridBufs.gridCol, this.aCol, 3);
    gl.drawArrays(gl.LINES, 0, this.gridCount);
    gl.disable(gl.BLEND);
    // Voxel faces, chunk by chunk.
    gl.uniform1f(this.uAlpha, 1);
    for (const ch of this.chunks.values()) {
      if (!ch.bufs || !ch.counts.idx) continue;
      bind(ch.bufs.pos, this.aPos, 3); bind(ch.bufs.col, this.aCol, 3);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ch.bufs.idx);
      gl.drawElements(gl.TRIANGLES, ch.counts.idx, gl.UNSIGNED_INT, 0);
    }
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
    const set = this.map;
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

// ---- 2D isometric fallback (small previews), exposed faces + auto-fit ----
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
  const s = Math.min(W / spanX, H / spanY) * 0.98;
  const ox = W / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * s;
  const oy = H / 2 - ((Math.max(...ys) + Math.min(...ys)) / 2) * s;
  const sorted = [...pts].sort((a, b) => (a[0] + a[2]) - (b[0] + b[2]) || a[1] - b[1]);
  const face = (poly, fill) => {
    ctx.beginPath();
    poly.forEach(([px, py], i) => i ? ctx.lineTo(px, py) : ctx.moveTo(px, py));
    ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); // no per-voxel outlines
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

// ---- Extra templates (phase 2): more animals / objects, same layer style ----
const EXTRA_TEMPLATES = [
  { keys: ['くま', '熊', 'bear'], build: p => {
    const front = ['AA......AA','AAAAAAAAAA','AAAAAAAAAA','AKAAAAAAKA','AAAWWWWAAA','AAAWKKWAAA','AAAAAAAAAA','.AAAAAAAA.','AAAAAAAAAA','AA......AA'];
    const back = front.map(r => r.replace(/[KW]/g, 'A'));
    return fromLayers([back, back, front], ['#8d6e63', p[1], p[2], p[3]]);
  } },
  { keys: ['パンダ', 'ぱんだ', 'panda'], build: p => {
    const front = ['KK......KK','WWWWWWWWWW','WKKWWWWKKW','WKWKWWKWKW','WWWWKKWWWW','WWWWWWWWWW','.WWWWWWWW.','KKWWWWWWKK','KK......KK'];
    const back = front.map(r => r.replace(/K/g, 'W'));
    return fromLayers([back, back, front], p);
  } },
  { keys: ['ぶた', '豚', 'pig'], build: p => {
    const front = ['AA......AA','AAAAAAAAAA','AKAAAAAAKA','AAAAPPPPAA','AAAAPKPKAA','AAAAPPPPAA','.AAAAAAAA.','AAAAAAAAAA','AA......AA'];
    const back = front.map(r => r.replace(/[KP]/g, 'A'));
    return fromLayers([back, back, front], ['#ff9fb6', p[1], p[2], p[3]]);
  } },
  { keys: ['きりん', 'キリン', 'giraffe'], build: p => {
    const v = [];
    const front = ['N..N','YAAY','.AA.','AKKA','AAAA','.AA.','.AA.','NAAA','AAAA','AAAA','AAAA','A..A','A..A'];
    const back = front.map(r => r.replace(/[KN]/g, 'A'));
    v.push(...fromLayers([back, front], ['#f1c40f', p[1], p[2], p[3]]));
    v.push([-3, 1, 0, '#f1c40f'], [-3, 2, 0, '#f1c40f'], [-4, 3, 0, '#8d6e63']);
    return v;
  } },
  { keys: ['ぞう', '象', 'elephant'], build: p => {
    const front = ['.AAAAAAAA.','AAAAAAAAAA','AKAAAAAAKA','AAAAGGGGAA','AAAAG..GAA','AAAAG..GAA','AAAAGG..AA','.AAAAAAAA.','AA......AA'];
    const back = front.map(r => r.replace(/[KG]/g, 'A'));
    return fromLayers([back, back, front], ['#95a5a6', p[1], p[2], p[3]]);
  } },
  { keys: ['ひよこ', 'chick'], build: p => {
    const front = ['...AA...','..AAAA..','.AKAAKA.','.AAOOAA.','AAAAAAAA','AAAAAAAA','.AAAAAA.','..O..O..'];
    const back = front.map(r => r.replace(/[KO]/g, 'A'));
    return fromLayers([back, back, front], ['#f1c40f', p[1], p[2], p[3]]);
  } },
  { keys: ['かめ', '亀', 'turtle'], build: p => {
    const v = [];
    for (let x = -4; x <= 4; x++) for (let z = -3; z <= 3; z++) {
      const d = (x * x) / 16 + (z * z) / 9;
      if (d <= 1) { v.push([x, 0, z, '#27ae60']); if (d <= 0.55) v.push([x, 1, z, '#145a32']); }
    }
    v.push([5, 0, 0, '#7ed957'], [5, 1, 0, '#7ed957'], [6, 1, 0, '#7ed957']);
    v.push([-4, -1, 3, '#7ed957'], [4, -1, 3, '#7ed957'], [-4, -1, -3, '#7ed957'], [4, -1, -3, '#7ed957']);
    return v;
  } },
  { keys: ['かに', '蟹', 'crab'], build: p => {
    const front = ['R..R....R..R','RR.R....R.RR','.RRRRRRRRRR.','R.RKRRRRKR.R','..RRRRRRRR..','.R.R.RR.R.R.'];
    return fromLayers(rep(front, 2), p);
  } },
  { keys: ['たこ', '蛸', 'octopus'], build: p => {
    const front = ['..AAAAAA..','.AAAAAAAA.','AKAAAAAAKA','AAAAAAAAAA','AAAAAAAAAA','A.A.AA.A.A','A.A.AA.A.A'];
    const back = front.map(r => r.replace(/K/g, 'A'));
    return fromLayers([back, back, front], ['#e91e63', p[1], p[2], p[3]]);
  } },
  { keys: ['ちょう', '蝶', 'butterfly'], build: p => {
    const front = ['BB..K..BB','BBBBKBBBB','BBWKKKWBB','.BBBKBBB.','BBWKKKWBB','BBBBKBBBB','BB..K..BB'];
    return fromLayers([front], p);
  } },
  { keys: ['きつね', '狐', 'fox'], build: p => {
    const front = ['AA......AA','AAA....AAA','AAAAAAAAAA','AKAAAAAAKA','AAWWWWWWAA','AAA WKKW AAA'.replace(/ /g, ''),'.AAAAAAAA.','AAAAAAAAAA','AA......AA'];
    const back = front.map(r => r.replace(/[KW]/g, 'A'));
    const v = fromLayers([back, back, front], ['#e67e22', p[1], p[2], p[3]]);
    v.push([5, 0, 0, '#e67e22'], [6, 1, 0, '#e67e22'], [6, 2, 0, '#f7f7f2']);
    return v;
  } },
  { keys: ['さる', '猿', 'monkey'], build: p => {
    const front = ['.AAAAAAAA.','AAWWWWWWAA','AWKWWWWKWA','AWWWWWWWW A'.replace(/ /g, ''),'AAWWKKWWAA','.AAAAAAAA.','AAAAAAAAAA','AA......AA'];
    const back = front.map(r => r.replace(/[KW]/g, 'A'));
    const v = fromLayers([back, back, front], ['#8d6e63', p[1], p[2], p[3]]);
    v.push([5, 3, 0, '#8d6e63'], [6, 4, 0, '#8d6e63'], [6, 5, 0, '#8d6e63']);
    return v;
  } },
  { keys: ['ペンギン'.replace('ペ', 'ぺ'), 'イルカ', 'いるか', 'dolphin'], build: p => {
    const side = ['.....AAA....','...AAAAAAA..','.AAAAAAAAAA.','AKAAAAAAAAAA','AAAAAAAAAAA.','..AAAA.A....','..AA...AA...'];
    return fromLayers(rep(side, 2), ['#3498db', p[1], p[2], p[3]]);
  } },
  { keys: ['船', 'ふね', 'ship', 'boat'], build: p => {
    const v = [];
    for (let x = -6; x <= 6; x++) for (let z = -1; z <= 1; z++) {
      if (Math.abs(x) === 6 && z !== 0) continue;
      v.push([x, 0, z, '#8d6e63']); v.push([x, 1, z, Math.abs(z) === 1 || Math.abs(x) >= 5 ? '#a1887f' : '#d7ccc8']);
    }
    for (let y = 2; y <= 8; y++) v.push([0, y, 0, '#6d4c41']);
    const sail = ['.WWW.','.WWWW','.WWWWW','.WWWW','.WWW.'];
    sail.forEach((row, i) => [...row].forEach((ch, x) => { if (ch === 'W') v.push([x - 1, 8 - i, 1, '#f7f7f2']); }));
    v.push([0, 9, 0, '#e74c3c'], [1, 9, 0, '#e74c3c']);
    return v;
  } },
  { keys: ['山', 'やま', 'mountain'], build: p => {
    const v = [];
    for (let y = 0; y < 8; y++) {
      const r = 7 - y;
      for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) !== r && y < 7) continue;
        v.push([x, y, z, y >= 6 ? '#f7f7f2' : (y >= 3 ? '#95a5a6' : '#27ae60')]);
      }
    }
    return v;
  } },
  { keys: ['虹', 'にじ', 'rainbow'], build: p => {
    const v = [], cols = ['#e74c3c', '#f39c12', '#f1c40f', '#27ae60', '#3498db', '#9b59b6'];
    cols.forEach((c, i) => {
      const r = 9 - i;
      for (let a = 0; a <= 180; a += 4) {
        const x = Math.round(Math.cos(a * Math.PI / 180) * r), y = Math.round(Math.sin(a * Math.PI / 180) * r);
        v.push([x, y, 0, c], [x, y, 1, c]);
      }
    });
    v.push([-10, 0, 0, '#f7f7f2'], [-9, 1, 0, '#f7f7f2'], [9, 0, 0, '#f7f7f2'], [10, 1, 0, '#f7f7f2']);
    return v;
  } },
  { keys: ['カップ', 'コーヒー', 'coffee', 'cup'], build: p => {
    const v = [];
    for (let y = 0; y < 5; y++) for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++)
      if (Math.max(Math.abs(x), Math.abs(z)) === 3 || y === 0) v.push([x, y, z, '#f7f7f2']);
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) v.push([x, 4, z, '#6d4c41']);
    v.push([4, 3, 0, '#f7f7f2'], [5, 3, 0, '#f7f7f2'], [5, 2, 0, '#f7f7f2'], [5, 1, 0, '#f7f7f2'], [4, 1, 0, '#f7f7f2']);
    v.push([-1, 6, 0, '#bdc3c7'], [0, 7, 0, '#bdc3c7'], [1, 8, 0, '#bdc3c7']);
    return v;
  } },
  { keys: ['ギター', 'guitar'], build: p => {
    const front = ['.....NN','....NN.','...NN..','..NN...','.AAAA..','AAAAAAA','AAAKAAA','AAAAAAA','.AAAAA.','..AAA..'];
    return fromLayers(rep(front, 2), ['#e67e22', p[1], p[2], p[3]]);
  } },
  { keys: ['カメラ', 'camera'], build: p => {
    const front = ['...KKK....','KKKKKKKKKK','KGGGGGGGGK','KGKKKKKKGK','KGKSSSSKGK','KGKKKKKKGK','KGGGGGGGGK','KKKKKKKKKK'];
    const back = front.map(r => r.replace(/[GS]/g, 'K'));
    const v = fromLayers([back, back, front], p);
    v.push([3, 7, 2, '#e74c3c']);
    return v;
  } },
  { keys: ['剣', 'けん', 'sword'], build: p => {
    const v = [];
    for (let y = 3; y <= 11; y++) v.push([0, y, 0, '#dfe6e9'], [0, y, 1, '#b2bec3']);
    v.push([0, 12, 0, '#dfe6e9']);
    v.push([-2, 2, 0, '#f1c40f'], [-1, 2, 0, '#f1c40f'], [0, 2, 0, '#f1c40f'], [1, 2, 0, '#f1c40f'], [2, 2, 0, '#f1c40f']);
    v.push([0, 1, 0, '#6d4c41'], [0, 0, 0, '#6d4c41'], [0, -1, 0, '#f1c40f']);
    return v;
  } },
  { keys: ['ドラゴン', 'dragon', '竜'], build: p => {
    const front = ['A........A','AA......AA','AAAAAAAAAA','AKAAAAAAKA','AAAWWWWAAA','AAAAAAAAAA','BAAAAAAAA B'.replace(/ /g, ''),'BBAAAAAABB','.AAAAAAAA.','AA......AA'];
    const back = front.map(r => r.replace(/[KWB]/g, 'A'));
    const v = fromLayers([back, back, front], ['#27ae60', p[1], p[2], p[3]]);
    v.push([-6, 8, 0, '#145a32'], [-7, 9, 0, '#145a32'], [5, 8, 0, '#145a32'], [6, 9, 0, '#145a32']);
    v.push([0, 4, 3, '#f39c12'], [0, 4, 4, '#e74c3c']);
    return v;
  } },
  { keys: ['ユニコーン', 'unicorn'], build: p => {
    const front = ['....Y.....','...YYY....','AA.AAAA.AA','AAAAAAAAAA','AKAAAAAAKA','AAAAPPPPAA','AAAAAAAAAA','.AAAAAAAA.','AAAAAAAAAA','AA......AA'];
    const back = front.map(r => r.replace(/[KPY]/g, 'A'));
    const v = fromLayers([back, back, front], ['#f8bbd0', p[1], p[2], p[3]]);
    v.push([-5, 6, 0, '#9b59b6'], [-6, 5, 0, '#3498db'], [-6, 4, 0, '#e91e63']);
    return v;
  } },
];
TEMPLATES.push(...EXTRA_TEMPLATES);

// ---- Prompt modifiers: color / size / accessories / pattern / count ----
// 「赤いねこ」「大きい城」「帽子をかぶったペンギン」「しましまのねこ」「ねこ2つ」
const COLOR_WORDS = [
  ['赤', '#e74c3c'], ['青', '#3498db'], ['水色', '#7ed6df'], ['緑', '#27ae60'], ['黄色', '#f1c40f'],
  ['ピンク', '#ff9fb6'], ['紫', '#9b59b6'], ['白', '#f7f7f2'], ['黒', '#2c3e50'], ['オレンジ', '#f39c12'],
  ['茶色', '#8d6e63'], ['金', '#d4af37'], ['銀', '#bdc3c7'], ['虹色', null],
  ['red', '#e74c3c'], ['blue', '#3498db'], ['green', '#27ae60'], ['yellow', '#f1c40f'],
  ['pink', '#ff9fb6'], ['purple', '#9b59b6'], ['white', '#f7f7f2'], ['black', '#2c3e50'],
];
function boundsOf(v) {
  const min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
  for (const p of v) for (let i = 0; i < 3; i++) { if (p[i] < min[i]) min[i] = p[i]; if (p[i] > max[i]) max[i] = p[i]; }
  return { min, max };
}
function scaleVoxels(v, f) {
  if (f === 1) return v;
  if (f > 1) { // nearest-neighbour upscale (integer)
    const out = [];
    for (const [x, y, z, c] of v) for (let dx = 0; dx < f; dx++) for (let dy = 0; dy < f; dy++) for (let dz = 0; dz < f; dz++)
      out.push([x * f + dx, y * f + dy, z * f + dz, c]);
    return out;
  }
  // downscale by sampling every other voxel, keep silhouette
  const seen = new Map();
  for (const [x, y, z, c] of v) {
    const k = [Math.floor(x / 2), Math.floor(y / 2), Math.floor(z / 2)];
    if (!seen.has(k.join(','))) seen.set(k.join(','), [...k, c]);
  }
  return [...seen.values()];
}
function addAccessory(v, kind) {
  const { min, max } = boundsOf(v);
  const cx = Math.round((min[0] + max[0]) / 2), cz = Math.round((min[2] + max[2]) / 2), top = max[1] + 1;
  const out = [...v];
  if (kind === 'hat') {
    for (let x = cx - 2; x <= cx + 2; x++) for (let z = cz - 2; z <= cz + 2; z++) out.push([x, top, z, '#2c3e50']);
    for (let y = 1; y <= 3; y++) for (let x = cx - 1; x <= cx + 1; x++) for (let z = cz - 1; z <= cz + 1; z++)
      out.push([x, top + y, z, y === 1 ? '#e74c3c' : '#2c3e50']);
  } else if (kind === 'crown') {
    for (let x = cx - 2; x <= cx + 2; x++) for (let z = cz - 2; z <= cz + 2; z++)
      if (Math.abs(x - cx) === 2 || Math.abs(z - cz) === 2) out.push([x, top, z, '#f1c40f']);
    for (const [dx, dz] of [[-2, -2], [2, -2], [-2, 2], [2, 2], [0, -2], [0, 2], [-2, 0], [2, 0]])
      out.push([cx + dx, top + 1, cz + dz, '#f1c40f']);
    out.push([cx, top, cz + 2, '#e74c3c']);
  } else if (kind === 'ribbon') {
    out.push([cx + 2, top, cz + 1, '#e91e63'], [cx + 3, top + 1, cz + 1, '#e91e63'],
             [cx + 1, top + 1, cz + 1, '#e91e63'], [cx + 2, top + 1, cz + 1, '#ff9fb6']);
  } else if (kind === 'glasses') {
    const fy = max[1] - 2, fz = max[2] + 1;
    for (const dx of [-3, -2, 2, 3]) out.push([cx + dx, fy, fz, '#22252d']);
    out.push([cx - 1, fy, fz, '#22252d'], [cx, fy, fz, '#22252d'], [cx + 1, fy, fz, '#22252d']);
  } else if (kind === 'wings') {
    const my = Math.round((min[1] + max[1]) / 2);
    for (const sgn of [-1, 1]) for (let i = 1; i <= 3; i++) for (let j = 0; j <= 3 - i; j++)
      out.push([sgn > 0 ? max[0] + i : min[0] - i, my + j, min[2], '#dfe6e9']);
  } else if (kind === 'horn') {
    out.push([cx, top, cz, '#f1c40f'], [cx, top + 1, cz, '#f1c40f'], [cx, top + 2, cz, '#f7f7f2']);
  }
  const map = new Map(out.map(p => [key3(p[0], p[1], p[2]), p]));
  return [...map.values()];
}
// Unknown words become a seeded mascot (ears/eyes/body), not an abstract stack:
// the word's hash picks body color, ear shape, belly and accessory.
function mascotFromWord(word, palette, rand) {
  const bodyC = palette[0], subC = palette[1];
  const ear = Math.floor(rand() * 3); // 0 round, 1 pointy, 2 antenna
  const rows = [];
  rows.push(ear === 2 ? '....AA....' : ear === 1 ? 'AA......AA' : '.AA....AA.');
  rows.push(ear === 2 ? '....AA....' : 'AAAAAAAAAA');
  rows.push('AAAAAAAAAA');
  rows.push('AKAAAAAAKA');
  rows.push('AAAAPPPPAA');
  rows.push('.AAAAAAAA.');
  rows.push('BAAAAAAAA B'.replace(/ /g, ''));
  rows.push('AAAAAAAAAA');
  rows.push('.AAAAAAAA.');
  rows.push('AA......AA');
  const back = rows.map(r => r.replace(/[KPB]/g, 'A'));
  const v = fromLayers([back, back, rows], [bodyC, subC, palette[2], palette[3]]);
  if (rand() > 0.5) v.push([5, 1, 0, bodyC], [6, 2, 0, bodyC], [6, 3, 0, subC]); // tail
  return v;
}

function generateFromText(prompt) {
  const raw = prompt.trim();
  const seed = hashStr(raw.toLowerCase());
  const rand = rng(seed);
  let palette = [...PALETTES[seed % PALETTES.length]];
  const lower = raw.toLowerCase();
  // Modifiers
  let colorWord = null, rainbow = false;
  for (const [w, c] of COLOR_WORDS) if (lower.includes(w)) { colorWord = c; rainbow = c === null; break; }
  if (colorWord) palette[0] = colorWord;
  const scale = /巨大|でかい|大きい|おおきい|big|huge/.test(lower) ? 2
    : /小さい|ちいさい|ミニ|mini|small/.test(lower) ? 0.5 : 1;
  const accessories = [];
  if (/帽子|ぼうし|hat/.test(lower)) accessories.push('hat');
  if (/王冠|おうかん|crown/.test(lower)) accessories.push('crown');
  if (/リボン|ribbon/.test(lower)) accessories.push('ribbon');
  if (/めがね|眼鏡|メガネ|glasses/.test(lower)) accessories.push('glasses');
  if (/羽|はね|翼|wings?/.test(lower)) accessories.push('wings');
  if (/角|つの|horn/.test(lower)) accessories.push('horn');
  const striped = /しましま|縞|striped?/.test(lower);
  const dotted = /水玉|ドット|dotted?/.test(lower);
  const countM = lower.match(/([2-4])\s*(つ|個|匹|体)/);
  const count = countM ? Math.min(4, parseInt(countM[1])) : 1;

  const tpl = TEMPLATES.find(t => t.keys.some(k => lower.includes(k.toLowerCase())));
  let v = tpl ? tpl.build(palette) : mascotFromWord(raw, palette, rand);
  // Front-facing character templates are only 3 slices deep and read as flat
  // slabs; thicken them so they read as solid voxel figures.
  const THICKEN = ['ねこ','いぬ','うさぎ','ペンギン','くま','パンダ','ぶた','ぞう','ひよこ','たこ','きつね','さる','ドラゴン','ユニコーン','ロボット','雪だるま'];
  if (!tpl || tpl.keys.some(k => THICKEN.includes(k))) {
    const b = boundsOf(v);
    if (b.max[2] - b.min[2] <= 3) v = v.flatMap(p => { const z = (p[2] - b.min[2]) * 2 + b.min[2]; return [[p[0], p[1], z, p[3]], [p[0], p[1], z + 1, p[3]]]; });
  }
  if (rainbow) {
    const cols = ['#e74c3c', '#f39c12', '#f1c40f', '#27ae60', '#3498db', '#9b59b6'];
    const { min, max } = boundsOf(v);
    v = v.map(p => [p[0], p[1], p[2], cols[Math.abs(Math.floor((p[1] - min[1]) / Math.max(1, (max[1] - min[1] + 1) / cols.length))) % cols.length]]);
  } else if (striped) {
    v = v.map(p => [p[0], p[1], p[2], ((p[1] % 4) + 4) % 4 < 2 ? p[3] : '#f7f7f2']);
  } else if (dotted) {
    v = v.map(p => [p[0], p[1], p[2], ((p[0] + p[1] * 2 + p[2]) % 5 === 0) ? '#f7f7f2' : p[3]]);
  }
  for (const a of accessories) v = addAccessory(v, a);
  v = scaleVoxels(v, scale);
  if (count > 1) {
    const { min, max } = boundsOf(v);
    const w = max[0] - min[0] + 3, out = [];
    for (let i = 0; i < count; i++) for (const p of v) out.push([p[0] + i * w - Math.floor((count - 1) * w / 2), p[1], p[2], p[3]]);
    v = out;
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
// opts: { sizeMm: longest side in mm (default: 1 voxel = 1mm),
//         keyholder: add a hanging tab with a hole on top,
//         base: add a flat base plate under the model }
function voxelsToSTL(voxels, opts = {}) {
  let v = voxels.map(p => [p[0], p[1], p[2]]);
  const { min, max } = boundsOf(voxels);
  if (opts.base) {
    for (let x = min[0] - 1; x <= max[0] + 1; x++)
      for (let z = min[2] - 1; z <= max[2] + 1; z++) v.push([x, min[1] - 1, z]);
  }
  if (opts.keyholder) {
    // Tab above the top centre with a through-hole (ring in the XY plane).
    const cx = Math.round((min[0] + max[0]) / 2), cz = Math.round((min[2] + max[2]) / 2);
    const top = max[1];
    for (let y = top + 1; y <= top + 4; y++)
      for (let x = cx - 2; x <= cx + 2; x++) {
        const dx = x - cx, dy = y - (top + 2.5);
        if (dx * dx + dy * dy > 6.5) continue;      // outer circle
        if (dx * dx + dy * dy <= 1.6) continue;      // hole
        v.push([x, y, cz]);
      }
    v.push([cx, top + 1, cz]); // connector
  }
  const set = new Set(v.map(p => key3(p[0], p[1], p[2])));
  const span = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) + 1;
  const unit = opts.sizeMm ? opts.sizeMm / span : 1; // mm per voxel
  const tris = [];
  const quad = (a, b, c, d, n) => { tris.push([a, b, c, n], [a, c, d, n]); };
  for (const [x, y, z] of v) {
    for (const f of FACES) {
      if (set.has(key3(x + f.n[0], y + f.n[1], z + f.n[2]))) continue;
      const c = f.c.map(([cx, cy, cz]) => [(x + cx - min[0]) * unit, (y + cy - min[1]) * unit, (z + cz - min[2]) * unit]);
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
// Physical size (mm) of a model at a given longest-side setting.
function modelSizeMm(voxels, sizeMm) {
  const { min, max } = boundsOf(voxels);
  const dims = [0, 1, 2].map(i => max[i] - min[i] + 1);
  const unit = sizeMm / Math.max(...dims);
  return dims.map(d => Math.round(d * unit * 10) / 10);
}

// ---- GLB / OBJ export, following the old VOXELCANVAS pipeline ----
// Old flow (objgltfserver): client built OBJ + MTL + palette PNG, POSTed them
// to a Node server, obj2gltf converted to binary GLB. Result: single mesh,
// one material "mat0", palette texture with per-color UVs, 0.1 unit/voxel.
// Revival does it all in-browser; improvement: hidden faces are removed
// (old exporter emitted all 24 verts per voxel).
function paletteGrid(voxels) {
  const colors = [...new Set(voxels.map(p => p[3].toLowerCase()))];
  let size = 1; while (size * size < colors.length) size *= 2;
  const uv = new Map(colors.map((c, i) => [c, [(i % size + 0.5) / size, 1 - (Math.floor(i / size) + 0.5) / size]]));
  return { colors, size, uv };
}
function exposedFaces(voxels) {
  const set = new Set(voxels.map(p => key3(p[0], p[1], p[2])));
  const faces = [];
  for (const [x, y, z, c] of voxels) for (const f of FACES) {
    if (set.has(key3(x + f.n[0], y + f.n[1], z + f.n[2]))) continue;
    faces.push({ x, y, z, c: c.toLowerCase(), f });
  }
  return faces;
}
// OBJ + MTL text (palette PNG is rendered by the caller from paletteGrid).
function voxelsToOBJ(voxels, name = 'voxel') {
  const { colors, uv } = paletteGrid(voxels);
  const faces = exposedFaces(voxels);
  let obj = `# powerd by VOXELCANVAS\n# https://utautattaro.github.io/voxelcanvas/\n\nmtllib ${name}.mtl\n\n# uvs\n`;
  for (const c of colors) { const [u, v] = uv.get(c); obj += `vt ${u} ${v}\n`; }
  obj += '\n# normals\nvn 1 0 0\nvn -1 0 0\nvn 0 1 0\nvn 0 -1 0\nvn 0 0 1\nvn 0 0 -1\n\n# positions\n';
  const nIdx = { '1,0,0': 1, '-1,0,0': 2, '0,1,0': 3, '0,-1,0': 4, '0,0,1': 5, '0,0,-1': 6 };
  const cIdx = new Map(colors.map((c, i) => [c, i + 1]));
  let vi = 1; const faceLines = [];
  for (const { x, y, z, c, f } of faces) {
    for (const [cx, cy, cz] of f.c) obj += `v ${x + cx} ${y + cy} ${z + cz}\n`;
    const t = cIdx.get(c), n = nIdx[f.n.join(',')];
    faceLines.push(`f ${vi}/${t}/${n} ${vi + 1}/${t}/${n} ${vi + 2}/${t}/${n}`);
    faceLines.push(`f ${vi}/${t}/${n} ${vi + 2}/${t}/${n} ${vi + 3}/${t}/${n}`);
    vi += 4;
  }
  obj += '\ng mesh\nusemtl mat0\n' + faceLines.join('\n') + '\n';
  const mtl = `# VOXELCANVAS\n\nnewmtl mat0\nillum 1\nKa 0.000 0.000 0.000\nKd 1.000 1.000 1.000\nKs 0.000 0.000 0.000\nd 1.0\nmap_Kd ${name}.png\n`;
  return { obj, mtl, colors };
}
// Binary GLB (glTF 2.0), single mesh/material, palette texture, 0.1/voxel.
function voxelsToGLB(voxels, pngBytes) {
  const { colors, uv } = paletteGrid(voxels);
  const faces = exposedFaces(voxels);
  const pos = [], nor = [], tex = [], idx = [];
  let vi = 0;
  const min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
  for (const { x, y, z, c, f } of faces) {
    const [u, v] = uv.get(c);
    for (const [cx, cy, cz] of f.c) {
      const p = [(x + cx) * 0.1, (y + cy) * 0.1, (z + cz) * 0.1];
      pos.push(...p); nor.push(...f.n); tex.push(u, 1 - v);
      for (let i = 0; i < 3; i++) { if (p[i] < min[i]) min[i] = p[i]; if (p[i] > max[i]) max[i] = p[i]; }
    }
    idx.push(vi, vi + 1, vi + 2, vi, vi + 2, vi + 3); vi += 4;
  }
  const posB = new Float32Array(pos), norB = new Float32Array(nor), texB = new Float32Array(tex);
  const idxB = vi > 65535 ? new Uint32Array(idx) : new Uint16Array(idx);
  const pad4 = n => (4 - n % 4) % 4;
  const chunks = [posB, norB, texB, idxB, pngBytes];
  let offset = 0; const views = chunks.map(c => {
    const byteLength = c.byteLength !== undefined ? c.byteLength : c.length;
    const view = { buffer: 0, byteOffset: offset, byteLength };
    offset += byteLength + pad4(byteLength);
    return view;
  });
  const gltf = {
    asset: { generator: 'VOXELCANVAS revival', version: '2.0' },
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'mesh', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0, mode: 4 }] }],
    materials: [{ name: 'mat0', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 }, emissiveFactor: [0, 0, 0], alphaMode: 'OPAQUE', doubleSided: false }],
    textures: [{ sampler: 0, source: 0 }],
    images: [{ mimeType: 'image/png', bufferView: 4 }],
    samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: pos.length / 3, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count: nor.length / 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: tex.length / 2, type: 'VEC2' },
      { bufferView: 3, componentType: vi > 65535 ? 5125 : 5123, count: idx.length, type: 'SCALAR' },
    ],
    bufferViews: views,
    buffers: [{ byteLength: offset }],
  };
  const json = new TextEncoder().encode(JSON.stringify(gltf));
  const total = 12 + 8 + json.length + pad4(json.length) + 8 + offset;
  const buf = new ArrayBuffer(total), dv = new DataView(buf), u8 = new Uint8Array(buf);
  dv.setUint32(0, 0x46546C67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, json.length + pad4(json.length), true); dv.setUint32(16, 0x4E4F534A, true);
  u8.set(json, 20); u8.fill(0x20, 20 + json.length, 20 + json.length + pad4(json.length));
  let o = 20 + json.length + pad4(json.length);
  dv.setUint32(o, offset, true); dv.setUint32(o + 4, 0x004E4942, true); o += 8;
  for (const c of chunks) {
    const bytes = c instanceof Uint8Array ? c : new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
    u8.set(bytes, o); o += bytes.length + pad4(bytes.length);
  }
  return new Blob([buf], { type: 'model/gltf-binary' });
}

if (typeof module !== 'undefined') module.exports = { VoxelView, buildMesh, buildChunkMesh, chunkKeyOf, renderVoxels, generateFromText, generateFromImageData, voxelsToSTL, voxelsToOBJ, voxelsToGLB, paletteGrid, modelSizeMm, hashStr, TEMPLATES };
