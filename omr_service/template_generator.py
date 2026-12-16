"""
Standardized OMR Answer Sheet Template & Layout Geometry
Canonical A4-proportioned canvas: 1240 x 1754 px (150 DPI)
Includes 4 concentric fiducial markers, top-left orientation anchor bar,
16-bit template ID timing bar, metadata fields, set code bubbles, and configurable MCQ grids.
"""

from __future__ import annotations
from typing import Dict, List, Any, Optional
import base64
import os
import cv2
import numpy as np

RAPTOR_TEMPLATE_ASSET = os.path.join(os.path.dirname(__file__), "assets", "raptor_prelim_200_blank.jpg")

CANONICAL_W = 1240
CANONICAL_H = 1754

# Raptor Academy 200-Q Preliminary OMR Geometry (1406 x 2000)
RAPTOR_W = 1406
RAPTOR_H = 2000
RAPTOR_TIMING_CORNERS = [
    (132.8, 289.5),   # Top-Left black timing bar
    (1357.5, 289.5),  # Top-Right black timing bar
    (1357.6, 1931.2), # Bottom-Right black timing bar
    (132.9, 1931.1),  # Bottom-Left black timing bar
]
RAPTOR_COL_X = [303.4, 503.0, 702.5, 901.9, 1101.2]
RAPTOR_OPT_STEP = 28.72
RAPTOR_ROW0_Y = 904.9
RAPTOR_ROW_STEP = 25.6615
RAPTOR_BOOKLET_CODE_BUBBLES = [
    {"option": "A", "cx": 426.9, "cy": 592.0, "r": 10.5},
    {"option": "B", "cx": 485.7, "cy": 592.0, "r": 10.5},
    {"option": "C", "cx": 544.9, "cy": 592.0, "r": 10.5},
    {"option": "D", "cx": 603.8, "cy": 592.0, "r": 10.5},
]
RAPTOR_QP_COL_X = [213.0, 245.0, 277.0, 309.0, 341.0, 373.0]
RAPTOR_QP_ROW0_Y = 556.0
RAPTOR_QP_ROW_STEP = 25.9
RAPTOR_COMMUNITY_BUBBLES = [
    {"option": "OC", "cx": 218.4, "cy": 340.9, "r": 10.0},
    {"option": "BC-A", "cx": 304.4, "cy": 341.0, "r": 10.0},
    {"option": "BC-B", "cx": 390.0, "cy": 340.7, "r": 10.0},
    {"option": "BC-C", "cx": 474.7, "cy": 340.9, "r": 10.0},
    {"option": "BC-D", "cx": 218.6, "cy": 390.8, "r": 10.0},
    {"option": "BC-E", "cx": 304.5, "cy": 391.1, "r": 10.0},
    {"option": "SC", "cx": 390.2, "cy": 391.2, "r": 10.0},
    {"option": "ST", "cx": 475.0, "cy": 391.0, "r": 10.0},
    {"option": "Ex-Servicemen", "cx": 560.4, "cy": 391.0, "r": 10.0},
]

# Exact centers of the 4 corner concentric fiducial markers (TL, TR, BR, BL)
FIDUCIAL_CENTERS = [
    (80.0, 80.0),
    (1160.0, 80.0),
    (1160.0, 1674.0),
    (80.0, 1674.0),
]

# Asymmetric orientation anchor bar next to Top-Left fiducial
ORIENTATION_ANCHOR_BOX = (124, 68, 162, 92)  # x1, y1, x2, y2

# Template ID binary bar (16 bits) in top-right header
TEMPLATE_BAR_ORIGIN = (810, 118)
TEMPLATE_BAR_BIT_W = 18
TEMPLATE_BAR_BIT_H = 14


def compute_template_code(template_id: str) -> int:
    """Deterministic 16-bit identifier (1..65535) for a template_id string."""
    h = 0x5A3C
    for ch in (template_id or "default"):
        h = ((h * 33) ^ ord(ch)) & 0xFFFF
    return h or 1


def get_raptor_200_layout(cfg: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Exact coordinate layout matching the Raptor Academy 200-Q Preliminary OMR sheet."""
    cfg = cfg or {}
    options = cfg.get("options") or ["1", "2", "3", "4"]
    if isinstance(options, str):
        options = [o.strip().upper() for o in options.split(",") if o.strip()]
    options = [str(o).upper() for o in options[:4]] or ["1", "2", "3", "4"]
    q_count = max(1, min(200, int(cfg.get("question_count") or 200)))
    r = 10.5 * float(cfg.get("bubble_radius_scale") or 1.0)
    ox = float(cfg.get("grid_offset_x") or 0.0)
    oy = float(cfg.get("grid_offset_y") or 0.0)

    questions: List[Dict[str, Any]] = []
    for q_idx in range(q_count):
        col = q_idx // 40
        row = q_idx % 40
        base_x = RAPTOR_COL_X[col] + ox
        cy = RAPTOR_ROW0_Y + row * RAPTOR_ROW_STEP + oy
        bubbles = []
        for o_idx, opt in enumerate(options):
            bubbles.append({
                "option": opt,
                "cx": round(base_x + o_idx * RAPTOR_OPT_STEP, 2),
                "cy": round(cy, 2),
                "r": round(r, 2),
            })
        questions.append({
            "q": q_idx + 1,
            "label_x": round(base_x - 38.0, 2),
            "label_y": round(cy + 4.0, 2),
            "bubbles": bubbles,
        })

    qp_digits = []
    for c_idx, cx in enumerate(RAPTOR_QP_COL_X):
        col_bubbles = []
        for d in range(10):
            col_bubbles.append({
                "digit": str(d),
                "cx": round(cx + ox, 2),
                "cy": round(RAPTOR_QP_ROW0_Y + d * RAPTOR_QP_ROW_STEP + oy, 2),
                "r": 8.5,
            })
        qp_digits.append({"col": c_idx + 1, "bubbles": col_bubbles})

    return {
        "template_id": "raptor-prelim-200",
        "template_code": compute_template_code("raptor-prelim-200"),
        "canonical_width": RAPTOR_W,
        "canonical_height": RAPTOR_H,
        "fiducials": [{"x": x, "y": y} for x, y in RAPTOR_TIMING_CORNERS],
        "question_count": q_count,
        "options": options,
        "bubble_radius": round(r, 2),
        "set_bubbles": [{**b, "cx": b["cx"] + ox, "cy": b["cy"] + oy} for b in RAPTOR_BOOKLET_CODE_BUBBLES],
        "community_bubbles": [{**b, "cx": b["cx"] + ox, "cy": b["cy"] + oy} for b in RAPTOR_COMMUNITY_BUBBLES],
        "qp_digits": qp_digits,
        "questions": questions,
        "dropout_ink": "magenta",
    }


def get_template_layout(config: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """
    Generate exact canonical coordinates for every question bubble, set code bubble,
    and metadata region based on template config.
    """
    cfg = config or {}
    template_id = str(cfg.get("template_id") or "std-mcq-20")
    if template_id == "raptor-prelim-200":
        return get_raptor_200_layout(cfg)
    question_count = max(1, min(200, int(cfg.get("question_count") or 20)))
    options = cfg.get("options") or ["A", "B", "C", "D"]
    if isinstance(options, str):
        options = [o.strip().upper() for o in options.split(",") if o.strip()]
    options = [str(o).upper() for o in options[:5]] or ["A", "B", "C", "D"]

    bubble_radius = float(cfg.get("bubble_radius") or 14.0) * float(cfg.get("bubble_radius_scale") or 1.0)
    offset_x = float(cfg.get("grid_offset_x") or 0.0)
    offset_y = float(cfg.get("grid_offset_y") or 0.0)

    # Set / Booklet Code bubbles (A, B, C, D) in header
    set_bubbles = []
    for idx, opt in enumerate(["A", "B", "C", "D"]):
        set_bubbles.append({
            "option": opt,
            "cx": round(960.0 + idx * 46.0 + offset_x, 2),
            "cy": round(235.0 + offset_y, 2),
            "r": 12.0,
        })

    # Determine grid columns (1 col <= 20? Actually 2 cols looks clean for 11..40, 3 cols for 41..90)
    if question_count <= 15:
        cols = 1
    elif question_count <= 50:
        cols = 2
    else:
        cols = 3

    rows_per_col = int(np.ceil(question_count / cols))
    grid_top = 370.0 + offset_y
    grid_bottom = 1600.0 + offset_y
    usable_h = grid_bottom - grid_top
    row_step = min(48.0, usable_h / max(1, rows_per_col))

    grid_left = 110.0 + offset_x
    grid_right = 1130.0 + offset_x
    col_width = (grid_right - grid_left) / cols
    opt_spacing = min(56.0, (col_width - 110.0) / max(1, len(options)))

    if cols == 1:
        # Center single column nicely
        grid_left = 340.0 + offset_x
        opt_spacing = 68.0

    questions: List[Dict[str, Any]] = []
    for q_idx in range(question_count):
        col = q_idx // rows_per_col
        row = q_idx % rows_per_col
        base_x = grid_left + col * col_width
        cy = grid_top + row * row_step + row_step * 0.45

        bubbles = []
        for o_idx, opt in enumerate(options):
            cx = base_x + 76.0 + o_idx * opt_spacing
            bubbles.append({
                "option": opt,
                "cx": round(cx, 2),
                "cy": round(cy, 2),
                "r": round(bubble_radius, 2),
            })

        questions.append({
            "q": q_idx + 1,
            "label_x": round(base_x + 12.0, 2),
            "label_y": round(cy + 6.0, 2),
            "bubbles": bubbles,
        })

    return {
        "template_id": template_id,
        "template_code": compute_template_code(template_id),
        "canonical_width": CANONICAL_W,
        "canonical_height": CANONICAL_H,
        "fiducials": [{"x": x, "y": y} for x, y in FIDUCIAL_CENTERS],
        "question_count": question_count,
        "options": options,
        "bubble_radius": round(bubble_radius, 2),
        "set_bubbles": set_bubbles,
        "questions": questions,
    }


def _draw_fiducial(img: np.ndarray, cx: int, cy: int) -> None:
    """Draw concentric square bullseye fiducial marker."""
    cv2.rectangle(img, (cx - 24, cy - 24), (cx + 24, cy + 24), (0, 0, 0), -1)
    cv2.rectangle(img, (cx - 14, cy - 14), (cx + 14, cy + 14), (255, 255, 255), -1)
    cv2.rectangle(img, (cx - 6, cy - 6), (cx + 6, cy + 6), (0, 0, 0), -1)


def render_raptor_omr_sheet(
    config: Optional[Dict[str, Any]] = None,
    filled_answers: Optional[Dict[int, Any]] = None,
    student_info: Optional[Dict[str, str]] = None,
    set_code: Optional[str] = None,
) -> np.ndarray:
    """
    Render the official Raptor Academy 200-Q OMR sheet preserving ALL original
    artwork, logos, Telugu/English text, watermarks, community section, undertaking,
    and timing tracks from assets/raptor_prelim_200_blank.jpg.
    """
    cfg = config or {}
    layout = get_raptor_200_layout(cfg)

    if os.path.exists(RAPTOR_TEMPLATE_ASSET):
        img = cv2.imread(RAPTOR_TEMPLATE_ASSET)
        if img is not None and (img.shape[1] != RAPTOR_W or img.shape[0] != RAPTOR_H):
            img = cv2.resize(img, (RAPTOR_W, RAPTOR_H), interpolation=cv2.INTER_LANCZOS4)
    else:
        img = None

    if img is None:
        img = np.full((RAPTOR_H, RAPTOR_W, 3), 255, dtype=np.uint8)
        magenta = (115, 45, 195)
        cv2.putText(img, "RAPTOR ACADEMY - OMR ANSWER SHEET (200 Q)", (240, 95), cv2.FONT_HERSHEY_SIMPLEX, 1.05, (20, 20, 175), 3, cv2.LINE_AA)
        for i in range(56):
            y = int(round(289.5 + i * ((1931.1 - 289.5) / 55.0)))
            cv2.rectangle(img, (119, y - 5), (147, y + 5), (20, 20, 20), -1)
            cv2.rectangle(img, (1344, y - 5), (1372, y + 5), (20, 20, 20), -1)
        for sb in layout["set_bubbles"]:
            cv2.circle(img, (int(sb["cx"]), int(sb["cy"])), int(sb["r"]), magenta, 2, cv2.LINE_AA)
        for q_item in layout["questions"]:
            cv2.putText(img, f"{q_item['q']}", (int(q_item["label_x"]), int(q_item["label_y"])), cv2.FONT_HERSHEY_SIMPLEX, 0.45, magenta, 1, cv2.LINE_AA)
            for b in q_item["bubbles"]:
                cv2.circle(img, (int(b["cx"]), int(b["cy"])), int(b["r"]), magenta, 1, cv2.LINE_AA)

    # Overlay optional student metadata cleanly onto the dotted fields
    s_info = student_info or {}
    if s_info.get("student_id"):
        cv2.putText(img, str(s_info["student_id"])[:22], (455, 166), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (20, 35, 110), 2, cv2.LINE_AA)
    if s_info.get("student_name"):
        cv2.putText(img, str(s_info["student_name"])[:28], (455, 196), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (20, 35, 110), 2, cv2.LINE_AA)

    # Overlay optional Set / Booklet Code mark
    if set_code:
        for sb in layout["set_bubbles"]:
            if sb["option"] == set_code.upper():
                cv2.circle(img, (int(sb["cx"]), int(sb["cy"])), max(2, int(sb["r"] * 0.9)), (25, 25, 25), -1, cv2.LINE_AA)

    # Overlay optional filled MCQ answers
    filled = filled_answers or {}
    for q_item in layout["questions"]:
        q_num = q_item["q"]
        ans_val = filled.get(q_num) if q_num in filled else filled.get(str(q_num))
        if ans_val is None:
            continue
        for b in q_item["bubbles"]:
            cx, cy, r = int(b["cx"]), int(b["cy"]), int(b["r"])
            opt = b["option"]
            if isinstance(ans_val, str) and opt == ans_val.upper():
                cv2.circle(img, (cx, cy), max(2, int(r * 0.88)), (25, 25, 25), -1, cv2.LINE_AA)
            elif isinstance(ans_val, (list, tuple)) and opt in [str(x).upper() for x in ans_val]:
                cv2.circle(img, (cx, cy), max(2, int(r * 0.88)), (25, 25, 25), -1, cv2.LINE_AA)

    return img


def render_omr_sheet(
    config: Optional[Dict[str, Any]] = None,
    filled_answers: Optional[Dict[int, Any]] = None,
    student_info: Optional[Dict[str, str]] = None,
    set_code: Optional[str] = None,
) -> np.ndarray:
    """
    Render a standardized printable OMR answer sheet (or synthetic filled test sheet).
    filled_answers: optional map { q_num: "B" | ["A","C"] | {"option":"B","fill":0.95} }
    """
    cfg = config or {}
    if str(cfg.get("template_id") or "") == "raptor-prelim-200":
        return render_raptor_omr_sheet(cfg, filled_answers, student_info, set_code)
    layout = get_template_layout(cfg)
    img = np.full((CANONICAL_H, CANONICAL_W, 3), 255, dtype=np.uint8)

    # Outer border
    cv2.rectangle(img, (38, 38), (CANONICAL_W - 38, CANONICAL_H - 38), (40, 40, 40), 2)

    # 4 corner fiducial markers + TL orientation anchor bar
    for fx, fy in FIDUCIAL_CENTERS:
        _draw_fiducial(img, int(fx), int(fy))
    x1, y1, x2, y2 = ORIENTATION_ANCHOR_BOX
    cv2.rectangle(img, (x1, y1), (x2, y2), (0, 0, 0), -1)

    # Header text
    title = str(cfg.get("exam_name") or "STANDARDIZED OMR EXAMINATION SHEET").upper()
    subject = str(cfg.get("subject") or "General Assessment")
    exam_date = str(cfg.get("exam_date") or "____ / ____ / 20__")
    s_info = student_info or {}
    student_name = s_info.get("student_name") or "______________________________"
    student_id = s_info.get("student_id") or "____________________"

    cv2.putText(img, title[:52], (190, 92), cv2.FONT_HERSHEY_SIMPLEX, 0.88, (15, 23, 42), 2, cv2.LINE_AA)
    cv2.putText(
        img,
        f"Template: {layout['template_id']}  |  Subject: {subject}  |  Date: {exam_date}",
        (190, 126),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.52,
        (71, 85, 105),
        1,
        cv2.LINE_AA,
    )

    # 16-bit template ID binary timing bar (starts with sync bit=1)
    bx0, by0 = TEMPLATE_BAR_ORIGIN
    code = layout["template_code"]
    for bit_idx in range(16):
        bit_val = (code >> (15 - bit_idx)) & 1
        rx = bx0 + bit_idx * (TEMPLATE_BAR_BIT_W + 2)
        if bit_val:
            cv2.rectangle(img, (rx, by0), (rx + TEMPLATE_BAR_BIT_W, by0 + TEMPLATE_BAR_BIT_H), (0, 0, 0), -1)
        else:
            cv2.rectangle(img, (rx, by0), (rx + TEMPLATE_BAR_BIT_W, by0 + TEMPLATE_BAR_BIT_H), (180, 180, 180), 1)

    # Student metadata box
    cv2.rectangle(img, (74, 168), (CANONICAL_W - 74, 292), (100, 116, 139), 2)
    cv2.putText(img, f"Student Name: {student_name}", (96, 212), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (15, 23, 42), 2, cv2.LINE_AA)
    cv2.putText(img, f"Hall Ticket / ID: {student_id}", (96, 258), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (15, 23, 42), 2, cv2.LINE_AA)

    # Set / Booklet code bubbles
    cv2.putText(img, "Set / Booklet:", (800, 240), cv2.FONT_HERSHEY_SIMPLEX, 0.58, (15, 23, 42), 2, cv2.LINE_AA)
    for sb in layout["set_bubbles"]:
        cx, cy, r = int(sb["cx"]), int(sb["cy"]), int(sb["r"])
        cv2.circle(img, (cx, cy), r, (30, 41, 59), 2, cv2.LINE_AA)
        if set_code and sb["option"] == set_code.upper():
            cv2.circle(img, (cx, cy), max(2, r - 2), (20, 20, 20), -1, cv2.LINE_AA)
        else:
            cv2.putText(img, sb["option"], (cx - 5, cy + 5), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (100, 116, 139), 1, cv2.LINE_AA)

    # Instructions banner
    cv2.putText(
        img,
        "INSTRUCTIONS: Completely darken the circle using black/blue pen or dark pencil. Do not make stray marks.",
        (76, 326),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.52,
        (51, 65, 85),
        1,
        cv2.LINE_AA,
    )
    cv2.line(img, (74, 342), (CANONICAL_W - 74, 342), (148, 163, 184), 2)

    # Draw Question Bubble Grid
    filled = filled_answers or {}
    for q_item in layout["questions"]:
        q_num = q_item["q"]
        cv2.putText(
            img,
            f"{q_num:02d}.",
            (int(q_item["label_x"]), int(q_item["label_y"])),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.62,
            (15, 23, 42),
            2,
            cv2.LINE_AA,
        )

        ans_val = filled.get(q_num) if q_num in filled else filled.get(str(q_num))
        for b in q_item["bubbles"]:
            cx, cy, r = int(b["cx"]), int(b["cy"]), int(b["r"])
            opt = b["option"]
            cv2.circle(img, (cx, cy), r, (30, 41, 59), 2, cv2.LINE_AA)
            cv2.putText(img, opt, (cx - 5, cy + 5), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (165, 172, 184), 1, cv2.LINE_AA)

            # Optional test fill rendering
            if ans_val is not None:
                if isinstance(ans_val, str) and opt == ans_val.upper():
                    cv2.circle(img, (cx, cy), max(2, int(r * 0.88)), (22, 22, 22), -1, cv2.LINE_AA)
                elif isinstance(ans_val, (list, tuple)) and opt in [str(x).upper() for x in ans_val]:
                    cv2.circle(img, (cx, cy), max(2, int(r * 0.88)), (22, 22, 22), -1, cv2.LINE_AA)
                elif isinstance(ans_val, dict) and opt in ans_val:
                    # Partial / custom fill ratio (0..1) or color
                    spec = ans_val[opt]
                    ratio = float(spec.get("fill", 0.9)) if isinstance(spec, dict) else float(spec)
                    color = tuple(spec.get("color", (25, 25, 25))) if isinstance(spec, dict) else (25, 25, 25)
                    fill_r = max(2, int(r * min(0.92, max(0.15, ratio))))
                    cv2.circle(img, (cx, cy), fill_r, color, -1, cv2.LINE_AA)

    return img


def encode_png_data_url(img: np.ndarray) -> str:
    ok, buf = cv2.imencode(".png", img)
    if not ok:
        raise ValueError("Failed to encode PNG")
    b64 = base64.b64encode(buf.tobytes()).decode("ascii")
    return f"data:image/png;base64,{b64}"
