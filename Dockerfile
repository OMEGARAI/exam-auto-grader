FROM node:24-bookworm-slim

# Install Python 3 + OpenCV runtime libs
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

# Ensure UID 1000 ('node' in official node image) owns /app
WORKDIR /app
RUN chown -R 1000:1000 /app

# Install Node dependencies
COPY --chown=1000:1000 package.json package-lock.json ./
RUN npm ci --omit=dev

# Install Python dependencies
COPY --chown=1000:1000 requirements.txt ./
RUN pip3 install --no-cache-dir --break-system-packages -r requirements.txt

# Copy application source (never copy .env or local secrets into image)
COPY --chown=1000:1000 server.js ./
COPY --chown=1000:1000 src ./src
COPY --chown=1000:1000 public ./public
COPY --chown=1000:1000 omr_service ./omr_service
COPY --chown=1000:1000 data/db.json ./data/db.json
COPY --chown=1000:1000 start-container.sh ./

# Normalize Windows CRLF -> LF and prepare writable data dir for UID 1000
RUN sed -i 's/\r$//' /app/start-container.sh \
    && chmod +x /app/start-container.sh \
    && mkdir -p /app/data/uploads /app/data/backups /home/node/.cache \
    && chown -R 1000:1000 /app/data /home/node

USER 1000

ENV NODE_ENV=production
ENV HOME=/home/node
ENV PORT=7860
ENV OMR_SERVICE_URL=http://127.0.0.1:8001

EXPOSE 7860

CMD ["/app/start-container.sh"]
