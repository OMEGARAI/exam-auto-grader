#!/usr/bin/env bash
set -e

export OMR_SERVICE_URL="${OMR_SERVICE_URL:-http://127.0.0.1:8001}"
export PORT="${PORT:-7860}"

# Start Python OpenCV FastAPI OMR service in background
python3 -m uvicorn omr_service.main:app --host 127.0.0.1 --port 8001 &
OMR_PID=$!

# Start Node.js SaaS backend in background
node server.js &
NODE_PID=$!

# Exit if either process exits
wait -n "$OMR_PID" "$NODE_PID"
exit $?
