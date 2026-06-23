// Moving Least Squares — RIGID deformation (Schaefer et al. 2006).
// Deforms a set of mesh vertices given control points moving from `src` to `dst`.
// All coordinates are in pixel space. Pure closed-form, no iteration.

const EPS = 1e-8;
let wbuf = new Float64Array(64); // reusable per-vertex weight scratch

/**
 * Deform every vertex in `rest` and write the result into `out` (same x,y,z,... layout, stride 3).
 * @param {Float32Array} rest  source/rest vertex positions (stride 3)
 * @param {Float32Array} out   destination buffer (stride 3) — may be the geometry's position array
 * @param {number} n           number of vertices
 * @param {Float32Array} px,py control-point source positions (length m)
 * @param {Float32Array} qx,qy control-point deformed positions (length m)
 * @param {number} m           number of control points
 * @param {number} alpha       weight falloff exponent (1.0–1.5 typical)
 */
export function mlsRigidDeform(rest, out, n, px, py, qx, qy, m, alpha) {
  if (wbuf.length < m) wbuf = new Float64Array(m);
  const w = wbuf;

  for (let vi = 0; vi < n; vi++) {
    const o = vi * 3;
    const vx = rest[o], vy = rest[o + 1];

    // --- weights + weighted centroids p*, q* ---
    let sumw = 0, pcx = 0, pcy = 0, qcx = 0, qcy = 0, coincide = -1;
    for (let i = 0; i < m; i++) {
      const dx = px[i] - vx, dy = py[i] - vy;
      const d2 = dx * dx + dy * dy;
      if (d2 < EPS) { coincide = i; break; }      // vertex sits on a control point
      const wi = 1 / Math.pow(d2, alpha);
      w[i] = wi; sumw += wi;
      pcx += wi * px[i]; pcy += wi * py[i];
      qcx += wi * qx[i]; qcy += wi * qy[i];
    }
    if (coincide >= 0) {
      out[o] = qx[coincide]; out[o + 1] = qy[coincide]; out[o + 2] = rest[o + 2];
      continue;
    }
    pcx /= sumw; pcy /= sumw; qcx /= sumw; qcy /= sumw;

    // --- accumulate the rigid vector fr (see paper, rigid section) ---
    const bx = vx - pcx, by = vy - pcy;
    let frx = 0, fry = 0;
    for (let i = 0; i < m; i++) {
      const phx = px[i] - pcx, phy = py[i] - pcy;
      const qhx = qx[i] - qcx, qhy = qy[i] - qcy;
      const dot = phx * bx + phy * by;       // p̂·b
      const cross = phx * by - phy * bx;     // p̂×b
      const wi = w[i];
      frx += wi * (qhx * dot - qhy * cross);
      fry += wi * (qhx * cross + qhy * dot);
    }

    const flen = Math.sqrt(frx * frx + fry * fry);
    if (flen < EPS) { out[o] = qcx; out[o + 1] = qcy; out[o + 2] = rest[o + 2]; continue; }
    const s = Math.sqrt(bx * bx + by * by) / flen; // preserve |v - p*| → rigid (no scale)
    out[o] = frx * s + qcx;
    out[o + 1] = fry * s + qcy;
    out[o + 2] = rest[o + 2];
  }
}
