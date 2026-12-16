"""
FastAPI Service for Photo OMR Engine
Run: uvicorn omr_service.main:app --host 127.0.0.1 --port 8001
"""

from __future__ import annotations
import json
from typing import Optional
from fastapi import FastAPI, File, Form, UploadFile, HTTPException
from fastapi.middleware.cors import CORSMiddleware
import cv2

from .omr_engine import (
    decode_input_bytes,
    align_and_warp_sheet,
    normalize_illumination,
    analyze_omr_sheet,
    get_pdf_page_count,
    extract_pdf_text_and_pages,
    render_annotated_sheet,
)
from .template_generator import (
    RAPTOR_TEMPLATE_ASSET,
    get_template_layout,
    render_omr_sheet,
    encode_png_data_url,
)
import base64
import os

app = FastAPI(title="Exam Auto-Grader Pro — OMR Service", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:8080", "http://localhost:8080", "http://127.0.0.1:8765", "http://localhost:8765"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

MAX_UPLOAD_BYTES = 20 * 1024 * 1024  # 20 MB


def _parse_json_field(raw: Optional[str], default):
    if not raw:
        return default
    try:
        return json.loads(raw)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid JSON parameter: {exc}")


@app.get("/health")
def health():
    return {"ok": True, "service": "omr-opencv-engine", "opencv": cv2.__version__}


@app.post("/omr/analyze")
async def omr_analyze(
    file: UploadFile = File(...),
    template_config: Optional[str] = Form(None),
    calibration: Optional[str] = Form(None),
    known_templates: Optional[str] = Form(None),
    page_index: int = Form(0),
):
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="File exceeds 20MB limit")

    tpl_cfg = _parse_json_field(template_config, {})
    cal_cfg = _parse_json_field(calibration, {})
    known_list = _parse_json_field(known_templates, [])

    try:
        return analyze_omr_sheet(
            file_bytes=data,
            filename=file.filename or "",
            template_config=tpl_cfg,
            calibration=cal_cfg,
            known_templates=known_list,
            page_index=page_index,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"OMR processing error: {exc}")


@app.post("/omr/preprocess")
async def omr_preprocess(
    file: UploadFile = File(...),
    page_index: int = Form(0),
):
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="File exceeds 20MB limit")

    try:
        raw = decode_input_bytes(data, file.filename or "", page_index=page_index)
        warped, method, rot, auto_tpl = align_and_warp_sheet(raw)
        enhanced, _ = normalize_illumination(warped, dropout_ink="magenta" if auto_tpl == "raptor-prelim-200" else None)
        return {
            "ok": True,
            "alignment_method": method,
            "detected_rotation_deg": rot,
            "original_preview": encode_png_data_url(raw),
            "warped_image": encode_png_data_url(warped),
            "preprocessed_image": encode_png_data_url(cv2.cvtColor(enhanced, cv2.COLOR_GRAY2BGR)),
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/omr/template/generate")
async def omr_template_generate(payload: dict):
    try:
        cfg = payload.get("config") or payload
        filled = payload.get("filled_answers")
        s_info = payload.get("student_info")
        set_code = payload.get("set_code")
        layout = get_template_layout(cfg)

        # Serve exact untouched original Raptor Academy image when blank
        if (
            str(cfg.get("template_id") or "") == "raptor-prelim-200"
            and not filled
            and not s_info
            and not set_code
            and os.path.exists(RAPTOR_TEMPLATE_ASSET)
        ):
            with open(RAPTOR_TEMPLATE_ASSET, "rb") as f:
                b64 = base64.b64encode(f.read()).decode("ascii")
            return {"ok": True, "image": f"data:image/jpeg;base64,{b64}", "layout": layout}

        img = render_omr_sheet(
            config=cfg,
            filled_answers=filled,
            student_info=s_info,
            set_code=set_code,
        )
        return {
            "ok": True,
            "image": encode_png_data_url(img),
            "layout": layout,
        }
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/omr/template/layout")
async def omr_template_layout(payload: dict):
    return {"ok": True, "layout": get_template_layout(payload)}


@app.post("/omr/pdf-info")
async def omr_pdf_info(file: UploadFile = File(...)):
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file")
    return {"ok": True, "page_count": get_pdf_page_count(data)}


@app.post("/omr/extract-pdf-text")
async def omr_extract_pdf_text(file: UploadFile = File(...), force_images: bool = Form(False)):
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file")
    try:
        return {"ok": True, **extract_pdf_text_and_pages(data, force_images=force_images)}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"PDF extraction failed: {exc}")


@app.post("/omr/annotate")
async def omr_annotate(
    file: UploadFile = File(...),
    graded_results: str = Form("[]"),
    summary: Optional[str] = Form(None),
    template_id: Optional[str] = Form(""),
    page_index: int = Form(0),
):
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file")
    res_list = _parse_json_field(graded_results, [])
    sum_obj = _parse_json_field(summary, None)
    try:
        raw = decode_input_bytes(data, file.filename or "", page_index=page_index)
        warped, _, _, _ = align_and_warp_sheet(raw, template_hint=template_id or "")
        png_bytes = render_annotated_sheet(warped, res_list, sum_obj)
        return {"ok": True, "annotated_image": f"data:image/png;base64,{base64.b64encode(png_bytes).decode('ascii')}"}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Annotation error: {exc}")
