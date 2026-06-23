// Orchestrates: webcam → MediaPipe tracking → pinch state → MLS warp → Three.js render.

import { initTrackers, detect } from "./tracking.js";
import { createWarp } from "./warp.js";
import { mlsRigidDeform } from "./mls.js";
import { PinchController } from "./pinch.js";

// ---- live-tunable params (driven by the on-screen panel) ----------------
const P = {
  pinchRatio: 0.55,   // pinch if (thumb-index dist / hand span) < this
  grabFrac: 0.14,     // grab snap radius = grabFrac * frame width
  springK: 220,       // rebound stiffness
  springDamping: 15,  // rebound damping (lower = bouncier)
  mlsAlpha: 1.3,      // MLS weight falloff (higher = more localized)
  target: "auto",     // grab target mode: 'auto' | 'face' | 'hand'
};
const TARGET_MODES = [
  { key: "auto", label: "自动" },
  { key: "face", label: "只拉脸" },
  { key: "hand", label: "只拉手" },
];
window.__rubberParams = P; // also reachable from devtools console

const SLIDERS = [
  { key: "pinchRatio", label: "捏合灵敏度↑松", min: 0.25, max: 1.0, step: 0.01 },
  { key: "grabFrac", label: "抓取半径", min: 0.05, max: 0.3, step: 0.01 },
  { key: "springK", label: "回弹刚度 K", min: 30, max: 500, step: 5 },
  { key: "springDamping", label: "回弹阻尼", min: 2, max: 60, step: 1 },
  { key: "mlsAlpha", label: "变形 α", min: 0.6, max: 2.0, step: 0.05 },
];

const COLS = 64, ROWS = 48, MAX_HANDS = 2;
const FACE_PULL_RADIUS_FRAC = 0.105;
const FACE_GUARD_RADIUS_FRAC = 0.2;
const FACE_MOVE_LIMIT = 34;
const FACE_GUARD_LIMIT = 72;
const HAND_PULL_RADIUS_FRAC = 0.13;
const HAND_BAND_WIDTH_FRAC = 0.026;
const HAND_GUARD_WIDTH_FRAC = 0.045;
const FINGER_CHAINS = [
  [1, 2, 3, 4],
  [5, 6, 7, 8],
  [9, 10, 11, 12],
  [13, 14, 15, 16],
  [17, 18, 19, 20],
];

// Fixed control points = the face-oval ring + a few interior anchors.
const CONTROLS = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365,
  379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93,
  234, 127, 162, 21, 54, 103, 67, 109,
  1, 168, 6, 197, 5, 4, 33, 263, 133, 362, 61, 291, 0, 17,
];

// ---- DOM ---------------------------------------------------------------
const video = document.getElementById("video");
const glCanvas = document.getElementById("gl");
const overlay = document.getElementById("overlay");
const octx = overlay.getContext("2d");
const statusEl = document.getElementById("status");
const progressEl = document.getElementById("progress");
const progressFill = document.getElementById("progressFill");
const hudEl = document.getElementById("hud");
const panelEl = document.getElementById("panel");

let W = 0, H = 0, warp = null, pinch = null, borders = [];
let lastTs = 0, debug = false, running = false, ctrlBuf = null;
let fps = 0;

function makeBorders(W, H) {
  return [
    { x: 0, y: 0 }, { x: W, y: 0 }, { x: 0, y: H }, { x: W, y: H },
    { x: W / 2, y: 0 }, { x: W / 2, y: H }, { x: 0, y: H / 2 }, { x: W, y: H / 2 },
    { x: W / 4, y: 0 }, { x: 3 * W / 4, y: 0 }, { x: W / 4, y: H }, { x: 3 * W / 4, y: H },
  ];
}

function buildControls(faceLmPx, hands, a) {
  let k = 0;
  const { px, py, qx, qy } = ctrlBuf;
  const used = new Set();
  const fix = (p, key = p) => {
    if (used.has(key)) return;
    used.add(key);
    px[k] = qx[k] = p.x; py[k] = qy[k] = p.y; k++;
  };
  const move = (p, dx, dy, t, key = p) => {
    if (used.has(key)) return;
    used.add(key);
    px[k] = p.x; py[k] = p.y;
    qx[k] = p.x + dx * t; qy[k] = p.y + dy * t;
    k++;
  };
  const moveBand = (p, dx, dy, t, nx, ny, width, key) => {
    const half = width * (1 - 0.22 * t);
    move({ x: p.x + nx * width, y: p.y + ny * width }, dx, dy, t, key + ":a");
    move({ x: p.x - nx * width, y: p.y - ny * width }, dx, dy, t, key + ":b");
    move(
      { x: p.x + nx * width * 1.8, y: p.y + ny * width * 1.8 },
      dx, dy, t * 0.35, key + ":ga",
    );
    move(
      { x: p.x - nx * width * 1.8, y: p.y - ny * width * 1.8 },
      dx, dy, t * 0.35, key + ":gb",
    );
    fix({ x: p.x + nx * half * 2.8, y: p.y + ny * half * 2.8 }, key + ":fa");
    fix({ x: p.x - nx * half * 2.8, y: p.y - ny * half * 2.8 }, key + ":fb");
  };
  const falloff = (d, r) => {
    if (d >= r) return 0;
    const x = 1 - d / r;
    return x * x * (3 - 2 * x);
  };
  const faceGrab = a.anchor.type === "face" ? faceLmPx[a.anchor.idx] : null;
  const targetHand = a.anchor.type === "hand"
    ? hands.find((h) => h.label === a.anchor.label)
    : null;
  const handGrab = targetHand?.pts[a.anchor.idx] || null;
  const handChain = FINGER_CHAINS.find((chain) => chain.includes(a.anchor.idx)) || [a.anchor.idx];
  const grab = faceGrab || handGrab;
  if (!grab) return 0;
  const dx = a.x - grab.x;
  const dy = a.y - grab.y;
  const facePullRadius = FACE_PULL_RADIUS_FRAC * W;
  const faceGuardRadius = FACE_GUARD_RADIUS_FRAC * W;
  const handPullRadius = HAND_PULL_RADIUS_FRAC * W;
  const faceMidX = faceLmPx[1]?.x ?? faceLmPx[168]?.x ?? W / 2;
  const faceSide = faceGrab ? Math.sign(faceGrab.x - faceMidX) || Math.sign(dx) || 1 : 0;
  const sameFaceSide = (p) => !faceGrab || (p.x - faceMidX) * faceSide >= -8;

  for (let i = 0; i < borders.length; i++) fix(borders[i], "b" + i);
  if (faceLmPx.length) {
    for (const idx of CONTROLS) {
      if (a.anchor.type === "face" && a.anchor.idx === idx) continue;
      if (faceGrab && Math.hypot(faceLmPx[idx].x - faceGrab.x, faceLmPx[idx].y - faceGrab.y) < facePullRadius) continue;
      fix(faceLmPx[idx], "f" + idx);
    }
  }
  for (const h of hands) {
    if (h.label === a.pincherLabel) continue;
    for (let i = 0; i < h.pts.length; i++) {
      if (a.anchor.type === "hand" && a.anchor.label === h.label && a.anchor.idx === i) continue;
      if (targetHand === h && handGrab && handChain.includes(i)) continue;
      fix(h.pts[i], "h" + h.label + ":" + i);
    }
  }

  if (faceGrab) {
    const local = faceLmPx
      .map((p, idx) => ({ p, idx, d: Math.hypot(p.x - faceGrab.x, p.y - faceGrab.y) }))
      .sort((a, b) => a.d - b.d);
    let moved = 0;
    for (const item of local) {
      if (item.d >= facePullRadius || moved >= FACE_MOVE_LIMIT) break;
      if (!sameFaceSide(item.p)) continue;
      move(item.p, dx, dy, falloff(item.d, facePullRadius), "f" + item.idx);
      moved++;
    }
    let guarded = 0;
    for (const item of local) {
      const oppositeOrMidline = (item.p.x - faceMidX) * faceSide < 20;
      if (!oppositeOrMidline && item.d <= facePullRadius) continue;
      if (!oppositeOrMidline && item.d > faceGuardRadius) break;
      if (guarded >= FACE_GUARD_LIMIT) break;
      fix(item.p, "f" + item.idx);
      guarded++;
    }
  } else if (targetHand && handGrab) {
    const pullLen = Math.hypot(dx, dy) || 1;
    let nx = -dy / pullLen, ny = dx / pullLen;
    if (pullLen < 4 && handChain.length > 1) {
      const base = targetHand.pts[handChain[0]], tip = targetHand.pts[handChain[handChain.length - 1]];
      const fx = tip.x - base.x, fy = tip.y - base.y;
      const fl = Math.hypot(fx, fy) || 1;
      nx = -fy / fl; ny = fx / fl;
    }
    const anchorPos = Math.max(0, handChain.indexOf(a.anchor.idx));
    const bandWidth = Math.max(7, HAND_BAND_WIDTH_FRAC * W);
    const guardWidth = Math.max(12, HAND_GUARD_WIDTH_FRAC * W);
    for (let ci = 0; ci < handChain.length; ci++) {
      const idx = handChain[ci];
      const p = targetHand.pts[idx];
      const jointT = Math.max(0, 1 - Math.abs(ci - anchorPos) / Math.max(2, handChain.length - 1));
      const distT = falloff(Math.hypot(p.x - handGrab.x, p.y - handGrab.y), handPullRadius);
      const t = Math.max(distT, jointT * 0.7);
      if (!t) {
        fix(p, "h" + targetHand.label + ":" + idx);
        continue;
      }
      move(p, dx, dy, t, "h" + targetHand.label + ":" + idx);
      moveBand(p, dx, dy, t, nx, ny, bandWidth, "hb" + targetHand.label + ":" + idx);
    }
    for (const idx of [0, 5, 9, 13, 17]) {
      const p = targetHand.pts[idx];
      fix({ x: p.x + nx * guardWidth, y: p.y + ny * guardWidth }, "hg" + targetHand.label + ":" + idx + ":a");
      fix({ x: p.x - nx * guardWidth, y: p.y - ny * guardWidth }, "hg" + targetHand.label + ":" + idx + ":b");
    }
  }
  return k;
}

function drawDebug(faceLmPx, hands, a) {
  octx.clearRect(0, 0, W, H);
  octx.fillStyle = "rgba(80,220,120,0.6)";
  for (const p of faceLmPx) { octx.beginPath(); octx.arc(p.x, p.y, 1.2, 0, 7); octx.fill(); }
  if (faceLmPx.length) {
    octx.fillStyle = "#ffd23f";
    for (const idx of CONTROLS) { const p = faceLmPx[idx]; octx.beginPath(); octx.arc(p.x, p.y, 3, 0, 7); octx.fill(); }
  }
  for (const h of hands) {
    const isPincher = h.label === a.pincherLabel;
    octx.fillStyle = isPincher ? "#ff5470" : "#37c0ff";
    for (const p of h.pts) { octx.beginPath(); octx.arc(p.x, p.y, 3, 0, 7); octx.fill(); }
    if (isPincher && a.pinchPoint) {
      octx.strokeStyle = "#ff5470"; octx.lineWidth = 2;
      octx.beginPath(); octx.moveTo(h.pts[4].x, h.pts[4].y); octx.lineTo(h.pts[8].x, h.pts[8].y); octx.stroke();
    }
  }
  if (a.active) { octx.fillStyle = "#c14bff"; octx.beginPath(); octx.arc(a.x, a.y, 6, 0, 7); octx.fill(); }
}

function updateHud(face, hands, a) {
  const state = a.active ? (a.pinching ? "拉伸中" : "回弹中") : "空闲";
  const tgt = a.anchor ? (a.anchor.type === "face" ? "脸#" + a.anchor.idx : "手#" + a.anchor.idx) : "—";
  const modeLabel = (TARGET_MODES.find((m) => m.key === P.target) || {}).label || P.target;
  hudEl.textContent =
    `FPS ${fps.toFixed(0)}  模式 ${modeLabel}\n脸 ${face ? "✓" : "✗"}  手 ${hands.length}\n状态 ${state}  目标 ${tgt}`;
}

function loop(now) {
  if (!running) return;
  requestAnimationFrame(loop);
  if (video.readyState < 2) return;

  let dt = lastTs ? (now - lastTs) / 1000 : 0.016;
  fps = fps * 0.9 + (1 / Math.max(dt, 1e-3)) * 0.1;
  dt = Math.min(dt, 0.05);
  lastTs = now;

  const { face, hands: rawHands } = detect(video, now);
  const { positions, rest, n, geo } = warp;

  const faceLmPx = face ? face.map((l) => ({ x: l.x * W, y: l.y * H })) : [];
  const hands = rawHands.map((h) => ({
    label: h.label,
    pts: h.points.map((l) => ({ x: l.x * W, y: l.y * H })),
  }));

  let a = { active: false, anchor: null, pinching: false, pincherLabel: null };
  if (faceLmPx.length || hands.length) {
    a = pinch.update(faceLmPx, hands, dt);
    if (a.active) {
      const m = buildControls(faceLmPx, hands, a);
      const { px, py, qx, qy } = ctrlBuf;
      if (m) mlsRigidDeform(rest, positions, n, px, py, qx, qy, m, P.mlsAlpha);
      else positions.set(rest);
    } else {
      positions.set(rest);
    }
  } else {
    positions.set(rest);
  }
  geo.attributes.position.needsUpdate = true;

  if (debug) drawDebug(faceLmPx, hands, a);
  else octx.clearRect(0, 0, W, H);

  updateHud(face, hands, a);
  warp.render();
}

function setTarget(mode) {
  P.target = mode;
  for (const b of panelEl.querySelectorAll(".seg-btn")) {
    b.classList.toggle("active", b.dataset.mode === mode);
  }
}

function buildPanel() {
  panelEl.innerHTML = "";

  // segmented control: what does a pinch grab?
  const seg = document.createElement("div");
  seg.className = "seg";
  const cap = document.createElement("span"); cap.className = "s-name"; cap.textContent = "抓取目标";
  seg.appendChild(cap);
  for (const m of TARGET_MODES) {
    const b = document.createElement("button");
    b.className = "seg-btn"; b.dataset.mode = m.key; b.textContent = m.label;
    if (m.key === P.target) b.classList.add("active");
    b.addEventListener("click", () => setTarget(m.key));
    seg.appendChild(b);
  }
  panelEl.appendChild(seg);

  for (const s of SLIDERS) {
    const row = document.createElement("label");
    row.className = "slider-row";
    const name = document.createElement("span"); name.className = "s-name"; name.textContent = s.label;
    const input = document.createElement("input");
    input.type = "range"; input.min = s.min; input.max = s.max; input.step = s.step; input.value = P[s.key];
    const val = document.createElement("span"); val.className = "s-val"; val.textContent = P[s.key];
    input.addEventListener("input", () => { P[s.key] = +input.value; val.textContent = input.value; });
    row.append(name, input, val);
    panelEl.appendChild(row);
  }
  const copy = document.createElement("button");
  copy.id = "copyBtn"; copy.textContent = "复制当前数值";
  copy.addEventListener("click", async () => {
    const text = JSON.stringify(P, null, 2);
    try { await navigator.clipboard.writeText(text); copy.textContent = "已复制 ✓"; }
    catch { copy.textContent = text; }
    setTimeout(() => (copy.textContent = "复制当前数值"), 1500);
  });
  panelEl.appendChild(copy);
}

function onProgress(frac, label) {
  progressEl.hidden = false;
  progressFill.style.width = (Math.max(0, Math.min(1, frac)) * 100).toFixed(0) + "%";
  statusEl.textContent = label;
}

function canCreateWebGL() {
  const c = document.createElement("canvas");
  return !!(c.getContext("webgl2") || c.getContext("webgl"));
}

async function start() {
  if (running) return;
  document.getElementById("startBtn").disabled = true;
  try {
    if (!canCreateWebGL()) {
      throw new Error("当前浏览器无法创建 WebGL 上下文，请开启硬件加速或换用支持 WebGL 的浏览器");
    }
    await initTrackers(onProgress);
    statusEl.textContent = "请求摄像头…";
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 480, facingMode: "user" }, audio: false,
    });
    video.srcObject = stream;
    await video.play();

    W = video.videoWidth; H = video.videoHeight;
    for (const c of [glCanvas, overlay]) { c.width = W; c.height = H; }

    warp = createWarp(glCanvas, video, W, H, COLS, ROWS);
    pinch = new PinchController(P, W);
    borders = makeBorders(W, H);

    const max = borders.length + CONTROLS.length + 468 + MAX_HANDS * 21 + 96;
    ctrlBuf = {
      px: new Float32Array(max), py: new Float32Array(max),
      qx: new Float32Array(max), qy: new Float32Array(max),
    };

    buildPanel();
    panelEl.hidden = false;
    progressEl.hidden = true;
    running = true;
    document.getElementById("startBtn").textContent = "运行中";
    statusEl.textContent = "捏住脸或另一只手的手指往外拉 · 按 D 调试";
    requestAnimationFrame(loop);
  } catch (err) {
    console.error(err);
    progressEl.hidden = true;
    statusEl.textContent = "出错：" + err.message;
    document.getElementById("startBtn").disabled = false;
  }
}

document.getElementById("startBtn").addEventListener("click", start);
window.addEventListener("keydown", (e) => {
  const k = e.key.toLowerCase();
  if (k === "d") debug = !debug;
  else if (k === "a" && running) setTarget("auto");
  else if (k === "f" && running) setTarget("face");
  else if (k === "h" && running) setTarget("hand");
});
