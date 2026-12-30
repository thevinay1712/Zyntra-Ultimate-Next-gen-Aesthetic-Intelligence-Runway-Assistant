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
let offscreenMaskCanvas = null;
let offscreenLightCanvas = null;
let offscreenClipCanvas = null;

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
 * Render an articulated limb sleeve/pant-leg segment through a 3-point chain (root -> mid -> end),
 * subdivided into 5 smooth cross-sections so elbows and knees bend organically without pinching.
 */
function renderArticulatedLimb(ctx, img, rootPt, midPt, endPt, halfWRoot, halfWMid, halfWEnd, uvRect, flipU) {
  const dir1 = normalize(midPt.x - rootPt.x, midPt.y - rootPt.y);
  const perp1 = { x: -dir1.y, y: dir1.x };

  const dir2 = normalize(endPt.x - midPt.x, endPt.y - midPt.y);
  const perp2 = { x: -dir2.y, y: dir2.x };

  // Smooth miter normal at elbow / knee joint
  const miterRaw = { x: perp1.x + perp2.x, y: perp1.y + perp2.y };
  const miter = normalize(miterRaw.x, miterRaw.y);

  const upperMidPt = lerpPt(rootPt, midPt, 0.5);
  const upperMidPerp = normalize(perp1.x + miter.x, perp1.y + miter.y);
  const halfWUpperMid = lerp(halfWRoot, halfWMid, 0.5);

  const lowerMidPt = lerpPt(midPt, endPt, 0.5);
  const lowerMidPerp = normalize(miter.x + perp2.x, miter.y + perp2.y);
  const halfWLowerMid = lerp(halfWMid, halfWEnd, 0.5);

  const makeCrossRow = (pt, perp, hw) => [
    { x: pt.x - perp.x * hw, y: pt.y - perp.y * hw },
    pt,
    { x: pt.x + perp.x * hw, y: pt.y + perp.y * hw },
  ];

  const row0 = makeCrossRow(rootPt, perp1, halfWRoot);
  const row1 = makeCrossRow(upperMidPt, upperMidPerp, halfWUpperMid);
  const row2 = makeCrossRow(midPt, miter, halfWMid);
  const row3 = makeCrossRow(lowerMidPt, lowerMidPerp, halfWLowerMid);
  const row4 = makeCrossRow(endPt, perp2, halfWEnd);

  // Orient perpendicular normals consistently across left/right sides
  const uLeft = flipU ? uvRect.uOuter : uvRect.uInner;
  const uRight = flipU ? uvRect.uInner : uvRect.uOuter;
  const uCenter = (uLeft + uRight) * 0.5;

  const toOuterDot = (row0[2].x - row0[0].x) * uvRect.outerSignX;
  const orient = (r) => (toOuterDot >= 0 ? r : [r[2], r[1], r[0]]);
  const screenGrid = [orient(row0), orient(row1), orient(row2), orient(row3), orient(row4)];

  let uvGrid;
  if (uvRect.axis === 'v') {
    const u0 = uvRect.uInner;
    const u2 = uvRect.uOuter;
    const u1 = (u0 + u2) * 0.5;
    uvGrid = [0, 0.25, 0.5, 0.75, 1].map((t) => {
      const vt = lerp(uvRect.vStart, uvRect.vEnd, t);
      return [{ u: u0, v: vt }, { u: u1, v: vt }, { u: u2, v: vt }];
    });
  } else {
    const vTop = uvRect.vStart;
    const vBot = uvRect.vEnd;
    const vMid = (vTop + vBot) * 0.5;
    const edgeA = { x: screenGrid[0][0].x - rootPt.x, y: screenGrid[0][0].y - rootPt.y };
    const upOuter = uvRect.upOuterDir || { x: uvRect.outerSignX, y: -1 };
    const side0IsTop = (edgeA.x * upOuter.x + edgeA.y * upOuter.y) >= 0;
    const vA = side0IsTop ? vTop : vBot;
    const vB = side0IsTop ? vBot : vTop;

    uvGrid = [0, 0.25, 0.5, 0.75, 1].map((t) => {
      const ut = lerp(uvRect.uInner, uvRect.uOuter, t);
      return [{ u: ut, v: vA }, { u: ut, v: vMid }, { u: ut, v: vB }];
    });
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
 * Measure actual outer human torso silhouette bounds from MediaPipe segmentationMask
 * so garments conform to the person's true body contour instead of narrow bone centers.
 */
function measureBodyContour(segMask, width, height, centerX, minScanX, maxScanX, yCoords) {
  if (!segMask) return null;
  const mw = 120;
  const mh = 180;
  if (!offscreenMaskCanvas) {
    offscreenMaskCanvas = document.createElement('canvas');
    offscreenMaskCanvas.width = mw;
    offscreenMaskCanvas.height = mh;
  }
  const mCtx = offscreenMaskCanvas.getContext('2d', { willReadFrequently: true });
  mCtx.clearRect(0, 0, mw, mh);
  mCtx.drawImage(segMask, 0, 0, mw, mh);

  let data;
  try {
    data = mCtx.getImageData(0, 0, mw, mh).data;
  } catch {
    return null;
  }

  const cx = clamp(Math.round((centerX / width) * mw), 1, mw - 2);
  const lxMin = clamp(Math.round((minScanX / width) * mw), 0, cx - 1);
  const rxMax = clamp(Math.round((maxScanX / width) * mw), cx + 1, mw - 1);

  const scanRow = (sy) => {
    const py = clamp(Math.round((sy / height) * mh), 0, mh - 1);
    let leftX = cx;
    let rightX = cx;
    const isPerson = (px) => {
      const i = (py * mw + px) * 4;
      return Math.max(data[i], data[i + 3]) > 110;
    };
    // Walk outward from spine center to find true torso silhouette edges
    for (let x = cx; x >= lxMin; x--) {
      if (isPerson(x)) leftX = x;
      else break;
    }
    for (let x = cx; x <= rxMax; x++) {
      if (isPerson(x)) rightX = x;
      else break;
    }
    if (rightX - leftX < 4) return null;
    return {
      left: (leftX / mw) * width,
      right: ((rightX + 1) / mw) * width,
    };
  };

  return {
    chest: scanRow(yCoords.chestY),
    waist: scanRow(yCoords.waistY),
    hip: scanRow(yCoords.hipY),
  };
}

/**
 * Sample room ambient brightness and key-light direction from the live camera torso region
 * so rendered clothes blend naturally into the user's lighting environment.
 */
function estimateRoomLighting(sourceCanvas, width, height, centerX, chestY, shoulderWidth) {
  if (!sourceCanvas) return { ambientDarken: 0, highlightBias: 0.48 };
  const lw = 32;
  const lh = 48;
  if (!offscreenLightCanvas) {
    offscreenLightCanvas = document.createElement('canvas');
    offscreenLightCanvas.width = lw;
    offscreenLightCanvas.height = lh;
  }
  const lCtx = offscreenLightCanvas.getContext('2d', { willReadFrequently: true });
  lCtx.drawImage(sourceCanvas, 0, 0, lw, lh);

  let data;
  try {
    data = lCtx.getImageData(0, 0, lw, lh).data;
  } catch {
    return { ambientDarken: 0, highlightBias: 0.48 };
  }

  const cx = clamp(Math.round((centerX / width) * lw), 2, lw - 3);
  const cy = clamp(Math.round((chestY / height) * lh), 2, lh - 3);
  const span = clamp(Math.round((shoulderWidth * 0.35 / width) * lw), 2, 10);

  const lumaAt = (x, y) => {
    const i = (clamp(y, 0, lh - 1) * lw + clamp(x, 0, lw - 1)) * 4;
    return (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
  };

  let leftSum = 0;
  let rightSum = 0;
  let count = 0;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = 1; dx <= span; dx++) {
      leftSum += lumaAt(cx - dx, cy + dy);
      rightSum += lumaAt(cx + dx, cy + dy);
      count++;
    }
  }
  const leftLuma = leftSum / Math.max(1, count);
  const rightLuma = rightSum / Math.max(1, count);
  const avgLuma = (leftLuma + rightLuma) * 0.5;
  const dirShift = clamp((rightLuma - leftLuma) * 0.9, -0.22, 0.22);

  return {
    ambientDarken: clamp((0.68 - avgLuma) * 0.42, 0, 0.28),
    highlightBias: clamp(0.5 + dirShift, 0.25, 0.75),
  };
}

/**
 * Main 2.5D Fitted Outfit Renderer (Silhouette-Calibrated Torso + Articulated Limbs + Room Lighting)
 */
export function renderFittedGarments(ctx, width, height, pts, botImg, topImg, options = {}) {
  if (!botImg && !topImg) return;
  const isDemoMode = typeof options === 'boolean' ? options : Boolean(options.isDemoMode);
  const sourceCanvas = typeof options === 'object' ? options.sourceCanvas : null;
  const segMask = typeof options === 'object' ? options.segMask : null;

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
  const effHipW = Math.max(hipWidth, shoulderWidth * 0.72);
  const effTorsoH = Math.max(torsoHeight, shoulderWidth * 1.15);

  const contour = measureBodyContour(
    segMask, width, height,
    shoulderCenter.x,
    shoulderCenter.x - shoulderWidth * 0.78,
    shoulderCenter.x + shoulderWidth * 0.78,
    {
      chestY: shoulderCenter.y + effTorsoH * 0.30,
      waistY: shoulderCenter.y + effTorsoH * 0.68,
      hipY: hipCenter.y + effTorsoH * 0.04,
    }
  );

  // Compute natural anatomical collarbone / neck anchor below chin
  const chinEstimateY = nose.y + (shoulderCenter.y - nose.y) * 0.50;
  const neckAnchor = {
    x: shoulderCenter.x - spAxis.x * (shoulderWidth * 0.11),
    y: Math.max(shoulderCenter.y - spAxis.y * (shoulderWidth * 0.11), chinEstimateY),
  };

  // ── 1. Render Articulated BOTTOMS ───────────────────────────────────────────
  if (botImg && botImg.complete && botImg.naturalWidth > 0) {
    const geo = analyzeGarmentGeometry(botImg, 'bottom');
    if (geo) {
      const waistHalf = contour?.hip
        ? clamp((contour.hip.right - contour.hip.left) * 0.52, effHipW * 0.58, effHipW * 0.84)
        : effHipW * 0.72;
      const waistMid = {
        x: hipCenter.x - spAxis.x * (effTorsoH * 0.07),
        y: hipCenter.y - spAxis.y * (effTorsoH * 0.07),
      };
      const waistL = {
        x: waistMid.x - hipAxis.x * waistHalf,
        y: waistMid.y - hipAxis.y * waistHalf,
      };
      const waistR = {
        x: waistMid.x + hipAxis.x * waistHalf,
        y: waistMid.y + hipAxis.y * waistHalf,
      };
      const crotchPt = {
        x: hipCenter.x + spAxis.x * (effTorsoH * 0.21),
        y: hipCenter.y + spAxis.y * (effTorsoH * 0.21),
      };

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

        const thighHalf = effHipW * 0.33;
        const kneeHalf = effHipW * 0.24;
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

      // Subtle waist contact shadow cast by overlapping top hem onto bottoms
      if (topImg && topImg.complete && topImg.naturalWidth > 0) {
        gCtx.save();
        gCtx.globalCompositeOperation = 'source-atop';
        const waistShadow = gCtx.createLinearGradient(
          waistMid.x, waistMid.y - effTorsoH * 0.05,
          waistMid.x, waistMid.y + effTorsoH * 0.16
        );
        waistShadow.addColorStop(0, 'rgba(0, 0, 0, 0.35)');
        waistShadow.addColorStop(1, 'rgba(0, 0, 0, 0)');
        gCtx.fillStyle = waistShadow;
        gCtx.fillRect(0, 0, width, height);
        gCtx.restore();
      }
    }
  }

  // ── 2. Render Articulated TOP (Torso + Z-Ordered Sleeves) ──────────────────
  if (topImg && topImg.complete && topImg.naturalWidth > 0) {
    const geo = analyzeGarmentGeometry(topImg, 'top');
    if (geo) {
      // Shoulder seam anchors calibrated to deltoid outer cap + trapezius slope
      const shL = {
        x: sLeftSh.x - shAxis.x * (shoulderWidth * 0.16) - spAxis.x * (shoulderWidth * 0.10),
        y: sLeftSh.y - shAxis.y * (shoulderWidth * 0.16) - spAxis.y * (shoulderWidth * 0.10),
      };
      const shR = {
        x: sRightSh.x + shAxis.x * (shoulderWidth * 0.16) - spAxis.x * (shoulderWidth * 0.10),
        y: sRightSh.y + shAxis.y * (shoulderWidth * 0.16) - spAxis.y * (shoulderWidth * 0.10),
      };

      const colL = lerpPt(shL, neckAnchor, 0.56);
      colL.y -= shoulderWidth * 0.03;
      const colR = lerpPt(shR, neckAnchor, 0.56);
      colR.y -= shoulderWidth * 0.03;

      const hemL = {
        x: sLeftHip.x - hipAxis.x * (effHipW * 0.30) + spAxis.x * (effTorsoH * 0.12),
        y: sLeftHip.y - hipAxis.y * (effHipW * 0.30) + spAxis.y * (effTorsoH * 0.12),
      };
      const hemR = {
        x: sRightHip.x + hipAxis.x * (effHipW * 0.30) + spAxis.x * (effTorsoH * 0.12),
        y: sRightHip.y + hipAxis.y * (effHipW * 0.30) + spAxis.y * (effTorsoH * 0.12),
      };

      // Blend anatomical torso curves with measured person silhouette contour
      let chestL = lerpPt(shL, hemL, 0.38);
      let chestR = lerpPt(shR, hemR, 0.38);
      chestL.x -= shAxis.x * (shoulderWidth * 0.03);
      chestR.x += shAxis.x * (shoulderWidth * 0.03);

      let waistL = lerpPt(shL, hemL, 0.72);
      let waistR = lerpPt(shR, hemR, 0.72);

      if (contour?.chest) {
        const chestMidX = (chestL.x + chestR.x) * 0.5;
        const measuredHalfC = clamp((contour.chest.right - contour.chest.left) * 0.52, shoulderWidth * 0.48, shoulderWidth * 0.74);
        chestL.x = lerp(chestL.x, chestMidX - measuredHalfC, 0.65);
        chestR.x = lerp(chestR.x, chestMidX + measuredHalfC, 0.65);
      }
      if (contour?.waist) {
        const waistMidX = (waistL.x + waistR.x) * 0.5;
        const measuredHalfW = clamp((contour.waist.right - contour.waist.left) * 0.52, shoulderWidth * 0.42, shoulderWidth * 0.68);
        waistL.x = lerp(waistL.x, waistMidX - measuredHalfW, 0.65);
        waistR.x = lerp(waistR.x, waistMidX + measuredHalfW, 0.65);
      }

      const makeRow7 = (lPt, rPt, midDrop = 0) => [
        lPt,
        lerpPt(lPt, rPt, 0.16),
        lerpPt(lPt, rPt, 0.34),
        { x: (lPt.x + rPt.x) * 0.5, y: (lPt.y + rPt.y) * 0.5 + midDrop },
        lerpPt(lPt, rPt, 0.66),
        lerpPt(lPt, rPt, 0.84),
        rPt,
      ];

      const topRow7 = [
        shL,
        lerpPt(shL, colL, 0.5),
        colL,
        neckAnchor,
        colR,
        lerpPt(colR, shR, 0.5),
        shR,
      ];
      const upperChestRow7 = makeRow7(lerpPt(shL, chestL, 0.45), lerpPt(shR, chestR, 0.45), shoulderWidth * 0.015);
      const chestRow7 = makeRow7(chestL, chestR, shoulderWidth * 0.02);
      const waistRow7 = makeRow7(waistL, waistR, shoulderWidth * 0.01);
      const hemRow7 = makeRow7(hemL, hemR, shoulderWidth * 0.015);
      const torsoScreenGrid = [topRow7, upperChestRow7, chestRow7, waistRow7, hemRow7];

      const tU0 = geo.torsoLeftU;
      const tU6 = geo.torsoRightU;
      const tUs = [0, 0.16, 0.34, 0.50, 0.66, 0.84, 1].map((t) => lerp(tU0, tU6, t));

      const tV0 = geo.vMin;
      const tColV = geo.collarV;
      const tV1 = lerp(tColV, geo.vMax, 0.18);
      const tV2 = lerp(tColV, geo.vMax, 0.40);
      const tV3 = lerp(tColV, geo.vMax, 0.72);
      const tV4 = geo.vMax;

      const torsoUvGrid = [
        [
          { u: tUs[0], v: lerp(tV0, tColV, 0.55) },
          { u: tUs[1], v: lerp(tV0, tColV, 0.20) },
          { u: tUs[2], v: tV0 },
          { u: tUs[3], v: tColV },
          { u: tUs[4], v: tV0 },
          { u: tUs[5], v: lerp(tV0, tColV, 0.20) },
          { u: tUs[6], v: lerp(tV0, tColV, 0.55) },
        ],
        tUs.map((u) => ({ u, v: tV1 })),
        tUs.map((u) => ({ u, v: tV2 })),
        tUs.map((u) => ({ u, v: tV3 })),
        tUs.map((u) => ({ u, v: tV4 })),
      ];

      // Prepare left & right sleeve draw callbacks so we can depth-order sleeves behind or in front of torso
      const drawSleeveSide = (side) => {
        if (!geo.hasSleeves) return;
        const isShortSleeve = (geo.sleeveMode === 'hanging' && (geo.sleeveEndV - geo.vMin) < 0.48) ||
          (geo.sleeveMode === 'spread' && (geo.torsoLeftU - geo.uMin) < 0.18);

        const isLeft = side === 'left';
        const shJoint = isLeft ? sLeftSh : sRightSh;
        const elbRaw = isLeft ? sLeftElb : sRightElb;
        const wriRaw = isLeft ? sLeftWri : sRightWri;
        const sideSign = isLeft ? -1 : 1;

        const elbValid = elbRaw.v > 0.25;
        const elb = elbValid
          ? elbRaw
          : {
              x: shJoint.x + spAxis.x * (shoulderWidth * 0.65) + shAxis.x * (sideSign * shoulderWidth * 0.18),
              y: shJoint.y + spAxis.y * (shoulderWidth * 0.65) + shAxis.y * (sideSign * shoulderWidth * 0.18),
            };
        const armDir = normalize(elb.x - shJoint.x, elb.y - shJoint.y);
        const upperLen = dist(shJoint, elb);
        const wriValid = elbValid && wriRaw.v > 0.25;
        const wri = wriValid
          ? wriRaw
          : {
              x: elb.x + armDir.x * upperLen * 0.90,
              y: elb.y + armDir.y * upperLen * 0.90,
            };

        const arm = isShortSleeve
          ? {
              root: shJoint,
              mid: lerpPt(shJoint, elb, 0.38),
              end: lerpPt(shJoint, elb, 0.74),
            }
          : {
              root: shJoint,
              mid: elb,
              end: lerpPt(elb, wri, 0.92),
            };

        const sleeveAxis = geo.sleeveMode === 'spread' ? 'u' : 'v';
        const sVStart = geo.sleeveMode === 'spread' ? geo.vMin : lerp(geo.vMin, geo.armpitV, 0.22);
        const sVEnd = geo.sleeveEndV;
        const upOuter = isLeft
          ? normalize(-shAxis.x - spAxis.x, -shAxis.y - spAxis.y)
          : normalize(shAxis.x - spAxis.x, shAxis.y - spAxis.y);

        renderArticulatedLimb(
          gCtx, topImg, arm.root, arm.mid, arm.end,
          shoulderWidth * 0.155,
          shoulderWidth * 0.13,
          shoulderWidth * (isShortSleeve ? 0.13 : 0.105),
          {
            axis: sleeveAxis,
            uInner: isLeft ? geo.torsoLeftU : geo.torsoRightU,
            uOuter: isLeft ? geo.uMin : geo.uMax,
            vStart: sVStart,
            vEnd: sVEnd,
            outerSignX: sideSign,
            upOuterDir: upOuter,
          },
          isLeft
        );
      };

      const torsoAvgZ = ((lShoulder.z || 0) + (rShoulder.z || 0)) * 0.5;
      const leftArmInFront = !isDemoMode && sLeftWri.v > 0.4 && (sLeftWri.z || 0) < torsoAvgZ - 0.14;
      const rightArmInFront = !isDemoMode && sRightWri.v > 0.4 && (sRightWri.z || 0) < torsoAvgZ - 0.14;

      if (!leftArmInFront) drawSleeveSide('left');
      if (!rightArmInFront) drawSleeveSide('right');

      // Render subdivided 6×6 torso mesh
      drawMeshGrid(gCtx, topImg, torsoScreenGrid, torsoUvGrid);

      // Draw arms raised forward in front of torso AFTER torso mesh
      if (leftArmInFront) drawSleeveSide('left');
      if (rightArmInFront) drawSleeveSide('right');

      // Inner collar & underarm depth contours clipped to top silhouette
      gCtx.save();
      gCtx.globalCompositeOperation = 'source-atop';
      const neckGrad = gCtx.createRadialGradient(
        neckAnchor.x, neckAnchor.y - shoulderWidth * 0.03, shoulderWidth * 0.03,
        neckAnchor.x, neckAnchor.y + shoulderWidth * 0.09, shoulderWidth * 0.26
      );
      neckGrad.addColorStop(0, 'rgba(0, 0, 0, 0.36)');
      neckGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      gCtx.fillStyle = neckGrad;
      gCtx.beginPath();
      gCtx.arc(neckAnchor.x, neckAnchor.y + shoulderWidth * 0.02, shoulderWidth * 0.26, 0, Math.PI * 2);
      gCtx.fill();

      const drawCrease = (pt, rad) => {
        const cGrad = gCtx.createRadialGradient(pt.x, pt.y, rad * 0.1, pt.x, pt.y, rad);
        cGrad.addColorStop(0, 'rgba(0, 0, 0, 0.22)');
        cGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        gCtx.fillStyle = cGrad;
        gCtx.beginPath();
        gCtx.arc(pt.x, pt.y, rad, 0, Math.PI * 2);
        gCtx.fill();
      };
      drawCrease(chestL, shoulderWidth * 0.15);
      drawCrease(chestR, shoulderWidth * 0.15);
      gCtx.restore();
    }
  }

  // ── 3. Room-Matched 2.5D Cylindrical Wrap Lighting ─────────────────────────
  const roomLight = estimateRoomLighting(
    sourceCanvas, width, height,
    shoulderCenter.x,
    shoulderCenter.y + effTorsoH * 0.35,
    shoulderWidth
  );
  const yawShift = clamp((lShoulder.z - rShoulder.z) * 0.45, -0.18, 0.18);
  const highlightStop = clamp(roomLight.highlightBias + yawShift, 0.22, 0.78);

  gCtx.save();
  gCtx.globalCompositeOperation = 'source-atop';
  if (roomLight.ambientDarken > 0.02) {
    gCtx.fillStyle = `rgba(10, 12, 18, ${roomLight.ambientDarken.toFixed(3)})`;
    gCtx.fillRect(0, 0, width, height);
  }
  const cylGrad = gCtx.createLinearGradient(
    sLeftSh.x - shoulderWidth * 0.34,
    shoulderCenter.y,
    sRightSh.x + shoulderWidth * 0.34,
    shoulderCenter.y
  );
  cylGrad.addColorStop(0, 'rgba(0, 0, 0, 0.32)');
  cylGrad.addColorStop(highlightStop, 'rgba(255, 255, 255, 0.08)');
  cylGrad.addColorStop(1, 'rgba(0, 0, 0, 0.32)');
  gCtx.fillStyle = cylGrad;
  gCtx.fillRect(0, 0, width, height);
  gCtx.restore();

  // ── 4. Dilated Silhouette Clipping (Prevents Garment Overhang Floating in Air) ─
  if (!isDemoMode && segMask) {
    if (!offscreenClipCanvas) {
      offscreenClipCanvas = document.createElement('canvas');
    }
    if (offscreenClipCanvas.width !== width || offscreenClipCanvas.height !== height) {
      offscreenClipCanvas.width = width;
      offscreenClipCanvas.height = height;
    }
    const cCtx = offscreenClipCanvas.getContext('2d');
    cCtx.clearRect(0, 0, width, height);
    cCtx.save();
    // Dilate mask ~7% horizontally and ~3% vertically around torso center for natural drape room
    const anchorX = shoulderCenter.x;
    const anchorY = (shoulderCenter.y + hipCenter.y) * 0.5;
    cCtx.translate(anchorX, anchorY);
    cCtx.scale(1.07, 1.03);
    cCtx.translate(-anchorX, -anchorY);
    cCtx.drawImage(segMask, 0, 0, width, height);
    cCtx.restore();

    gCtx.save();
    gCtx.globalCompositeOperation = 'destination-in';
    gCtx.drawImage(offscreenClipCanvas, 0, 0);
    gCtx.restore();
  }

  // ── 5. Fallback Foreground Hand Occlusion (when Segmentation Mask unavailable) ──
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

  // ── 6. Composite Seamlessly onto Camera Feed (No Sticker Outer Halo) ────────
  ctx.save();
  ctx.globalAlpha = 0.97;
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
