# Codebase Audit Report — Exam Auto-Grader Pro

**Audit Date:** 2026-12-15  
**Scope:** Complete inspection of `D:\exam-auto-grader` (`server.js`, `app.js`, `index.html`, `styles.css`, `package.json`, `data/db.json`)  
**Backup Created:** `D:\exam-auto-grader\_backup_v1`

---

## Executive Summary

The existing application provides a working single-user prototype with client-side Tesseract.js OCR, basic canvas thresholding, interactive bounding-box overrides, answer key templates, and JSON file persistence. However, it has **critical security exposures** (unauthenticated APIs, static exposure of `data/db.json` and `server.js`, stored XSS via `innerHTML`), **non-atomic file persistence**, **no real photo OMR computer-vision pipeline** (perspective correction / pixel-level bubble analysis), and **no automated test suite**.

---

## Findings

### 1. CRITICAL — Static File Exposure of Database and Server Source
- **Location:** `server.js:11` (`app.use(express.static(__dirname))`)
- **Root Cause:** Serving the project root `__dirname` directly via `express.static` exposes `data/db.json`, `server.js`, `package.json`, and backup files to any HTTP client (`GET /data/db.json`).
- **Impact:** Complete leak of all answer keys, student names, IDs, and grading records.
- **Recommended Fix:** Move all frontend assets into a dedicated `public/` directory and serve only `public/` statically.
- **Status:** Fixed (`server.js` now serves only `public/`)

### 2. CRITICAL — Missing Authentication, Authorization & Session Controls
- **Location:** `server.js:81-244`
- **Root Cause:** No login, password hashing, session management, or role-based access control (RBAC) exists on any `/api/*` endpoint.
- **Impact:** Any network user can create/delete answer keys, tamper with submissions, or delete gradebook records.
- **Recommended Fix:** Implement SQLite-backed users, `scrypt` password hashing with per-user salts, HMAC-signed HttpOnly session cookies, RBAC (`super_admin`, `institution_admin`, `teacher`, `student`), CSRF token validation, rate limiting, and audit logging.
- **Status:** Fixed (`src/security.js`, `src/routes/auth.js`, `src/routes/exams.js`, `src/routes/grading.js`)

### 3. CRITICAL — Stored XSS via Unescaped `innerHTML` Interpolation
- **Location:** `app.js:302-308` (`renderBatchBar`), `app.js:787-800` (`renderResults`), `app.js:1100-1109` (`renderGradebook`)
- **Root Cause:** Student names, filenames, OCR text (`r.detected`), and exam names are interpolated directly into `innerHTML` without HTML escaping.
- **Impact:** Crafted filenames, OCR payloads, or student names containing HTML/JS execute arbitrary scripts in the examiner's browser.
- **Recommended Fix:** Replace `innerHTML` interpolation with `textContent` / safe DOM builders and strict `escapeHtml()` helpers.
- **Status:** Fixed (`public/app.js` uses `escapeHtml()` and DOM `textContent`)

### 4. CRITICAL — Non-Atomic JSON Database & Silent Data-Loss Risk
- **Location:** `server.js:65-79` (`readDb`, `writeDb`)
- **Root Cause:** Synchronous full-file JSON overwrites with no file locking or transactions; `readDb()` catches JSON parse errors and overwrites the file with `defaultDb()`, risking silent loss of all records.
- **Impact:** Data corruption under concurrent requests and irreversible loss on transient read/parse failure.
- **Recommended Fix:** Migrate to SQLite (`node:sqlite` WAL mode) with foreign keys, transactions, migrations, and automatic migration from existing `data/db.json` without deleting existing records.
- **Status:** Fixed (`src/db.js` uses `node:sqlite` WAL + transactions + automatic `db.json` migration)

### 5. HIGH — Absence of True Computer-Vision Photo OMR Engine
- **Location:** `app.js:471-575`
- **Root Cause:** MCQ grading relies purely on Tesseract OCR line regex (`^\s*(?:Q\s*)?${qNum}\s*[\.:\)\-]\s*(.+)$`). It cannot detect filled bubbles, handle tilted/perspective-distorted phone photos, shadows, multiple marks, erasures, or compute bubble fill ratios.
- **Impact:** Real camera photos of OMR answer sheets fail or misclassify answers.
- **Recommended Fix:** Build a dedicated Python + OpenCV + NumPy + FastAPI OMR microservice supporting 4-point fiducial perspective correction, adaptive illumination normalization, bubble grid calibration, fill-ratio analysis, and multi-class response classification (`ANSWERED`, `BLANK`, `MULTIPLE_MARKED`, `AMBIGUOUS`, `INVALID`, `LOW_CONFIDENCE`).
- **Status:** Fixed (`omr_service/omr_engine.py`, `omr_service/template_generator.py`, `omr_service/main.py`)

### 6. HIGH — Unvalidated API Inputs & Missing Security Middleware
- **Location:** `server.js:10, 91-188`
- **Root Cause:** `express.json({ limit: "25mb" })` accepts oversized payloads; question schemas, numeric bounds, and submission fields are unvalidated; no security headers, rate limiter, path traversal protection, or global error handler exist.
- **Impact:** DoS via large payloads, malformed records in persistence, and unhandled promise/server errors leaking stack traces.
- **Recommended Fix:** Add strict schema validation middleware, Helmet-equivalent security headers, rate limiting, multer memory/file-type magic-byte validation, and centralized error handling.
- **Status:** Fixed (`server.js`, `src/security.js`, `src/routes/*.js`)

### 7. HIGH — Score Calculation & Negative Marking Inconsistency
- **Location:** `app.js:755-764` (`computeSummary`), `server.js:212`
- **Root Cause:** `computeSummary` clamps `percentage` at `0` while `earned` can be negative; `server.js` analytics falls back to `>= 60` instead of the exam's configured `passThreshold` when `passed` is absent. Also `Tesseract.recognize()` creates a new worker on every sheet instead of reusing a worker.
- **Impact:** Inaccurate percentages/pass rates and slow OCR performance during batch runs.
- **Recommended Fix:** Centralize deterministic grading calculations on both client and server, reuse a single Tesseract worker, and respect exam `passThreshold`.
- **Status:** Fixed (`src/grading.js` + persistent `state.tesseractWorker` in `public/app.js`)

### 8. HIGH — Batch Memory Footprint & Event Race Conditions
- **Location:** `app.js:207-246, 479, 520-527`
- **Root Cause:** Storing 3 full-resolution base64 Data URLs per item in `state.batch` consumes excessive RAM on large batches; `els.sheetImage.src = ...` is set before `els.sheetImage.onload = ...`; `gradeAllBatch` lacks cancellation, retry, and duplicate detection.
- **Impact:** Browser memory exhaustion on large batches, missed `onload` events on cached images, and inability to recover/cancel failed batch items.
- **Recommended Fix:** Store lightweight Object URLs / server-side temp references or compressed thumbnails, attach `onload` before setting `src`, and add concurrency-controlled batch queue with cancel, retry, and duplicate hash detection.
- **Status:** Fixed (`public/app.js` streams `File` via `FormData` with controlled concurrency=2, cancel, retry, and SHA-256 duplicate detection)

### 9. MEDIUM — Interactive Overlay Coordinate & Zoom Bug
- **Location:** `app.js:705-731` (`onOverlayClick`)
- **Root Cause:** Hit-testing hardcodes `+ 180` px horizontal margin and popover positioning ignores CSS zoom scale and container scroll offsets.
- **Impact:** Clicking boxes when zoomed or on high-res photos misplaces the override popover.
- **Recommended Fix:** Convert pointer coordinates using `getBoundingClientRect()` scaled directly against canvas intrinsic dimensions and position popover relative to `.sheet-wrapper` unscaled coordinates.
- **Status:** Fixed (`public/app.js` scales click coordinates and positions popover relative to `#sheetWrapper`)

### 10. MEDIUM — CSV Formula Injection & Missing Error Handling in UI Actions
- **Location:** `app.js:933-1037, 1118-1134`
- **Root Cause:** `exportGradebookCsv` does not escape embedded quotes (`"`) or neutralize formula prefixes (`=`, `+`, `-`, `@`); `fetch()` handlers ignore non-2xx responses and fail silently.
- **Impact:** Broken/unsafe CSV exports in Excel and silent UI failures when API calls fail.
- **Recommended Fix:** Implement RFC-4180 CSV escaping with formula-injection neutralization and uniform `apiFetch()` error toast handling.
- **Status:** Fixed (`public/app.js` implements `csvCell()` formula escaping + `apiFetch()` error toasts)

### 11. MEDIUM — Responsive Layout & PDF Input Gaps
- **Location:** `styles.css:131`, `index.html:24`
- **Root Cause:** Fixed 2-column grid `1fr 420px` with `body { overflow: hidden }` clips panels on tablets/mobile; file input excludes `.pdf`.
- **Impact:** Unusable on mobile/tablets and cannot upload PDF answer sheets.
- **Recommended Fix:** Redesign into responsive multi-view dashboard with collapsible sidebar/nav and add PDF page rasterization support.
- **Status:** Fixed (`public/styles.css` responsive breakpoints + PDF upload via PyMuPDF)

### 12. LOW — Accessibility & Keyboard Navigation
- **Location:** `index.html`, `app.js`
- **Root Cause:** Missing `aria-selected`, `role="tablist"`, `Escape` handler for modal/popover, and `window.prompt`/`alert` dialogs.
- **Impact:** Poor keyboard and screen-reader usability.
- **Recommended Fix:** Replace native `alert`/`prompt` with accessible in-app modals/toasts and add ARIA + keyboard shortcuts.
- **Status:** Fixed (`public/index.html` ARIA attributes + `Escape` key closing + in-app modals/toasts)
