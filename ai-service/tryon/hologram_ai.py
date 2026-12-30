"""
Zyntra Free AI Hologram Pipeline
=================================
1. Stage 1 (Photorealistic Try-On): yisol/IDM-VTON + franciszzj/Leffa (free HuggingFace ZeroGPU)
2. Stage 2 (Image-to-3D GLB Mesh): trellis-community/TRELLIS (free HuggingFace ZeroGPU)
3. Floor-plane normalization: scales GLB to 1.72m life-size with minY = 0.000 for WebXR floor landing.
4. Disk cache in server/uploads/holograms/ for instant 0ms repeat loads & mobile AR compatibility.
"""

import hashlib
import io
import json
import os
import shutil
import struct
import threading
import time
import urllib.request
import uuid
from pathlib import Path
from PIL import Image
from gradio_client import Client, handle_file

ROOT_DIR = Path(__file__).resolve().parent.parent.parent
MODELS_DIR = ROOT_DIR / "VirtualTryOn" / "models"
UPLOADS_DIR = ROOT_DIR / "server" / "uploads"
HOLOGRAMS_DIR = UPLOADS_DIR / "holograms"
HOLOGRAMS_DIR.mkdir(parents=True, exist_ok=True)

_jobs_lock = threading.Lock()
_hologram_jobs: dict[str, dict] = {}


def _set_job(job_id: str, **updates):
    with _jobs_lock:
        if job_id in _hologram_jobs:
            _hologram_jobs[job_id].update(updates)


def get_hologram_job(job_id: str) -> dict | None:
    with _jobs_lock:
        job = _hologram_jobs.get(job_id)
        return dict(job) if job else None


def _resolve_garment_to_white_png(url_or_path: str, out_dir: Path, tag: str) -> str:
    """Resolve a /uploads/... or http(s)://... image and flatten alpha onto crisp white background."""
    if not url_or_path:
        raise ValueError(f"Empty garment path for {tag}")

    raw_bytes = None
    clean = url_or_path.split("?")[0]
    if "/uploads/" in clean:
        rel = clean.split("/uploads/", 1)[1].lstrip("/\\")
        local_file = UPLOADS_DIR / rel
        if local_file.exists():
            raw_bytes = local_file.read_bytes()

    if raw_bytes is None and (clean.startswith("http://") or clean.startswith("https://")):
        req = urllib.request.Request(clean, headers={"User-Agent": "Zyntra-AI/1.0"})
        with urllib.request.urlopen(req, timeout=15) as r:
            raw_bytes = r.read()

    if raw_bytes is None:
        candidate = UPLOADS_DIR / clean.lstrip("/\\")
        if candidate.exists():
            raw_bytes = candidate.read_bytes()

    if raw_bytes is None:
        raise FileNotFoundError(f"Garment image not found: {url_or_path}")

    img = Image.open(io.BytesIO(raw_bytes)).convert("RGBA")
    bg = Image.new("RGBA", img.size, (255, 255, 255, 255))
    bg.paste(img, mask=img.split()[3])
    rgb = bg.convert("RGB")
    rgb.thumbnail((768, 1024), Image.LANCZOS)

    out_path = str(out_dir / f"{tag}.png")
    rgb.save(out_path, format="PNG")
    return out_path


def _run_idm_vton(person_img_path: str, garment_img_path: str, garment_desc: str) -> str:
    client = Client("yisol/IDM-VTON", verbose=False)
    res = client.predict(
        dict={"background": handle_file(person_img_path), "layers": [], "composite": None},
        garm_img=handle_file(garment_img_path),
        garment_des=garment_desc or "stylish fashion garment",
        is_checked=True,
        is_checked_crop=False,
        denoise_steps=25,
        seed=42,
        api_name="/tryon",
    )
    out = res[0] if isinstance(res, (list, tuple)) else res
    return out["path"] if isinstance(out, dict) else str(out)


def _run_leffa(person_img_path: str, garment_img_path: str, garment_type: str = "upper_body") -> str:
    client = Client("franciszzj/Leffa", verbose=False)
    res = client.predict(
        src_image_path=handle_file(person_img_path),
        ref_image_path=handle_file(garment_img_path),
        ref_acceleration=False,
        step=30,
        scale=2.5,
        seed=42,
        vt_model_type="viton_hd",
        vt_garment_type=garment_type,
        vt_repaint=False,
        api_name="/leffa_predict_vt",
    )
    out = res[0] if isinstance(res, (list, tuple)) else res
    return out["path"] if isinstance(out, dict) else str(out)


def _run_trellis_3d(dressed_img_path: str) -> str:
    client = Client("trellis-community/TRELLIS", verbose=False)
    client.predict(api_name="/start_session")
    prep = client.predict(image=handle_file(dressed_img_path), api_name="/preprocess_image")
    prep_path = prep["path"] if isinstance(prep, dict) else str(prep)
    res = client.predict(
        image=handle_file(prep_path),
        multiimages=[],
        seed=0,
        ss_guidance_strength=7.5,
        ss_sampling_steps=12,
        slat_guidance_strength=3.0,
        slat_sampling_steps=12,
        multiimage_algo="stochastic",
        mesh_simplify=0.95,
        texture_size=1024,
        api_name="/generate_and_extract_glb",
    )
    glb = res[2] if isinstance(res, (list, tuple)) and len(res) > 2 else res
    return glb["path"] if isinstance(glb, dict) else str(glb)


def normalize_glb_to_floor(src_glb_path: str, dst_glb_path: str, target_height: float = 1.72):
    """
    Normalize a TRELLIS GLB so the hologram stands 1.72m tall, centered at X=0, Z=0,
    with feet resting cleanly at Y = 0.000 on the detected floor plane.
    """
    with open(src_glb_path, "rb") as f:
        magic, version, total_len = struct.unpack("<III", f.read(12))
        if magic != 0x46546C67:
            shutil.copyfile(src_glb_path, dst_glb_path)
            return
        json_len, json_type = struct.unpack("<II", f.read(8))
        gltf = json.loads(f.read(json_len).decode("utf-8"))
        bin_len, bin_type = struct.unpack("<II", f.read(8))
        bin_bytes = f.read(bin_len)

    # Locate POSITION accessor bounds
    min_pt = None
    max_pt = None
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            pos_idx = prim.get("attributes", {}).get("POSITION")
            if pos_idx is not None:
                acc = gltf["accessors"][pos_idx]
                if "min" in acc and "max" in acc:
                    min_pt = acc["min"]
                    max_pt = acc["max"]
                    break
        if min_pt is not None:
            break

    if min_pt and max_pt and gltf.get("nodes"):
        span_y = max(max_pt[1] - min_pt[1], 1e-4)
        scale = target_height / span_y
        cx = (min_pt[0] + max_pt[0]) * 0.5
        cz = (min_pt[2] + max_pt[2]) * 0.5
        tx = -cx * scale
        ty = -min_pt[1] * scale
        tz = -cz * scale

        # Wrap existing scene root nodes inside a single grounded root node
        scene_idx = gltf.get("scene", 0)
        scenes = gltf.get("scenes", [{"nodes": [0]}])
        orig_roots = scenes[scene_idx].get("nodes", [0])
        wrapper_idx = len(gltf["nodes"])
        gltf["nodes"].append({
            "name": "ZyntraFloorGroundedHologram",
            "children": orig_roots,
            "translation": [tx, ty, tz],
            "scale": [scale, scale, scale],
        })
        scenes[scene_idx]["nodes"] = [wrapper_idx]

    new_json = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    while len(new_json) % 4 != 0:
        new_json += b" "

    new_total = 12 + 8 + len(new_json) + 8 + len(bin_bytes)
    with open(dst_glb_path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, version, new_total))
        f.write(struct.pack("<II", len(new_json), 0x4E4F534A))
        f.write(new_json)
        f.write(struct.pack("<II", len(bin_bytes), 0x004E4942))
        f.write(bin_bytes)


def compute_hologram_cache_key(
    gender: str,
    top_url: str | None,
    bottom_url: str | None,
) -> str:
    raw = f"v1|{gender}|{top_url or ''}|{bottom_url or ''}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:20]


def start_ai_hologram_job(
    gender: str = "male",
    top_url: str | None = None,
    bottom_url: str | None = None,
    top_name: str = "top",
    bottom_name: str = "bottom",
    top_category: str = "tops",
) -> dict:
    safe_gender = "female" if gender == "female" else "male"
    cache_key = compute_hologram_cache_key(safe_gender, top_url, bottom_url)
    glb_path = HOLOGRAMS_DIR / f"{cache_key}.glb"
    preview_path = HOLOGRAMS_DIR / f"{cache_key}_preview.png"

    if glb_path.exists() and glb_path.stat().st_size > 10000:
        return {
            "job_id": f"cached_{cache_key}",
            "status": "completed",
            "progress": "Loaded cached AI 3D Hologram",
            "glb_url": f"/uploads/holograms/{cache_key}.glb",
            "preview_url": f"/uploads/holograms/{cache_key}_preview.png" if preview_path.exists() else None,
            "cached": True,
        }

    job_id = str(uuid.uuid4())[:12]
    with _jobs_lock:
        _hologram_jobs[job_id] = {
            "job_id": job_id,
            "status": "processing",
            "progress": "Preparing studio model and garments...",
            "glb_url": None,
            "preview_url": None,
            "error": None,
        }

    def worker():
        work_dir = HOLOGRAMS_DIR / f"_tmp_{job_id}"
        work_dir.mkdir(parents=True, exist_ok=True)
        try:
            base_model = MODELS_DIR / f"{safe_gender}_model.png"
            if not base_model.exists():
                raise FileNotFoundError(f"Base studio model missing: {base_model}")

            current_person_img = str(base_model)

            # Step 1a: Apply Top / Dress with IDM-VTON (fallback to Leffa)
            if top_url:
                _set_job(job_id, progress="Step 1/2: AI Virtual Try-On dressing top (IDM-VTON)...")
                top_png = _resolve_garment_to_white_png(top_url, work_dir, "top")
                is_dress = (top_category or "").lower() == "dresses"
                try:
                    if is_dress:
                        current_person_img = _run_leffa(current_person_img, top_png, "dresses")
                    else:
                        current_person_img = _run_idm_vton(current_person_img, top_png, top_name)
                except Exception as top_err:
                    print(f"[HologramAI] IDM-VTON fallback to Leffa: {top_err}")
                    current_person_img = _run_leffa(
                        current_person_img, top_png, "dresses" if is_dress else "upper_body"
                    )

            # Step 1b: Apply Bottom with Leffa lower_body
            if bottom_url:
                _set_job(job_id, progress="Step 1/2: AI Virtual Try-On dressing bottoms (Leffa)...")
                bot_png = _resolve_garment_to_white_png(bottom_url, work_dir, "bottom")
                current_person_img = _run_leffa(current_person_img, bot_png, "lower_body")

            # Save dressed mannequin 2D preview as clean PNG (Leffa may return .webp)
            Image.open(current_person_img).convert("RGB").save(preview_path, format="PNG")

            # Step 2: Generate 360° textured 3D GLB via TRELLIS
            _set_job(
                job_id,
                progress="Step 2/2: Generating 360° 3D Hologram mesh & textures (TRELLIS)...",
                preview_url=f"/uploads/holograms/{cache_key}_preview.png",
            )
            raw_glb = _run_trellis_3d(str(preview_path))
            normalize_glb_to_floor(raw_glb, str(glb_path), target_height=1.72)

            _set_job(
                job_id,
                status="completed",
                progress="AI 3D Hologram ready!",
                glb_url=f"/uploads/holograms/{cache_key}.glb",
                preview_url=f"/uploads/holograms/{cache_key}_preview.png",
            )
        except Exception as exc:
            print(f"[HologramAI] Job {job_id} failed: {exc}")
            _set_job(
                job_id,
                status="failed",
                progress="AI generation failed",
                error=str(exc),
            )
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)

    threading.Thread(target=worker, daemon=True).start()
    return get_hologram_job(job_id)
