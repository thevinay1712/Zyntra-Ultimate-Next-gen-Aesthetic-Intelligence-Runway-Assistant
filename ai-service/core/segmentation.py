from rembg import remove, new_session
import io
from PIL import Image
import numpy as np
import cv2

_REMBG_SESSION = None


def _get_rembg_session():
    """Return a cached CPU-only rembg u2net session to avoid CUDA probe failures and model reloads."""
    global _REMBG_SESSION
    if _REMBG_SESSION is None:
        _REMBG_SESSION = new_session("u2net", providers=["CPUExecutionProvider"])
    return _REMBG_SESSION


def _has_transparent_background(pil_img: Image.Image) -> bool:
    """Return True if the image already has a real transparent alpha mask."""
    if pil_img.mode not in ("RGBA", "LA") and not (pil_img.mode == "P" and "transparency" in pil_img.info):
        return False
    rgba = pil_img.convert("RGBA")
    alpha = np.array(rgba)[:, :, 3]
    transparent_ratio = float(np.mean(alpha < 20))
    return transparent_ratio > 0.05


def segment_garment(image_bytes: bytes) -> tuple:
    """
    Uses rembg to remove the background and isolate the garment,
    then crops the transparent margins and adds uniform padding for consistent sizing.
    Skips redundant inference if the garment already has a transparent background.
    Returns:
        segmented_png_bytes: bytes (deserialized PNG with transparent alpha)
        cv2_img_bgra: np.ndarray (OpenCV BGRA image of isolated garment)
        alpha_mask: np.ndarray (single channel grayscale mask, 0 for background, 255 for garment)
    """
    # Pre-resize if image exceeds 768px to ensure CPU inference completes promptly
    already_isolated = False
    try:
        pil_raw = Image.open(io.BytesIO(image_bytes))
        already_isolated = _has_transparent_background(pil_raw)
        if pil_raw.width > 768 or pil_raw.height > 768:
            pil_raw.thumbnail((768, 768), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            pil_raw.save(buf, format="PNG")
            image_bytes = buf.getvalue()
    except Exception:
        pass

    # 1. Strip background (skip if already segmented with alpha transparency)
    if already_isolated:
        segmented_bytes = image_bytes
    else:
        segmented_bytes = remove(image_bytes, session=_get_rembg_session())
    
    # 2. Parse using PIL and crop transparent margins
    pil_img = Image.open(io.BytesIO(segmented_bytes)).convert("RGBA")
    bbox = pil_img.getbbox()
    if bbox:
        # Crop to bounding box of the garment
        cropped = pil_img.crop(bbox)
        
        # Add a clean 12% padding around the max dimension for premium consistent card padding
        max_dim = max(cropped.width, cropped.height)
        padding = int(max_dim * 0.12)
        if padding < 5:
            padding = 5
            
        new_width = cropped.width + 2 * padding
        new_height = cropped.height + 2 * padding
        padded_img = Image.new("RGBA", (new_width, new_height), (0, 0, 0, 0))
        padded_img.paste(cropped, (padding, padding))
        pil_img = padded_img
        
        # Save back to segmented_bytes
        out_io = io.BytesIO()
        pil_img.save(out_io, format="PNG")
        segmented_bytes = out_io.getvalue()
    
    # 3. Convert to OpenCV
    cv2_img_bgra = cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGBA2BGRA)
    
    # 4. Extract alpha channel mask
    _, _, _, alpha_mask = cv2.split(cv2_img_bgra)
    
    return segmented_bytes, cv2_img_bgra, alpha_mask

