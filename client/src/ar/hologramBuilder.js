/**
 * Zyntra Room-Scale 3D Hologram Builder
 * ======================================
 * Loads real high-detail anatomical 3D mannequin meshes (14,444 vertices) and
 * boundary-smoothed 3D garment meshes (t-shirt & jeans), projects seam-free
 * per-triangle front/back UVs textured with the user's uploaded wardrobe items,
 * and exports a binary .glb for <model-viewer> + WebXR/ARCore/ARKit floor placement.
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const gltfLoader = new GLTFLoader();
const modelTemplateCache = new Map();

/**
 * Load and cache a local .glb template asset from /models/.
 */
function loadTemplateGLB(url) {
  if (modelTemplateCache.has(url)) {
    return Promise.resolve(modelTemplateCache.get(url).clone(true));
  }
  return new Promise((resolve, reject) => {
    gltfLoader.load(
      url,
      (gltf) => {
        modelTemplateCache.set(url, gltf.scene);
        resolve(gltf.scene.clone(true));
      },
      undefined,
      (err) => reject(err)
    );
  });
}

/**
 * Load a wardrobe item's image with CORS enabled for CanvasTexture extraction.
 */
function loadItemImage(item) {
  return new Promise((resolve) => {
    if (!item) return resolve(null);

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);

    if (item.isSvgData && item.svgContent) {
      const blob = new Blob([item.svgContent], { type: 'image/svg+xml;charset=utf-8' });
      img.src = URL.createObjectURL(blob);
    } else if (item.imageUrl) {
      if (item.imageUrl.startsWith('http://') || item.imageUrl.startsWith('https://')) {
        img.src = item.imageUrl;
      } else {
        const cleanPath = item.imageUrl.startsWith('/') ? item.imageUrl : `/${item.imageUrl}`;
        img.src = cleanPath.startsWith('/uploads') ? cleanPath : `/uploads${cleanPath}`;
      }
    } else {
      resolve(null);
    }
  });
}

/**
 * Fill transparent edge pixels of a Canvas2D texture with nearest opaque fabric color
 * so 3D silhouette edges never show black/white background fringes.
 */
function bleedOpaqueEdges(ctx, w, h) {
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;

  for (let y = 0; y < h; y++) {
    let lastR = 32;
    let lastG = 38;
    let lastB = 50;
    let hasSeen = false;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (d[i + 3] > 40) {
        lastR = d[i];
        lastG = d[i + 1];
        lastB = d[i + 2];
        hasSeen = true;
      } else if (hasSeen) {
        d[i] = lastR;
        d[i + 1] = lastG;
        d[i + 2] = lastB;
        d[i + 3] = 255;
      }
    }
    hasSeen = false;
    for (let x = w - 1; x >= 0; x--) {
      const i = (y * w + x) * 4;
      if (d[i + 3] > 40) {
        lastR = d[i];
        lastG = d[i + 1];
        lastB = d[i + 2];
        hasSeen = true;
      } else if (hasSeen) {
        d[i] = lastR;
        d[i + 1] = lastG;
        d[i + 2] = lastB;
        d[i + 3] = 255;
      }
    }
  }

  let avgR = 40;
  let avgG = 46;
  let avgB = 58;
  let cnt = 0;
  for (let i = 0; i < d.length; i += 16) {
    if (d[i + 3] > 200) {
      avgR += d[i];
      avgG += d[i + 1];
      avgB += d[i + 2];
      cnt++;
    }
  }
  if (cnt > 0) {
    avgR = Math.round(avgR / cnt);
    avgG = Math.round(avgG / cnt);
    avgB = Math.round(avgB / cnt);
  }
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 200) {
      d[i] = avgR;
      d[i + 1] = avgG;
      d[i + 2] = avgB;
      d[i + 3] = 255;
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

/**
 * Strip exterior white / light-grey studio backgrounds (e.g. JPEGs or baked checkerboards)
 * via 4-edge border flood-fill and return a tightly-cropped transparent canvas.
 */
function extractCleanGarmentCanvas(img) {
  const maxDim = 512;
  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(16, Math.round(img.naturalWidth * scale));
  const h = Math.max(16, Math.round(img.naturalHeight * scale));

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = w;
  srcCanvas.height = h;
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(img, 0, 0, w, h);

  const imgData = sctx.getImageData(0, 0, w, h);
  const d = imgData.data;

  const isBgPixel = (idx) => {
    const a = d[idx + 3];
    if (a < 30) return true;
    const r = d[idx];
    const g = d[idx + 1];
    const b = d[idx + 2];
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    // Catch white studio backgrounds & light grey checkerboard squares
    return minC > 212 && (maxC - minC) < 28;
  };

  // Border flood-fill so white highlights inside the garment are preserved
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  const pushIfBg = (x, y) => {
    const p = y * w + x;
    if (visited[p]) return;
    if (isBgPixel(p * 4)) {
      visited[p] = 1;
      queue[tail++] = p;
    }
  };

  for (let x = 0; x < w; x++) {
    pushIfBg(x, 0);
    pushIfBg(x, h - 1);
  }
  for (let y = 0; y < h; y++) {
    pushIfBg(0, y);
    pushIfBg(w - 1, y);
  }

  while (head < tail) {
    const p = queue[head++];
    d[p * 4 + 3] = 0;
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) pushIfBg(x - 1, y);
    if (x + 1 < w) pushIfBg(x + 1, y);
    if (y > 0) pushIfBg(x, y - 1);
    if (y + 1 < h) pushIfBg(x, y + 1);
  }

  sctx.putImageData(imgData, 0, 0);

  // Compute tight bounding box of remaining garment pixels
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  let opaqueCount = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] > 30) {
        opaqueCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  // Fallback if garment itself was pure white and got flood-filled
  if (maxX <= minX || maxY <= minY || opaqueCount < w * h * 0.03) {
    const fallbackCanvas = document.createElement('canvas');
    fallbackCanvas.width = w;
    fallbackCanvas.height = h;
    fallbackCanvas.getContext('2d').drawImage(img, 0, 0, w, h);
    return fallbackCanvas;
  }

  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const cropped = document.createElement('canvas');
  cropped.width = cw;
  cropped.height = ch;
  cropped.getContext('2d').drawImage(srcCanvas, minX, minY, cw, ch, 0, 0, cw, ch);
  return cropped;
}

/**
 * Create a 512x512 front+back garment CanvasTexture from the clean tightly-cropped garment.
 */
function createGarmentTexture(img) {
  const cleanCanvas = extractCleanGarmentCanvas(img);
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const cw = cleanCanvas.width;
  const ch = cleanCanvas.height;

  // Left half (0..256): Front face
  ctx.drawImage(cleanCanvas, 0, 0, cw, ch, 0, 0, 256, size);

  // Right half (256..512): Back face (mirrored & gently shaded for 360° realism)
  ctx.save();
  ctx.translate(size, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(cleanCanvas, 0, 0, cw, ch, 0, 0, 256, size);
  ctx.restore();

  bleedOpaqueEdges(ctx, size, size);

  ctx.fillStyle = 'rgba(0, 0, 0, 0.10)';
  ctx.fillRect(256, 0, 256, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Project seam-free per-triangle front/back UVs onto a real sculpted 3D garment mesh
 * so front triangles sample [0..0.49] and back triangles sample [0.51..1.0].
 */
function applyPlanarClothUVsAndMaterial(rootScene, texture) {
  const clothMat = new THREE.MeshStandardMaterial({
    map: texture,
    roughness: 0.80,
    metalness: 0.03,
    side: THREE.DoubleSide,
  });

  rootScene.traverse((child) => {
    if (!child.isMesh || !child.geometry) return;

    const geom = child.geometry.index ? child.geometry.toNonIndexed() : child.geometry.clone();
    geom.computeBoundingBox();
    const box = geom.boundingBox;
    const minX = box.min.x;
    const spanX = Math.max(box.max.x - box.min.x, 1e-4);
    const minY = box.min.y;
    const spanY = Math.max(box.max.y - box.min.y, 1e-4);

    const pos = geom.attributes.position;
    const uvs = new Float32Array(pos.count * 2);

    const p0 = new THREE.Vector3();
    const p1 = new THREE.Vector3();
    const p2 = new THREE.Vector3();
    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();
    const fn = new THREE.Vector3();

    for (let i = 0; i < pos.count; i += 3) {
      p0.fromBufferAttribute(pos, i);
      p1.fromBufferAttribute(pos, i + 1);
      p2.fromBufferAttribute(pos, i + 2);
      e1.subVectors(p1, p0);
      e2.subVectors(p2, p0);
      fn.crossVectors(e1, e2);

      const isFront = fn.z >= 0;
      const pts = [p0, p1, p2];
      for (let k = 0; k < 3; k++) {
        const uLocal = clamp((pts[k].x - minX) / spanX, 0.01, 0.99);
        const vLocal = clamp((pts[k].y - minY) / spanY, 0.01, 0.99);
        const u = isFront ? (uLocal * 0.48 + 0.01) : (0.51 + uLocal * 0.48);
        uvs[(i + k) * 2] = u;
        uvs[(i + k) * 2 + 1] = vLocal;
      }
    }

    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.computeVertexNormals();
    child.geometry = geom;
    child.material = clothMat;
  });
}

/**
 * Create the glowing holographic runway floor base at y = 0.
 */
function buildRunwayBase() {
  const group = new THREE.Group();
  group.name = 'RunwayBase';

  const ringGeom = new THREE.RingGeometry(0.40, 0.44, 64);
  ringGeom.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x00f0ff,
    transparent: true,
    opacity: 0.78,
    side: THREE.DoubleSide,
  });
  const ring = new THREE.Mesh(ringGeom, ringMat);
  ring.position.y = 0.003;
  group.add(ring);

  const discGeom = new THREE.CircleGeometry(0.40, 64);
  discGeom.rotateX(-Math.PI / 2);
  const discMat = new THREE.MeshStandardMaterial({
    color: 0x090f1d,
    roughness: 0.2,
    metalness: 0.8,
    transparent: true,
    opacity: 0.72,
  });
  const disc = new THREE.Mesh(discGeom, discMat);
  disc.position.y = 0.002;
  group.add(disc);

  return group;
}

/**
 * Assemble the real sculpted 3D mannequin dressed in the user's selected garments
 * and export as a binary GLB Blob URL.
 */
export async function buildDressedHologramGLB(topItem, bottomItem, gender = 'male') {
  const safeGender = gender === 'female' ? 'female' : 'male';
  const scene = new THREE.Scene();

  // 1. Load real sculpted mannequin + runway floor disc
  const mannequinScene = await loadTemplateGLB(`/models/${safeGender}_base.glb`);
  const mannequinMat = new THREE.MeshStandardMaterial({
    color: 0x222b3a,
    roughness: 0.36,
    metalness: 0.28,
    side: THREE.DoubleSide,
  });
  mannequinScene.traverse((child) => {
    if (child.isMesh) {
      child.material = mannequinMat;
    }
  });
  scene.add(mannequinScene);
  scene.add(buildRunwayBase());

  // 2. Dress with real sculpted 3D garment meshes + user-uploaded textures
  const tasks = [];

  if (bottomItem) {
    tasks.push(
      Promise.all([
        loadTemplateGLB(`/models/${safeGender}_jeans_clean.glb`),
        loadItemImage(bottomItem),
      ]).then(([jeansScene, botImg]) => {
        if (!botImg || !botImg.naturalWidth) return;
        const tex = createGarmentTexture(botImg);
        applyPlanarClothUVsAndMaterial(jeansScene, tex);
        scene.add(jeansScene);
      })
    );
  }

  if (topItem) {
    tasks.push(
      Promise.all([
        loadTemplateGLB(`/models/${safeGender}_tshirt_clean.glb`),
        loadItemImage(topItem),
      ]).then(([shirtScene, topImg]) => {
        if (!topImg || !topImg.naturalWidth) return;
        const tex = createGarmentTexture(topImg);
        applyPlanarClothUVsAndMaterial(shirtScene, tex);
        scene.add(shirtScene);
      })
    );
  }

  await Promise.all(tasks);

  // 3. Export combined GLB for <model-viewer> & WebXR floor placement
  const exporter = new GLTFExporter();
  return new Promise((resolve, reject) => {
    exporter.parse(
      scene,
      (result) => {
        if (result instanceof ArrayBuffer) {
          const blob = new Blob([result], { type: 'model/gltf-binary' });
          resolve(URL.createObjectURL(blob));
        } else {
          const json = JSON.stringify(result);
          const blob = new Blob([json], { type: 'model/gltf+json' });
          resolve(URL.createObjectURL(blob));
        }
      },
      (err) => reject(err),
      { binary: true }
    );
  });
}
