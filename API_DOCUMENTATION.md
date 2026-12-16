# API Documentation — Enterprise OMR SaaS

All `/api/*` routes (except `/api/health`, `/api/auth/login`, `/api/auth/register`, `/api/auth/logout`, `/api/auth/me`) require an authenticated HttpOnly `eag_session` cookie. Mutating requests require `x-csrf-token`. All tenant resources are strictly scoped by `organization_id`.

## Auth, Multi-Tenancy & Organization (`/api/auth`)
- `POST /api/auth/login` — Sign in (`username`, `password`).
- `POST /api/auth/register` — Self-service isolated Organization + `org_admin` registration.
- `POST /api/auth/logout` / `GET /api/auth/me`
- `GET /api/auth/users`, `POST /api/auth/users` — Tenant-scoped team & role management (`org_admin`, `examiner`, `reviewer`, `student`).
- `GET /api/auth/organization`, `POST /api/auth/organization` — Organization settings, subscription plan, and monthly usage.

## Answer Key Intelligence & Examinations (`/api`)
- `GET /api/groq/status` — Returns `{ configured, model }` (never exposes `GROQ_API_KEY`).
- `POST /api/keys/extract` — Multipart upload (PDF, JPG, JPEG, PNG) -> PyMuPDF/Tesseract OCR + optional Groq AI structured extraction.
- `POST /api/keys/verify` — Validates extracted questions against expected range, options, duplicates, and gaps.
- `GET /api/keys`, `POST /api/keys`, `DELETE /api/keys/:id` — Tenant-isolated exam & answer key management.
- `GET /api/templates`, `POST /api/templates` — OMR templates & calibration thresholds.

## OMR, Server-Side Batches, Review Queue & Exports (`/api`)
- `POST /api/omr/analyze` — Single-sheet OpenCV OMR + deterministic grading.
- `POST /api/batches` — Multi-file / multi-page PDF upload -> background worker queue (concurrency=2, error isolation).
- `GET /api/batches`, `GET /api/batches/:id`, `POST /api/batches/:id/retry` — Monitor batch progress & retry failed sheets.
- `GET /api/submissions` — Ranked, searchable submissions (`rank`, `sectionScores`, `reviewStatus`).
- `GET /api/review-queue` — Submissions pending manual review.
- `POST /api/submissions/:id/override`, `POST /api/submissions/:id/approve-review`
- `GET /api/submissions/:id/original`, `GET /api/submissions/:id/annotated` — Tenant-authorized image downloads.
- `GET /api/analytics`, `POST /api/analytics/summarize` — Persisted analytics + optional Groq AI performance summary.
- `GET /api/exports/csv`, `GET /api/exports/xlsx`, `GET /api/exports/pdf` — Consolidated exports.
- `GET /api/audit-logs`, `POST /api/backup`, `GET /api/backups`
