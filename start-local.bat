@echo off
title Exam Auto-Grader SaaS
cd /d "%~dp0"
echo Starting Python OpenCV OMR Service on port 8001...
start "OMR Engine (8001)" /min cmd /c "python -m uvicorn omr_service.main:app --host 127.0.0.1 --port 8001"
timeout /t 2 /nobreak >nul
echo Starting Node.js SaaS Server...
start "" "http://localhost:8765"
node server.js
