# System Architecture

## Overview
Exam Auto-Grader Pro separates web/business orchestration from computer-vision image processing:

```
+-----------------------+       HTTP/Cookies/CSRF       +-----------------------------+
|  Browser SPA          | <---------------------------> |  Node.js + Express Backend  |
|  (public/index.html,  |                               |  (server.js, src/routes/*)  |
|   app.js, styles.css) |                               +--------------+--------------+
|  + Tesseract.js       |                                              |
+-----------------------+                      +-----------------------+-----------------------+
                                               |                                               |
                                               v                                               v
                                 +---------------------------+                   +---------------------------+
                                 |  SQLite (node:sqlite WAL) |                   | Python FastAPI OMR Engine |
                                 |  data/exam_grader.db      |                   | (omr_service/main.py)     |
                                 |  + data/backups/          |                   | OpenCV + NumPy + PyMuPDF  |
                                 +---------------------------+                   +---------------------------+
```

## Module Responsibilities
1. **`server.js`**: Initializes SQLite, applies security headers, rate limiting, cookie session parsing, serves `public/` exclusively, mounts `/api/auth`, `/api` exam/grading routes, and handles errors centrally.
2. **`src/security.js`**: `scrypt` password hashing, HMAC-SHA256 session cookies, CSRF enforcement, RBAC middleware, and magic-byte file verification.
3. **`src/db.js`**: Relational schema migrations (`schema_migrations`), foreign keys, transactions, automatic legacy `data/db.json` import, audit log writer, and WAL-checkpointed SQLite backup utility.
4. **`src/grading.js`**: Deterministic scoring for MCQ (negative marking, partial credit, blank/uncertain handling), short-answer (exact, keyword, fuzzy), and descriptive rubrics.
5. **`omr_service/`**: Stateless OpenCV microservice decoding images/PDFs, applying 4-point homography perspective correction, illumination normalization, 16-bit template barcode decoding, and pixel-level bubble fill analysis.
