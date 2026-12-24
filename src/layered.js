// Layer-based reconstruction: decides, for every printed layer, where material goes, instead of
// repairing the mesh. Works on any triangle soup (open, branched, inverted, zero-thickness faces).
//
// 1. Each layer is a fine pixel grid. Pixels touched by a face are "surface"; a flood from outside
//    through the remaining space separates exterior from enclosed space.
// 2. Surface pixels keep their signed distance to the nearest face, so outlines are placed on the
//    original face by interpolation and not on the pixel grid.
// 3. Parts narrower than one extrusion line are widened to one line; everything else keeps its size.
// 4. Each layer's outline is extruded by one layer height and the stack is united.
const MAX_PIXELS = 5_000_000, MAX_LAYERS = 2000;
const failure = message => new Error(`逐層重建未完成：${message} 原模型已保留。`);
const FREE = 0, FLAT = 1, STEEP = 2, TOP = 4; // Surface flags per pixel; TOP: the upper face of a part that ends at the layer's bottom.
const UNKNOWN = 0, OUTSIDE = 1, INSIDE = 2;

class Growable {
  constructor(Type) { this.data = new Type(1 << 20); this.length = 0; }
  push(v) {
    if (this.length === this.data.length) { const next = new this.data.constructor(this.length * 2); next.set(this.data); this.data = next; }
    this.data[this.length++] = v;
  }
}

function triangleDistanceSq(px, py, pz, t, o) {
  const ax = t[o], ay = t[o + 1], az = t[o + 2];
  const abx = t[o + 3] - ax, aby = t[o + 4] - ay, abz = t[o + 5] - az, acx = t[o + 6] - ax, acy = t[o + 7] - ay, acz = t[o + 8] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let u, v;
  if (d1 <= 0 && d2 <= 0) { u = 0; v = 0; }
  else {
    const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz, d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz, d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) { u = 1; v = 0; }
    else if (d6 >= 0 && d5 <= d6) { u = 0; v = 1; }
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) { u = d1 / (d1 - d3); v = 0; }
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) { u = 0; v = d2 / (d2 - d6); }
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { v = (d4 - d3) / ((d4 - d3) + (d5 - d6)); u = 1 - v; }
    else { const sum = va + vb + vc; if (!sum) { u = 0; v = 0; } else { u = vb / sum; v = vc / sum; } }
  }
  const dx = apx - u * abx - v * acx, dy = apy - u * aby - v * acy, dz = apz - u * abz - v * acz;
  return dx * dx + dy * dy + dz * dz;
}

// Clips a convex polygon (x, y, z triples in `src`) to axis coordinate >= or <= limit.
function clip(src, count, out, axis, limit, sign) {
  let n = 0;
  for (let i = 0; i < count; i++) {
    const a = i * 3, b = (i + 1) % count * 3, da = (src[a + axis] - limit) * sign, db = (src[b + axis] - limit) * sign;
    if (da >= 0) { out[n++] = src[a]; out[n++] = src[a + 1]; out[n++] = src[a + 2]; }
    if ((da > 0 && db < 0) || (da < 0 && db > 0)) { const t = da / (da - db); for (let k = 0; k < 3; k++) out[n++] = src[a + k] + (src[b + k] - src[a + k]) * t; }
  }
  return n / 3;
}

// Zhang–Suen thinning of the listed pixels, in place.
function thin(mask, list, nx) {
  const ring = [-nx, -nx + 1, 1, nx + 1, nx, nx - 1, -1, -nx - 1], v = new Uint8Array(8);
  for (let changed = true; changed;) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      const drop = [];
      for (const id of list) {
        if (!mask[id]) continue;
        let sum = 0, turns = 0;
        for (let i = 0; i < 8; i++) sum += v[i] = mask[id + ring[i]] ? 1 : 0;
        if (sum < 2 || sum > 6) continue;
        for (let i = 0; i < 8; i++) if (!v[i] && v[(i + 1) % 8]) turns++;
        if (turns !== 1) continue;
        if (pass ? v[0] && v[6] && (v[2] || v[4]) : v[2] && v[4] && (v[0] || v[6])) continue;
        drop.push(id);
      }
      for (const id of drop) mask[id] = 0;
      if (drop.length) { changed = true; list = list.filter(id => mask[id]); }
    }
  }
  return list;
}

// Clears small patches attached to printable material: leftovers at its corners, not thin parts.
function dropResidue(mask, core, nx, extent) {
  const seen = new Uint8Array(mask.length);
  for (let seed = 0; seed < mask.length; seed++) {
    if (!mask[seed] || seen[seed]) continue;
    const patch = [seed]; seen[seed] = 1;
    let i0 = Infinity, i1 = 0, j0 = Infinity, j1 = 0, attached = false;
    for (let n = 0; n < patch.length; n++) {
      const id = patch[n], i = id % nx, j = id / nx | 0;
      if (i < i0) i0 = i; if (i > i1) i1 = i; if (j < j0) j0 = j; if (j > j1) j1 = j;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const to = id + a + b * nx; if (mask[to] && !seen[to]) { seen[to] = 1; patch.push(to); } if (core[id + (a + b * nx) * 2]) attached = true; }
    }
    if (attached && i1 - i0 < extent && j1 - j0 < extent) for (const id of patch) mask[id] = 0;
  }
}

// Connected groups of the listed mask pixels.
function patches(mask, list, nx) {
  const seen = new Set(), result = [];
  for (const seed of list) {
    if (seen.has(seed)) continue;
    const patch = [seed]; seen.add(seed);
    for (let n = 0; n < patch.length; n++) for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const to = patch[n] + a + b * nx; if (mask[to] && !seen.has(to)) { seen.add(to); patch.push(to); } }
    result.push(patch);
  }
  return result;
}

// Zero contours of a pixel-centred field, material (> 0) on the left, simplified to `tolerance`.
function contours(field, nx, nz, x0, z0, px, tolerance, minArea) {
  const next = new Map(), loops = [];
  // Crossing keys: horizontal pixel pair id * 2, vertical pair id * 2 + 1.
  for (let j = 0; j < nz - 1; j++) for (let i = 0, id = j * nx; i < nx - 1; i++, id++) {
    const a = field[id] > 0, b = field[id + 1] > 0, c = field[id + nx + 1] > 0, d = field[id + nx] > 0;
    if (a === b && b === c && c === d) continue;
    const code = a | b << 1 | c << 2 | d << 3, S = id * 2, E = (id + 1) * 2 + 1, N = (id + nx) * 2, W = id * 2 + 1;
    switch (code) {
      case 1: next.set(S, W); break; case 2: next.set(E, S); break; case 4: next.set(N, E); break; case 8: next.set(W, N); break;
      case 3: next.set(E, W); break; case 6: next.set(N, S); break; case 12: next.set(W, E); break; case 9: next.set(S, N); break;
      case 7: next.set(N, W); break; case 11: next.set(E, N); break; case 13: next.set(S, E); break; case 14: next.set(W, S); break;
      case 5: next.set(S, W); next.set(N, E); break; case 10: next.set(E, S); next.set(W, N); break;
    }
  }
  const point = key => {
    const id = key >> 1, other = key & 1 ? id + nx : id + 1, t = Math.min(.98, Math.max(.02, field[id] / (field[id] - field[other])));
    return [x0 + (id % nx + (key & 1 ? 0 : t)) * px, z0 + ((id / nx | 0) + (key & 1 ? t : 0)) * px];
  };
  while (next.size) {
    const start = next.keys().next().value, loop = []; let at = start;
    do { loop.push(point(at)); const to = next.get(at); next.delete(at); at = to; } while (at !== start && at !== undefined);
    const simple = simplifyLoop(loop, tolerance);
    if (simple.length > 2 && Math.abs(loopArea(simple)) > minArea) loops.push(simple);
  }
  return loops;
}
const loopArea = loop => loop.reduce((sum, p, i) => { const q = loop[(i + 1) % loop.length]; return sum + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;
function simplifyLoop(loop, tolerance) {
  let far = 0, best = -1;
  for (let i = 0; i < loop.length; i++) { const d = loop[i][0] - loop[i][1] * .37; if (i === 0 || d < best) { best = d; far = i; } } // A stable start: an extreme point.
  const p = [...loop.slice(far), ...loop.slice(0, far)], n = p.length; let mid = 0; best = -1;
  for (let i = 0; i < n; i++) { const d = (p[i][0] - p[0][0]) ** 2 + (p[i][1] - p[0][1]) ** 2; if (d > best) { best = d; mid = i; } }
  const keep = new Uint8Array(n + 1), stack = [[0, mid], [mid, n]]; keep[0] = keep[mid] = 1;
  while (stack.length) {
    const [a, b] = stack.pop(), A = p[a], B = p[b % n], dx = B[0] - A[0], dz = B[1] - A[1], length = Math.hypot(dx, dz);
    let worst = tolerance, index = -1;
    for (let i = a + 1; i < b; i++) { const d = length ? Math.abs((p[i][0] - A[0]) * dz - (p[i][1] - A[1]) * dx) / length : Math.hypot(p[i][0] - A[0], p[i][1] - A[1]); if (d > worst) { worst = d; index = i; } }
    if (index >= 0) { keep[index] = 1; stack.push([a, index], [index, b]); }
  }
  return p.filter((_, i) => keep[i]);
}

export function layerRegions(parts, { lineWidth = .42, layerHeight = .2, pixel = .1, tolerance = .04 } = {}) {
  if (!(layerHeight >= .04 && layerHeight <= 1)) throw new RangeError('層高需為 0.04–1 mm。');
  if (!(lineWidth >= .1 && lineWidth <= 2)) throw new RangeError('線寬需為 0.1–2 mm。');
  const p = new Float64Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { p.set(part, offset); offset += part.length; }
  const F = p.length / 9, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) { const k = i % 3; if (p[i] < lo[k]) lo[k] = p[i]; if (p[i] > hi[k]) hi[k] = p[i]; }
  let px = pixel, pad, nx, nz;
  for (;; px *= 1.05) { pad = Math.ceil(lineWidth / px) + 3; nx = Math.ceil((hi[0] - lo[0]) / px) + 1 + pad * 2; nz = Math.ceil((hi[2] - lo[2]) / px) + 1 + pad * 2; if (nx * nz <= MAX_PIXELS) break; }
  // One empty layer below and above lets the flood pass under and over the model.
  const x0 = lo[0] - pad * px, z0 = lo[2] - pad * px, y0 = lo[1] - layerHeight, ny = Math.ceil((hi[1] - lo[1]) / layerHeight - 1e-6) + 3, size = nx * nz;
  if (ny > MAX_LAYERS) throw failure(`超過 ${MAX_LAYERS} 層，請縮小模型或加大層高。`);
  const normal = new Float64Array(F * 3), buckets = Array.from({ length: ny }, () => []), layerOf = y => Math.min(ny - 1, Math.max(0, Math.floor((y - y0) / layerHeight)));
  for (let f = 0; f < F; f++) {
    const t = f * 9, ax = p[t + 3] - p[t], ay = p[t + 4] - p[t + 1], az = p[t + 5] - p[t + 2], bx = p[t + 6] - p[t], by = p[t + 7] - p[t + 1], bz = p[t + 8] - p[t + 2];
    const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx, length = Math.hypot(cx, cy, cz);
    if (!(length > 1e-12)) continue;
    normal[f * 3] = cx / length; normal[f * 3 + 1] = cy / length; normal[f * 3 + 2] = cz / length;
    // A flat face on a layer boundary belongs to the layer above it only.
    const k0 = layerOf(Math.min(p[t + 1], p[t + 4], p[t + 7]) + 1e-5), k1 = Math.max(k0, layerOf(Math.max(p[t + 1], p[t + 4], p[t + 7]) - 1e-5));
    for (let k = k0; k <= k1; k++) buckets[k].push(f);
  }

  // Marks the pixels of layer k touched by faces. With `near`, also stores the squared distance
  // from each pixel centre (at mid layer) to the nearest face, for touched pixels and neighbours.
  const A = new Float64Array(48), B = new Float64Array(48), C = new Float64Array(48);
  function raster(k, flags, near) {
    const bottom = y0 + k * layerHeight, top = bottom + layerHeight, mid = bottom + layerHeight / 2;
    for (const f of buckets[k]) {
      const t = f * 9, y1 = Math.min(p[t + 1], p[t + 4], p[t + 7]), y2 = Math.max(p[t + 1], p[t + 4], p[t + 7]), steep = Math.abs(normal[f * 3 + 1]) < .7;
      const flag = normal[f * 3 + 1] > .99 && y2 < bottom + 1e-4 ? TOP : !steep ? FLAT : y1 <= mid && y2 >= mid ? FLAT | STEEP : FLAT;
      const slope = y1 <= mid && y2 >= mid ? 1 - normal[f * 3 + 1] ** 2 : 0;
      for (let i = 0; i < 9; i++) A[i] = p[t + i];
      let n = 3;
      if (y2 - y1 > 2e-5 && (y1 < bottom || y2 > top)) { n = clip(A, 3, B, 1, bottom, 1); n = clip(B, n, A, 1, top, -1); if (!n) continue; }
      let zMin = Infinity, zMax = -Infinity;
      for (let i = 0; i < n; i++) { const z = A[i * 3 + 2]; if (z < zMin) zMin = z; if (z > zMax) zMax = z; }
      const j0 = Math.floor((zMin - z0) / px), j1 = Math.floor((zMax - z0) / px), grow = near ? 1 : 0;
      for (let j = j0 - grow; j <= j1 + grow; j++) {
        let xMin = Infinity, xMax = -Infinity;
        const row = Math.min(j1, Math.max(j0, j)), low = z0 + row * px;
        if (j0 === j1) for (let i = 0; i < n; i++) { const x = A[i * 3]; if (x < xMin) xMin = x; if (x > xMax) xMax = x; }
        else { let m = clip(A, n, B, 2, low, 1); m = clip(B, m, C, 2, low + px, -1); for (let i = 0; i < m; i++) { const x = C[i * 3]; if (x < xMin) xMin = x; if (x > xMax) xMax = x; } }
        if (xMin > xMax) continue;
        const i0 = Math.floor((xMin - x0) / px), i1 = Math.floor((xMax - x0) / px);
        if (row === j) for (let i = i0, id = j * nx + i0; i <= i1; i++, id++) flags[id] |= flag;
        if (near) for (let i = i0 - 1, id = j * nx + i0 - 1; i <= i1 + 1; i++, id++) {
          const x = x0 + (i + .5) * px, z = z0 + (j + .5) * px, d = triangleDistanceSq(x, mid, z, p, t), s = (x - p[t]) * normal[f * 3] + (mid - p[t + 1]) * normal[f * 3 + 1] + (z - p[t + 2]) * normal[f * 3 + 2];
          // On ties (an edge or corner is nearest) the face seen most squarely decides the side.
          if (d < near.d[id] - 1e-9 || (d < near.d[id] + 1e-9 && Math.abs(s) > Math.abs(near.s[id]))) { near.d[id] = d; near.s[id] = s; near.f[id] = f; }
          // Distance along the layer, from faces that cross mid layer only: this places the outline.
          if (slope && d < near.e[id] * slope) near.e[id] = d / slope;
        }
      }
    }
  }

  // Exterior flood on runs of untouched pixels, joined with union-find across rows and layers.
  const runStart = new Growable(Uint16Array), runEnd = new Growable(Uint16Array), parent = new Growable(Int32Array), rows = new Uint32Array(ny * nz + 1);
  const find = i => { const q = parent.data; while (q[i] !== i) i = q[i] = q[q[i]]; return i; };
  const join = (a0, a1, b0, b1) => {
    const s = runStart.data, e = runEnd.data;
    for (let a = a0, b = b0; a < a1 && b < b1;) {
      if (s[a] < e[b] && s[b] < e[a]) { const ra = find(a), rb = find(b); if (ra !== rb) parent.data[Math.max(ra, rb)] = Math.min(ra, rb); }
      if (e[a] < e[b]) a++; else b++;
    }
  };
  const flags = new Uint8Array(size);
  for (let k = 0; k < ny; k++) {
    flags.fill(0); raster(k, flags);
    for (let j = 0; j < nz; j++) {
      const r = k * nz + j, begin = runStart.length; rows[r] = begin;
      for (let i = 0, id = j * nx; i < nx;) {
        if (flags[id + i]) { i++; continue; }
        const from = i; while (i < nx && !flags[id + i]) i++;
        parent.push(runStart.length); runStart.push(from); runEnd.push(i);
      }
      rows[r + 1] = runStart.length;
      if (j) join(begin, runStart.length, rows[r - 1], begin);
      if (k) join(begin, runStart.length, rows[r - nz], rows[r - nz + 1]);
    }
  }
  const exterior = find(0);

  const cached = make => { const cache = new Map(); return k => { if (k < 0 || k >= ny) return null; if (!cache.has(k)) { for (const old of cache.keys()) if (old < k - 7) cache.delete(old); cache.set(k, make(k)); } return cache.get(k); }; };
  const label = cached(k => {
    const L = new Uint8Array(size);
    for (let j = 0; j < nz; j++) for (let r = rows[k * nz + j]; r < rows[k * nz + j + 1]; r++) L.fill(find(r) === exterior ? OUTSIDE : INSIDE, j * nx + runStart.data[r], j * nx + runEnd.data[r]);
    return L;
  });
  const lineDisc = [], discRadius = lineWidth / 2 / px - .35;
  for (let b = -Math.floor(discRadius); b <= discRadius; b++) for (let a = -Math.floor(discRadius); a <= discRadius; a++) if (a * a + b * b <= discRadius * discRadius) lineDisc.push(a + b * nx);
  // What one extrusion line can cover inside `mask`: opening with a disc slightly smaller than the line.
  function printable(mask) {
    const out = new Uint8Array(size), count = lineDisc.length;
    for (let id = pad * nx, end = size - pad * nx; id < end; id++) {
      if (!mask[id]) continue;
      let o = 0; while (o < count && mask[id + lineDisc[o]]) o++;
      if (o === count) for (o = 0; o < count; o++) out[id + lineDisc[o]] = 1;
    }
    return out;
  }
  const cap = px * 1.5, near = { d: new Float32Array(size), s: new Float32Array(size), e: new Float32Array(size), f: new Int32Array(size) };
  // Signed field: distance to the outline within the layer, positive in material.
  const layer = cached(k => {
    const flag = new Uint8Array(size), L = label(k), field = new Float32Array(size), solid = new Uint8Array(size), unclear = [];
    near.d.fill(1e9); near.s.fill(0); near.e.fill(cap * cap); raster(k, flag, near);
    for (let id = 0; id < size; id++) {
      let side = L[id];
      if (!side) {
        // Walk away from the nearest face, along its dominant axis, to the first untouched pixel.
        const f = near.f[id] * 3, sign = near.s[id] >= 0 ? 1 : -1, ax = Math.abs(normal[f]) / px, ay = Math.abs(normal[f + 1]) / layerHeight, az = Math.abs(normal[f + 2]) / px;
        if (ay > ax && ay > az) { const dir = Math.sign(normal[f + 1]) * sign; for (let n = 1; n <= 3 && !side; n++) { const other = label(k + dir * n); side = other ? other[id] : OUTSIDE; } }
        else { const dir = (ax >= az ? Math.sign(normal[f]) : Math.sign(normal[f + 2]) * nx) * sign; for (let n = 1; n <= 4 && !side; n++) side = L[id + dir * n]; }
        if (!side) { unclear.push(id); side = OUTSIDE; }
      }
      const d = near.e[id] === cap * cap ? cap : Math.max(1e-4, Math.sqrt(near.e[id]));
      if (side === INSIDE) { field[id] = d; solid[id] = 1; } else field[id] = -d;
    }
    // Where faces crowd (a slab edge meeting a wall), follow the clear pixels around, so that parts
    // modelled face to face print as one piece. Evenly split pixels are left to the thin-part rule.
    const waiting = new Set(unclear), inside = [];
    for (const id of unclear) {
      let balance = 0;
      for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) { const to = id + a + b * nx; if (!waiting.has(to)) balance += solid[to] ? 1 : -1; }
      if (balance > 0) inside.push(id);
    }
    for (const id of inside) { solid[id] = 1; field[id] = -field[id]; }
    return { field, flag, core: printable(solid) };
  });

  let standing = [];
  const regions = [], stats = { droppedPosts: 0, thinPixels: 0, materialPixels: 0 };
  for (let k = 1; k < ny - 1; k++) {
    const { field, flag, core } = layer(k), below = layer(k - 1).core, above = layer(k + 1).core, over = layer(k + 1).flag, under = label(k - 1), out = field.slice();
    const reach = 2, missing = new Uint8Array(size), tops = [];
    let any = false;
    for (let id = pad * nx; id < size - pad * nx; id++) {
      if (!flag[id]) continue;
      const flat = !(flag[id] & STEEP);
      let near = false;
      for (let b = -reach; b <= reach && !near; b++) for (let a = -reach; a <= reach && !near; a++) {
        const to = id + a + b * nx;
        near = core[to] === 1 || (flat && (below[to] === 1 || above[to] === 1));
      }
      if (near) continue;
      // A thin slat may straddle two layers; print it in the upper one only, so that gaps between slats stay open.
      if (k > 1 && over[id] && over[id] !== TOP && under[id] === OUTSIDE) continue;
      missing[id] = 1; any = true;
      if (flag[id] === TOP) tops.push(id);
    }
    // The upper face of a part printed in the layer below adds no material here. An open sheet that
    // merely crosses such a part is kept whole.
    if (tops.length) {
      const mask = new Uint8Array(size);
      for (const id of tops) mask[id] = 1;
      for (const patch of patches(mask, tops, nx)) if (patch.filter(id => under[id] !== OUTSIDE).length * 2 > patch.length) for (const id of patch) missing[id] = 0;
    }
    if (any) {
      dropResidue(missing, core, nx, Math.ceil(lineWidth * 1.3 / px));
      const wide = printable(missing), narrow = [], mask = new Uint8Array(size);
      for (let id = 0; id < size; id++) {
        if (wide[id]) out[id] = Math.max(out[id], cap);
        else if (missing[id]) { mask[id] = 1; narrow.push(id); stats.thinPixels++; }
      }
      // One line wide, centred on the part. Centre pixels are averaged with their neighbours along the
      // part, except near its ends, so that slanted parts do not come out jagged.
      const radius = lineWidth / 2, r = Math.ceil(radius / px + 3);
      const parts = patches(mask, narrow, nx), centre = thin(mask, narrow, nx), posts = [];
      // Thinning erases blocks of 2 × 2 pixels; put one pixel back.
      for (const part of parts) if (!part.some(id => mask[id])) { const id = part[part.length >> 1]; mask[id] = 1; centre.push(id); }
      const stamp = (id, di, dj) => {
        for (let b = -r; b <= r; b++) for (let a = -r; a <= r; a++) { const v = radius - Math.hypot(a - di, b - dj) * px, to = id + a + b * nx; if (v > out[to]) out[to] = v; }
      };
      for (const patch of patches(mask, centre, nx)) {
        if (patch.length <= 4) { posts.push(patch[0]); continue; }
        for (const id of patch) {
          let di = 0, dj = 0, count = 0;
          for (let b = -4; b <= 4; b++) for (let a = -4; a <= 4; a++) if (mask[id + a + b * nx]) { di += a; dj += b; count++; }
          di /= count; dj /= count;
          if (Math.hypot(di, dj) > .8) di = dj = 0;
          stamp(id, di, dj);
        }
      }
      // Balusters closer than about two lines would fuse into a panel: keep evenly spaced ones, the same
      // ones on every layer. Slicers also drop a dot one line wide, so posts are stretched to about
      // 1.6 lines across the row they stand in, which leaves the gaps open.
      const distance = (a, b) => Math.hypot(a % nx - b % nx, (a / nx | 0) - (b / nx | 0)), kept = [], spacing = lineWidth * 2.2 / px;
      const continues = id => standing.some(old => distance(old, id) <= 2);
      for (const id of [...posts.filter(continues), ...posts.filter(id => !continues(id))]) if (kept.every(other => distance(other, id) >= spacing)) kept.push(id);
      stats.droppedPosts = Math.max(stats.droppedPosts, posts.length - kept.length);
      standing = kept;
      const stretch = lineWidth * .32 / px;
      for (const id of kept) {
        const i = id % nx, j = id / nx | 0;
        let best = (6 / px) ** 2, di = 1, dj = 0;
        for (const other of kept) { const a = other % nx - i, b = (other / nx | 0) - j, d = a * a + b * b; if (d && d < best) { best = d; di = -b / Math.sqrt(d); dj = a / Math.sqrt(d); } }
        for (const t of [-1, -.5, 0, .5, 1]) stamp(id, di * stretch * t, dj * stretch * t);
      }
    }
    for (let id = 0; id < size; id++) if (out[id] > 0) stats.materialPixels++;
    regions.push({ index: k - 1, loops: contours(out, nx, nz, x0 + px / 2, z0 + px / 2, px, tolerance, lineWidth ** 2 / 4) });
  }
  return { regions, bottom: lo[1], stats: { ...stats, pixel: px, layerHeight, lineWidth, layers: regions.findLastIndex(r => r.loops.length) + 1, grid: [nx, nz], runs: runStart.length } };
}

export function reconstructLayers(module, parts, config = {}) {
  const { regions, bottom, stats } = layerRegions(parts, config);
  // Intermediate solids are released as soon as they are merged; hundreds of layers would not fit otherwise.
  const owned = new Set(), keep = m => { owned.add(m); return m; }, release = m => { owned.delete(m); m.delete(); };
  try {
    let level = []; // Stacked in whole layers and scaled at the end, so that neighbours meet exactly.
    for (const { index, loops } of regions) {
      if (!loops.length) continue;
      // Sketch plane (x, -z) extruded along +z, then turned so the extrusion points up (+y).
      const section = keep(new module.CrossSection(loops.map(loop => loop.map(([x, z]) => [x, -z]).reverse()), 'NonZero'));
      if (!section.isEmpty()) {
        const slab = keep(section.extrude(1)), upright = keep(slab.rotate([-90, 0, 0])), placed = keep(upright.translate([0, index, 0]));
        placed.numTri(); level.push(placed); release(slab); release(upright);
      }
      release(section);
    }
    if (!level.length) throw failure('沒有可列印的區域。');
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        if (i + 1 === level.length) { next.push(level[i]); continue; }
        const joined = keep(module.Manifold.union(level[i], level[i + 1])), merged = keep(joined.simplify(.01));
        merged.numTri(); release(joined); release(level[i]); release(level[i + 1]); next.push(merged);
      }
      level = next;
    }
    const upright = keep(keep(level[0].scale([1, stats.layerHeight, 1])).translate([0, bottom, 0]));
    // Merge flat faces across layers, as one original. Simplification can cut a corner off a large face,
    // so the result is only used when the volume shows that nothing went missing.
    const whole = keep(upright.asOriginal()), volume = whole.volume(), lighter = keep(whole.simplify(.01));
    const smooth = Math.abs(lighter.volume() - volume) <= Math.max(1, volume * 2e-5) ? lighter : whole;
    // Specks: sealed pinholes and crumbs too small to print.
    const pieces = smooth.decompose().map(keep), printable = pieces.filter(m => Math.abs(m.volume()) >= .2);
    if (!printable.length) throw failure('沒有可列印的區域。');
    return { solid: module.Manifold.compose(printable), droppedSpecks: pieces.length - printable.length, ...stats };
  } finally { owned.forEach(m => m.delete()); }
}
