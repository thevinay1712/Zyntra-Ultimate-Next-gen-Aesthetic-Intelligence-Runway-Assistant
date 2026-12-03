/**
 * Zyntra AR Studio — 2.5D Articulated Garment Mesh Engine
 * =======================================================
 * Fits user-uploaded 2D garment photos onto live MediaPipe Pose skeletons using:
 *  1. Automatic alpha-silhouette part segmentation (collar dip, torso, sleeves, pelvis, split legs)
 *  2. Frame-to-frame exponential landmark smoothing (jitter-free tracking)
 *  3. Piecewise-affine triangle mesh deformation (sleeves follow elbows/wrists, legs follow knees/ankles)
 *  4. 2.5D cylindrical body wrap shading, contact shadows, and foreground hand occlusion
 */

const geometryCache = new WeakMap();
let offscreenGarmentCanvas = null;
let offscreenAnalysisCanvas = null;
let offscreenFgCanvas = null;

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const lerp = (a, b, t) => a + (b - a) * t;
const lerpPt = (p1, p2, t) => ({
  x: lerp(p1.x, p2.x, t),
  y: lerp(p1.y, p2.y, t),
});
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const normalize = (vx, vy) => {
  const len = Math.hypot(vx, vy) || 1;
  return { x: vx / len, y: vy / len };
};

/**
 * Smooth MediaPipe landmarks with an adaptive EMA filter to remove webcam jitter
 * while staying responsive to fast movement.
 */
export function smoothPoseLandmarks(rawLandmarks, prevLandmarks) {
  if (!rawLandmarks || rawLandmarks.length === 0) return null;
  if (!prevLandmarks || prevLandmarks.length !== rawLandmarks.length) {
    return rawLandmarks.map((l) => ({ ...l }));
  }

  return rawLandmarks.map((curr, idx) => {
    const prev = prevLandmarks[idx];
    const delta = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    // Adaptive alpha: fast movement responds crisply, still posture dampens micro-jitter
    const alpha = clamp(0.28 + delta * 6.5, 0.28, 0.82);
    return {
      x: lerp(prev.x, curr.x, alpha),
      y: lerp(prev.y, curr.y, alpha),
      z: lerp(prev.z || 0, curr.z || 0, alpha),
      visibility: curr.visibility ?? prev.visibility ?? 0.9,
    };
  });
}

/**
 * Analyze an uploaded garment image once and extract normalized UV anatomy:
 * - Tight non-transparent bounding box
 * - Tops: collar dip, torso/armpit split, hanging vs spread sleeve mode, sleeveless detection
 * - Bottoms: waistband-to-crotch split and left/right pant leg bounds
 */
export function analyzeGarmentGeometry(img, kind) {
  if (!img || !img.complete || img.naturalWidth === 0) return null;

  const cached = geometryCache.get(img);
  if (cached && cached.kind === kind) return cached;

  const maxAnalysisDim = 256;
  const scale = Math.min(1, maxAnalysisDim / Math.max(img.naturalWidth, img.naturalHeight));
  const aw = Math.max(16, Math.round(img.naturalWidth * scale));
  const ah = Math.max(16, Math.round(img.naturalHeight * scale));

  if (!offscreenAnalysisCanvas) {
    offscreenAnalysisCanvas = document.createElement('canvas');
  }
  offscreenAnalysisCanvas.width = aw;
  offscreenAnalysisCanvas.height = ah;
  const ctx = offscreenAnalysisCanvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, aw, ah);
  ctx.drawImage(img, 0, 0, aw, ah);

  let data;
  try {
    data = ctx.getImageData(0, 0, aw, ah).data;
  } catch {
    const fallback = {
      kind,
      uMin: 0,
      uMax: 1,
      vMin: 0,
      vMax: 1,
      collarV: 0.08,
      torsoLeftU: 0.23,
      torsoRightU: 0.77,
      armpitV: 0.34,
      sleeveEndV: 0.85,
      sleeveMode: 'hanging',
      hasSleeves: kind === 'top',
      crotchU: 0.5,
      crotchV: 0.34,
      isSplitLegs: kind === 'bottom',
    };
    geometryCache.set(img, fallback);
    return fallback;
  }

  const alphaAt = (x, y) => {
    const ix = clamp(Math.round(x), 0, aw - 1);
    const iy = clamp(Math.round(y), 0, ah - 1);
    return data[(iy * aw + ix) * 4 + 3];
  };

  // 1. Tight bounding box around opaque pixels
  let minX = aw;
  let minY = ah;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < ah; y++) {
    for (let x = 0; x < aw; x++) {
      if (data[(y * aw + x) * 4 + 3] > 20) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX <= minX || maxY <= minY) {
    minX = 0;
    minY = 0;
    maxX = aw - 1;
    maxY = ah - 1;
  }

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const uMin = minX / aw;
  const uMax = (maxX + 1) / aw;
  const vMin = minY / ah;
  const vMax = (maxY + 1) / ah;

  // Helper to get horizontal span of opaque pixels at relative row ry in [0, 1]
  const rowSpan = (ry) => {
    const py = minY + Math.round(ry * (bh - 1));
    let lx = -1;
    let rx = -1;
    for (let x = minX; x <= maxX; x++) {
      if (alphaAt(x, py) > 25) {
        if (lx === -1) lx = x;
        rx = x;
      }
    }
    if (lx === -1) return { left: 0.5, right: 0.5, width: 0 };
    return {
      left: (lx - minX) / bw,
      right: (rx - minX) / bw,
      width: (rx - lx) / bw,
    };
  };

  if (kind === 'top') {
    // Detect neckline dip at horizontal center in top 28%
    let collarRelV = 0.08;
    const centerX = minX + Math.round(bw * 0.5);
    for (let ry = 0; ry <= 0.28; ry += 0.01) {
      const py = minY + Math.round(ry * (bh - 1));
      if (alphaAt(centerX, py) > 35) {
        collarRelV = ry;
        break;
      }
    }

    // Compare upper chest/arm span vs lower torso span
    const upperSpan = rowSpan(0.24);
    const midSpan = rowSpan(0.45);
    const lowerSpan = rowSpan(0.72);
    const aspectRatio = bw / bh;

    let sleeveMode = 'hanging';
    let hasSleeves = true;
    let torsoLeftRel = 0.23;
    let torsoRightRel = 0.77;
    let armpitRelV = 0.34;
    let sleeveEndRelV = 0.85;

    if (aspectRatio < 0.72 && upperSpan.width < lowerSpan.width * 1.15) {
      // Sleeveless top / tank
      hasSleeves = false;
      torsoLeftRel = 0.02;
      torsoRightRel = 0.98;
    } else if (upperSpan.width > Math.max(lowerSpan.width, 0.25) * 1.32) {
      // Spread / T-pose sleeve layout (e.g. t-shirt flatlay with arms angled outward)
      sleeveMode = 'spread';
      torsoLeftRel = clamp(lowerSpan.left, 0.18, 0.34);
      torsoRightRel = clamp(lowerSpan.right, 0.66, 0.82);

      // Estimate where sleeve ends vertically
      for (let ry = 0.65; ry >= 0.25; ry -= 0.02) {
        const sp = rowSpan(ry);
        if (sp.width > lowerSpan.width * 1.15) {
          sleeveEndRelV = clamp(ry + 0.06, 0.35, 0.72);
          break;
        }
      }
    } else {
      // Hanging sleeves (e.g. button-down shirts, jackets, hoodies photographed arms-down)
      sleeveMode = 'hanging';

      // Scan for transparent armpit gap separating hanging sleeves from torso sides
      let detectedLeftSplit = -1;
      let detectedRightSplit = -1;
      let firstGapRow = 1;

      for (let ry = 0.32; ry <= 0.78; ry += 0.02) {
        const py = minY + Math.round(ry * (bh - 1));
        for (let rx = 0.14; rx <= 0.36; rx += 0.01) {
          const px = minX + Math.round(rx * (bw - 1));
          if (alphaAt(px, py) < 25) {
            // Confirm opaque sleeve pixel outside it & opaque torso pixel inside it
            if (alphaAt(px - bw * 0.07, py) > 35 && alphaAt(px + bw * 0.07, py) > 35) {
              detectedLeftSplit = rx;
              firstGapRow = Math.min(firstGapRow, ry);
              break;
            }
          }
        }
        for (let rx = 0.86; rx >= 0.64; rx -= 0.01) {
          const px = minX + Math.round(rx * (bw - 1));
          if (alphaAt(px, py) < 25) {
            if (alphaAt(px + bw * 0.07, py) > 35 && alphaAt(px - bw * 0.07, py) > 35) {
              detectedRightSplit = rx;
              firstGapRow = Math.min(firstGapRow, ry);
              break;
            }
          }
        }
      }

      if (detectedLeftSplit > 0) torsoLeftRel = detectedLeftSplit;
      if (detectedRightSplit > 0) torsoRightRel = detectedRightSplit;
      if (firstGapRow < 1) armpitRelV = clamp(firstGapRow - 0.05, 0.24, 0.42);

      // Measure lowest sleeve cuff Y in the outer sleeve bands
      let maxSleeveY = 0.45;
      for (let ry = 0.96; ry >= 0.3; ry -= 0.02) {
        const py = minY + Math.round(ry * (bh - 1));
        const leftOpaque = alphaAt(minX + bw * (torsoLeftRel * 0.55), py) > 30;
        const rightOpaque = alphaAt(minX + bw * (torsoRightRel + (1 - torsoRightRel) * 0.45), py) > 30;
        if (leftOpaque || rightOpaque) {
          maxSleeveY = ry;
          break;
        }
      }
      sleeveEndRelV = clamp(maxSleeveY + 0.02, 0.4, 1.0);
    }

    const result = {
      kind,
      uMin,
      uMax,
      vMin,
      vMax,
      collarV: lerp(vMin, vMax, collarRelV),
      torsoLeftU: lerp(uMin, uMax, torsoLeftRel),
      torsoRightU: lerp(uMin, uMax, torsoRightRel),
      armpitV: lerp(vMin, vMax, armpitRelV),
      sleeveEndV: lerp(vMin, vMax, sleeveEndRelV),
      sleeveMode,
      hasSleeves,
      midWidthRatio: midSpan.width,
    };
    geometryCache.set(img, result);
    return result;
  }

  // Bottoms: detect crotch split walking upward from bottom center
  let crotchRelV = 0.34;
  let crotchRelU = 0.5;
  let isSplitLegs = false;

  for (let ry = 0.92; ry >= 0.16; ry -= 0.015) {
    const py = minY + Math.round(ry * (bh - 1));
    let transparentCenterCount = 0;
    let gapSum = 0;
    for (let rx = 0.38; rx <= 0.62; rx += 0.015) {
      const px = minX + Math.round(rx * (bw - 1));
      if (alphaAt(px, py) < 25) {
        transparentCenterCount++;
        gapSum += rx;
      }
    }
    if (transparentCenterCount >= 2) {
      isSplitLegs = true;
      crotchRelV = ry;
      crotchRelU = clamp(gapSum / transparentCenterCount, 0.42, 0.58);
    } else if (isSplitLegs) {
      // Just hit solid pelvis fabric moving upward
      break;
    }
  }

  const result = {
    kind,
    uMin,
    uMax,
    vMin,
    vMax,
    crotchU: lerp(uMin, uMax, crotchRelU),
    crotchV: lerp(vMin, vMax, crotchRelV),
    isSplitLegs,
  };
  geometryCache.set(img, result);
  return result;
}

/**
 * Draw a single affine-mapped textured triangle onto a 2D canvas.
 * Expands clip path slightly outward from centroid to prevent 1px anti-aliasing seams.
 */
function drawTexturedTriangle(ctx, img, p0, p1, p2, uv0, uv1, uv2) {
  const iw = img.naturalWidth;
  const ih = img.naturalHeight;
  const u0 = uv0.u * iw;
  const v0 = uv0.v * ih;
  const u1 = uv1.u * iw;
  const v1 = uv1.v * ih;
  const u2 = uv2.u * iw;
  const v2 = uv2.v * ih;

  const du1 = u1 - u0;
  const dv1 = v1 - v0;
  const du2 = u2 - u0;
  const dv2 = v2 - v0;
  const denom = du1 * dv2 - du2 * dv1;
  if (Math.abs(denom) < 1e-3) return;

  const dx1 = p1.x - p0.x;
  const dy1 = p1.y - p0.y;
  const dx2 = p2.x - p0.x;
  const dy2 = p2.y - p0.y;
  // Skip degenerate or inverted screen triangles
  if (Math.abs(dx1 * dy2 - dx2 * dy1) < 0.5) return;

  const a = (dx1 * dv2 - dx2 * dv1) / denom;
  const b = (dy1 * dv2 - dy2 * dv1) / denom;
  const c = (dx2 * du1 - dx1 * du2) / denom;
  const d = (dy2 * du1 - dy1 * du2) / denom;
  const e = p0.x - a * u0 - c * v0;
  const f = p0.y - b * u0 - d * v0;

  // Expand vertices ~0.7px from centroid to avoid hairline cracks between adjacent triangles
  const cx = (p0.x + p1.x + p2.x) / 3;
  const cy = (p0.y + p1.y + p2.y) / 3;
  const expand = (pt) => {
    const n = normalize(pt.x - cx, pt.y - cy);
    return { x: pt.x + n.x * 0.7, y: pt.y + n.y * 0.7 };
  };
  const ep0 = expand(p0);
  const ep1 = expand(p1);
  const ep2 = expand(p2);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ep0.x, ep0.y);
  ctx.lineTo(ep1.x, ep1.y);
  ctx.lineTo(ep2.x, ep2.y);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

/**
 * Draw a subdivided UV grid over a screen-space grid of points (rows × cols).
 */
function drawMeshGrid(ctx, img, screenGrid, uvGrid) {
  const rows = screenGrid.length - 1;
  const cols = screenGrid[0].length - 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const p00 = screenGrid[r][c];
      const p10 = screenGrid[r][c + 1];
      const p01 = screenGrid[r + 1][c];
      const p11 = screenGrid[r + 1][c + 1];

      const uv00 = uvGrid[r][c];
      const uv10 = uvGrid[r][c + 1];
      const uv01 = uvGrid[r + 1][c];
      const uv11 = uvGrid[r + 1][c + 1];

      drawTexturedTriangle(ctx, img, p00, p10, p11, uv00, uv10, uv11);
      drawTexturedTriangle(ctx, img, p00, p11, p01, uv00, uv11, uv01);
    }
  }
}

/**
 * Render an articulated limb sleeve/pant-leg segment through a 3-point chain (root -> mid -> end).
 */
function renderArticulatedLimb(ctx, img, rootPt, midPt, endPt, halfWRoot, halfWMid, halfWEnd, uvRect, flipU) {
  const dir1 = normalize(midPt.x - rootPt.x, midPt.y - rootPt.y);
  const perp1 = { x: -dir1.y, y: dir1.x };

  const dir2 = normalize(endPt.x - midPt.x, endPt.y - midPt.y);
  const perp2 = { x: -dir2.y, y: dir2.x };

  // Smooth miter normal at elbow / knee joint
  const miterRaw = { x: perp1.x + perp2.x, y: perp1.y + perp2.y };
  const miter = normalize(miterRaw.x, miterRaw.y);

  const row0 = [
    { x: rootPt.x - perp1.x * halfWRoot, y: rootPt.y - perp1.y * halfWRoot },
    rootPt,
    { x: rootPt.x + perp1.x * halfWRoot, y: rootPt.y + perp1.y * halfWRoot },
  ];
  const row1 = [
    { x: midPt.x - miter.x * halfWMid, y: midPt.y - miter.y * halfWMid },
    midPt,
    { x: midPt.x + miter.x * halfWMid, y: midPt.y + miter.y * halfWMid },
  ];
  const row2 = [
    { x: endPt.x - perp2.x * halfWEnd, y: endPt.y - perp2.y * halfWEnd },
    endPt,
    { x: endPt.x + perp2.x * halfWEnd, y: endPt.y + perp2.y * halfWEnd },
  ];

  // Orient perpendicular normals consistently across left/right sides
  const uLeft = flipU ? uvRect.uOuter : uvRect.uInner;
  const uRight = flipU ? uvRect.uInner : uvRect.uOuter;
  const uCenter = (uLeft + uRight) * 0.5;

  // Ensure row0[0] corresponds to screen-left / uLeft relative to perp1
  // Standardize: uInner is attached to torso side, uOuter is outer edge
  const toOuterDot = (row0[2].x - row0[0].x) * (uvRect.outerSignX);
  const sRow0 = toOuterDot >= 0 ? row0 : [row0[2], row0[1], row0[0]];
  const sRow1 = toOuterDot >= 0 ? row1 : [row1[2], row1[1], row1[0]];
  const sRow2 = toOuterDot >= 0 ? row2 : [row2[2], row2[1], row2[0]];

  const screenGrid = [sRow0, sRow1, sRow2];

  let uvGrid;
  if (uvRect.axis === 'v') {
    // Hanging sleeve or pant leg: root->mid->end runs vertically along v
    const v0 = uvRect.vStart;
    const v1 = lerp(uvRect.vStart, uvRect.vEnd, 0.5);
    const v2 = uvRect.vEnd;
    const u0 = uvRect.uInner;
    const u2 = uvRect.uOuter;
    const u1 = (u0 + u2) * 0.5;
    uvGrid = [
      [{ u: u0, v: v0 }, { u: u1, v: v0 }, { u: u2, v: v0 }],
      [{ u: u0, v: v1 }, { u: u1, v: v1 }, { u: u2, v: v1 }],
      [{ u: u0, v: v2 }, { u: u1, v: v2 }, { u: u2, v: v2 }],
    ];
  } else {
    // Spread sleeve: root->mid->end runs horizontally outward along u
    const u0 = uvRect.uInner;
    const u1 = lerp(uvRect.uInner, uvRect.uOuter, 0.5);
    const u2 = uvRect.uOuter;
    const vTop = uvRect.vStart;
    const vBot = uvRect.vEnd;
    const vMid = (vTop + vBot) * 0.5;
    // Upper edge / shoulder cap maps to vTop, lower armpit edge maps to vBot
    const edgeA = { x: sRow0[0].x - rootPt.x, y: sRow0[0].y - rootPt.y };
    const upOuter = uvRect.upOuterDir || { x: uvRect.outerSignX, y: -1 };
    const dotUpOuter = edgeA.x * upOuter.x + edgeA.y * upOuter.y;
    const side0IsTop = dotUpOuter >= 0;
    const vA = side0IsTop ? vTop : vBot;
    const vB = side0IsTop ? vBot : vTop;

    uvGrid = [
      [{ u: u0, v: vA }, { u: u0, v: vMid }, { u: u0, v: vB }],
      [{ u: u1, v: vA }, { u: u1, v: vMid }, { u: u1, v: vB }],
      [{ u: u2, v: vA }, { u: u2, v: vMid }, { u: u2, v: vB }],
    ];
    void uCenter;
    void uLeft;
    void uRight;
  }

  drawMeshGrid(ctx, img, screenGrid, uvGrid);
}

/**
 * Draw 3D-shaded holographic mannequin body in Demo Mode so garments wrap around a real human form.
 */
export function drawDemoMannequin(ctx, pts) {
  const {
    nose, lEye, rEye,
    lShoulder, rShoulder, lElbow, rElbow, lWrist, rWrist,
    lHip, rHip, lKnee, rKnee, lAnkle, rAnkle,
    shoulderCenter, shoulderWidth,
  } = pts;

  const drawLimb = (p1, p2, w1, w2, colorA, colorB) => {
    const dir = normalize(p2.x - p1.x, p2.y - p1.y);
    const perp = { x: -dir.y, y: dir.x };
    const grad = ctx.createLinearGradient(p1.x - perp.x * w1, p1.y, p1.x + perp.x * w1, p1.y);
    grad.addColorStop(0, colorB);
    grad.addColorStop(0.45, colorA);
    grad.addColorStop(1, colorB);

    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(p1.x - perp.x * w1, p1.y - perp.y * w1);
    ctx.lineTo(p1.x + perp.x * w1, p1.y + perp.y * w1);
    ctx.lineTo(p2.x + perp.x * w2, p2.y + perp.y * w2);
    ctx.lineTo(p2.x - perp.x * w2, p2.y - perp.y * w2);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.arc(p1.x, p1.y, w1, 0, Math.PI * 2);
    ctx.arc(p2.x, p2.y, w2, 0, Math.PI * 2);
    ctx.fill();
  };

  ctx.save();
  const skinLight = '#2d3748';
  const skinDark = '#151b26';

  // Feet / Runway stance grounding
  const footLen = shoulderWidth * 0.16;
  const drawFoot = (ank) => {
    ctx.fillStyle = '#0f172a';
    ctx.beginPath();
    ctx.ellipse(ank.x, ank.y + ankleW * 0.45, ankleW * 1.15, footLen * 0.42, 0, 0, Math.PI * 2);
    ctx.fill();
  };
  drawFoot(lAnkle);
  drawFoot(rAnkle);

  // Hands
  const handR = wristW * 1.15;
  ctx.fillStyle = skinLight;
  ctx.beginPath();
  ctx.ellipse(lWrist.x, lWrist.y + handR * 0.7, handR * 0.85, handR * 1.25, 0, 0, Math.PI * 2);
  ctx.ellipse(rWrist.x, rWrist.y + handR * 0.7, handR * 0.85, handR * 1.25, 0, 0, Math.PI * 2);
  ctx.fill();

  // Legs
  const thighW = shoulderWidth * 0.17;
  const kneeW = shoulderWidth * 0.12;
  const ankleW = shoulderWidth * 0.085;
  drawLimb(lHip, lKnee, thighW, kneeW, skinLight, skinDark);
  drawLimb(lKnee, lAnkle, kneeW, ankleW, skinLight, skinDark);
  drawLimb(rHip, rKnee, thighW, kneeW, skinLight, skinDark);
  drawLimb(rKnee, rAnkle, kneeW, ankleW, skinLight, skinDark);

  // Arms
  const upperArmW = shoulderWidth * 0.115;
  const elbowW = shoulderWidth * 0.09;
  const wristW = shoulderWidth * 0.07;
  drawLimb(lShoulder, lElbow, upperArmW, elbowW, skinLight, skinDark);
  drawLimb(lElbow, lWrist, elbowW, wristW, skinLight, skinDark);
  drawLimb(rShoulder, rElbow, upperArmW, elbowW, skinLight, skinDark);
  drawLimb(rElbow, rWrist, elbowW, wristW, skinLight, skinDark);

  // Torso sculpted silhouette
  const shDir = normalize(rShoulder.x - lShoulder.x, rShoulder.y - lShoulder.y);
  const torsoGrad = ctx.createLinearGradient(lShoulder.x, shoulderCenter.y, rShoulder.x, shoulderCenter.y);
  torsoGrad.addColorStop(0, '#171d29');
  torsoGrad.addColorStop(0.5, '#334155');
  torsoGrad.addColorStop(1, '#171d29');
  ctx.fillStyle = torsoGrad;
  ctx.beginPath();
  ctx.moveTo(lShoulder.x - shDir.x * upperArmW * 0.8, lShoulder.y);
  ctx.lineTo(rShoulder.x + shDir.x * upperArmW * 0.8, rShoulder.y);
  ctx.lineTo(rHip.x + shDir.x * thighW * 0.65, rHip.y);
  ctx.lineTo(lHip.x - shDir.x * thighW * 0.65, lHip.y);
  ctx.closePath();
  ctx.fill();

  // Neck & Head
  const headCenter = {
    x: (lEye.x + rEye.x) * 0.5,
    y: (nose.y + (lEye.y + rEye.y) * 0.5) * 0.5,
  };
  const headR = clamp(shoulderWidth * 0.22, 26, 75);
  drawLimb(shoulderCenter, headCenter, shoulderWidth * 0.11, shoulderWidth * 0.095, skinLight, skinDark);

  const headGrad = ctx.createRadialGradient(
    headCenter.x - headR * 0.2,
    headCenter.y - headR * 0.25,
    headR * 0.1,
    headCenter.x,
    headCenter.y,
    headR * 1.15
  );
  headGrad.addColorStop(0, '#475569');
  headGrad.addColorStop(0.7, '#222b3a');
  headGrad.addColorStop(1, '#111622');
  ctx.fillStyle = headGrad;
  ctx.beginPath();
  ctx.ellipse(headCenter.x, headCenter.y, headR * 0.82, headR * 1.05, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

/**
 * Main 2.5D Fitted Outfit Renderer (Bottoms + Tops + Cylindrical Shading + Hand Occlusion)
 */
export function renderFittedGarments(ctx, width, height, pts, botImg, topImg, isDemoMode) {
  if (!botImg && !topImg) return;

  if (!offscreenGarmentCanvas) {
    offscreenGarmentCanvas = document.createElement('canvas');
  }
  if (offscreenGarmentCanvas.width !== width || offscreenGarmentCanvas.height !== height) {
    offscreenGarmentCanvas.width = width;
    offscreenGarmentCanvas.height = height;
  }
  const gCtx = offscreenGarmentCanvas.getContext('2d');
  gCtx.clearRect(0, 0, width, height);

  const {
    nose, lShoulder, rShoulder, lElbow, rElbow, lWrist, rWrist,
    lHip, rHip, lKnee, rKnee, lAnkle, rAnkle,
    shoulderCenter, hipCenter, shoulderWidth, hipWidth, torsoHeight,
  } = pts;

  // Ensure consistent screen left -> right orientation so garment UVs never invert
  const swapped = lShoulder.x > rShoulder.x;
  const sLeftSh = swapped ? rShoulder : lShoulder;
  const sRightSh = swapped ? lShoulder : rShoulder;
  const sLeftElb = swapped ? rElbow : lElbow;
  const sRightElb = swapped ? lElbow : rElbow;
  const sLeftWri = swapped ? rWrist : lWrist;
  const sRightWri = swapped ? lWrist : rWrist;
  const sLeftHip = swapped ? rHip : lHip;
  const sRightHip = swapped ? lHip : rHip;
  const sLeftKnee = swapped ? rKnee : lKnee;
  const sRightKnee = swapped ? lKnee : rKnee;
  const sLeftAnk = swapped ? rAnkle : lAnkle;
  const sRightAnk = swapped ? lAnkle : rAnkle;

  const shAxis = normalize(sRightSh.x - sLeftSh.x, sRightSh.y - sLeftSh.y);
  const hipAxis = normalize(sRightHip.x - sLeftHip.x, sRightHip.y - sLeftHip.y);
  const spAxis = normalize(hipCenter.x - shoulderCenter.x, hipCenter.y - shoulderCenter.y);
  const effHipW = Math.max(hipWidth, shoulderWidth * 0.68);
  const effTorsoH = Math.max(torsoHeight, shoulderWidth * 1.15);

  // Compute natural anatomical collarbone / neck anchor below chin
  const chinEstimateY = nose.y + (shoulderCenter.y - nose.y) * 0.48;
  const neckAnchor = {
    x: shoulderCenter.x - spAxis.x * (shoulderWidth * 0.11),
    y: Math.max(shoulderCenter.y - spAxis.y * (shoulderWidth * 0.11), chinEstimateY),
  };

  // ── 1. Render Articulated BOTTOMS ───────────────────────────────────────────
  if (botImg && botImg.complete && botImg.naturalWidth > 0) {
    const geo = analyzeGarmentGeometry(botImg, 'bottom');
    if (geo) {
      const waistHalf = effHipW * 0.68;
      const waistL = {
        x: sLeftHip.x - hipAxis.x * (waistHalf * 0.34) - spAxis.x * (effTorsoH * 0.08),
        y: sLeftHip.y - hipAxis.y * (waistHalf * 0.34) - spAxis.y * (effTorsoH * 0.08),
      };
      const waistR = {
        x: sRightHip.x + hipAxis.x * (waistHalf * 0.34) - spAxis.x * (effTorsoH * 0.08),
        y: sRightHip.y + hipAxis.y * (waistHalf * 0.34) - spAxis.y * (effTorsoH * 0.08),
      };
      const waistMid = lerpPt(waistL, waistR, 0.5);
      const crotchPt = {
        x: hipCenter.x + spAxis.x * (effTorsoH * 0.20),
        y: hipCenter.y + spAxis.y * (effTorsoH * 0.20),
      };

      // Extrapolate knees/ankles cleanly if legs are cropped out of camera frame
      const resolveLegChain = (hipPt, kneeRaw, ankRaw, sideSign) => {
        const kneeValid = (kneeRaw.v > 0.3) && (kneeRaw.y > hipPt.y + effTorsoH * 0.2);
        const knee = kneeValid
          ? kneeRaw
          : {
              x: hipPt.x + spAxis.x * (effTorsoH * 0.92) + hipAxis.x * (sideSign * effHipW * 0.06),
              y: hipPt.y + spAxis.y * (effTorsoH * 0.92) + hipAxis.y * (sideSign * effHipW * 0.06),
            };
        const legAxis = normalize(knee.x - hipPt.x, knee.y - hipPt.y);
        const thighLen = dist(hipPt, knee);
        const ankValid = kneeValid && (ankRaw.v > 0.3) && (ankRaw.y > knee.y + effTorsoH * 0.2);
        const ankle = ankValid
          ? ankRaw
          : {
              x: knee.x + legAxis.x * thighLen * 0.96,
              y: knee.y + legAxis.y * thighLen * 0.96,
            };
        return { knee, ankle };
      };

      const leftChain = resolveLegChain(sLeftHip, sLeftKnee, sLeftAnk, -1);
      const rightChain = resolveLegChain(sRightHip, sRightKnee, sRightAnk, 1);

      if (geo.isSplitLegs) {
        // Pelvis / Waistband mesh
        const pelvisOuterL = {
          x: waistL.x + spAxis.x * (effTorsoH * 0.26),
          y: waistL.y + spAxis.y * (effTorsoH * 0.26),
        };
        const pelvisOuterR = {
          x: waistR.x + spAxis.x * (effTorsoH * 0.26),
          y: waistR.y + spAxis.y * (effTorsoH * 0.26),
        };
        const pScreen = [
          [waistL, waistMid, waistR],
          [pelvisOuterL, crotchPt, pelvisOuterR],
        ];
        const pUv = [
          [{ u: geo.uMin, v: geo.vMin }, { u: geo.crotchU, v: geo.vMin }, { u: geo.uMax, v: geo.vMin }],
          [{ u: geo.uMin, v: geo.crotchV }, { u: geo.crotchU, v: geo.crotchV }, { u: geo.uMax, v: geo.crotchV }],
        ];
        drawMeshGrid(gCtx, botImg, pScreen, pUv);

        // Left & Right articulated pant legs
        const thighHalf = effHipW * 0.31;
        const kneeHalf = effHipW * 0.23;
        const ankleHalf = effHipW * 0.19;

        const leftThighRoot = lerpPt(pelvisOuterL, crotchPt, 0.45);
        const rightThighRoot = lerpPt(crotchPt, pelvisOuterR, 0.55);

        renderArticulatedLimb(
          gCtx, botImg, leftThighRoot, leftChain.knee, leftChain.ankle,
          thighHalf, kneeHalf, ankleHalf,
          { axis: 'v', uInner: geo.crotchU, uOuter: geo.uMin, vStart: geo.crotchV, vEnd: geo.vMax, outerSignX: -1 },
          true
        );
        renderArticulatedLimb(
          gCtx, botImg, rightThighRoot, rightChain.knee, rightChain.ankle,
          thighHalf, kneeHalf, ankleHalf,
          { axis: 'v', uInner: geo.crotchU, uOuter: geo.uMax, vStart: geo.crotchV, vEnd: geo.vMax, outerSignX: 1 },
          false
        );
      } else {
        // Unified skirt / unsplit bottom mesh
        const hemL = lerpPt(leftChain.knee, leftChain.ankle, 0.15);
        const hemR = lerpPt(rightChain.knee, rightChain.ankle, 0.15);
        const hemLOuter = { x: hemL.x - hipAxis.x * effHipW * 0.25, y: hemL.y };
        const hemROuter = { x: hemR.x + hipAxis.x * effHipW * 0.25, y: hemR.y };
        const uScreen = [
          [waistL, waistMid, waistR],
          [hemLOuter, lerpPt(hemLOuter, hemROuter, 0.5), hemROuter],
        ];
        const uUv = [
          [{ u: geo.uMin, v: geo.vMin }, { u: 0.5, v: geo.vMin }, { u: geo.uMax, v: geo.vMin }],
          [{ u: geo.uMin, v: geo.vMax }, { u: 0.5, v: geo.vMax }, { u: geo.uMax, v: geo.vMax }],
        ];
        drawMeshGrid(gCtx, botImg, uScreen, uUv);
      }
    }
  }

  // ── 2. Render Articulated TOP (Torso + Sleeves) ─────────────────────────────
  if (topImg && topImg.complete && topImg.naturalWidth > 0) {
    const geo = analyzeGarmentGeometry(topImg, 'top');
    if (geo) {
      // Shoulder seam anchors (slightly outside raw joint centers for tailored shoulder cap)
      const shL = {
        x: sLeftSh.x - shAxis.x * (shoulderWidth * 0.10) - spAxis.x * (shoulderWidth * 0.07),
        y: sLeftSh.y - shAxis.y * (shoulderWidth * 0.10) - spAxis.y * (shoulderWidth * 0.07),
      };
      const shR = {
        x: sRightSh.x + shAxis.x * (shoulderWidth * 0.10) - spAxis.x * (shoulderWidth * 0.07),
        y: sRightSh.y + shAxis.y * (shoulderWidth * 0.10) - spAxis.y * (shoulderWidth * 0.07),
      };

      const colL = lerpPt(shL, neckAnchor, 0.58);
      colL.y -= shoulderWidth * 0.025;
      const colR = lerpPt(shR, neckAnchor, 0.58);
      colR.y -= shoulderWidth * 0.025;

      // Natural anatomical waist & hip flare
      const hemL = {
        x: sLeftHip.x - hipAxis.x * (effHipW * 0.22) + spAxis.x * (effTorsoH * 0.11),
        y: sLeftHip.y - hipAxis.y * (effHipW * 0.22) + spAxis.y * (effTorsoH * 0.11),
      };
      const hemR = {
        x: sRightHip.x + hipAxis.x * (effHipW * 0.22) + spAxis.x * (effTorsoH * 0.11),
        y: sRightHip.y + hipAxis.y * (effHipW * 0.22) + spAxis.y * (effTorsoH * 0.11),
      };
      const chestL = lerpPt(shL, hemL, 0.42);
      const chestR = lerpPt(shR, hemR, 0.42);
      // Slight chest expansion for athletic drape
      chestL.x -= shAxis.x * (shoulderWidth * 0.02);
      chestR.x += shAxis.x * (shoulderWidth * 0.02);
      const waistL = lerpPt(shL, hemL, 0.72);
      const waistR = lerpPt(shR, hemR, 0.72);

      // Build 4×5 deformed torso grid
      const makeRow = (lPt, rPt, midDrop = 0) => [
        lPt,
        lerpPt(lPt, rPt, 0.25),
        { x: (lPt.x + rPt.x) * 0.5, y: (lPt.y + rPt.y) * 0.5 + midDrop },
        lerpPt(lPt, rPt, 0.75),
        rPt,
      ];

      const topRow = [shL, colL, neckAnchor, colR, shR];
      const upperChestRow = makeRow(lerpPt(shL, chestL, 0.45), lerpPt(shR, chestR, 0.45));
      const chestRow = makeRow(chestL, chestR);
      const waistRow = makeRow(waistL, waistR);
      const hemRow = makeRow(hemL, hemR);
      const torsoScreenGrid = [topRow, upperChestRow, chestRow, waistRow, hemRow];

      const tU0 = geo.torsoLeftU;
      const tU4 = geo.torsoRightU;
      const tU1 = lerp(tU0, tU4, 0.25);
      const tU2 = lerp(tU0, tU4, 0.50);
      const tU3 = lerp(tU0, tU4, 0.75);

      const tV0 = geo.vMin;
      const tColV = geo.collarV;
      const tV1 = lerp(tColV, geo.vMax, 0.18);
      const tV2 = lerp(tColV, geo.vMax, 0.42);
      const tV3 = lerp(tColV, geo.vMax, 0.72);
      const tV4 = geo.vMax;

      const torsoUvGrid = [
        [
          { u: tU0, v: lerp(tV0, tColV, 0.45) },
          { u: tU1, v: tV0 },
          { u: tU2, v: tColV },
          { u: tU3, v: tV0 },
          { u: tU4, v: lerp(tV0, tColV, 0.45) },
        ],
        [
          { u: tU0, v: tV1 }, { u: tU1, v: tV1 }, { u: tU2, v: tV1 }, { u: tU3, v: tV1 }, { u: tU4, v: tV1 },
        ],
        [
          { u: tU0, v: tV2 }, { u: tU1, v: tV2 }, { u: tU2, v: tV2 }, { u: tU3, v: tV2 }, { u: tU4, v: tV2 },
        ],
        [
          { u: tU0, v: tV3 }, { u: tU1, v: tV3 }, { u: tU2, v: tV3 }, { u: tU3, v: tV3 }, { u: tU4, v: tV3 },
        ],
        [
          { u: tU0, v: tV4 }, { u: tU1, v: tV4 }, { u: tU2, v: tV4 }, { u: tU3, v: tV4 }, { u: tU4, v: tV4 },
        ],
      ];

      // 2a. Render articulated SLEEVES attached cleanly to shoulder joints
      if (geo.hasSleeves) {
        const isShortSleeve = (geo.sleeveMode === 'hanging' && (geo.sleeveEndV - geo.vMin) < 0.48) ||
          (geo.sleeveMode === 'spread' && (geo.torsoLeftU - geo.uMin) < 0.18);

        const resolveArm = (shJoint, elbRaw, wriRaw, sideSign) => {
          const elbValid = elbRaw.v > 0.25;
          const elb = elbValid
            ? elbRaw
            : {
                x: shJoint.x + spAxis.x * (shoulderWidth * 0.72) + shAxis.x * (sideSign * shoulderWidth * 0.22),
                y: shJoint.y + spAxis.y * (shoulderWidth * 0.72) + shAxis.y * (sideSign * shoulderWidth * 0.22),
              };
          const armDir = normalize(elb.x - shJoint.x, elb.y - shJoint.y);
          const upperLen = dist(shJoint, elb);
          const wriValid = elbValid && wriRaw.v > 0.25;
          const wri = wriValid
            ? wriRaw
            : {
                x: elb.x + armDir.x * upperLen * 0.92,
                y: elb.y + armDir.y * upperLen * 0.92,
              };

          if (isShortSleeve) {
            const shortEnd = lerpPt(shJoint, elb, 0.75);
            return {
              root: shJoint,
              mid: lerpPt(shJoint, shortEnd, 0.5),
              end: shortEnd,
            };
          }
          // Stop long sleeve nicely at wrist cuff (not covering hand)
          return {
            root: shJoint,
            mid: elb,
            end: lerpPt(elb, wri, 0.92),
          };
        };

        const leftArm = resolveArm(sLeftSh, sLeftElb, sLeftWri, -1);
        const rightArm = resolveArm(sRightSh, sRightElb, sRightWri, 1);

        const armRootHalf = shoulderWidth * 0.145;
        const armMidHalf = shoulderWidth * 0.12;
        const armEndHalf = shoulderWidth * (isShortSleeve ? 0.12 : 0.10);

        const sleeveAxis = geo.sleeveMode === 'spread' ? 'u' : 'v';
        const sVStart = geo.sleeveMode === 'spread' ? geo.vMin : lerp(geo.vMin, geo.armpitV, 0.25);
        const sVEnd = geo.sleeveEndV;
        const leftUpOuter = normalize(-shAxis.x - spAxis.x, -shAxis.y - spAxis.y);
        const rightUpOuter = normalize(shAxis.x - spAxis.x, shAxis.y - spAxis.y);

        renderArticulatedLimb(
          gCtx, topImg, leftArm.root, leftArm.mid, leftArm.end,
          armRootHalf, armMidHalf, armEndHalf,
          { axis: sleeveAxis, uInner: geo.torsoLeftU, uOuter: geo.uMin, vStart: sVStart, vEnd: sVEnd, outerSignX: -1, upOuterDir: leftUpOuter },
          true
        );
        renderArticulatedLimb(
          gCtx, topImg, rightArm.root, rightArm.mid, rightArm.end,
          armRootHalf, armMidHalf, armEndHalf,
          { axis: sleeveAxis, uInner: geo.torsoRightU, uOuter: geo.uMax, vStart: sVStart, vEnd: sVEnd, outerSignX: 1, upOuterDir: rightUpOuter },
          false
        );
      }

      // 2b. Render TORSO over sleeve shoulder seams for crisp overlap
      drawMeshGrid(gCtx, topImg, torsoScreenGrid, torsoUvGrid);

      // Soft anatomical neckline + underarm crease contours clipped to top silhouette
      gCtx.save();
      gCtx.globalCompositeOperation = 'source-atop';
      const neckGrad = gCtx.createRadialGradient(
        neckAnchor.x, neckAnchor.y - shoulderWidth * 0.03, shoulderWidth * 0.03,
        neckAnchor.x, neckAnchor.y + shoulderWidth * 0.08, shoulderWidth * 0.25
      );
      neckGrad.addColorStop(0, 'rgba(0, 0, 0, 0.34)');
      neckGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      gCtx.fillStyle = neckGrad;
      gCtx.beginPath();
      gCtx.arc(neckAnchor.x, neckAnchor.y + shoulderWidth * 0.02, shoulderWidth * 0.25, 0, Math.PI * 2);
      gCtx.fill();

      const drawCrease = (pt, rad) => {
        const cGrad = gCtx.createRadialGradient(pt.x, pt.y, rad * 0.1, pt.x, pt.y, rad);
        cGrad.addColorStop(0, 'rgba(0, 0, 0, 0.2)');
        cGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        gCtx.fillStyle = cGrad;
        gCtx.beginPath();
        gCtx.arc(pt.x, pt.y, rad, 0, Math.PI * 2);
        gCtx.fill();
      };
      drawCrease(chestL, shoulderWidth * 0.14);
      drawCrease(chestR, shoulderWidth * 0.14);
      gCtx.restore();
    }
  }

  // ── 3. Apply 2.5D Cylindrical Wrap Lighting onto Garment Silhouette ─────────
  gCtx.save();
  gCtx.globalCompositeOperation = 'source-atop';
  const yawShift = clamp((lShoulder.z - rShoulder.z) * 0.5, -0.25, 0.25);
  const cylGrad = gCtx.createLinearGradient(
    sLeftSh.x - shoulderWidth * 0.3,
    shoulderCenter.y,
    sRightSh.x + shoulderWidth * 0.3,
    shoulderCenter.y
  );
  cylGrad.addColorStop(0, 'rgba(0, 0, 0, 0.28)');
  cylGrad.addColorStop(clamp(0.48 + yawShift, 0.22, 0.78), 'rgba(255, 255, 255, 0.08)');
  cylGrad.addColorStop(1, 'rgba(0, 0, 0, 0.28)');
  gCtx.fillStyle = cylGrad;
  gCtx.fillRect(0, 0, width, height);
  gCtx.restore();

  // ── 4. Fallback Foreground Hand Occlusion (when Segmentation Mask unavailable) ──
  const frontThresholdZ = ((lShoulder.z || 0) + (rShoulder.z || 0)) * 0.5 - 0.14;
  if (!isDemoMode && !pts.hasSegmentationMask) {
    const handRadius = clamp(shoulderWidth * 0.14, 18, 48);
    const punchHand = (wrist, elbow) => {
      if (wrist.v > 0.45 && (wrist.z || 0) < frontThresholdZ) {
        const handDir = normalize(wrist.x - elbow.x, wrist.y - elbow.y);
        const handCenter = {
          x: wrist.x + handDir.x * (handRadius * 0.55),
          y: wrist.y + handDir.y * (handRadius * 0.55),
        };
        gCtx.save();
        gCtx.globalCompositeOperation = 'destination-out';
        const eraseGrad = gCtx.createRadialGradient(
          handCenter.x, handCenter.y, handRadius * 0.2,
          handCenter.x, handCenter.y, handRadius * 1.1
        );
        eraseGrad.addColorStop(0, 'rgba(0,0,0,1)');
        eraseGrad.addColorStop(1, 'rgba(0,0,0,0)');
        gCtx.fillStyle = eraseGrad;
        gCtx.beginPath();
        gCtx.arc(handCenter.x, handCenter.y, handRadius * 1.1, 0, Math.PI * 2);
        gCtx.fill();
        gCtx.restore();
      }
    };
    punchHand(lWrist, lElbow);
    punchHand(rWrist, rElbow);
  }

  // ── 5. Composite Fitted Garments onto Main Canvas with Soft Body Contact Shadow ──
  ctx.save();
  ctx.globalAlpha = 0.96;
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 5;
  ctx.drawImage(offscreenGarmentCanvas, 0, 0);
  ctx.restore();
}

/**
 * Use MediaPipe segmentationMask + synchronized sourceCanvas to cleanly layer
 * real chin/jawline and foreground raised hands IN FRONT of fitted garments
 * without punching background holes.
 */
export function restorePersonForeground(ctx, width, height, sourceImage, segMask, pts) {
  if (!sourceImage || !segMask || !pts) return;

  if (!offscreenFgCanvas) {
    offscreenFgCanvas = document.createElement('canvas');
  }
  if (offscreenFgCanvas.width !== width || offscreenFgCanvas.height !== height) {
    offscreenFgCanvas.width = width;
    offscreenFgCanvas.height = height;
  }

  const fCtx = offscreenFgCanvas.getContext('2d');
  fCtx.clearRect(0, 0, width, height);

  const {
    nose, lShoulder, rShoulder, lElbow, rElbow, lWrist, rWrist,
    shoulderCenter, shoulderWidth,
  } = pts;

  // Clip foreground mask to anatomical areas that naturally sit OVER garments:
  // 1) Chin / head / long hair zone above the collarbone anchor
  // 2) Hands & forearms raised forward in front of torso
  fCtx.save();
  fCtx.beginPath();
  const chinY = nose.y + (shoulderCenter.y - nose.y) * 0.48;
  fCtx.rect(0, 0, width, Math.max(0, chinY));

  const frontThresholdZ = ((lShoulder.z || 0) + (rShoulder.z || 0)) * 0.5 - 0.10;
  const handRadius = clamp(shoulderWidth * 0.20, 22, 62);
  const addHandRegion = (wrist, elbow) => {
    if (wrist.v > 0.4 && (wrist.z || 0) < frontThresholdZ) {
      const handDir = normalize(wrist.x - elbow.x, wrist.y - elbow.y);
      const hx = wrist.x + handDir.x * (handRadius * 0.35);
      const hy = wrist.y + handDir.y * (handRadius * 0.35);
      fCtx.moveTo(hx + handRadius, hy);
      fCtx.arc(hx, hy, handRadius, 0, Math.PI * 2);
      const midForearm = lerpPt(elbow, wrist, 0.58);
      const foreR = handRadius * 0.72;
      fCtx.moveTo(midForearm.x + foreR, midForearm.y);
      fCtx.arc(midForearm.x, midForearm.y, foreR, 0, Math.PI * 2);
    }
  };
  addHandRegion(lWrist, lElbow);
  addHandRegion(rWrist, rElbow);
  fCtx.clip();

  // Keep only person pixels from segmentationMask within clipped foreground zones
  fCtx.drawImage(segMask, 0, 0, width, height);
  fCtx.globalCompositeOperation = 'source-in';
  fCtx.drawImage(sourceImage, 0, 0, width, height);
  fCtx.restore();

  ctx.save();
  ctx.drawImage(offscreenFgCanvas, 0, 0);
  ctx.restore();
}
