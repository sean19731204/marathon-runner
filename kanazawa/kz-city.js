// Kanazawa city builder + curved course.
// Builds the real streets / buildings / rivers / parks (OpenStreetMap) around the runner's GPS track,
// and bends gameplay objects (which live in a straight "track space") onto the real, turning road.
(function () {
  'use strict';

  function decRows(str) {
    if (!str) return [];
    return str.split(';').map((r) => r.split(',').map(Number));
  }
  function decPath(row, start) {
    const pts = [];
    let x = 0, z = 0;
    for (let i = start; i + 1 < row.length; i += 2) {
      x += row[i]; z += row[i + 1];
      pts.push([x / 10, z / 10]);
    }
    return pts;
  }

  // Simple growable buffers for merged, non-indexed geometry
  function Buf(withColor, withUV) {
    return { p: [], n: [], c: withColor ? [] : null, uv: withUV ? [] : null };
  }
  function toGeo(THREE, b) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(b.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(b.n, 3));
    if (b.c) g.setAttribute('color', new THREE.Float32BufferAttribute(b.c, 3));
    if (b.uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
    g.computeBoundingSphere();
    return g;
  }
  // flat triangle facing +y (fixes winding)
  function flatTri(b, a, c, d, y, col, uvs) {
    const cross = (c[1] - a[1]) * (d[0] - a[0]) - (c[0] - a[0]) * (d[1] - a[1]);
    let A = a, C = c, D = d, ua = uvs && uvs[0], uc = uvs && uvs[1], ud = uvs && uvs[2];
    if (cross < 0) { C = d; D = c; uc = uvs && uvs[2]; ud = uvs && uvs[1]; }
    [A, C, D].forEach((v) => { b.p.push(v[0], y, v[1]); b.n.push(0, 1, 0); if (b.c) b.c.push(col.r, col.g, col.b); });
    if (b.uv) b.uv.push(ua[0], ua[1], uc[0], uc[1], ud[0], ud[1]);
  }
  function polyFill(THREE, b, ring, y, col) {
    const contour = ring.map((p) => new THREE.Vector2(p[0], p[1]));
    let tris;
    try { tris = THREE.ShapeUtils.triangulateShape(contour, []); } catch (e) { return; }
    tris.forEach((t) => flatTri(b, ring[t[0]], ring[t[1]], ring[t[2]], y, col));
  }
  function ribbon(b, pts, w, y, col, withUV, vScale, s0) {
    if (pts.length < 2) return;
    const L = [], R = [], S = [];
    let s = s0 || 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], a = pts[Math.max(0, i - 1)], c = pts[Math.min(pts.length - 1, i + 1)];
      let tx = c[0] - a[0], tz = c[1] - a[1];
      const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const nx = tz, nz = -tx;
      L.push([p[0] + nx * w / 2, p[1] + nz * w / 2]);
      R.push([p[0] - nx * w / 2, p[1] - nz * w / 2]);
      if (i > 0) s += Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]);
      S.push(s);
    }
    for (let i = 0; i + 1 < pts.length; i++) {
      const v0 = S[i] / (vScale || 1), v1 = S[i + 1] / (vScale || 1);
      flatTri(b, L[i], R[i], R[i + 1], y, col, withUV ? [[0, v0], [1, v0], [1, v1]] : null);
      flatTri(b, L[i], R[i + 1], L[i + 1], y, col, withUV ? [[0, v0], [1, v1], [0, v1]] : null);
    }
  }

  function cutaway(mat, cut) {
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uCut = cut;
      sh.fragmentShader = sh.fragmentShader.replace('void main() {',
        'uniform float uCut;\nvoid main() {\n  if (length(vViewPosition) < uCut) discard;');
    };
    return mat;
  }

  // trees: drop the whole instance (not a ring of it) when it sits between camera and runner
  function hideNear(mat, cut, yOff) {
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uCut = cut;
      sh.vertexShader = sh.vertexShader.replace('void main() {', 'uniform float uCut;\nvoid main() {')
        .replace('#include <project_vertex>', '#include <project_vertex>\n  #ifdef USE_INSTANCING\n  vec4 kzC = modelViewMatrix * instanceMatrix * vec4(0.0, ' + (yOff || 0).toFixed(2) + ', 0.0, 1.0);\n  if (length(kzC.xyz) < uCut) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);\n  #endif');
    };
    return mat;
  }

  function create(THREE, opts) {
    const D = window.KZ_DATA;
    const group = new THREE.Group();
    group.name = 'kanazawa-city';
    const cut = { value: 0 };

    // ---------- Track ----------
    const tr = decPath(D.track.split(',').map(Number), 0);
    const N = tr.length;
    const TX = new Float32Array(N), TZ = new Float32Array(N), TH = new Float32Array(N);
    tr.forEach((p, i) => { TX[i] = p[0]; TZ[i] = p[1]; });
    const raw = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const a = Math.max(0, i - 1), c = Math.min(N - 1, i + 1);
      raw[i] = Math.atan2(TX[c] - TX[a], TZ[c] - TZ[a]);
      if (i > 0) { while (raw[i] - raw[i - 1] > Math.PI) raw[i] -= 2 * Math.PI; while (raw[i] - raw[i - 1] < -Math.PI) raw[i] += 2 * Math.PI; }
    }
    const W = 4;
    for (let i = 0; i < N; i++) {
      let s = 0, k = 0;
      for (let j = Math.max(0, i - W); j <= Math.min(N - 1, i + W); j++) { s += raw[j]; k++; }
      TH[i] = s / k;
    }
    const geoLen = D.trackLen;
    const ratio = geoLen / opts.gameLen;        // geometric units per game unit
    function at(s) {                             // s in geometric units
      if (s <= 0) return { x: TX[0] + (TX[1] - TX[0]) * s, z: TZ[0] + (TZ[1] - TZ[0]) * s, th: TH[0] };
      if (s >= N - 1) { const e = s - (N - 1); return { x: TX[N - 1] + (TX[N - 1] - TX[N - 2]) * e, z: TZ[N - 1] + (TZ[N - 1] - TZ[N - 2]) * e, th: TH[N - 1] }; }
      const i = Math.floor(s), f = s - i;
      return { x: TX[i] + (TX[i + 1] - TX[i]) * f, z: TZ[i] + (TZ[i + 1] - TZ[i]) * f, th: TH[i] + (TH[i + 1] - TH[i]) * f };
    }

    // ---------- Materials ----------
    const groundMat = new THREE.MeshStandardMaterial({ color: '#7f7a70', roughness: 0.95 });
    const greenMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 });
    const waterMat = new THREE.MeshStandardMaterial({ color: '#2f7fb0', roughness: 0.25, metalness: 0.15 });
    const roadMat = new THREE.MeshStandardMaterial({ color: '#4e535c', roughness: 0.9 });
    const curbMat = new THREE.MeshStandardMaterial({ color: '#d6d3cd', roughness: 0.7 });
    const bldMat = cutaway(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }), cut);
    const treeMat = hideNear(new THREE.MeshStandardMaterial({ color: '#d9a23a', roughness: 0.85 }), cut);
    const trunkMat = hideNear(new THREE.MeshStandardMaterial({ color: '#5a3d22', roughness: 0.9 }), cut, 0.75);
    [groundMat, greenMat, waterMat, roadMat, curbMat].forEach((m) => { m.polygonOffset = true; });

    // ---------- Ground ----------
    let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (let i = 0; i < N; i++) { minX = Math.min(minX, TX[i]); maxX = Math.max(maxX, TX[i]); minZ = Math.min(minZ, TZ[i]); maxZ = Math.max(maxZ, TZ[i]); }
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(maxX - minX + 400, maxZ - minZ + 400), groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.set((minX + maxX) / 2, -0.06, (minZ + maxZ) / 2);
    ground.receiveShadow = true;
    group.add(ground);

    // ---------- Green & water areas ----------
    const greenCols = [new THREE.Color('#4f8a35'), new THREE.Color('#2f6a2c'), new THREE.Color('#7c8166')];
    const gb = Buf(true);
    decRows(D.green).forEach((r) => polyFill(THREE, gb, decPath(r, 1), -0.05, greenCols[r[0]] || greenCols[0]));
    if (gb.p.length) { const m = new THREE.Mesh(toGeo(THREE, gb), greenMat); m.receiveShadow = true; group.add(m); }

    const wb = Buf(false);
    const riverPts = [];            // for keeping street trees off bridges
    decRows(D.water).forEach((r) => {
      if (r[0] === 1) polyFill(THREE, wb, decPath(r, 2), -0.04, null);
      else {
        const pts = decPath(r, 2), w = r[1] / 10;
        ribbon(wb, pts, w, -0.045, null);
        pts.forEach((p) => riverPts.push([p[0], p[1], w / 2]));
      }
    });
    decRows(D.water).filter((r) => r[0] === 1).forEach((r) => {
      const ring = decPath(r, 2);
      for (let i = 0; i < ring.length; i++) riverPts.push([ring[i][0], ring[i][1], 0.8]);
    });
    if (wb.p.length) { const m = new THREE.Mesh(toGeo(THREE, wb), waterMat); m.receiveShadow = true; group.add(m); }

    // ---------- Other streets ----------
    const rb = Buf(false);
    decRows(D.road).forEach((r) => ribbon(rb, decPath(r, 1), Math.max(0.5, r[0] / 10), -0.03, null));
    if (rb.p.length) { const m = new THREE.Mesh(toGeo(THREE, rb), roadMat); m.receiveShadow = true; group.add(m); }

    // ---------- The course itself (uses the game's themed road material) ----------
    const trackPts = tr;
    const cb = Buf(false, true);
    ribbon(cb, trackPts, 3.7, -0.01, null, true, 48);
    const course = new THREE.Mesh(toGeo(THREE, cb), opts.routeMat);
    course.receiveShadow = true;
    group.add(course);
    const kb = Buf(false);
    [1, -1].forEach((sd) => {
      const off = trackPts.map((p, i) => {
        const a = trackPts[Math.max(0, i - 1)], c = trackPts[Math.min(N - 1, i + 1)];
        let tx = c[0] - a[0], tz = c[1] - a[1]; const l = Math.hypot(tx, tz) || 1;
        return [p[0] + (tz / l) * 1.85 * sd, p[1] + (-tx / l) * 1.85 * sd];
      });
      ribbon(kb, off, 0.14, 0.0, null);
    });
    group.add(new THREE.Mesh(toGeo(THREE, kb), curbMat));

    // ---------- Buildings ----------
    const PAL = ['#b9a98f', '#a8a197', '#97a0ad', '#7a5434', '#c2b49a', '#8f9399', '#c9bda8', '#a99c8a', '#9eabb6'];
    const ROOF = ['#3b4250', '#565c66', '#6f7a88', '#2f2a26', '#5d6672', '#7a8088', '#434b58', '#535a66', '#66717e'];
    const bb = Buf(true);
    const tmpC = new THREE.Color(), tmpR = new THREE.Color();
    decRows(D.bld).forEach((r, bi) => {
      const h = r[0] / 10, ci = r[1];
      const ring = decPath(r, 2);
      if (ring.length < 3) return;
      const jit = ((bi * 9301 + 49297) % 233280) / 233280 - 0.5;
      tmpC.set(PAL[ci] || PAL[6]).offsetHSL(0, 0, jit * 0.08);
      tmpR.set(ROOF[ci] || ROOF[6]).offsetHSL(0, 0, jit * 0.06);
      let cx = 0, cz = 0; ring.forEach((p) => { cx += p[0]; cz += p[1]; }); cx /= ring.length; cz /= ring.length;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b2 = ring[(i + 1) % ring.length];
        const dx = b2[0] - a[0], dz = b2[1] - a[1];
        const l = Math.hypot(dx, dz); if (l < 1e-4) continue;
        let nx = dz / l, nz = -dx / l;
        const mx = (a[0] + b2[0]) / 2 - cx, mz = (a[1] + b2[1]) / 2 - cz;
        const out = nx * mx + nz * mz >= 0;
        if (!out) { nx = -nx; nz = -nz; }
        const A0 = [a[0], 0, a[1]], A1 = [a[0], h, a[1]], B0 = [b2[0], 0, b2[1]], B1 = [b2[0], h, b2[1]];
        // geometric normal of (A0,A1,B1) is along (dz,-dx): pick order to match outward normal
        const geomOut = (dz / l) * nx + (-dx / l) * nz > 0;
        const order = geomOut ? [A0, A1, B1, A0, B1, B0] : [A0, B1, A1, A0, B0, B1];
        order.forEach((v, k) => {
          bb.p.push(v[0], v[1], v[2]); bb.n.push(nx, 0, nz);
          const shade = v[1] > 0 ? 1 : 0.82;
          bb.c.push(tmpC.r * shade, tmpC.g * shade, tmpC.b * shade);
        });
      }
      polyFill(THREE, bb, ring, h, tmpR);
    });
    const bldMesh = new THREE.Mesh(toGeo(THREE, bb), bldMat);
    bldMesh.castShadow = true; bldMesh.receiveShadow = true;
    group.add(bldMesh);

    // ---------- Street trees (instanced) along the course ----------
    const cell = 4, grid = new Map();
    const key = (x, z) => Math.floor(x / cell) + ',' + Math.floor(z / cell);
    for (let i = 0; i < N; i++) { const k = key(TX[i], TZ[i]); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); }
    const rgrid = new Map();
    riverPts.forEach((p) => { const k = key(p[0], p[1]); if (!rgrid.has(k)) rgrid.set(k, []); rgrid.get(k).push(p); });
    function nearTrack(x, z, idx) {
      const gx = Math.floor(x / cell), gz = Math.floor(z / cell);
      for (let a = -1; a <= 1; a++) for (let b2 = -1; b2 <= 1; b2++) {
        const l = grid.get((gx + a) + ',' + (gz + b2)); if (!l) continue;
        for (const j of l) if (Math.abs(j - idx) > 12 && Math.hypot(TX[j] - x, TZ[j] - z) < 2.3) return true;
      }
      return false;
    }
    function nearWater(x, z) {
      const gx = Math.floor(x / cell), gz = Math.floor(z / cell);
      for (let a = -3; a <= 3; a++) for (let b2 = -3; b2 <= 3; b2++) {
        const l = rgrid.get((gx + a) + ',' + (gz + b2)); if (!l) continue;
        for (const p of l) if (Math.hypot(p[0] - x, p[1] - z) < p[2] + 1.2) return true;
      }
      return false;
    }
    const spots = [];
    for (let i = 2; i < N - 2; i += 3) {
      const tx = TX[i + 1] - TX[i - 1], tz = TZ[i + 1] - TZ[i - 1], l = Math.hypot(tx, tz) || 1;
      const lx = tz / l, lz = -tx / l;
      [1, -1].forEach((sd) => {
        const x = TX[i] + lx * 2.2 * sd, z = TZ[i] + lz * 2.2 * sd;
        if (!nearTrack(x, z, i) && !nearWater(x, z)) spots.push([x, z, (i * 7 + (sd > 0 ? 3 : 0)) % 10]);
      });
    }
    const crown = new THREE.InstancedMesh(new THREE.SphereGeometry(0.46, 12, 9), treeMat, spots.length);
    const trunk = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.07, 0.1, 0.8, 6), trunkMat, spots.length);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), ps = new THREE.Vector3();
    spots.forEach((s, i) => {
      const k = 0.85 + s[2] * 0.04;
      sc.set(k, k * 1.15, k); ps.set(s[0], 1.15 * k, s[1]); m4.compose(ps, q, sc); crown.setMatrixAt(i, m4);
      sc.set(1, k, 1); ps.set(s[0], 0.4 * k, s[1]); m4.compose(ps, q, sc); trunk.setMatrixAt(i, m4);
    });
    crown.castShadow = true; trunk.castShadow = true;
    group.add(crown); group.add(trunk);

    // ---------- Bending: world follows the real road, runner turns ----------
    let thS = TH[0], lastS = -1e9, lastT = performance.now(), yaw = 0;
    const saved = [];
    const _treeTarget = new THREE.Color();
    function geoS(km, ultra) {
      const total = 42.195;
      let k = km;
      if (ultra && km > total) k = ((km - total) % total);
      else k = Math.min(km, total + 0.6);   // a little past the line for the victory run
      return (k / total) * geoLen;
    }
    function bend(o) {
      const now = performance.now();
      const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
      saved.length = 0;
      if (o.stadium) {                       // stadium straight: nothing is bent, the runner runs straight ahead
        if (o.runner) o.runner.rotation.y = 0;
        lastS = -1e9;
        return;
      }
      const s0 = geoS(o.km, o.ultra);
      const P0 = at(s0);
      if (Math.abs(s0 - lastS) > 40) thS = P0.th;
      lastS = s0;
      thS += (P0.th - thS) * Math.min(1, dt * 3.2);
      const phi = -thS, c = Math.cos(phi), s = Math.sin(phi);
      group.rotation.y = phi;
      group.position.set(-(P0.x * c + P0.z * s), 0, -(-P0.x * s + P0.z * c));
      yaw = P0.th - thS;
      if (o.runner) o.runner.rotation.y = yaw;
      if (o.camera && o.target) cut.value = Math.max(0, o.camera.position.distanceTo(o.target) - 2.4);
      if (o.treeColor) { _treeTarget.set(o.treeColor); treeMat.color.lerp(_treeTarget, Math.min(1, dt * 1.5)); }
      saved.length = 0;
      o.lists.forEach((list) => list.forEach((it) => {
        const g = it.group;
        if (!g.visible) return;
        saved.push(g, g.position.x, g.position.z, g.rotation.y);
        const z0 = g.position.z, x0 = g.position.x;
        const P = at(s0 + z0 * ratio);
        const px = P.x - P0.x, pz = P.z - P0.z;
        const dx = px * c + pz * s, dz = -px * s + pz * c;
        const d = P.th - thS, cd = Math.cos(d), sd = Math.sin(d);
        g.position.x = dx + x0 * cd;
        g.position.z = dz - x0 * sd;
        g.rotation.y = g.rotation.y + d;
      }));
    }
    function unbend() {
      for (let i = 0; i < saved.length; i += 4) {
        const g = saved[i];
        g.position.x = saved[i + 1]; g.position.z = saved[i + 2]; g.rotation.y = saved[i + 3];
      }
      saved.length = 0;
    }
    function turnAhead(km, ultra, aheadUnits) {   // signed heading change (rad) over the next stretch
      const s0 = geoS(km, ultra);
      return at(s0 + aheadUnits * ratio).th - at(s0).th;
    }
    return { group, bend, unbend, turnAhead, stats: { buildings: decRows(D.bld).length, trees: spots.length } };
  }

  window.KZCity = { create };
})();
