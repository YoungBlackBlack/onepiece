// MediaPipe Tasks (Vision) wrapper: FaceLandmarker (468 pts) + HandLandmarker (21 pts × 2 hands).
// Models + WASM are pulled from CDN — no local download / build step.
// Models are fetched with a streaming reader so we can report real download progress.

import {
  FaceLandmarker,
  HandLandmarker,
  FilesetResolver,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10/vision_bundle.mjs";

const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10/wasm";
const FACE_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const HAND_MODEL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

// rough byte estimates used only until Content-Length headers arrive
const FACE_EST = 3.8e6;
const HAND_EST = 7.5e6;

let faceLandmarker = null;
let handLandmarker = null;

async function fetchWithProgress(url, onChunk) {
  const resp = await fetch(url, { mode: "cors" });
  if (!resp.ok) throw new Error("fetch " + resp.status + " " + url);
  const total = +resp.headers.get("Content-Length") || 0;
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    onChunk(buf.length, buf.length);
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onChunk(received, total);
  }
  const buf = new Uint8Array(received);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  return buf;
}

/**
 * @param {(fraction:number, label:string)=>void} onProgress 0..1 progress + status text
 */
export async function initTrackers(onProgress = () => {}) {
  onProgress(0.04, "准备运行时…");
  const vision = await FilesetResolver.forVisionTasks(WASM);

  let faceBuf = null, handBuf = null;
  try {
    onProgress(0.15, "下载模型…");
    const prog = { a: { r: 0, t: FACE_EST }, b: { r: 0, t: HAND_EST } };
    const report = () => {
      const f = (prog.a.r + prog.b.r) / (prog.a.t + prog.b.t);
      onProgress(0.15 + 0.75 * Math.min(f, 1), "下载模型 " + Math.round(Math.min(f, 1) * 100) + "%");
    };
    [faceBuf, handBuf] = await Promise.all([
      fetchWithProgress(FACE_MODEL, (r, t) => { prog.a.r = r; if (t) prog.a.t = t; report(); }),
      fetchWithProgress(HAND_MODEL, (r, t) => { prog.b.r = r; if (t) prog.b.t = t; report(); }),
    ]);
    onProgress(0.92, "初始化…");
  } catch (e) {
    // CORS / network hiccup → let MediaPipe fetch by path instead (no byte progress)
    console.warn("streamed model fetch failed, falling back to path:", e);
    onProgress(0.5, "下载模型…");
  }

  // GPU delegate is much faster; fall back to CPU (and to path if the buffer fails).
  const make = (Klass, buf, path, extra) => {
    const base = buf ? { modelAssetBuffer: buf } : { modelAssetPath: path };
    return Klass.createFromOptions(vision, { baseOptions: { ...base, delegate: "GPU" }, runningMode: "VIDEO", ...extra })
      .catch(() => Klass.createFromOptions(vision, { baseOptions: { modelAssetPath: path, delegate: "CPU" }, runningMode: "VIDEO", ...extra }));
  };

  [faceLandmarker, handLandmarker] = await Promise.all([
    make(FaceLandmarker, faceBuf, FACE_MODEL, {
      numFaces: 1, outputFaceBlendshapes: false, outputFacialTransformationMatrixes: false,
    }),
    make(HandLandmarker, handBuf, HAND_MODEL, { numHands: 2 }),
  ]);
  onProgress(1, "就绪");
}

/**
 * Run both detectors on the current video frame.
 * @returns {{face: Array<{x,y,z}>|null, hands: Array<{label:string, points:Array<{x,y,z}>}>}}
 *          normalized [0,1] coords; each hand carries a handedness label as a stable-ish id.
 */
export function detect(video, tsMs) {
  const out = { face: null, hands: [] };
  if (faceLandmarker) {
    const r = faceLandmarker.detectForVideo(video, tsMs);
    if (r.faceLandmarks && r.faceLandmarks.length) out.face = r.faceLandmarks[0];
  }
  if (handLandmarker) {
    const r = handLandmarker.detectForVideo(video, tsMs);
    if (r.landmarks && r.landmarks.length) {
      out.hands = r.landmarks.map((points, i) => ({
        points,
        label: r.handednesses?.[i]?.[0]?.categoryName || "hand" + i,
      }));
    }
  }
  return out;
}
