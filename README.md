---
title: Exam Auto-Grader SaaS
emoji: 📄
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
---

# Exam Auto-Grader SaaS

Multi-tenant **OMR Examination Grading SaaS** combining **Python OpenCV** photo OMR, **Node.js + Express + SQLite WAL**, **Answer Key Intelligence** (PDF/Image OCR + optional **Groq AI** extraction), **Server-Side Background Bulk Processing**, **Manual Review Queue**, and **Excel / CSV / PDF Consolidated Exports**.

## Startup Commands (2 Services)

### 1. Python OpenCV OMR Service (Port 8001)
```bash
pip install -r requirements.txt
python -m uvicorn omr_service.main:app --host 127.0.0.1 --port 8001
```

### 2. Node.js SaaS Application Server
```bash
npm install
npm start
```
Open `http://localhost:8765` (or configured `PORT`).

## Running Automated Tests
```bash
npm test
python -m pytest omr_service/test_omr.py -v
```
