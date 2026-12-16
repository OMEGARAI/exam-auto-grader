# Deployment Guide (Free Hosting & Local Startup)

## Prerequisites (Local)
- **Node.js** `>= 22.x` (tested on `v24.19.0`, uses built-in `node:sqlite`)
- **Python** `>= 3.11` (tested on `3.12.10`)

---

## Option 1: Free Permanent Cloud Hosting — Hugging Face Spaces (Recommended, $0/mo, No Credit Card)
Hugging Face Spaces provides free Docker containers (`16 GB RAM`, `2 vCPU`, port `7860`) capable of running both **Node.js + OpenCV + Tesseract.js** together:
1. Create a free account at `https://huggingface.co` -> **New Space** -> choose **Docker (Blank)** -> Public or Private.
2. Upload the project folder (`Dockerfile`, `start-container.sh`, `package.json`, `package-lock.json`, `requirements.txt`, `server.js`, `src/`, `public/`, `omr_service/`, **excluding `.env` and `data/`**).
3. In your Space **Settings -> Variables and secrets**, add:
   - Secret: `GROQ_API_KEY` = your Groq key
   - Secret: `SESSION_SECRET` = any long random string
   - Secret (optional): `DEFAULT_ADMIN_PASSWORD`, `DEFAULT_TEACHER_PASSWORD`
4. Hugging Face builds the [Dockerfile](file:///D:/exam-auto-grader/Dockerfile) automatically and gives you a live `https://<username>-<space-name>.hf.space` URL!

---

## Option 2: Free Cloud Hosting — Render.com (Docker Free Tier)
1. Push `D:\exam-auto-grader` to a GitHub repository (`.gitignore` already excludes `.env`, `node_modules/`, and `data/*.db`).
2. Go to `https://render.com` -> **New + -> Blueprint** (uses [render.yaml](file:///D:/exam-auto-grader/render.yaml)) or **Web Service -> Docker**.
3. Add environment variable `GROQ_API_KEY` in the Render dashboard.
4. Note: Render's free tier sleeps after 15 minutes of inactivity and resets local disk on redeploy/restart (use **Backups** or upgrade to a persistent disk for production exam records).

---

## Option 3: Free Instant Public Link From Your Windows PC
Run locally via [start-local.bat](file:///D:/exam-auto-grader/start-local.bat) (opens `http://localhost:8765`), then expose it for free with either:
- **Cloudflare Quick Tunnel** (no account needed):
  ```powershell
  cloudflared tunnel --url http://localhost:8765
  ```
- **ngrok** (if installed at `D:\ngrok.exe`):
  ```powershell
  D:\ngrok.exe http 8765
  ```

---

## Manual Local Commands (2 Terminals)
```bash
# Terminal 1 — Python OpenCV OMR Engine
python -m uvicorn omr_service.main:app --host 127.0.0.1 --port 8001

# Terminal 2 — Node.js SaaS Backend
npm start
```
