// Orchestrates: webcam → MediaPipe tracking → pinch state → stable video render + rubber-band overlay.

import { initTrackers, detect } from "./tracking.js";
import { createWarp } from "./warp.js";
import { PinchController } from "./pinch.js";

// ---- live-tunable params (driven by the on-screen panel) ----------------
const P = {
  pinchRatio: 0.55,   // pinch if (thumb-index dist / hand span) < this
  grabFrac: 0.11,     // grab snap radius = grabFrac * frame width
  springK: 220,       // rebound stiffness
  springDamping: 15,  // rebound damping (lower = bouncier)
  bandWidth: 1.0,     // textured rubber-band width multiplier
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
  { key: "bandWidth", label: "橡胶带宽", min: 0.6, max: 1.8, step: 0.05 },
];

const COLS = 64, ROWS = 48, MAX_HANDS = 2;
const FACE_RUBBER_WIDTH_FRAC = 0.045;
const HAND_RUBBER_WIDTH_FRAC = 0.035;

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
const sampleCanvas = document.createElement("canvas");
sampleCanvas.width = 1; sampleCanvas.height = 1;
const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
const statusEl = document.getElementById("status");
const progressEl = document.getElementById("progress");
const progressFill = document.getElementById("progressFill");
const hudEl = document.getElementById("hud");
const panelEl = document.getElementById("panel");

let W = 0, H = 0, warp = null, pinch = null;
let lastTs = 0, debug = false, running = false;
let fps = 0;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function resolveAnchorPoint(faceLmPx, hands, a) {
  if (!a.anchor) return null;
  if (a.anchor.type === "face") return faceLmPx[a.anchor.idx] || null;
  const h = hands.find((hand) => hand.label === a.anchor.label);
  return h?.pts[a.anchor.idx] || null;
}

function sampleSkinColor(p) {
  try {
    const sx = clamp(Math.round(p.x), 0, Math.max(0, W - 1));
    const sy = clamp(Math.round(p.y), 0, Math.max(0, H - 1));
    sampleCtx.drawImage(video, sx, sy, 1, 1, 0, 0, 1, 1);
    const [r, g, b] = sampleCtx.getImageData(0, 0, 1, 1).data;
    return { r, g, b };
  } catch {
    return { r: 226, g: 174, b: 150 };
  }
}

function color({ r, g, b }, alpha = 1, lift = 0) {
  return `rgba(${clamp(r + lift, 0, 255)},${clamp(g + lift, 0, 255)},${clamp(b + lift, 0, 255)},${alpha})`;
}

function toView(p) {
  return { x: W - p.x, y: p.y };
}

function drawRubberBand(sourceRaw, targetRaw, kind) {
  const source = toView(sourceRaw);
  const target = toView(targetRaw);
  const dx = target.x - source.x, dy = target.y - source.y;
  const len = Math.hypot(dx, dy);
  if (len < 10) return;

  const ux = dx / len, uy = dy / len;
  const nx = -uy, ny = ux;
  const rootW = (kind === "face" ? FACE_RUBBER_WIDTH_FRAC : HAND_RUBBER_WIDTH_FRAC) * W * P.bandWidth;
  const tipW = rootW * 0.58;
  const mid = { x: (source.x + target.x) * 0.5, y: (source.y + target.y) * 0.5 };
  const bend = Math.min(rootW * 0.35, len * 0.08);
  const c = { x: mid.x + nx * bend, y: mid.y + ny * bend };
  const skin = sampleSkinColor(sourceRaw);

  octx.save();
  octx.globalCompositeOperation = "source-over";

  const grad = octx.createLinearGradient(source.x, source.y, target.x, target.y);
  grad.addColorStop(0, color(skin, 0.95, 10));
  grad.addColorStop(0.55, color(skin, 0.92, 18));
  grad.addColorStop(1, color(skin, 0.86, 2));

  octx.beginPath();
  octx.moveTo(source.x + nx * rootW * 0.5, source.y + ny * rootW * 0.5);
  octx.quadraticCurveTo(c.x + nx * rootW * 0.35, c.y + ny * rootW * 0.35, target.x + nx * tipW * 0.5, target.y + ny * tipW * 0.5);
  octx.lineTo(target.x - nx * tipW * 0.5, target.y - ny * tipW * 0.5);
  octx.quadraticCurveTo(c.x - nx * rootW * 0.35, c.y - ny * rootW * 0.35, source.x - nx * rootW * 0.5, source.y - ny * rootW * 0.5);
  octx.closePath();
  octx.fillStyle = grad;
  octx.fill();

  octx.strokeStyle = color(skin, 0.32, 34);
  octx.lineWidth = Math.max(1.2, rootW * 0.05);
  octx.beginPath();
  octx.moveTo(source.x + nx * rootW * 0.22, source.y + ny * rootW * 0.22);
  octx.quadraticCurveTo(c.x + nx * rootW * 0.18, c.y + ny * rootW * 0.18, target.x + nx * tipW * 0.22, target.y + ny * tipW * 0.22);
  octx.stroke();

  // Softly cap the grabbed end so the band reads as material, not a cut strip.
  octx.fillStyle = color(skin, 0.62, 8);
  octx.beginPath();
  octx.ellipse(target.x, target.y, tipW * 0.42, tipW * 0.28, Math.atan2(uy, ux), 0, Math.PI * 2);
  octx.fill();
  octx.restore();
}

function drawRubberEffect(faceLmPx, hands, a) {
  const source = resolveAnchorPoint(faceLmPx, hands, a);
  if (!source) return;
  const target = { x: a.x, y: a.y };
  window.__rubberDebug = {
    source,
    target,
    sourceView: toView(source),
    targetView: toView(target),
    anchor: a.anchor,
    kind: a.anchor.type,
    W,
    H,
  };
  drawRubberBand(source, target, a.anchor.type);
}

function drawDebug(faceLmPx, hands, a) {
  octx.fillStyle = "rgba(80,220,120,0.6)";
  for (const raw of faceLmPx) { const p = toView(raw); octx.beginPath(); octx.arc(p.x, p.y, 1.2, 0, 7); octx.fill(); }
  if (faceLmPx.length) {
    octx.fillStyle = "#ffd23f";
    for (const idx of CONTROLS) { const p = toView(faceLmPx[idx]); octx.beginPath(); octx.arc(p.x, p.y, 3, 0, 7); octx.fill(); }
  }
  for (const h of hands) {
    const isPincher = h.label === a.pincherLabel;
    octx.fillStyle = isPincher ? "#ff5470" : "#37c0ff";
    for (const raw of h.pts) { const p = toView(raw); octx.beginPath(); octx.arc(p.x, p.y, 3, 0, 7); octx.fill(); }
    if (isPincher && a.pinchPoint) {
      const thumb = toView(h.pts[4]);
      const index = toView(h.pts[8]);
      octx.strokeStyle = "#ff5470"; octx.lineWidth = 2;
      octx.beginPath(); octx.moveTo(thumb.x, thumb.y); octx.lineTo(index.x, index.y); octx.stroke();
    }
  }
  if (a.active) { const p = toView(a); octx.fillStyle = "#c14bff"; octx.beginPath(); octx.arc(p.x, p.y, 6, 0, 7); octx.fill(); }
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
    positions.set(rest);
  } else {
    positions.set(rest);
  }
  geo.attributes.position.needsUpdate = true;

  warp.render();
  octx.clearRect(0, 0, W, H);
  if (a.active) drawRubberEffect(faceLmPx, hands, a);
  if (debug) drawDebug(faceLmPx, hands, a);
  updateHud(face, hands, a);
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
