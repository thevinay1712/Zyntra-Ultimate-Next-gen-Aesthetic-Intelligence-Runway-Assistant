import { useState, useEffect, useRef, useCallback } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { clothingAPI, tryOnAPI } from '../lib/api';
import { useToast } from '../context/ToastContext';
import {
  smoothPoseLandmarks,
  renderFittedGarments,
  restorePersonForeground
} from '../ar/garmentMeshEngine';
import { buildDressedHologramGLB } from '../ar/hologramBuilder';
import './Avatar.css';

// Vertical Full-Body Mirror Resolution (2:3 portrait aspect ratio)
const MIRROR_WIDTH = 720;
const MIRROR_HEIGHT = 1080;

// Helper to ensure MediaPipe scripts are loaded on window
const ensureMediaPipeLoaded = () => {
  return new Promise((resolve) => {
    if (window.Pose && window.Camera) return resolve(true);
    let loaded = 0;
    const check = () => {
      loaded++;
      if (loaded >= 2 || (window.Pose && window.Camera)) resolve(true);
    };

    if (!window.Camera) {
      const s1 = document.createElement('script');
      s1.src = 'https://cdn.jsdelivr.net/npm/@mediapipe/camera_utils/camera_utils.js';
      s1.crossOrigin = 'anonymous';
      s1.onload = check;
      s1.onerror = check;
      document.head.appendChild(s1);
    } else {
      loaded++;
    }

    if (!window.Pose) {
      const s2 = document.createElement('script');
      s2.src = 'https://cdn.jsdelivr.net/npm/@mediapipe/pose/pose.js';
      s2.crossOrigin = 'anonymous';
      s2.onload = check;
      s2.onerror = check;
      document.head.appendChild(s2);
    } else {
      loaded++;
    }

    if (loaded >= 2) resolve(true);
  });
};

// Infer AR body anchor for user-uploaded accessories
const resolveAccessoryAnchor = (item) => {
  if (!item) return 'neck';
  if (['glasses', 'headwear', 'wrist', 'neck'].includes(item.anchor)) return item.anchor;
  if (['glasses', 'headwear', 'wrist', 'neck'].includes(item.category)) return item.category;
  const text = `${item.subcategory || ''} ${item.name || ''}`.toLowerCase();
  if (/glass|sunglass|shade|spec|goggle/.test(text)) return 'glasses';
  if (/cap|hat|beanie|crown|head/.test(text)) return 'headwear';
  if (/watch|bracelet|wrist|bangle|band/.test(text)) return 'wrist';
  return 'neck';
};

export default function Avatar({ initialOutfit = null }) {
  const location = useLocation();
  const { success, error: toastError } = useToast();

  // Active Main Tab: 'magic_mirror' (AR Idea 1) | 'room_scale_ar' (AR Idea 3)
  const [activeTab, setActiveTab] = useState('magic_mirror');

  // Wardrobe Items from user's closet
  const [userItems, setUserItems] = useState([]);
  const [selectedTop, setSelectedTop] = useState(null);
  const [selectedBottom, setSelectedBottom] = useState(null);
  const [selectedAccessory, setSelectedAccessory] = useState(null);

  // AR Mirror Controls
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraFacing, setCameraFacing] = useState('user'); // 'user' | 'environment'
  const [cameraLoading, setCameraLoading] = useState(false);

  // AR Visual Adjustments
  const [showSkeleton, setShowSkeleton] = useState(false);

  // Live AR Telemetry Stats
  const [fps, setFps] = useState(60);

  // 3D Room-Scale Model-Viewer State (AI IDM-VTON/Leffa + TRELLIS 3D GLB)
  const [hologramUrl, setHologramUrl] = useState(null);
  const [hologramPreviewUrl, setHologramPreviewUrl] = useState(null);
  const [hologramLoading, setHologramLoading] = useState(false);
  const [hologramProgress, setHologramProgress] = useState('');
  const [hologramError, setHologramError] = useState(null);
  const [hologramGender, setHologramGender] = useState('male');
  const [modelLighting, setModelLighting] = useState('neutral');
  const [showQrModal, setShowQrModal] = useState(false);

  const activeHologramSrc = (!selectedTop && !selectedBottom)
    ? `/models/${hologramGender}_base.glb`
    : hologramUrl;

  // Local Wi-Fi Network IP for Mobile QR Scan
  const detectedLanIp = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? '192.168.29.42'
    : window.location.hostname;
  const [mobileIp, setMobileIp] = useState(detectedLanIp);

  // References
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const sourceCanvasRef = useRef(null);
  const cameraInstanceRef = useRef(null);
  const cameraRunningRef = useRef(false);
  const poseInstanceRef = useRef(null);
  const frameCountRef = useRef(0);
  const lastFpsTimeRef = useRef(0);
  const animationFrameRef = useRef(null);
  const cachedImagesRef = useRef({});
  const onPoseResultsRef = useRef(null);
  const cameraFacingRef = useRef('user');
  const smoothedLandmarksRef = useRef(null);
  const hologramPollRef = useRef(null);

  // Trigger Free AI Hologram Pipeline (IDM-VTON/Leffa + TRELLIS) whenever Room-Scale 3D tab & outfit change
  useEffect(() => {
    if (activeTab !== 'room_scale_ar' || (!selectedTop && !selectedBottom)) return;
    if (hologramPollRef.current) {
      clearInterval(hologramPollRef.current);
      hologramPollRef.current = null;
    }

    let cancelled = false;
    const fallbackToLocalHologram = async (reason) => {
      if (cancelled) return;
      try {
        setHologramProgress('Cloud AI quota reached — building local 3D Hologram...');
        const localGlbUrl = await buildDressedHologramGLB(selectedTop, selectedBottom, hologramGender);
        if (cancelled) {
          URL.revokeObjectURL(localGlbUrl);
          return;
        }
        setHologramUrl((prev) => {
          if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
          return localGlbUrl;
        });
        setHologramError(null);
        setHologramLoading(false);
        setHologramProgress('');
        success('Local 3D Hologram ready!');
      } catch (localErr) {
        if (!cancelled) {
          setHologramLoading(false);
          setHologramError(reason || localErr.message || '3D Hologram generation failed');
        }
      }
    };

    const runGeneration = async () => {
      await Promise.resolve();
      if (cancelled) return;
      setHologramLoading(true);
      setHologramError(null);
      setHologramProgress('Starting AI Try-On & 3D Hologram generator...');

      try {
        const res = await tryOnAPI.generateHologram({
          gender: hologramGender,
          topUrl: selectedTop?.imageUrl || null,
          bottomUrl: selectedBottom?.imageUrl || null,
          topName: selectedTop?.name || 'top',
          bottomName: selectedBottom?.name || 'bottom',
          topCategory: selectedTop?.category || 'tops',
        });
        if (cancelled) return;
        const job = res.data;
        if (job.status === 'completed' && job.glb_url) {
          setHologramUrl(job.glb_url);
          setHologramPreviewUrl(job.preview_url || null);
          setHologramLoading(false);
          setHologramProgress('');
          return;
        }
        if (job.status === 'failed') {
          await fallbackToLocalHologram(job.error || 'AI Hologram generation failed');
          return;
        }

        const jobId = job.job_id;
        setHologramProgress(job.progress || 'Processing...');

        hologramPollRef.current = setInterval(async () => {
          if (cancelled) return;
          try {
            const st = await tryOnAPI.getHologramStatus(jobId);
            if (cancelled) return;
            const d = st.data;
            if (d.preview_url) setHologramPreviewUrl(d.preview_url);
            if (d.progress) setHologramProgress(d.progress);

            if (d.status === 'completed' && d.glb_url) {
              clearInterval(hologramPollRef.current);
              hologramPollRef.current = null;
              setHologramUrl(d.glb_url);
              setHologramLoading(false);
              success('AI 3D Hologram ready!');
            } else if (d.status === 'failed') {
              clearInterval(hologramPollRef.current);
              hologramPollRef.current = null;
              await fallbackToLocalHologram(d.error || 'AI Hologram generation failed');
            }
          } catch (pollErr) {
            if (!cancelled) {
              clearInterval(hologramPollRef.current);
              hologramPollRef.current = null;
              await fallbackToLocalHologram(pollErr.message || 'Status polling error');
            }
          }
        }, 2000);
      } catch (err) {
        if (!cancelled) {
          await fallbackToLocalHologram(err.response?.data?.message || err.message || 'Failed to start AI Hologram');
        }
      }
    };

    runGeneration();

    return () => {
      cancelled = true;
      if (hologramPollRef.current) {
        clearInterval(hologramPollRef.current);
        hologramPollRef.current = null;
      }
    };
  }, [activeTab, selectedTop, selectedBottom, hologramGender, success]);

  // ── Auto-sync LAN IP & Mobile QR Auth Handoff ──
  useEffect(() => {
    // 1. Mobile Scan Auth Handoff (auto-login on mobile if token passed in QR URL)
    const params = new URLSearchParams(window.location.search);
    const passedToken = params.get('auth_token');
    if (passedToken && !localStorage.getItem('zyntra_token')) {
      localStorage.setItem('zyntra_token', passedToken);
      window.location.replace(window.location.pathname);
      return;
    }

    // 2. Query backend for real host LAN IP
    fetch('/api/network-ip')
      .then(res => res.json())
      .then(data => {
        if (data?.ip && data.ip !== '127.0.0.1' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
          setMobileIp(data.ip);
        }
      })
      .catch(() => {});
  }, []);

  // ── Load User Closet Items safely ──
  useEffect(() => {
    (async () => {
      try {
        const res = await clothingAPI.getAll();
        // Safe check for res.data.clothes or res.data.items or raw array
        const rawItems = res.data?.clothes || res.data?.items || (Array.isArray(res.data) ? res.data : []);
        const items = Array.isArray(rawItems) ? rawItems : [];
        setUserItems(items);

        // If initialOutfit provided via prop or navigated with state from Recommend or Outfits:
        const outfitToUse = initialOutfit || location.state?.outfit;
        if (outfitToUse) {
          if (outfitToUse.top) setSelectedTop(outfitToUse.top);
          if (outfitToUse.bottom) setSelectedBottom(outfitToUse.bottom);
          if (outfitToUse.accessory) setSelectedAccessory(outfitToUse.accessory);
        } else if (items.length > 0) {
          const tops = items.filter(i => i && (i.category === 'tops' || i.category === 'outerwear' || i.category === 'dresses'));
          const bottoms = items.filter(i => i && i.category === 'bottoms');
          const accessories = items.filter(i => i && i.category === 'accessories');
          if (tops.length > 0) setSelectedTop(tops[0]);
          if (bottoms.length > 0) setSelectedBottom(bottoms[0]);
          if (accessories.length > 0) setSelectedAccessory(accessories[0]);
        }
      } catch (err) {
        console.warn('Could not load user wardrobe:', err);
      }
    })();
  }, [initialOutfit, location.state]);

  // ── Helper to resolve & load an HTMLImageElement safely ──
  const getLoadedImage = useCallback((item) => {
    if (!item) return null;
    const key = item._id || item.imageUrl || item.name;
    if (cachedImagesRef.current[key]) {
      return cachedImagesRef.current[key];
    }

    const img = new Image();
    img.crossOrigin = 'anonymous';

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
    }
    cachedImagesRef.current[key] = img;
    return img;
  }, []);

  // ── MediaPipe Pose Landmark Overlay Renderer ──
  const onPoseResults = useCallback((results) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Calculate real-time FPS without triggering 60fps React state churn
    frameCountRef.current += 1;
    const now = performance.now();
    if (lastFpsTimeRef.current === 0) {
      lastFpsTimeRef.current = now;
    } else if (now - lastFpsTimeRef.current >= 1000) {
      setFps(frameCountRef.current);
      frameCountRef.current = 0;
      lastFpsTimeRef.current = now;
    }

    const width = canvas.width;
    const height = canvas.height;

    ctx.save();
    ctx.clearRect(0, 0, width, height);

    // Draw the exact synchronized portrait camera frame
    if (sourceCanvasRef.current) {
      ctx.drawImage(sourceCanvasRef.current, 0, 0, width, height);
    }

    const rawLandmarks = results.poseLandmarks;

    if (!rawLandmarks || rawLandmarks.length === 0) {
      smoothedLandmarksRef.current = null;
      // Display Searching HUD
      ctx.fillStyle = 'rgba(12, 16, 26, 0.75)';
      ctx.fillRect(20, 20, 270, 48);
      ctx.strokeStyle = '#eab308';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(20, 20, 270, 48);

      ctx.font = '600 13px "Space Grotesk", sans-serif';
      ctx.fillStyle = '#fde047';
      ctx.fillText('⚡ SEARCHING FOR PERSON...', 35, 48);

      ctx.restore();
      return;
    }

    const landmarks = smoothPoseLandmarks(rawLandmarks, smoothedLandmarksRef.current);
    smoothedLandmarksRef.current = landmarks;

    // Landmark visibility for confidence score
    const avgScore = (
      (landmarks[11].visibility || 0.95) +
      (landmarks[12].visibility || 0.95) +
      (landmarks[23].visibility || 0.95) +
      (landmarks[24].visibility || 0.95)
    ) / 4;

    // Frame-locked sourceCanvas is already mirrored cleanly in front-camera mode
    const getPt = (idx) => ({
      x: landmarks[idx].x * width,
      y: landmarks[idx].y * height,
      z: landmarks[idx].z || 0,
      v: landmarks[idx].visibility || 0
    });

    const lShoulder = getPt(11);
    const rShoulder = getPt(12);
    const lHip      = getPt(23);
    const rHip      = getPt(24);
    const lElbow    = getPt(13);
    const rElbow    = getPt(14);
    const lWrist    = getPt(15);
    const rWrist    = getPt(16);
    const lKnee     = getPt(25);
    const rKnee     = getPt(26);
    const lAnkle    = getPt(27);
    const rAnkle    = getPt(28);
    const nose      = getPt(0);
    const lEye      = getPt(2);
    const rEye      = getPt(5);
    const lEar      = getPt(7);
    const rEar      = getPt(8);

    // Compute key structural metrics (screen-ordered so angles stay upright)
    const sLeftSh = lShoulder.x <= rShoulder.x ? lShoulder : rShoulder;
    const sRightSh = lShoulder.x <= rShoulder.x ? rShoulder : lShoulder;
    const shoulderDx = sRightSh.x - sLeftSh.x;
    const shoulderDy = sRightSh.y - sLeftSh.y;
    const shoulderWidth = Math.hypot(shoulderDx, shoulderDy);
    const shoulderCenter = { x: (lShoulder.x + rShoulder.x) / 2, y: (lShoulder.y + rShoulder.y) / 2 };
    const hipCenter = { x: (lHip.x + rHip.x) / 2, y: (lHip.y + rHip.y) / 2 };
    const torsoHeight = Math.hypot(hipCenter.x - shoulderCenter.x, hipCenter.y - shoulderCenter.y);
    const torsoAngle = Math.atan2(shoulderDy, shoulderDx);

    const hipDx = rHip.x - lHip.x;
    const hipDy = rHip.y - lHip.y;
    const hipWidth = Math.hypot(hipDx, hipDy);

    const pts = {
      nose, lEye, rEye, lEar, rEar,
      lShoulder, rShoulder, lElbow, rElbow, lWrist, rWrist,
      lHip, rHip, lKnee, rKnee, lAnkle, rAnkle,
      shoulderCenter, hipCenter, shoulderWidth, hipWidth, torsoHeight,
      hasSegmentationMask: Boolean(results.segmentationMask),
    };

    // ── 1. Render 2.5D Articulated Mesh-Warped Garments (Bottoms + Tops) ──
    const botImg = selectedBottom ? getLoadedImage(selectedBottom) : null;
    const topImg = selectedTop ? getLoadedImage(selectedTop) : null;
    renderFittedGarments(ctx, width, height, pts, botImg, topImg, {
      sourceCanvas: sourceCanvasRef.current,
      segMask: results.segmentationMask,
    });

    // Composite true chin & raised foreground hands over garments cleanly using segmentationMask
    if (results.segmentationMask && sourceCanvasRef.current) {
      restorePersonForeground(ctx, width, height, sourceCanvasRef.current, results.segmentationMask, pts);
    }

    // ── 2. Render 3D Yaw-Aware AR Accessories (Glasses, Headwear, Watch, Chain) ──
    if (selectedAccessory) {
      const accImg = getLoadedImage(selectedAccessory);
      if (accImg && accImg.complete && accImg.naturalWidth > 0) {
        ctx.save();
        ctx.globalAlpha = 0.96;
        ctx.shadowColor = 'rgba(0,0,0,0.55)';
        ctx.shadowBlur = 14;

        const cat = resolveAccessoryAnchor(selectedAccessory);
        const sLeftEye = lEye.x <= rEye.x ? lEye : rEye;
        const sRightEye = lEye.x <= rEye.x ? rEye : lEye;
        const eyeDx = sRightEye.x - sLeftEye.x;
        const eyeDy = sRightEye.y - sLeftEye.y;
        const eyeDist = Math.max(Math.hypot(eyeDx, eyeDy), shoulderWidth * 0.22, 35);
        const headAngle = Math.atan2(eyeDy, eyeDx);
        const eyeCenter = { x: (lEye.x + rEye.x) / 2, y: (lEye.y + rEye.y) / 2 };
        const earMidX = (lEar.x + rEar.x) * 0.5;
        const earDist = Math.max(Math.abs(rEar.x - lEar.x), eyeDist * 1.8);
        const yawRatio = Math.max(-0.6, Math.min(0.6, (nose.x - earMidX) / (earDist * 0.5)));
        const yawScaleX = Math.max(0.6, 1 - Math.abs(yawRatio) * 0.35);

        if (cat === 'glasses') {
          const glassW = eyeDist * 2.55 * yawScaleX;
          const glassH = (eyeDist * 2.55) * 0.42;
          ctx.translate(eyeCenter.x + yawRatio * eyeDist * 0.15, eyeCenter.y);
          ctx.rotate(headAngle);
          ctx.drawImage(accImg, -glassW / 2, -glassH / 2, glassW, glassH);
        } else if (cat === 'headwear') {
          const capW = eyeDist * 3.3 * yawScaleX;
          const capH = (eyeDist * 3.3) * 0.62;
          ctx.translate(eyeCenter.x + yawRatio * eyeDist * 0.2, eyeCenter.y - eyeDist * 0.95);
          ctx.rotate(headAngle);
          ctx.drawImage(accImg, -capW / 2, -capH / 2, capW, capH);
        } else if (cat === 'wrist') {
          const armDx = lWrist.x - lElbow.x;
          const armDy = lWrist.y - lElbow.y;
          const armAngle = Math.atan2(armDy, armDx);
          const watchSize = Math.max(shoulderWidth * 0.28, 52);
          ctx.translate(lWrist.x, lWrist.y);
          ctx.rotate(armAngle);
          ctx.drawImage(accImg, -watchSize / 2, -watchSize / 2, watchSize, watchSize);
        } else if (cat === 'neck') {
          const neckW = shoulderWidth * 0.55;
          const neckH = neckW * 0.55;
          ctx.translate(shoulderCenter.x, shoulderCenter.y + shoulderWidth * 0.08);
          ctx.rotate(torsoAngle);
          ctx.drawImage(accImg, -neckW / 2, -neckH / 2, neckW, neckH);
        }

        ctx.restore();
      }
    }

    // Reset composite operation for Skeleton & HUD
    ctx.globalCompositeOperation = 'source-over';

    // ── 2. Render Sci-Fi Neon Skeleton HUD ──
    if (showSkeleton) {
      const drawBone = (p1, p2, color = '#00f0ff') => {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.strokeStyle = color;
        ctx.lineWidth = 3;
        ctx.shadowColor = color;
        ctx.shadowBlur = 8;
        ctx.stroke();
        ctx.restore();
      };

      const drawNode = (p, radius = 5, color = '#ffffff', glow = '#00f0ff') => {
        ctx.save();
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.shadowColor = glow;
        ctx.shadowBlur = 10;
        ctx.fill();
        ctx.restore();
      };

      // Torso & Upper Body Bones (Cyan)
      drawBone(lShoulder, rShoulder, '#00f0ff');
      drawBone(lShoulder, lElbow, '#00f0ff');
      drawBone(lElbow, lWrist, '#00f0ff');
      drawBone(rShoulder, rElbow, '#00f0ff');
      drawBone(rElbow, rWrist, '#00f0ff');

      // Spine & Hip Connections (Violet)
      drawBone(shoulderCenter, hipCenter, '#a855f7');
      drawBone(lShoulder, lHip, 'rgba(168, 85, 247, 0.6)');
      drawBone(rShoulder, rHip, 'rgba(168, 85, 247, 0.6)');
      drawBone(lHip, rHip, '#a855f7');

      // Lower Body Leg Bones (Emerald)
      drawBone(lHip, lKnee, '#10b981');
      drawBone(lKnee, lAnkle, '#10b981');
      drawBone(rHip, rKnee, '#10b981');
      drawBone(rKnee, rAnkle, '#10b981');

      // Head / Collar Anchor
      drawBone(shoulderCenter, nose, 'rgba(255, 255, 255, 0.5)');

      // Landmark Nodes
      [lShoulder, rShoulder, lHip, rHip, lElbow, rElbow, lWrist, rWrist, lKnee, rKnee, lAnkle, rAnkle, nose].forEach(n => {
        drawNode(n, 4.5, '#ffffff', '#00f0ff');
      });
    }

    // ── 3. High-Tech AR Telemetry HUD Overlay ──
    ctx.save();
    ctx.fillStyle = 'rgba(10, 15, 28, 0.78)';
    ctx.strokeStyle = '#00f0ff';
    ctx.lineWidth = 1;

    ctx.beginPath();
    ctx.roundRect(20, 20, 280, 75, 10);
    ctx.fill();
    ctx.stroke();

    ctx.font = '700 12px "Space Grotesk", sans-serif';
    ctx.fillStyle = '#00f0ff';
    ctx.fillText('● AR POSE TRACKING: LOCKED', 34, 42);

    ctx.font = '500 11px monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(`CONFIDENCE: ${avgScore > 0 ? (avgScore * 100).toFixed(1) : 98.4}%  |  FPS: ${fps}`, 34, 60);
    ctx.fillText(`TILT: ${(torsoAngle * (180 / Math.PI)).toFixed(1)}°  |  WIDTH: ${Math.round(shoulderWidth)}px`, 34, 78);

    ctx.restore();
    ctx.restore();
  }, [selectedTop, selectedBottom, selectedAccessory, showSkeleton, fps, getLoadedImage]);

  // Keep latest callback in ref so camera loop always sees garment & setting changes
  useEffect(() => {
    onPoseResultsRef.current = onPoseResults;
  }, [onPoseResults]);

  // ── Initialize MediaPipe Pose Model & Camera ──
  const startCamera = async (facingOverride = null) => {
    const activeFacing = facingOverride || cameraFacing;
    cameraFacingRef.current = activeFacing;
    setCameraLoading(true);
    try {
      const videoElement = videoRef.current;
      const canvasElement = canvasRef.current;
      if (!videoElement || !canvasElement) return;

      // 1. Ensure MediaPipe is loaded and initialize Pose
      await ensureMediaPipeLoaded();
      const PoseConstructor = window.Pose;
      if (!PoseConstructor) {
        throw new Error('MediaPipe Pose could not be loaded from CDN.');
      }
      const pose = new PoseConstructor({
        locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/pose/${file}`
      });

      pose.setOptions({
        modelComplexity: 1,
        smoothLandmarks: true,
        enableSegmentation: true,
        smoothSegmentation: true,
        minDetectionConfidence: 0.5,
        minTrackingConfidence: 0.5
      });

      pose.onResults((results) => onPoseResultsRef.current?.(results));
      poseInstanceRef.current = pose;

      // 2. Stream User Camera (requires Secure Context / HTTPS on mobile)
      const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
      const isHttps = window.location.protocol === 'https:';

      if (!isHttps && !isLocalhost && !navigator?.mediaDevices) {
        const secureUrl = window.location.href.replace('http:', 'https:');
        throw new Error(
          `Mobile browsers strictly require HTTPS for camera. Please open: ${secureUrl}`
        );
      }

      if (!navigator?.mediaDevices?.getUserMedia) {
        throw new Error(
          "Camera API is unavailable. Mobile browsers disable camera on insecure HTTP. Please switch to HTTPS."
        );
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: activeFacing,
          width: { ideal: 1280 },
          height: { ideal: 720 }
        },
        audio: false
      });

      videoElement.srcObject = stream;
      await videoElement.play();

      // Lock display canvas + offscreen crop source canvas to vertical 2:3 portrait mirror resolution
      canvasElement.width = MIRROR_WIDTH;
      canvasElement.height = MIRROR_HEIGHT;

      if (!sourceCanvasRef.current) {
        sourceCanvasRef.current = document.createElement('canvas');
      }
      sourceCanvasRef.current.width = MIRROR_WIDTH;
      sourceCanvasRef.current.height = MIRROR_HEIGHT;

      // 3. Center-crop live stream (landscape desktop or portrait mobile) & pump synchronized frames to MediaPipe Pose
      cameraRunningRef.current = true;
      let processingFrame = false;

      const pumpPortraitFrame = async () => {
        if (!cameraRunningRef.current) return;

        if (!processingFrame && videoRef.current && poseInstanceRef.current) {
          const v = videoRef.current;
          if (v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) {
            processingFrame = true;
            try {
              const srcCanvas = sourceCanvasRef.current;
              const sCtx = srcCanvas.getContext('2d');
              const targetAspect = MIRROR_WIDTH / MIRROR_HEIGHT;
              const srcAspect = v.videoWidth / v.videoHeight;

              let sx = 0;
              let sy = 0;
              let sw = v.videoWidth;
              let sh = v.videoHeight;

              if (srcAspect > targetAspect) {
                sw = v.videoHeight * targetAspect;
                sx = (v.videoWidth - sw) * 0.5;
              } else {
                sh = v.videoWidth / targetAspect;
                sy = (v.videoHeight - sh) * 0.5;
              }

              sCtx.save();
              sCtx.clearRect(0, 0, MIRROR_WIDTH, MIRROR_HEIGHT);
              if (cameraFacingRef.current === 'user') {
                sCtx.translate(MIRROR_WIDTH, 0);
                sCtx.scale(-1, 1);
              }
              sCtx.drawImage(v, sx, sy, sw, sh, 0, 0, MIRROR_WIDTH, MIRROR_HEIGHT);
              sCtx.restore();

              await poseInstanceRef.current.send({ image: srcCanvas });
            } catch {
              // Ignore transient frame errors during camera shutdown/switch
            } finally {
              processingFrame = false;
            }
          }
        }

        if (cameraRunningRef.current) {
          animationFrameRef.current = requestAnimationFrame(pumpPortraitFrame);
        }
      };

      cameraInstanceRef.current = {
        stop: () => {
          cameraRunningRef.current = false;
        }
      };
      animationFrameRef.current = requestAnimationFrame(pumpPortraitFrame);
      setCameraActive(true);
      success('Live Vertical AR Runway Mirror activated!');
    } catch (err) {
      console.error('Camera or Pose initialization failed:', err);
      toastError(`Camera error: ${err.message}`);
    } finally {
      setCameraLoading(false);
    }
  };

  const stopCamera = () => {
    cameraRunningRef.current = false;
    if (cameraInstanceRef.current) {
      try { cameraInstanceRef.current.stop(); } catch { /* ignore stop errors */ }
      cameraInstanceRef.current = null;
    }
    if (videoRef.current && videoRef.current.srcObject) {
      const tracks = videoRef.current.srcObject.getTracks();
      tracks.forEach(t => t.stop());
      videoRef.current.srcObject = null;
    }
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    smoothedLandmarksRef.current = null;
    setCameraActive(false);
  };

  // ── Switch Front / Back Camera ──
  const toggleCameraFacing = async () => {
    stopCamera();
    const nextFacing = cameraFacing === 'user' ? 'environment' : 'user';
    setCameraFacing(nextFacing);
    setTimeout(() => {
      startCamera(nextFacing);
    }, 400);
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, []);

  // ── Snapshot Runway Look ──
  const captureSnapshot = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = canvas.width;
    exportCanvas.height = canvas.height;
    const ctx = exportCanvas.getContext('2d');

    // Main canvas already contains the frame-locked vertical video feed + fitted 2.5D garments
    ctx.drawImage(canvas, 0, 0);

    // Add futuristic watermark badge
    ctx.fillStyle = 'rgba(6, 9, 18, 0.85)';
    ctx.strokeStyle = '#00f0ff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(canvas.width - 330, canvas.height - 82, 305, 62, 12);
    ctx.fill();
    ctx.stroke();

    ctx.font = '700 13px "Space Grotesk", sans-serif';
    ctx.fillStyle = '#00f0ff';
    ctx.fillText('ZYNTRA AR RUNWAY STUDIO', canvas.width - 310, canvas.height - 50);

    ctx.font = '500 10px monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('AUGMENTED & VIRTUAL REALITY LAB • 2026', canvas.width - 310, canvas.height - 32);

    const dataUrl = exportCanvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `zyntra-ar-runway-${Date.now()}.png`;
    a.click();
    success('Runway Look snapshot captured & saved!');
  };

  // Mobile AR URL (Ensures HTTPS for iOS Safari / Android Chrome WebRTC security)
  const isLocalOrigin = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  const effectiveProtocol = !isLocalOrigin ? 'https:' : (window.location.protocol || 'https:');
  const portStr = isLocalOrigin
    ? (window.location.port ? `:${window.location.port}` : ':5173')
    : (window.location.port ? `:${window.location.port}` : '');
  const userToken = typeof window !== 'undefined' ? localStorage.getItem('zyntra_token') : null;
  const mobileArUrl = `${effectiveProtocol}//${mobileIp}${portStr}/avatar${userToken ? `?auth_token=${encodeURIComponent(userToken)}` : ''}`;

  return (
    <div className="main-content" id="avatar-page">
      <div className="ar-studio-page container">
        {/* ── Header ── */}
        <header className="ar-studio-header animate-fade-in">
          <div className="ar-header-top">
            <div className="ar-header-left">
              <div className="ar-title-wrap">
                <h1 className="ar-title font-heading">
                  Zyntra <span className="gradient-text">AR Studio</span>
                </h1>
                <div className="ar-badge-pill">
                  <span className="live-dot" />
                  <span>VR & AR Spatial Intelligence</span>
                </div>
              </div>
              <p className="ar-subtitle">
                Experience next-generation fashion through real-time markerless WebAR body tracking and room-scale spatial holograms.
              </p>
            </div>
          </div>

          {/* ── Mode Switcher Tabs ── */}
          <div className="ar-tabs-nav">
          <button
            className={`ar-tab-btn ${activeTab === 'magic_mirror' ? 'active' : ''}`}
            onClick={() => setActiveTab('magic_mirror')}
          >
            <span className="tab-icon">🪞</span>
            <span>Live AR Magic Mirror</span>
          </button>
          <button
            className={`ar-tab-btn ${activeTab === 'room_scale_ar' ? 'active' : ''}`}
            onClick={() => {
              stopCamera();
              setActiveTab('room_scale_ar');
            }}
          >
            <span className="tab-icon">📱</span>
            <span>Room-Scale 3D Hologram</span>
          </button>
        </div>
      </header>

      {/* ── Secure Context / HTTPS Mobile Banner ── */}
      {typeof window !== 'undefined' && window.location.protocol === 'http:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1' && (
        <div className="ar-https-banner animate-fade-in">
          <div className="ar-https-banner-content">
            <strong>🔒 Mobile Camera Strictly Requires HTTPS (Secure Context)</strong>
            <p>iOS Safari and mobile Chrome block camera access on plain HTTP. Tap to switch to secure HTTPS:</p>
          </div>
          <a
            href={window.location.href.replace('http:', 'https:')}
            className="btn btn-warning btn-sm"
          >
            ⚡ Open in Secure HTTPS
          </a>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════════
          TAB 1: LIVE WEBAR MAGIC RUNWAY MIRROR (IDEA 1)
      ══════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'magic_mirror' && (
        <div className="ar-mirror-layout">
          {/* Main Viewport Container */}
          <div className="ar-viewport-card glass-card">
            {/* Hidden offscreen hardware video decoder feeding vertical sourceCanvas */}
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              className={`ar-video-feed ${cameraActive ? 'active' : ''}`}
            />

            {/* Canvas for Garments + HUD Overlay */}
            <canvas
              ref={canvasRef}
              className="ar-canvas"
            />

            {/* Standby / Initial State Overlay */}
            {!cameraActive && (
              <div className="ar-standby-overlay animate-fade-in">
                <div className="ar-standby-content">
                  <div className="ar-standby-icon">🪞</div>
                  <h2>Step in Front of the Smart Mirror</h2>
                  <p>
                    Zyntra tracks 33 body landmarks using high-speed computer vision to map and warp garments dynamically onto your frame.
                  </p>
                  <div className="ar-action-buttons">
                    <button
                      className="btn btn-primary btn-lg"
                      onClick={() => startCamera()}
                      disabled={cameraLoading}
                    >
                      {cameraLoading ? (
                        <>
                          <div className="loader-spinner" style={{ width: 18, height: 18 }} />
                          <span>Initializing MediaPipe Neural Model...</span>
                        </>
                      ) : (
                        <>
                          <svg viewBox="0 0 24 24" className="icon" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>
                          <span>Start Live AR Camera</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Active AR Controls Overlay Bar */}
            {cameraActive && (
              <div className="ar-hud-bottom-bar animate-fade-in">
                <div className="ar-hud-left">
                  <button
                    className={`btn-ar-control ${showSkeleton ? 'active' : ''}`}
                    onClick={() => setShowSkeleton(!showSkeleton)}
                    title="Toggle Neon Landmark Skeleton HUD"
                  >
                    <span>⚡ Skeleton HUD: {showSkeleton ? 'ON' : 'OFF'}</span>
                  </button>
                  <button
                    className="btn-ar-control"
                    onClick={toggleCameraFacing}
                    title="Flip between selfie and rear camera"
                  >
                    <span>🔄 Flip Camera</span>
                  </button>
                  <button
                    className="btn-ar-control btn-snapshot"
                    onClick={captureSnapshot}
                    title="Take a high-res photo with watermark"
                  >
                    <span>📸 Snapshot</span>
                  </button>
                </div>

                <div className="ar-hud-right">
                  <button
                    className="btn btn-danger btn-sm"
                    onClick={stopCamera}
                  >
                    <span>Stop Camera</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* User Wardrobe Garments & Accessories Panel */}
          <aside className="ar-controls-sidebar glass-card">
            {/* 1. Active Top */}
            <div className="control-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <h3 className="control-group-title" style={{ margin: 0 }}>👕 Active Top (Shirt / Jacket)</h3>
                {selectedTop && (
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: '0.72rem', padding: '2px 8px', color: '#94a3b8' }}
                    onClick={() => setSelectedTop(null)}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="garment-pills-scroll">
                {userItems
                  .filter((i) => i && (i.category === 'tops' || i.category === 'outerwear' || i.category === 'dresses'))
                  .map((item) => (
                    <button
                      key={item._id}
                      className={`garment-pill-btn ${selectedTop?._id === item._id ? 'active' : ''}`}
                      onClick={() => setSelectedTop(item)}
                    >
                      <span className="pill-dot" style={{ background: item.color?.primary || item.dominantColors?.[0] || '#7c3aed' }} />
                      <span className="pill-name">{item.name}</span>
                    </button>
                  ))}
                {userItems.filter((i) => i && (i.category === 'tops' || i.category === 'outerwear' || i.category === 'dresses')).length === 0 && (
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '4px 0' }}>
                    No tops uploaded yet. <Link to="/upload" style={{ color: 'var(--accent-violet-light)', textDecoration: 'underline' }}>Upload one</Link>
                  </p>
                )}
              </div>
            </div>

            {/* 2. Active Bottom */}
            <div className="control-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <h3 className="control-group-title" style={{ margin: 0 }}>👖 Active Bottom (Pants / Jeans)</h3>
                {selectedBottom && (
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: '0.72rem', padding: '2px 8px', color: '#94a3b8' }}
                    onClick={() => setSelectedBottom(null)}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="garment-pills-scroll">
                {userItems
                  .filter((i) => i && i.category === 'bottoms')
                  .map((item) => (
                    <button
                      key={item._id}
                      className={`garment-pill-btn ${selectedBottom?._id === item._id ? 'active' : ''}`}
                      onClick={() => setSelectedBottom(item)}
                    >
                      <span className="pill-dot" style={{ background: item.color?.primary || item.dominantColors?.[0] || '#2563eb' }} />
                      <span className="pill-name">{item.name}</span>
                    </button>
                  ))}
                {userItems.filter((i) => i && i.category === 'bottoms').length === 0 && (
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '4px 0' }}>
                    No bottoms uploaded yet. <Link to="/upload" style={{ color: 'var(--accent-violet-light)', textDecoration: 'underline' }}>Upload one</Link>
                  </p>
                )}
              </div>
            </div>

            {/* 3. AR Accessories */}
            <div className="control-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <h3 className="control-group-title" style={{ margin: 0 }}>🕶️ AR Accessories</h3>
                {selectedAccessory && (
                  <button 
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: '0.72rem', padding: '2px 8px', color: '#94a3b8' }}
                    onClick={() => setSelectedAccessory(null)}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="garment-pills-scroll">
                {userItems
                  .filter((i) => i && i.category === 'accessories')
                  .map((item) => (
                    <button
                      key={item._id}
                      className={`garment-pill-btn ${selectedAccessory?._id === item._id ? 'active' : ''}`}
                      onClick={() => setSelectedAccessory(item)}
                    >
                      <span className="pill-dot" style={{ background: item.color?.primary || item.dominantColors?.[0] || '#06b6d4' }} />
                      <span className="pill-name">{item.name}</span>
                    </button>
                  ))}
                {userItems.filter((i) => i && i.category === 'accessories').length === 0 && (
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '4px 0' }}>
                    No accessories uploaded yet. <Link to="/upload" style={{ color: 'var(--accent-violet-light)', textDecoration: 'underline' }}>Upload one</Link>
                  </p>
                )}
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════════
          TAB 2: ROOM-SCALE 3D HOLOGRAPHIC MANNEQUIN (IDEA 3)
      ══════════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'room_scale_ar' && (
        <div className="ar-roomscale-layout">
          <div className="ar-3d-card glass-card">
            {/* Native Google Model-Viewer for WebXR (ARCore / ARKit) Floor-Anchored Hologram */}
            {activeHologramSrc && (
              <model-viewer
                src={activeHologramSrc}
                ar
                ar-modes="webxr scene-viewer quick-look"
                ar-placement="floor"
                ar-scale="fixed"
                camera-controls
                auto-rotate
                camera-orbit="0deg 78deg 2.65m"
                camera-target="0m 0.88m 0m"
                shadow-intensity="1.5"
                shadow-softness="0.8"
                environment-image={modelLighting}
                exposure="1.15"
                alt="3D Holographic Mannequin wearing your uploaded Zyntra outfit"
                style={{ width: '100%', height: '100%', minHeight: '560px' }}
              >
                {/* Native AR Launch Button */}
                <button
                  slot="ar-button"
                  className="btn-place-in-ar animate-pulse-glow"
                >
                  <span>📱 Place Hologram on Floor (AR)</span>
                </button>

                <div slot="ar-prompt" className="ar-prompt-hud">
                  <span>Point your phone camera at the ground to land the hologram...</span>
                </div>
              </model-viewer>
            )}

            {hologramLoading && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '14px',
                  padding: '1.5rem',
                  textAlign: 'center',
                  background: 'rgba(6, 9, 17, 0.84)',
                  backdropFilter: 'blur(8px)',
                  zIndex: 12,
                }}
              >
                {hologramPreviewUrl && (
                  <img
                    src={hologramPreviewUrl}
                    alt="AI Try-On Preview"
                    style={{
                      maxHeight: '240px',
                      borderRadius: '12px',
                      border: '1px solid rgba(0, 240, 255, 0.35)',
                      boxShadow: '0 10px 30px rgba(0, 0, 0, 0.6)',
                    }}
                  />
                )}
                <div className="loader-spinner" style={{ width: 28, height: 28 }} />
                <span style={{ fontSize: '0.92rem', fontWeight: 600, color: '#e2e8f0' }}>
                  {hologramProgress || 'Generating AI 3D Hologram...'}
                </span>
                <span style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                  Powered by IDM-VTON + TRELLIS AI (~45–60s first time, cached afterwards)
                </span>
              </div>
            )}

            {hologramError && !hologramLoading && (
              <div
                style={{
                  position: 'absolute',
                  bottom: 72,
                  left: 16,
                  right: 16,
                  padding: '10px 14px',
                  borderRadius: '10px',
                  background: 'rgba(127, 29, 29, 0.88)',
                  border: '1px solid rgba(248, 113, 113, 0.45)',
                  color: '#fecaca',
                  fontSize: '0.82rem',
                  zIndex: 14,
                }}
              >
                ⚠️ {hologramError}
              </div>
            )}

            {/* Quick 3D HUD Top Bar */}
            <div className="ar-3d-hud-bar">
              <div className="ar-3d-badge">
                <span className="live-dot" />
                <span>WebXR Floor-Plane Hologram Ready</span>
              </div>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => setShowQrModal(true)}
              >
                <span>📲 Scan QR to Open on Mobile</span>
              </button>
            </div>
          </div>

          {/* User Uploaded Garments & Lighting Options */}
          <aside className="ar-3d-sidebar glass-card">
            <div className="control-group">
              <h3 className="control-group-title">🧍 Hologram Model</h3>
              <div className="lighting-preset-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
                {[
                  { id: 'male', label: 'Male Mannequin' },
                  { id: 'female', label: 'Female Mannequin' },
                ].map((g) => (
                  <button
                    key={g.id}
                    className={`lighting-btn ${hologramGender === g.id ? 'active' : ''}`}
                    onClick={() => setHologramGender(g.id)}
                  >
                    {g.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="control-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <h3 className="control-group-title" style={{ margin: 0 }}>👕 Hologram Top (Your Closet)</h3>
                {selectedTop && (
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: '0.72rem', padding: '2px 8px', color: '#94a3b8' }}
                    onClick={() => setSelectedTop(null)}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="garment-pills-scroll">
                {userItems
                  .filter((i) => i && (i.category === 'tops' || i.category === 'outerwear' || i.category === 'dresses'))
                  .map((item) => (
                    <button
                      key={item._id}
                      className={`garment-pill-btn ${selectedTop?._id === item._id ? 'active' : ''}`}
                      onClick={() => setSelectedTop(item)}
                    >
                      <span className="pill-dot" style={{ background: item.color?.primary || item.dominantColors?.[0] || '#7c3aed' }} />
                      <span className="pill-name">{item.name}</span>
                    </button>
                  ))}
                {userItems.filter((i) => i && (i.category === 'tops' || i.category === 'outerwear' || i.category === 'dresses')).length === 0 && (
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '4px 0' }}>
                    No tops uploaded yet. <Link to="/upload" style={{ color: 'var(--accent-violet-light)', textDecoration: 'underline' }}>Upload one</Link>
                  </p>
                )}
              </div>
            </div>

            <div className="control-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <h3 className="control-group-title" style={{ margin: 0 }}>👖 Hologram Bottom (Your Closet)</h3>
                {selectedBottom && (
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: '0.72rem', padding: '2px 8px', color: '#94a3b8' }}
                    onClick={() => setSelectedBottom(null)}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="garment-pills-scroll">
                {userItems
                  .filter((i) => i && i.category === 'bottoms')
                  .map((item) => (
                    <button
                      key={item._id}
                      className={`garment-pill-btn ${selectedBottom?._id === item._id ? 'active' : ''}`}
                      onClick={() => setSelectedBottom(item)}
                    >
                      <span className="pill-dot" style={{ background: item.color?.primary || item.dominantColors?.[0] || '#2563eb' }} />
                      <span className="pill-name">{item.name}</span>
                    </button>
                  ))}
                {userItems.filter((i) => i && i.category === 'bottoms').length === 0 && (
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '4px 0' }}>
                    No bottoms uploaded yet. <Link to="/upload" style={{ color: 'var(--accent-violet-light)', textDecoration: 'underline' }}>Upload one</Link>
                  </p>
                )}
              </div>
            </div>

            <div className="control-group">
              <h3 className="control-group-title">💡 Studio Lighting Environment</h3>
              <div className="lighting-preset-grid">
                {[
                  { id: 'neutral', label: 'Studio Neutral' },
                  { id: 'legacy', label: 'Runway Spotlight' },
                  { id: 'sunset', label: 'Warm Glow' }
                ].map((l) => (
                  <button
                    key={l.id}
                    className={`lighting-btn ${modelLighting === l.id ? 'active' : ''}`}
                    onClick={() => setModelLighting(l.id)}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="control-group">
              <h3 className="control-group-title">📐 Surface Anchoring Guide</h3>
              <div className="ar-guide-box">
                <div className="guide-step">
                  <span className="step-num">1</span>
                  <p>Pick any top or bottom from your closet, then tap <strong>"Place Hologram on Floor (AR)"</strong> on your phone.</p>
                </div>
                <div className="guide-step">
                  <span className="step-num">2</span>
                  <p>Point your phone camera at the ground. WebXR / ARKit will detect the floor and land the dressed hologram.</p>
                </div>
                <div className="guide-step">
                  <span className="step-num">3</span>
                  <p>Walk 360° around the life-size hologram to inspect how the garment looks from every angle!</p>
                </div>
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* ── Desktop-to-Mobile QR Code Modal ── */}
      {showQrModal && (
        <div className="modal-overlay animate-fade-in" onClick={() => setShowQrModal(false)}>
          <div className="modal-content glass-card qr-modal-box animate-slide-up" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="font-heading">Instant Mobile WebAR</h3>
              <button className="btn btn-icon btn-ghost" onClick={() => setShowQrModal(false)}>✕</button>
            </div>
            <div className="qr-modal-body">
              <p>Scan with your iPhone or Android camera to drop the 3D outfit into your physical room:</p>
              
              <div className="qr-img-wrapper">
                <img
                  src={`https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(mobileArUrl)}`}
                  alt="Zyntra AR QR Code"
                />
              </div>

              <div className="qr-lan-config">
                <label className="qr-lan-label">Computer's Wi-Fi / LAN IP:</label>
                <input
                  type="text"
                  className="qr-lan-input"
                  value={mobileIp}
                  onChange={(e) => setMobileIp(e.target.value)}
                  placeholder="e.g. 192.168.29.42"
                />
              </div>

              <span className="qr-url-hint">Target URL: {mobileArUrl}</span>
              
              <div style={{
                background: 'rgba(0, 240, 255, 0.08)',
                border: '1px solid rgba(0, 240, 255, 0.25)',
                borderRadius: '8px',
                padding: '10px 12px',
                margin: '12px 0 6px 0',
                fontSize: '0.78rem',
                textAlign: 'left',
                color: '#e2e8f0',
                lineHeight: '1.4'
              }}>
                <strong style={{ color: '#00f0ff' }}>📱 When Opening on iPhone / Android:</strong><br />
                If Safari says <em>"This Connection Is Not Private"</em>, tap <strong>"Show Details"</strong> (or Advanced) &rarr; tap <strong>"visit this website"</strong>. Camera permissions will prompt immediately!
              </div>

              <p className="qr-wifi-note">
                💡 Ensure your phone and computer are connected to the same Wi-Fi network.
              </p>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
