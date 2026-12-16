"""
Reproducible OMR Benchmark Runner — measures actual accuracy, FPR, FNR, ambiguous rate, and latency.
"""

import json
import cv2
from omr_service.template_generator import render_omr_sheet
from omr_service.omr_engine import analyze_omr_sheet
from omr_service.test_omr import (
    BASE_CONFIG,
    SAMPLE_KEY,
    _to_jpg_bytes,
    _simulate_phone_perspective,
    _simulate_shadow,
    _simulate_low_light,
)


def run_benchmark():
    clean = render_omr_sheet(BASE_CONFIG, filled_answers=SAMPLE_KEY, set_code="B")
    scenarios = [
        ("clean_scan", clean, SAMPLE_KEY),
        ("tilted_phone_photo", _simulate_phone_perspective(clean, 110), SAMPLE_KEY),
        ("rotated_90_cw", cv2.rotate(clean, cv2.ROTATE_90_CLOCKWISE), SAMPLE_KEY),
        ("rotated_180", cv2.rotate(clean, cv2.ROTATE_180), SAMPLE_KEY),
        ("heavy_shadow", _simulate_shadow(clean), SAMPLE_KEY),
        ("low_light_noisy", _simulate_low_light(clean), SAMPLE_KEY),
        ("gaussian_blur", cv2.GaussianBlur(clean, (7, 7), 1.6), SAMPLE_KEY),
        ("blank_sheet", render_omr_sheet(BASE_CONFIG, filled_answers={}), {}),
    ]

    total_q = 0
    correct_q = 0
    exact_sheets = 0
    false_positives = 0
    false_negatives = 0
    ambiguous_count = 0
    latencies = []
    details = []

    for name, img, expected in scenarios:
        res = analyze_omr_sheet(_to_jpg_bytes(img), f"{name}.jpg", BASE_CONFIG)
        latencies.append(res["diagnostics"]["processing_ms"])
        sheet_ok = True
        s_correct = 0

        for q in res["questions"]:
            total_q += 1
            exp_opt = expected.get(q["q"])
            det = q["detected"]
            cls = q["classification"]

            if cls in ("AMBIGUOUS", "LOW_CONFIDENCE", "MULTIPLE_MARKED"):
                ambiguous_count += 1

            if exp_opt is None:
                if det is None and cls == "BLANK":
                    correct_q += 1
                    s_correct += 1
                else:
                    false_positives += 1
                    sheet_ok = False
            else:
                if det == exp_opt and cls == "ANSWERED":
                    correct_q += 1
                    s_correct += 1
                else:
                    if det is None:
                        false_negatives += 1
                    sheet_ok = False

        if sheet_ok:
            exact_sheets += 1
        details.append({
            "scenario": name,
            "alignment": res["alignment_method"],
            "correct": f"{s_correct}/{len(res['questions'])}",
            "ms": res["diagnostics"]["processing_ms"],
        })

    summary = {
        "scenarios_tested": len(scenarios),
        "total_questions": total_q,
        "per_question_accuracy_pct": round(correct_q / total_q * 100, 2),
        "exact_sheet_accuracy_pct": round(exact_sheets / len(scenarios) * 100, 2),
        "false_positive_rate_pct": round(false_positives / total_q * 100, 2),
        "false_negative_rate_pct": round(false_negatives / total_q * 100, 2),
        "ambiguous_rate_pct": round(ambiguous_count / total_q * 100, 2),
        "avg_processing_ms": round(sum(latencies) / len(latencies), 2),
        "details": details,
    }
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    run_benchmark()
