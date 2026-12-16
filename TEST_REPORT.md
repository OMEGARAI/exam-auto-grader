# Test & Verification Report

## 1. Node.js Backend, Multi-Tenant, Exports & Groq Integration (`npm test`)
Executed: `node --test tests/api.test.js tests/groq.test.js`  
Result: **11 / 11 passed (0 failed, 0 skipped)** in `16.54 s`

Verified:
- `tests/api.test.js` (**7 / 7 passed**):
  - `scrypt` password hashing & magic-byte upload verification
  - Static exposure blocked (`GET /data/db.json` -> `404`, `GET /server.js` -> `404`) + unauthenticated `401`
  - Legacy `db.json` migration, CSRF enforcement (`403`), and RBAC
  - MCQ, negative marking, short-answer keywords, descriptive rubrics, and uncertain OMR review flags
  - Bulk persistence, manual overrides with immutable audit trail, and analytics
  - Spoofed file upload rejection (`400`)
  - Multi-tenant isolation (`Org B` registration, `0` cross-tenant exams/submissions, `404` cross-tenant access), review approval, and valid `.csv`, `.xlsx` (`PK`), and `.pdf` (`%PDF`) exports
- `tests/groq.test.js` (**4 / 4 passed**):
  - Graceful fallback when `GROQ_API_KEY` is missing
  - Error handling for invalid key (`401`), timeout (`504`), rate-limit (`429`), and malformed JSON (`502`)
  - Strict schema validation: flags incomplete keys (`missing`) and duplicate/conflicting questions without inventing answers
  - **Live Groq API (`openai/gpt-oss-120b`)**: 200-question structured key extraction (`200/200 verified`) and analytics summary generation

## 2. Python OpenCV Photo OMR Suite (`pytest`)
Executed: `python -m pytest omr_service/test_omr.py -v`  
Result: **10 / 10 passed (0 failed)** in `5.77 s`
- Includes clean scans, tilted phone perspective correction, `90°`/`180°` auto-rotation, heavy shadow/low-light/blur, blue pen & pencil markings, multiple-marked/erased/blank sheets, multi-format PDFs, invalid files, FastAPI endpoints, and the **Raptor Academy 200-Q** sheet (`200/200` on tilted phone photo).

## 3. Live End-to-End SaaS Workflow Verification
Executed against `http://localhost:8080` + `http://127.0.0.1:8001`:
- `healthGroq: true`, `healthOmr: true`
- PDF Answer Key -> PyMuPDF + Groq (`openai/gpt-oss-120b`) extraction -> verification (`verified: true`) -> publish key
- Bulk upload (1 valid sheet + 1 corrupt PNG): `processedSheets: 1`, `failedSheets: 1` (error isolated), annotated PNG (`200 OK`), Groq AI analytics summary (`799` chars).

## 4. Frontend Syntax & Static Serving
- `node --check public/app.js` passed.
- Live HTTP `200 OK` verified for `/`, `/styles.css`, `/app.js`, `/raptor-sheet.jpg`.
