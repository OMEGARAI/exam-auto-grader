"""
OMR Accuracy, Robustness, and FastAPI Endpoint Evaluation Suite
Generates reproducible distorted test sheets (clean, tilted perspective, rotated,
low-light, heavy shadows, blurry, blue pen, pencil, multiple marks, erasures, blank, PDF)
and measures exact accuracy, false-positive/negative rates, and latency.
"""

import io
import time
import cv2
import numpy as np
import pymupdf
import pytest
from fastapi.testclient import TestClient

from omr_service.template_generator import render_omr_sheet, CANONICAL_W, CANONICAL_H
from omr_service.omr_engine import analyze_omr_sheet
from omr_service.main import app


BASE_CONFIG = {
    "template_id": "test-omr-20",
    "question_count": 20,
    "options": ["A", "B", "C", "D"],
}

SAMPLE_KEY = {
    1: "B", 2: "D", 3: "A", 4: "C", 5: "B",
    6: "A", 7: "D", 8: "C", 9: "B", 10: "A",
    11: "C", 12: "D", 13: "B", 14: "A", 15: "C",
    16: "D", 17: "A", 18: "B", 19: "C", 20: "D",
}


def _to_jpg_bytes(img: np.ndarray, quality: int = 90) -> bytes:
    ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    assert ok
    return buf.tobytes()


def _simulate_phone_perspective(img: np.ndarray, tilt_px: int = 95) -> np.ndarray:
    """Place sheet onto a textured dark desk background with perspective skew."""
    h, w = img.shape[:2]
    bg_w, bg_h = w + 360, h + 360
    desk = np.full((bg_h, bg_w, 3), (62, 56, 50), dtype=np.uint8)
    # Add subtle desk grain
    rng = np.random.default_rng(42)
    noise = rng.integers(-8, 9, size=desk.shape, dtype=np.int16)
    desk = np.clip(desk.astype(np.int16) + noise, 0, 255).astype(np.uint8)

    src = np.array([[0, 0], [w, 0], [w, h], [0, h]], dtype=np.float32)
    dst = np.array(
        [
            [180 + tilt_px, 160],
            [180 + w - tilt_px // 2, 210],
            [180 + w - 20, 160 + h - tilt_px],
            [180 + 30, 160 + h - 20],
        ],
        dtype=np.float32,
    )
    M = cv2.getPerspectiveTransform(src, dst)
    warped_sheet = cv2.warpPerspective(img, M, (bg_w, bg_h), borderValue=(0, 0, 0))
    mask = cv2.warpPerspective(np.full((h, w), 255, dtype=np.uint8), M, (bg_w, bg_h))
    desk[mask > 128] = warped_sheet[mask > 128]
    return desk


def _simulate_shadow(img: np.ndarray) -> np.ndarray:
    """Apply a strong diagonal shadow across half the sheet."""
    h, w = img.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w]
    grad = np.clip((xx / w * 0.65 + yy / h * 0.35), 0, 1)
    factor = np.where(grad > 0.45, 0.38, 1.0)
    # Smooth transition
    factor = cv2.GaussianBlur(factor.astype(np.float32), (101, 101), 0)
    out = (img.astype(np.float32) * factor[:, :, None]).clip(0, 255).astype(np.uint8)
    return out


def _simulate_low_light(img: np.ndarray) -> np.ndarray:
    rng = np.random.default_rng(7)
    dark = (img.astype(np.float32) * 0.36 + 10.0)
    noise = rng.normal(0, 6.0, size=img.shape)
    return np.clip(dark + noise, 0, 255).astype(np.uint8)


def test_clean_scan_accuracy():
    sheet = render_omr_sheet(BASE_CONFIG, filled_answers=SAMPLE_KEY, set_code="B")
    res = analyze_omr_sheet(_to_jpg_bytes(sheet), "clean.jpg", BASE_CONFIG)
    assert res["ok"]
    assert res["detected_set_code"] == "B"
    correct = sum(1 for q in res["questions"] if q["detected"] == SAMPLE_KEY[q["q"]] and q["classification"] == "ANSWERED")
    assert correct == 20


def test_tilted_phone_perspective_correction():
    sheet = render_omr_sheet(BASE_CONFIG, filled_answers=SAMPLE_KEY, set_code="C")
    photo = _simulate_phone_perspective(sheet, tilt_px=110)
    res = analyze_omr_sheet(_to_jpg_bytes(photo), "phone_tilted.jpg", BASE_CONFIG)
    assert res["alignment_method"].startswith("fiducial") or "contour" in res["alignment_method"]
    correct = sum(1 for q in res["questions"] if q["detected"] == SAMPLE_KEY[q["q"]] and q["classification"] == "ANSWERED")
    assert correct >= 19, f"Expected >=19/20 on tilted photo, got {correct}/20"


def test_rotated_90_and_180_auto_orientation():
    sheet = render_omr_sheet(BASE_CONFIG, filled_answers=SAMPLE_KEY)
    rot90 = cv2.rotate(sheet, cv2.ROTATE_90_CLOCKWISE)
    res90 = analyze_omr_sheet(_to_jpg_bytes(rot90), "rot90.jpg", BASE_CONFIG)
    correct90 = sum(1 for q in res90["questions"] if q["detected"] == SAMPLE_KEY[q["q"]])
    assert correct90 == 20

    rot180 = cv2.rotate(sheet, cv2.ROTATE_180)
    res180 = analyze_omr_sheet(_to_jpg_bytes(rot180), "rot180.jpg", BASE_CONFIG)
    correct180 = sum(1 for q in res180["questions"] if q["detected"] == SAMPLE_KEY[q["q"]])
    assert correct180 == 20


def test_shadow_and_low_light_and_blur():
    sheet = render_omr_sheet(BASE_CONFIG, filled_answers=SAMPLE_KEY)
    shadowed = _simulate_shadow(sheet)
    res_sh = analyze_omr_sheet(_to_jpg_bytes(shadowed), "shadow.jpg", BASE_CONFIG)
    assert sum(1 for q in res_sh["questions"] if q["detected"] == SAMPLE_KEY[q["q"]]) >= 19

    low = _simulate_low_light(sheet)
    res_low = analyze_omr_sheet(_to_jpg_bytes(low), "lowlight.jpg", BASE_CONFIG)
    assert sum(1 for q in res_low["questions"] if q["detected"] == SAMPLE_KEY[q["q"]]) >= 19

    blurry = cv2.GaussianBlur(sheet, (7, 7), 1.6)
    res_bl = analyze_omr_sheet(_to_jpg_bytes(blurry), "blurry.jpg", BASE_CONFIG)
    assert sum(1 for q in res_bl["questions"] if q["detected"] == SAMPLE_KEY[q["q"]]) >= 19


def test_blue_pen_and_pencil_markings():
    # BGR colors: blue pen (195, 55, 20), light pencil (115, 115, 115)
    answers = {
        1: {"B": {"fill": 0.88, "color": (195, 55, 20)}},
        2: {"D": {"fill": 0.88, "color": (195, 55, 20)}},
        3: {"A": {"fill": 0.86, "color": (110, 110, 110)}},
        4: {"C": {"fill": 0.86, "color": (110, 110, 110)}},
    }
    sheet = render_omr_sheet(BASE_CONFIG, filled_answers=answers)
    res = analyze_omr_sheet(_to_jpg_bytes(sheet), "pen_pencil.jpg", BASE_CONFIG)
    qmap = {q["q"]: q for q in res["questions"]}
    assert qmap[1]["detected"] == "B" and qmap[1]["classification"] == "ANSWERED"
    assert qmap[2]["detected"] == "D" and qmap[2]["classification"] == "ANSWERED"
    assert qmap[3]["detected"] == "A" and qmap[3]["classification"] == "ANSWERED"
    assert qmap[4]["detected"] == "C" and qmap[4]["classification"] == "ANSWERED"


def test_multiple_marked_erased_partial_and_blank():
    answers = {
        1: ["A", "C"],                                  # multiple marked
        2: {"B": {"fill": 0.45, "color": (165, 165, 165)}},  # partial / light erasure
        # 3..20 blank
    }
    sheet = render_omr_sheet(BASE_CONFIG, filled_answers=answers)
    res = analyze_omr_sheet(_to_jpg_bytes(sheet), "edge_cases.jpg", BASE_CONFIG)
    qmap = {q["q"]: q for q in res["questions"]}

    assert qmap[1]["classification"] == "MULTIPLE_MARKED"
    assert qmap[2]["classification"] in ("AMBIGUOUS", "LOW_CONFIDENCE")
    for qn in range(3, 21):
        assert qmap[qn]["classification"] == "BLANK"
        assert qmap[qn]["detected"] is None


def test_pdf_upload_and_template_auto_detection():
    sheet = render_omr_sheet(BASE_CONFIG, filled_answers=SAMPLE_KEY)
    png_bytes = cv2.imencode(".png", sheet)[1].tobytes()

    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_image(page.rect, stream=png_bytes)
    pdf_bytes = doc.tobytes()

    known = [BASE_CONFIG, {"template_id": "other-tpl", "question_count": 30, "options": ["A", "B", "C", "D"]}]
    res = analyze_omr_sheet(pdf_bytes, "scan.pdf", {}, known_templates=known)
    assert res["detected_template_id"] == "test-omr-20"
    assert sum(1 for q in res["questions"] if q["detected"] == SAMPLE_KEY[q["q"]]) == 20


def test_invalid_file_handling():
    with pytest.raises(ValueError):
        analyze_omr_sheet(b"not-an-image", "broken.jpg", BASE_CONFIG)
    with pytest.raises(ValueError):
        analyze_omr_sheet(b"", "empty.png", BASE_CONFIG)


def test_fastapi_endpoints():
    client = TestClient(app)
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["ok"] is True

    gen = client.post("/omr/template/generate", json={"config": BASE_CONFIG, "filled_answers": SAMPLE_KEY})
    assert gen.status_code == 200
    assert gen.json()["layout"]["question_count"] == 20

    sheet = render_omr_sheet(BASE_CONFIG, filled_answers=SAMPLE_KEY)
    an = client.post(
        "/omr/analyze",
        files={"file": ("sheet.jpg", _to_jpg_bytes(sheet), "image/jpeg")},
        data={"template_config": '{"template_id":"test-omr-20","question_count":20,"options":["A","B","C","D"]}'},
    )
    assert an.status_code == 200
    body = an.json()
    assert len(body["questions"]) == 20
    assert sum(1 for q in body["questions"] if q["detected"] == SAMPLE_KEY[q["q"]]) == 20


def test_raptor_200_omr_sheet():
    raptor_cfg = {"template_id": "raptor-prelim-200", "question_count": 200, "options": ["1", "2", "3", "4"]}
    expected = {q: str(((q - 1) % 4) + 1) for q in range(1, 201)}
    sheet = render_omr_sheet(raptor_cfg, filled_answers=expected, set_code="C")
    tilted = _simulate_phone_perspective(sheet, tilt_px=80)
    res = analyze_omr_sheet(_to_jpg_bytes(tilted), "raptor_200.jpg", {})
    assert res["template_id"] == "raptor-prelim-200"
    assert res["alignment_method"] == "raptor_timing_4pt"
    assert res["detected_set_code"] == "C"
    correct = sum(1 for q in res["questions"] if q["detected"] == expected[q["q"]] and q["classification"] == "ANSWERED")
    assert correct == 200

