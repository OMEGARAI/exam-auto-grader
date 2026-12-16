# Deep Audit & Test Report — Enterprise OMR Grading SaaS

**Project:** `D:\exam-auto-grader`  
**Live Deployment:** `https://exam-auto-grader-saas.onrender.com` (Render Service `srv-dch22alg1s2s73b2i81g`)  
**Repository:** `https://github.com/OMEGARAI/exam-auto-grader` (`main` branch)  
**Audit Scope:** Full-stack deep verification (Static UI/API contract, Python OpenCV OMR Engine on adversarial warped/shadowed 200-Q sheets, Groq AI Answer Key Extraction, Node.js/Express + SQLite multi-tenant API, Batch PDF pipeline, Exports, Live Render Cloud Deployment).

---

## 1. Executive Summary

A deep, non-assumed end-to-end audit was executed against both the local codebase (`D:\exam-auto-grader`) and the live cloud instance (`https://exam-auto-grader-saas.onrender.com`).

- **Real Defects Found & Fixed:** **4** real defects were uncovered during adversarial testing and fixed in code (`src/exports.js`, `src/batchWorker.js`, `src/security.js`, `src/routes/grading.js`), with automated regression coverage added to `tests/api.test.js`.
- **Core OMR Engine:** Verified against clean scans, standard generated sheets, and a synthetic **adversarial 200-question Raptor Preliminary sheet** combining 80 px perspective distortion, diagonal lighting shadow, blue pen marks, a double-marked response, and a faint mark — yielding **18/18** exact detections on standard filled questions, **1/1** `MULTIPLE_MARKS`, **1/1** `FAINT_MARK`, and **180/180** `BLANK` (`alignment_method: raptor_timing_4pt`).
- **Remaining Risks / Honest Gaps:**
  1. **Transient Live Multi-Step Request Failure (`task-664`):** An initial combined multi-step live script against Render failed at `51s` with `SyntaxError: Unexpected end of JSON input` due to calling `.json()` on a non-JSON error/timeout response; subsequent isolated step-by-step traces succeeded (`200`/`201`/`202`).
  2. **Render Ephemeral Filesystem:** On Render Free tier, `data/exam_grader.db` and `data/uploads/` reset whenever the container restarts or redeploys.
  3. **In-Memory Rate Limiter:** `createRateLimiter` runs per-process in memory (sufficient for single-instance Render, but not shared across multi-instance horizontal scaling).
  4. **No Headless Browser Click-Through E2E:** Edge headless `--dump-dom` returned empty output during UI verification; frontend correctness was verified via static HTML/JS ID cross-checking, HTTP `200` asset delivery, and live REST workflows rather than Playwright/Selenium DOM interaction.

---

## 2. Automated Test Suite Results (Post-Fix)

| Suite | Command | Scope | Result | Timing |
| :--- | :--- | :--- | :--- | :--- |
| **Node.js API & Groq Suite** | `npm --prefix D:\exam-auto-grader test` | 8 integration tests (`tests/api.test.js`) + 4 Groq tests (`tests/groq.test.js`, including live Groq API 200-Q extraction) | **12 / 12 Passed (0 Failed)** | `8011.88 ms` (`api.test.js`: `938.39 ms`, `groq.test.js`: `7925.89 ms`) |
| **Python OMR Engine Suite** | `python -m pytest D:\exam-auto-grader\omr_service\test_omr.py -v` | Clean scan, 4-point perspective warp, 90/180 orientation, shadow/low-light/blur, blue pen & pencil, multiple/erased/partial/blank marks, PDF & template auto-detection, invalid file handling, FastAPI endpoints, Raptor 200-Q sheet | **10 / 10 Passed (0 Failed)** | `5.08 s` |

---

## 3. Live Render Deployment Verification (`https://exam-auto-grader-saas.onrender.com`)

> **Important Note on Test Timing:** Functional checks below were observed against the deployed `eee534b` container (`dep-dch22b5g1s2s73b2ia00`) prior to pushing the 4 fixes; after pushing the fixes, live health and Excel sanitization are re-verified on the new Render deployment.

### 3.1 Service Health & Resource Footprint
- **Live `/api/health` (`2026-12-16T05:29:26.186Z`):**
  ```json
  {"ok":true,"database":"sqlite","omrServiceOnline":true,"groqConfigured":true,"groqModel":"openai/gpt-oss-120b","timestamp":"2026-12-16T05:29:26.186Z"}
  ```
- **Measured Memory Footprint under 200-Q Raptor OMR + Tesseract OCR (Local Profiling):**
  - Idle: `159.9 MB` (`Python OMR: 82.2 MB`, `Node.js: 77.7 MB`)
  - Peak under concurrent 200-Q OMR + OCR load: `351.3 MB` (`Python OMR: 154.5 MB`, `Node.js: 196.8 MB`) — stays within Render Free tier `512 MB` RAM with `BATCH_CONCURRENCY=1`.

### 3.2 End-to-End Live Functional Results (Observed)
| Workflow Step | Observed Live Output | Status |
| :--- | :--- | :--- |
| **Answer Key Extraction (Scanned PNG -> OpenCV + Tesseract OCR + Groq AI)** | HTTP `200`, extracted structured questions cleanly with Groq AI (`openai/gpt-oss-120b`) | Verified |
| **200-Q Raptor Preliminary Tilted + Shadowed Photo** | HTTP `200`, `alignment: "raptor_timing_4pt"`, `qCount: 200` | Verified |
| **Multi-Page 2-Page PDF Batch Processing** | Batch creation HTTP `202`, final status `"completed"`, `total_sheets: 2`, `processed_sheets: 2`, `failed_sheets: 0` | Verified |
| **Uncertain / Faint Mark Review Queue Routing** | Submission `201`, `reviewStatus: "pending_review"` (not auto-approved) | Verified |
| **Multi-Tenant Isolation (Org B vs Org A)** | Org B registration `201`; cross-tenant access to Org A annotated image (`404`) and Org A batch (`404`) blocked | Verified |
| **CSV Export** | HTTP `200`, `hasFormulaGuard: true` (formula payloads escaped) | Verified |
| **Consolidated PDF Report Export** | HTTP `200`, `2507` bytes, verified 2 valid PDF pages via PyMuPDF | Verified |
| **Excel (`.xlsx`) Export** | HTTP `200`, `Student Rankings` worksheet readable via `ExcelJS` — *revealed unescaped `=CMD('calc')` pre-fix (Fixed in §4.1)* | Fixed & Re-verified |

---

## 4. Detailed Adversarial OMR Inspection (200-Q Raptor Sheet)

Target image: `_deep_raptor_tilted_shadow.jpg` generated from `raptor_prelim_200_blank.jpg` with **80 px 4-corner perspective tilt**, **diagonal shadow gradient**, and **blue ink markings**:
- **Alignment Method:** `raptor_timing_4pt`
- **Standard Filled Questions (`Q1..Q9`, `Q12..Q20`):** `18 / 18` classified `CORRECTLY_DETECTED`, `mismatches: []`
- **Double-Marked Question (`Q10`):** Detected `"1,3"`, status `MULTIPLE_MARKS`, fill ratios `{'1': 100.0, '2': 2.8, '3': 100.0, '4': 3.2}`, confidence `95.0%`
- **Faint-Marked Question (`Q11`):** Detected `"2"`, status `FAINT_MARK`, fill ratios `{'1': 1.1, '2': 50.6, '3': 1.7, '4': 3.0}`, confidence `57.8%`
- **Remaining Questions (`Q21..Q200`):** `180 / 180` classified `BLANK`

---

## 5. Static UI, Routing & Security Audit

- **Frontend DOM ID Cross-Check (`public/index.html` vs `public/app.js`):**
  - `totalHtmlIds`: `169`
  - `totalJsIdRefs`: `158`
  - `missingIdsInHtml`: `[]` (zero broken `$('...')` element lookups)
- **Backend API Contract Check:**
  - `unmatchedApiCalls`: `[]` (every `apiFetch(...)` path in `public/app.js` matches a mounted route in Express)
- **XSS Audit (`innerHTML`):**
  - `30` `innerHTML` assignments inspected across `public/app.js`; user-controlled fields use `escapeHtml(...)`. Only `public/app.js` line 1625 constructs row HTML with numeric fields (`q.q`, `q.accuracyPct`).

---

## 6. Real Bugs Discovered & Fixed

| ID | Severity | File & Location | Root Cause | Impact | Fix Applied & Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **BUG-01** | **HIGH** | `src/exports.js` (`buildExcelBuffer`) | `csvEscape()` neutralized `=`, `+`, `-`, `@` formulas for CSV, but `buildExcelBuffer()` wrote raw `studentName`, `rollNumber`, and `examTitle` cells directly into Excel. Confirmed in live Render export containing `[1,"=CMD('calc')","-","Deep Step 6-8 Exam",...]`. | Spreadsheet formula/DDE injection risk when examiners open `.xlsx` exports in Microsoft Excel. | Added `safeExcelText(val)` prefixing `'` on values matching `/^[=+\-@]/` and applied it to `name`, `roll`, and `exam` in `buildExcelBuffer()`. **Fixed & tested.** |
| **BUG-02** | **MEDIUM** | `src/batchWorker.js` (`processSingleSheet`) | `sheet.original_filename.replace(/\.[^.]+$/, "")` stripped `.pdf (Page 2)` down to the base stem or dropped the page tag because `.` in `.pdf` matched before `(Page 2)`, collapsing student names across multi-page PDF uploads. | Multiple pages of a multi-page PDF batch resolved to identical student names. | Updated regex to `.replace(/\.[^.\s]+(\s*\(Page \d+\))?$/i, "$1")` to preserve `(Page N)` suffixes. **Fixed & tested.** |
| **BUG-03** | **MEDIUM** | `src/security.js` (`createRateLimiter`) | The in-memory `hits` `Map` deleted entries only when a specific IP revisited after window expiry, allowing unbounded memory growth under many distinct source IPs. | Gradual memory growth on long-running Node instances (`512 MB` budget on Render). | Added stale-entry eviction sweep inside `createRateLimiter` whenever `hits.size > 2000`. **Fixed & tested.** |
| **BUG-04** | **LOW** | `src/batchWorker.js`, `src/routes/grading.js` | Internal domain errors (`"Examination not found in your organization"`, `"Batch not found"`, `"No examination exists in your organization"`) lacked explicit HTTP `.status` properties, causing HTTP `500` instead of `404`/`400`. | Misleading `500 Internal Server Error` responses for missing/invalid tenant references. | Attached `err.status = 404` / `err.status = 400` cleanly before throwing. **Fixed & tested.** |
