"""
Photo OMR Computer Vision Engine (OpenCV + NumPy + PyMuPDF)
Handles real camera photographs with perspective distortion, rotation, shadows,
uneven lighting, pencil/blue-pen/black-pen marks, erasures, and multiple marks.
"""

from __future__ import annotations
import time
from typing import Dict, List, Any, Optional, Tuple
import cv2
import numpy as np
import pymupdf

from .template_generator import (
    CANONICAL_W,
    CANONICAL_H,
    RAPTOR_W,
    RAPTOR_H,
    RAPTOR_TIMING_CORNERS,
    FIDUCIAL_CENTERS,
    ORIENTATION_ANCHOR_BOX,
    TEMPLATE_BAR_ORIGIN,
    TEMPLATE_BAR_BIT_W,
    TEMPLATE_BAR_BIT_H,
    compute_template_code,
    get_template_layout,
    encode_png_data_url,
)


def get_pdf_page_count(data: bytes) -> int:
    if not data or data[:4] != b"%PDF":
        return 1
    doc = pymupdf.open(stream=data, filetype="pdf")
    return max(1, doc.page_count)


def extract_pdf_text_and_pages(data: bytes, max_pages: int = 10, force_images: bool = False) -> Dict[str, Any]:
    """Extract selectable text from PDF; if empty/scanned or force_images=True, return rasterized PNG data URLs for OCR."""
    doc = pymupdf.open(stream=data, filetype="pdf")
    texts = []
    for idx in range(min(doc.page_count, max_pages)):
        # Sort blocks top-to-bottom, left-to-right for cleaner table reading
        texts.append(doc.load_page(idx).get_text("text", sort=True))
    full_text = "\n".join(texts).strip()
    page_images = []
    if force_images or len(full_text) < 120:
        for idx in range(min(doc.page_count, max_pages)):
            pix = doc.load_page(idx).get_pixmap(dpi=220, alpha=False)
            arr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
            bgr = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
            page_images.append(encode_png_data_url(bgr))
    return {"page_count": doc.page_count, "text": full_text, "page_images": page_images}


def decode_input_bytes(data: bytes, filename: str = "", page_index: int = 0) -> np.ndarray:
    """Decode JPG/JPEG/PNG/WebP or PDF bytes into a BGR NumPy image."""
    if not data:
        raise ValueError("Empty file uploaded")

    is_pdf = filename.lower().endswith(".pdf") or data[:4] == b"%PDF"
    if is_pdf:
        try:
            doc = pymupdf.open(stream=data, filetype="pdf")
            if doc.page_count == 0:
                raise ValueError("PDF contains no pages")
            p_idx = max(0, min(doc.page_count - 1, page_index))
            page = doc.load_page(p_idx)
            pix = page.get_pixmap(dpi=180, alpha=False)
            arr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
            return cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
        except Exception as exc:
            raise ValueError(f"Invalid or corrupted PDF: {exc}") from exc

    arr = np.frombuffer(data, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None or img.size == 0:
        raise ValueError("Unsupported or corrupted image file")
    return img


def _order_points(pts: np.ndarray) -> np.ndarray:
    """Order 4 points as [Top-Left, Top-Right, Bottom-Right, Bottom-Left]."""
    rect = np.zeros((4, 2), dtype=np.float32)
    s = pts.sum(axis=1)
    rect[0] = pts[np.argmin(s)]
    rect[2] = pts[np.argmax(s)]
    diff = np.diff(pts, axis=1)
    rect[1] = pts[np.argmin(diff)]
    rect[3] = pts[np.argmax(diff)]
    return rect


def _find_concentric_fiducials(gray: np.ndarray) -> Optional[np.ndarray]:
    """
    Detect the 4 concentric square fiducial markers using contour hierarchy.
    Returns ordered 4x2 float32 points (TL, TR, BR, BL) or None.
    """
    h, w = gray.shape[:2]
    blur = cv2.GaussianBlur(gray, (5, 5), 0)
    thresh = cv2.adaptiveThreshold(
        blur, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 31, 9
    )

    contours, hierarchy = cv2.findContours(thresh, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
    if hierarchy is None or len(contours) < 4:
        return None

    hier = hierarchy[0]
    min_area = (w * h) * 0.00012
    max_area = (w * h) * 0.015

    candidates: List[Tuple[float, float, float]] = []
    for idx, cnt in enumerate(contours):
        area = cv2.contourArea(cnt)
        if area < min_area or area > max_area:
            continue

        # Must have a child contour AND a grandchild contour (outer -> white -> inner dot)
        child_idx = hier[idx][2]
        if child_idx < 0:
            continue
        grandchild_idx = hier[child_idx][2]
        if grandchild_idx < 0:
            continue

        x, y, bw, bh = cv2.boundingRect(cnt)
        aspect = bw / float(max(1, bh))
        if not (0.55 <= aspect <= 1.8):
            continue

        child_area = cv2.contourArea(contours[child_idx])
        if child_area < area * 0.12 or child_area > area * 0.72:
            continue

        M = cv2.moments(cnt)
        if M["m00"] == 0:
            continue
        cx = M["m10"] / M["m00"]
        cy = M["m01"] / M["m00"]
        candidates.append((cx, cy, area))

    if len(candidates) < 4:
        return None

    # Deduplicate close centers (keep largest outer contour)
    candidates.sort(key=lambda c: c[2], reverse=True)
    unique: List[Tuple[float, float, float]] = []
    for cx, cy, area in candidates:
        if all(np.hypot(cx - ux, cy - uy) > min(w, h) * 0.04 for ux, uy, _ in unique):
            unique.append((cx, cy, area))

    if len(unique) < 4:
        return None

    # Pick the 4 extreme corners closest to image corners
    pts = np.array([[u[0], u[1]] for u in unique], dtype=np.float32)
    corners = np.array([[0, 0], [w, 0], [w, h], [0, h]], dtype=np.float32)
    chosen = []
    used = set()
    for corner in corners:
        dists = [np.linalg.norm(pts[i] - corner) if i not in used else 1e12 for i in range(len(pts))]
        best_i = int(np.argmin(dists))
        used.add(best_i)
        chosen.append(pts[best_i])

    ordered = _order_points(np.array(chosen, dtype=np.float32))
    # Sanity check: bounding box of chosen 4 points must span at least 35% of width & height
    span_w = max(ordered[1][0] - ordered[0][0], ordered[2][0] - ordered[3][0])
    span_h = max(ordered[3][1] - ordered[0][1], ordered[2][1] - ordered[1][1])
    if span_w < w * 0.35 or span_h < h * 0.35:
        return None

    return ordered


def _find_document_quad(gray: np.ndarray) -> Optional[np.ndarray]:
    """Fallback 4-point quadrilateral document boundary detector."""
    h, w = gray.shape[:2]
    blur = cv2.GaussianBlur(gray, (5, 5), 0)
    edges = cv2.Canny(blur, 40, 140)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (7, 7))
    closed = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, kernel)

    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    contours = sorted(contours, key=cv2.contourArea, reverse=True)[:8]
    min_area = (w * h) * 0.20

    for cnt in contours:
        area = cv2.contourArea(cnt)
        if area < min_area:
            continue
        peri = cv2.arcLength(cnt, True)
        approx = cv2.approxPolyDP(cnt, 0.025 * peri, True)
        if len(approx) == 4:
            return _order_points(approx.reshape(4, 2).astype(np.float32))
    return None


def _warp_to_size(img: np.ndarray, src_pts: np.ndarray, dst_pts: np.ndarray, w: int, h: int) -> np.ndarray:
    M = cv2.getPerspectiveTransform(src_pts.astype(np.float32), dst_pts.astype(np.float32))
    return cv2.warpPerspective(img, M, (w, h), flags=cv2.INTER_LANCZOS4)


def _find_raptor_timing_corners(img: np.ndarray) -> Optional[np.ndarray]:
    """
    Detect the 4 outer corner black timing bars of a Raptor-style timing-track OMR sheet.
    Looks for >= 15 dark small horizontal/vertical timing rectangles on both left & right sides.
    """
    h, w = img.shape[:2]
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    blur = cv2.GaussianBlur(gray, (3, 3), 0)
    # Dark pixels (black timing bars)
    _, dark = cv2.threshold(blur, 95, 255, cv2.THRESH_BINARY_INV)
    n, _, stats, cent = cv2.connectedComponentsWithStats(dark)

    min_area = (w * h) * 0.00004
    max_area = (w * h) * 0.0012
    horiz_bars = []
    vert_bars = []
    for i in range(1, n):
        x, y, bw, bh, area = stats[i]
        if area < min_area or area > max_area:
            continue
        if bw >= bh * 1.5 and bw < w * 0.06 and bh < h * 0.04:
            horiz_bars.append((float(cent[i][0]), float(cent[i][1])))
        elif bh >= bw * 1.5 and bh < h * 0.06 and bw < w * 0.04:
            vert_bars.append((float(cent[i][0]), float(cent[i][1])))

    # If sheet is upright, outer left/right tracks are horizontal bars (bw > bh); if rotated 90 deg, vertical bars
    bars = horiz_bars if len(horiz_bars) >= len(vert_bars) else vert_bars
    if len(bars) < 40:
        return None

    # Find extreme left-side column and extreme right-side column of bars
    xs = sorted(b[0] for b in bars)
    left_cut = xs[0] + w * 0.035
    right_cut = xs[-1] - w * 0.035
    left_bars = sorted([b for b in bars if b[0] <= left_cut], key=lambda b: b[1])
    right_bars = sorted([b for b in bars if b[0] >= right_cut], key=lambda b: b[1])

    if len(left_bars) < 15 or len(right_bars) < 15:
        return None

    tl = left_bars[0]
    bl = left_bars[-1]
    tr = right_bars[0]
    br = right_bars[-1]

    # Verify reasonable span (> 50% height and > 60% width)
    if (bl[1] - tl[1]) < h * 0.50 or (tr[0] - tl[0]) < w * 0.60:
        return None

    return _order_points(np.array([tl, tr, br, bl], dtype=np.float32))


def _warp_to_canonical(img: np.ndarray, src_pts: np.ndarray, dst_pts: np.ndarray) -> np.ndarray:
    return _warp_to_size(img, src_pts, dst_pts, CANONICAL_W, CANONICAL_H)


def _orient_upright(warped: np.ndarray) -> Tuple[np.ndarray, int]:
    """
    Detect sheet orientation (0, 90, 180, 270 deg) using the asymmetric
    Top-Left orientation anchor bar next to the TL fiducial.
    Returns (upright_image, rotation_applied_ccw_deg).
    """
    x1, y1, x2, y2 = ORIENTATION_ANCHOR_BOX

    def darkness_at(img_bgr: np.ndarray) -> float:
        roi = cv2.cvtColor(img_bgr[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
        return float(255.0 - np.mean(roi))

    best_rot = 0
    best_score = -1.0
    best_img = warped
    for rot_steps in range(4):
        candidate = np.rot90(warped, k=rot_steps) if rot_steps else warped
        # Ensure canonical aspect if rotated 90/270 (resize back if needed, though upright is 1240x1754)
        if candidate.shape[0] != CANONICAL_H or candidate.shape[1] != CANONICAL_W:
            candidate = cv2.resize(candidate, (CANONICAL_W, CANONICAL_H), interpolation=cv2.INTER_AREA)
        score = darkness_at(candidate)
        if score > best_score:
            best_score = score
            best_rot = (rot_steps * 90) % 360
            best_img = candidate

    return best_img, best_rot


def align_and_warp_sheet(img: np.ndarray, template_hint: str = "") -> Tuple[np.ndarray, str, int, Optional[str]]:
    """
    Align and perspective-correct an uploaded scan or camera photograph.
    Returns (canonical_upright_bgr, alignment_method, detected_rotation_deg, auto_template_id).
    """
    h, w = img.shape[:2]
    max_dim = max(h, w)
    if max_dim > 2800:
        scale = 2800.0 / max_dim
        img = cv2.resize(img, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)

    # Check if Raptor-style timing-track sheet
    raptor_pts = _find_raptor_timing_corners(img)
    if raptor_pts is not None or template_hint == "raptor-prelim-200":
        if raptor_pts is not None:
            dst = np.array(RAPTOR_TIMING_CORNERS, dtype=np.float32)
            # If already exact canonical size & aligned within 4px, preserve original pixels untouched
            if h == RAPTOR_H and w == RAPTOR_W and float(np.max(np.abs(raptor_pts - dst))) < 4.0:
                return img.copy(), "raptor_exact_aligned", 0, "raptor-prelim-200"
            warped = _warp_to_size(img, raptor_pts, dst, RAPTOR_W, RAPTOR_H)
            return warped, "raptor_timing_4pt", 0, "raptor-prelim-200"
        resized_r = cv2.resize(img, (RAPTOR_W, RAPTOR_H), interpolation=cv2.INTER_LANCZOS4)
        return resized_r, "raptor_resized_fallback", 0, "raptor-prelim-200"

    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    fid_pts = _find_concentric_fiducials(gray)

    if fid_pts is not None:
        quad_w = np.linalg.norm(fid_pts[1] - fid_pts[0])
        quad_h = np.linalg.norm(fid_pts[3] - fid_pts[0])
        if quad_w > quad_h * 1.15:
            rot_dst = np.array(
                [[80, 80], [CANONICAL_H - 80, 80], [CANONICAL_H - 80, CANONICAL_W - 80], [80, CANONICAL_W - 80]],
                dtype=np.float32,
            )
            M = cv2.getPerspectiveTransform(fid_pts, rot_dst)
            temp_warped = cv2.warpPerspective(img, M, (CANONICAL_H, CANONICAL_W), flags=cv2.INTER_CUBIC)
            upright, rot_deg = _orient_upright(temp_warped)
            return upright, "fiducial_4pt_rotated", rot_deg, None

        dst = np.array(FIDUCIAL_CENTERS, dtype=np.float32)
        warped = _warp_to_canonical(img, fid_pts, dst)
        upright, rot_deg = _orient_upright(warped)
        return upright, "fiducial_4pt", rot_deg, None

    quad = _find_document_quad(gray)
    if quad is not None:
        doc_dst = np.array(
            [[38, 38], [CANONICAL_W - 38, 38], [CANONICAL_W - 38, CANONICAL_H - 38], [38, CANONICAL_H - 38]],
            dtype=np.float32,
        )
        pass1 = _warp_to_canonical(img, quad, doc_dst)
        fid2 = _find_concentric_fiducials(cv2.cvtColor(pass1, cv2.COLOR_BGR2GRAY))
        if fid2 is not None:
            pass2 = _warp_to_canonical(pass1, fid2, np.array(FIDUCIAL_CENTERS, dtype=np.float32))
            upright, rot_deg = _orient_upright(pass2)
            return upright, "document_contour_2pass", rot_deg, None
        upright, rot_deg = _orient_upright(pass1)
        return upright, "document_contour", rot_deg, None

    resized = cv2.resize(img, (CANONICAL_W, CANONICAL_H), interpolation=cv2.INTER_CUBIC)
    upright, rot_deg = _orient_upright(resized)
    return upright, "unwarped_fallback", rot_deg, None


def normalize_illumination(bgr: np.ndarray, dropout_ink: Optional[str] = None) -> Tuple[np.ndarray, np.ndarray]:
    """
    Illumination-normalized ink map + adaptive binary mask.
    - For magenta drop-out ink forms (Raptor Academy), uses the Red channel so magenta
      circle outlines, option digits, and watermarks vanish while black/blue pen marks stay dark.
    - Otherwise blends min(B, G, R) with grayscale so blue pen, black pen, and pencil all register.
    """
    if dropout_ink == "magenta":
        ink_gray = bgr[:, :, 2].copy()
    else:
        min_channel = np.min(bgr, axis=2)
        lum = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        ink_gray = cv2.addWeighted(min_channel, 0.55, lum, 0.45, 0)

    denoised = cv2.GaussianBlur(ink_gray, (3, 3), 0)
    # Mild unsharp-mask sharpening to crisp up blurry mobile camera edges
    if dropout_ink != "magenta":
        gaussian_sm = cv2.GaussianBlur(denoised, (0, 0), 1.5)
        denoised = cv2.addWeighted(denoised, 1.35, gaussian_sm, -0.35, 0)

    # Estimate uneven lighting / shadow field with morphological closing
    bg_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (39, 39))
    background = cv2.morphologyEx(denoised, cv2.MORPH_CLOSE, bg_kernel)
    background = np.maximum(background, 1)

    normalized = cv2.divide(denoised, background, scale=255)
    if dropout_ink == "magenta":
        # Avoid CLAHE stretching faint drop-out watermark into dark pixels on blank bubbles
        enhanced = normalized
        binary = cv2.adaptiveThreshold(
            enhanced, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 55, 22
        )
    else:
        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        enhanced = clahe.apply(normalized)
        binary = cv2.adaptiveThreshold(
            enhanced, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 55, 14
        )
    return enhanced, binary


def _measure_bubble_fill(
    enhanced: np.ndarray, binary: np.ndarray, cx: float, cy: float, r: float
) -> float:
    """
    Measure interior bubble fill score (0.0 .. 1.0) inside 0.65 * r to exclude printed circle outline,
    calibrated against the local paper background ring outside [1.28*r, 1.65*r].
    """
    h, w = enhanced.shape[:2]
    ix, iy = int(round(cx)), int(round(cy))
    pad = int(np.ceil(r * 1.8))
    x0, x1 = max(0, ix - pad), min(w, ix + pad + 1)
    y0, y1 = max(0, iy - pad), min(h, iy + pad + 1)
    if x1 <= x0 or y1 <= y0:
        return 0.0

    yy, xx = np.ogrid[y0:y1, x0:x1]
    dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)

    inner_mask = dist <= (r * 0.65)
    if not np.any(inner_mask):
        return 0.0

    ring_mask = (dist >= r * 1.28) & (dist <= r * 1.65)

    roi_bin = binary[y0:y1, x0:x1]
    roi_enh = enhanced[y0:y1, x0:x1]

    ring_lum = float(np.median(roi_enh[ring_mask])) if np.any(ring_mask) else 245.0
    # Ring-referenced dark pixel ratio catches uniform gray pencil as well as dark pen
    ring_dark_ratio = float(np.mean(roi_enh[inner_mask] < (ring_lum * 0.80)))
    bin_ratio = float(np.mean(roi_bin[inner_mask] > 0))
    fill_pixels = max(bin_ratio, ring_dark_ratio)

    inner_lum = float(np.mean(roi_enh[inner_mask]))
    contrast_drop = max(0.0, (ring_lum - inner_lum) / max(40.0, ring_lum))

    # Combined fill score: require both pixel coverage and real darkness contrast
    # (faint gray smudges / erasures have low contrast_drop even if binary threshold picks up edges)
    contrast_norm = min(1.0, contrast_drop * 1.45)
    score = 0.55 * fill_pixels + 0.45 * contrast_norm
    return float(max(0.0, min(1.0, score)))


def decode_template_code(enhanced: np.ndarray, known_templates: Optional[List[Dict[str, Any]]] = None) -> Optional[str]:
    """Read the 16-bit template timing bar and match against known_templates."""
    bx0, by0 = TEMPLATE_BAR_ORIGIN
    code = 0
    for bit_idx in range(16):
        rx = bx0 + bit_idx * (TEMPLATE_BAR_BIT_W + 2)
        roi = enhanced[by0 + 2 : by0 + TEMPLATE_BAR_BIT_H - 2, rx + 3 : rx + TEMPLATE_BAR_BIT_W - 3]
        if roi.size == 0:
            return None
        is_dark = float(np.mean(roi)) < 140.0
        code = (code << 1) | (1 if is_dark else 0)

    if known_templates:
        for tpl in known_templates:
            tid = str(tpl.get("template_id") or tpl.get("id") or "")
            if compute_template_code(tid) == code:
                return tid
    return None


def analyze_omr_sheet(
    file_bytes: bytes,
    filename: str = "",
    template_config: Optional[Dict[str, Any]] = None,
    calibration: Optional[Dict[str, Any]] = None,
    known_templates: Optional[List[Dict[str, Any]]] = None,
    page_index: int = 0,
) -> Dict[str, Any]:
    """
    Full Photo OMR Pipeline:
    1. Decode image or PDF page.
    2. Detect fiducials / document boundary, warp to canonical A4 grid, orient upright.
    3. Illumination normalization & adaptive thresholding.
    4. Pixel-based bubble analysis with confidence & multi-class status classification.
    """
    t0 = time.perf_counter()
    cal = calibration or {}
    fill_threshold = float(cal.get("fill_threshold") or 0.45)
    blank_threshold = float(cal.get("blank_threshold") or 0.22)
    ambiguous_delta = float(cal.get("ambiguous_delta") or 0.14)
    confidence_threshold = float(cal.get("confidence_threshold") or 0.58)

    template_hint = str((template_config or {}).get("template_id") or "")
    raw_bgr = decode_input_bytes(file_bytes, filename, page_index=page_index)
    warped_bgr, alignment_method, detected_rotation, auto_tpl_id = align_and_warp_sheet(raw_bgr, template_hint=template_hint)

    effective_cfg = dict(template_config or {})
    if auto_tpl_id and not effective_cfg.get("force_template"):
        effective_cfg["template_id"] = auto_tpl_id
        if auto_tpl_id == "raptor-prelim-200":
            effective_cfg.setdefault("question_count", 200)
            effective_cfg.setdefault("options", ["1", "2", "3", "4"])

    dropout_ink = "magenta" if effective_cfg.get("template_id") == "raptor-prelim-200" else None
    enhanced, binary = normalize_illumination(warped_bgr, dropout_ink=dropout_ink)

    # Diagnostics: blur & brightness
    blur_score = float(cv2.Laplacian(cv2.cvtColor(warped_bgr, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var())
    mean_brightness = float(np.mean(cv2.cvtColor(warped_bgr, cv2.COLOR_BGR2GRAY)))

    detected_tpl_id = auto_tpl_id or decode_template_code(enhanced, known_templates)
    if detected_tpl_id and known_templates and not effective_cfg.get("force_template"):
        matched = next((t for t in known_templates if str(t.get("template_id") or t.get("id")) == detected_tpl_id), None)
        if matched:
            effective_cfg = {**matched, **effective_cfg, "template_id": detected_tpl_id}

    # Merge calibration overrides into layout config
    for k in ("bubble_radius_scale", "grid_offset_x", "grid_offset_y"):
        if k in cal:
            effective_cfg[k] = cal[k]

    layout = get_template_layout(effective_cfg)
    if layout.get("dropout_ink") == "magenta" and dropout_ink != "magenta":
        enhanced, binary = normalize_illumination(warped_bgr, dropout_ink="magenta")

    # Optional Community selection (Raptor sheet)
    detected_community = None
    if layout.get("community_bubbles"):
        c_scores = {
            cb["option"]: _measure_bubble_fill(enhanced, binary, cb["cx"], cb["cy"], cb["r"])
            for cb in layout["community_bubbles"]
        }
        best_c, best_cv = max(c_scores.items(), key=lambda x: x[1])
        if best_cv >= fill_threshold:
            detected_community = best_c

    # Optional Q.P. Booklet Number (6-digit grid on Raptor sheet)
    detected_booklet_no = None
    if layout.get("qp_digits"):
        digits = []
        for col in layout["qp_digits"]:
            d_scores = {
                b["digit"]: _measure_bubble_fill(enhanced, binary, b["cx"], b["cy"], b["r"])
                for b in col["bubbles"]
            }
            best_d, best_v = max(d_scores.items(), key=lambda x: x[1])
            digits.append(best_d if best_v >= fill_threshold else "?")
        if any(d != "?" for d in digits):
            detected_booklet_no = "".join(digits)

    # Detect Set / Booklet Code
    set_scores = {
        sb["option"]: round(_measure_bubble_fill(enhanced, binary, sb["cx"], sb["cy"], sb["r"]), 3)
        for sb in layout["set_bubbles"]
    }
    best_set_opt, best_set_val = max(set_scores.items(), key=lambda x: x[1])
    detected_set_code = best_set_opt if best_set_val >= fill_threshold else None

    # Analyze every question row
    questions_out: List[Dict[str, Any]] = []
    uncertainty_count = 0

    for q_item in layout["questions"]:
        bubble_scores: Dict[str, float] = {}
        for b in q_item["bubbles"]:
            score = _measure_bubble_fill(enhanced, binary, b["cx"], b["cy"], b["r"])
            bubble_scores[b["option"]] = round(score, 4)

        sorted_opts = sorted(bubble_scores.items(), key=lambda kv: kv[1], reverse=True)
        top_opt, top_val = sorted_opts[0]
        second_val = sorted_opts[1][1] if len(sorted_opts) > 1 else 0.0

        marked = [opt for opt, sc in sorted_opts if sc >= fill_threshold]
        partial = [opt for opt, sc in sorted_opts if blank_threshold <= sc < fill_threshold]

        detected_opt: Optional[str] = None
        classification = "INVALID"
        omr_status = "INVALID_LAYOUT"
        confidence = 0.0

        if alignment_method == "unwarped_fallback" and not effective_cfg.get("force_template"):
            omr_status = "INVALID_LAYOUT"
            classification = "INVALID"
            detected_opt = None
            confidence = 0.0
            uncertainty_count += 1
        elif len(marked) >= 2:
            classification = "MULTIPLE_MARKED"
            omr_status = "MULTIPLE_MARKS"
            detected_opt = ",".join(marked)
            confidence = min(0.95, 0.55 + min(bubble_scores[m] for m in marked) * 0.4)
            uncertainty_count += 1
        elif len(marked) == 1:
            margin = top_val - second_val
            if second_val >= blank_threshold and margin < ambiguous_delta:
                classification = "AMBIGUOUS"
                omr_status = "UNCERTAIN"
                detected_opt = top_opt
                confidence = max(0.15, min(0.55, margin / max(0.01, ambiguous_delta) * 0.5))
                uncertainty_count += 1
            else:
                conf = min(0.99, (top_val * 0.72) + (min(0.65, margin) * 0.45))
                confidence = round(conf, 4)
                detected_opt = top_opt
                if confidence < confidence_threshold:
                    classification = "LOW_CONFIDENCE"
                    omr_status = "FAINT_MARK" if top_val < 0.58 else "UNCERTAIN"
                    uncertainty_count += 1
                else:
                    classification = "ANSWERED"
                    omr_status = "CORRECTLY_DETECTED"
        else:
            if len(partial) >= 1:
                classification = "AMBIGUOUS"
                omr_status = "FAINT_MARK"
                detected_opt = partial[0]
                confidence = round(max(0.15, min(0.52, top_val / fill_threshold * 0.5)), 4)
                uncertainty_count += 1
            else:
                classification = "BLANK"
                omr_status = "BLANK"
                detected_opt = None
                confidence = round(min(0.99, 1.0 - top_val / max(0.01, blank_threshold) * 0.3), 4)

        questions_out.append({
            "q": q_item["q"],
            "detected": detected_opt,
            "classification": classification,
            "status": omr_status,
            "confidence": round(confidence * 100, 1),
            "fill_percentage": round(top_val * 100, 1),
            "bubble_scores": {k: round(v * 100, 1) for k, v in bubble_scores.items()},
            "bubbles": q_item["bubbles"],
        })

    elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)

    return {
        "ok": True,
        "alignment_method": alignment_method,
        "detected_rotation_deg": detected_rotation,
        "detected_template_id": detected_tpl_id,
        "template_id": layout["template_id"],
        "detected_set_code": detected_set_code,
        "detected_booklet_number": detected_booklet_no,
        "detected_community": detected_community,
        "canonical_width": layout["canonical_width"],
        "canonical_height": layout["canonical_height"],
        "warped_image": encode_png_data_url(warped_bgr),
        "preprocessed_image": encode_png_data_url(cv2.cvtColor(enhanced, cv2.COLOR_GRAY2BGR)),
        "questions": questions_out,
        "diagnostics": {
            "processing_ms": elapsed_ms,
            "blur_variance": round(blur_score, 1),
            "mean_brightness": round(mean_brightness, 1),
            "uncertainty_count": uncertainty_count,
            "fiducials_detected": alignment_method.startswith("fiducial") or alignment_method.endswith("2pass") or alignment_method.startswith("raptor"),
        },
    }


def render_annotated_sheet(
    warped_bgr: np.ndarray,
    graded_results: List[Dict[str, Any]],
    summary: Optional[Dict[str, Any]] = None,
) -> bytes:
    """
    Generate annotated PNG image for a student sheet:
    - Green: Correct response
    - Red: Incorrect response (also highlights correct option in Green)
    - Blue: Unanswered / Blank
    - Orange: Uncertain or Multiple marks
    """
    out = warped_bgr.copy()
    # BGR colors
    GREEN = (94, 197, 34)
    RED = (68, 68, 239)
    BLUE = (246, 130, 59)
    ORANGE = (22, 115, 249)

    for r in graded_results:
        st = str(r.get("status") or "").lower()
        color = GREEN if st == "correct" else RED if st == "wrong" else BLUE if st == "blank" else ORANGE
        detected = r.get("detected")
        expected = r.get("expected")
        bubbles = r.get("bubbles") or []

        for b in bubbles:
            cx, cy, rad = int(round(b["cx"])), int(round(b["cy"])), int(round(b["r"]))
            opt = str(b["option"]).upper()
            det_list = [x.strip().upper() for x in str(detected).split(",")] if detected else []

            if opt in det_list:
                cv2.circle(out, (cx, cy), rad + 3, color, 3, cv2.LINE_AA)
            elif expected and opt == str(expected).upper() and st in ("wrong", "blank", "uncertain", "multiple"):
                # Highlight the correct answer clearly in green
                cv2.circle(out, (cx, cy), rad + 3, GREEN, 2, cv2.LINE_AA)

        if bubbles and st == "blank" and not expected:
            b0 = bubbles[0]
            cv2.circle(out, (int(round(b0["cx"])), int(round(b0["cy"]))), int(round(b0["r"])) + 2, BLUE, 2, cv2.LINE_AA)

    if summary:
        h, w = out.shape[:2]
        cv2.rectangle(out, (w - 310, 16), (w - 16, 108), (20, 23, 31), -1)
        cv2.rectangle(out, (w - 310, 16), (w - 16, 108), GREEN if summary.get("passed") else RED, 2)
        cv2.putText(
            out,
            f"Score: {summary.get('earned', 0)}/{summary.get('total', 0)} ({summary.get('percentage', 0)}%)",
            (w - 294, 54),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.72,
            (255, 255, 255),
            2,
            cv2.LINE_AA,
        )
        cv2.putText(
            out,
            f"C:{summary.get('correctCount',0)} W:{summary.get('incorrectCount',0)} B:{summary.get('blankCount',0)} U:{summary.get('uncertaintyCount',0)}",
            (w - 294, 88),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.52,
            (203, 213, 225),
            1,
            cv2.LINE_AA,
        )

    ok, buf = cv2.imencode(".png", out)
    if not ok:
        raise ValueError("Failed to encode annotated PNG")
    return buf.tobytes()

