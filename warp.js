// Three.js render layer: a full-frame triangulated grid textured with the live
// webcam, deformed by writing MLS results straight into the position attribute.

import * as THREE from "three";

/**
 * @param {HTMLCanvasElement} canvas
 * @param {HTMLVideoElement} video
 * @param {number} W,H  frame size in pixels
 * @param {number} cols,rows grid subdivisions
 */
export function createWarp(canvas, video, W, H, cols, rows) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(W, H, false);

  const scene = new THREE.Scene();
  // Pixel-space orthographic camera. top=0, bottom=H → y grows downward (image space).
  // Horizontal mirroring for the selfie view is done in CSS on the <canvas>.
  const cam = new THREE.OrthographicCamera(0, W, 0, H, 0.1, 10);
  cam.position.z = 1;

  const nx = cols + 1, ny = rows + 1;
  const n = nx * ny;
  const positions = new Float32Array(n * 3);
  const rest = new Float32Array(n * 3);
  const uvs = new Float32Array(n * 2);

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const idx = j * nx + i;
      const x = (i / cols) * W;
      const y = (j / rows) * H;
      positions[idx * 3] = rest[idx * 3] = x;
      positions[idx * 3 + 1] = rest[idx * 3 + 1] = y;
      positions[idx * 3 + 2] = rest[idx * 3 + 2] = 0;
      uvs[idx * 2] = i / cols;
      uvs[idx * 2 + 1] = j / rows; // v=0 at top, paired with texture.flipY=false
    }
  }

  const indices = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);

  const tex = new THREE.VideoTexture(video);
  tex.flipY = false;
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.MeshBasicMaterial({ map: tex });
  scene.add(new THREE.Mesh(geo, mat));

  return {
    renderer, scene, cam, geo, positions, rest, n,
    render() { renderer.render(scene, cam); },
  };
}
