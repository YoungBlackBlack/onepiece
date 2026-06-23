// Pinch detection + grab anchor with damped-spring release ("Q弹" rebound).
// Everything in pixel space. Thumb tip = 4, index tip = 8, wrist = 0, middle MCP = 9.
//
// Pinch is detected by a HAND-SIZE-NORMALIZED ratio (thumb-index distance ÷ hand
// span) so it triggers the same whether the hand is near or far from the camera.
//
// The grabbed anchor can be a FACE landmark or a point on ANOTHER (non-pinching)
// hand. Stored by stable identity so the rest position is re-resolved each frame:
//   { type:'face', idx }        → faceLmPx[idx]
//   { type:'hand', label, idx } → hand-with-label.pts[idx]
//
// Tunables are read live from a shared params object `P`, so the slider panel
// takes effect without restarting.

const THUMB_TIP = 4, INDEX_TIP = 8, WRIST = 0, MIDDLE_MCP = 9;
const SUBSTEP = 1 / 120; // fixed spring timestep for frame-rate-independent stability

export class PinchController {
  constructor(params, W) {
    this.P = params;   // { pinchRatio, grabFrac, springK, springDamping, ... }
    this.W = W;

    this.active = false;
    this.pinching = false;
    this.anchor = null;
    this.pincherLabel = null;
    this.x = 0; this.y = 0;
    this.vx = 0; this.vy = 0;
    this.pinchPoint = null;
  }

  _restPos(faceLmPx, hands) {
    const a = this.anchor;
    if (!a) return null;
    if (a.type === "face") return faceLmPx[a.idx] || null;
    const h = hands.find((h) => h.label === a.label);
    return h ? h.pts[a.idx] || null : null;
  }

  _end() {
    this.active = false;
    this.pinching = false;
    this.anchor = null;
    this.vx = this.vy = 0;
  }

  update(faceLmPx, hands, dt) {
    const P = this.P;
    const grabRadius = P.grabFrac * this.W;

    // 1. which hand (if any) is pinching, by normalized ratio?
    let pincher = null, pinchPoint = null, bestRatio = P.pinchRatio;
    for (const h of hands) {
      const t = h.pts[THUMB_TIP], i = h.pts[INDEX_TIP];
      const w = h.pts[WRIST], m = h.pts[MIDDLE_MCP];
      if (!t || !i || !w || !m) continue;
      const span = Math.hypot(w.x - m.x, w.y - m.y) || 1;
      const ratio = Math.hypot(t.x - i.x, t.y - i.y) / span;
      if (ratio < bestRatio) {
        bestRatio = ratio; pincher = h;
        pinchPoint = { x: (t.x + i.x) / 2, y: (t.y + i.y) / 2 };
      }
    }
    this.pinchPoint = pinchPoint;
    this.pincherLabel = pincher ? pincher.label : null;

    if (pinchPoint) {
      // 2. start a grab. Target mode resolves face-vs-hand ambiguity:
      //    'face' → only face, 'hand' → only other hands, 'auto' → prefer hand
      //    when one is within reach (so finger-pulling wins when a hand is near).
      if (!this.active) {
        const mode = P.target || "auto";
        let faceBest = null, faceD = grabRadius;
        let handBest = null, handD = grabRadius;
        if (mode !== "hand") {
          for (let k = 0; k < faceLmPx.length; k++) {
            const d = Math.hypot(faceLmPx[k].x - pinchPoint.x, faceLmPx[k].y - pinchPoint.y);
            if (d < faceD) { faceD = d; faceBest = { type: "face", idx: k }; }
          }
        }
        if (mode !== "face") {
          for (const h of hands) {
            if (h === pincher) continue;
            for (let k = 0; k < h.pts.length; k++) {
              const d = Math.hypot(h.pts[k].x - pinchPoint.x, h.pts[k].y - pinchPoint.y);
              if (d < handD) { handD = d; handBest = { type: "hand", label: h.label, idx: k }; }
            }
          }
        }
        const best = mode === "face" ? faceBest
          : mode === "hand" ? handBest
          : (handBest || faceBest); // auto: hand wins if present
        if (best) {
          this.anchor = best; this.active = true;
          const rp = this._restPos(faceLmPx, hands);
          this.x = rp.x; this.y = rp.y; this.vx = this.vy = 0;
        }
      }
      // 3. while pinched, anchor rigidly follows the fingers
      if (this.active) {
        if (!this._restPos(faceLmPx, hands)) {
          this._end();
        } else {
          this.pinching = true;
          this.x = pinchPoint.x; this.y = pinchPoint.y;
          this.vx = this.vy = 0;
        }
      }
    } else {
      this.pinching = false;
    }

    // 4. released → spring back to the anchor's current position (sub-stepped)
    if (this.active && !this.pinching) {
      const rest = this._restPos(faceLmPx, hands);
      if (!rest) { this._end(); }
      else {
        const steps = Math.max(1, Math.ceil(dt / SUBSTEP));
        const h = dt / steps;
        const k = P.springK, c = P.springDamping;
        for (let s = 0; s < steps; s++) {
          const ax = (rest.x - this.x) * k - this.vx * c;
          const ay = (rest.y - this.y) * k - this.vy * c;
          this.vx += ax * h; this.vy += ay * h;
          this.x += this.vx * h; this.y += this.vy * h;
        }
        if (Math.hypot(rest.x - this.x, rest.y - this.y) < 0.4 &&
            Math.hypot(this.vx, this.vy) < 0.4) {
          this._end();
        }
      }
    }

    return {
      active: this.active, pinching: this.pinching, anchor: this.anchor,
      x: this.x, y: this.y, pinchPoint, pincherLabel: this.pincherLabel,
    };
  }
}
