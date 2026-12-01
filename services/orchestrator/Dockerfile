FROM python:3.11-slim-bookworm

# Install ffmpeg for real-time audio transcoding and curl for health checks
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl && rm -rf /var/lib/apt/lists/*
RUN groupadd -g 10001 markova && useradd -u 10001 -g markova -m -s /usr/sbin/nologin markova

WORKDIR /app

# Copy requirements and install dependencies from monorepo root context
COPY services/orchestrator/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir --retries 10 --timeout 120 -r requirements.txt

# Copy service code from monorepo root context
COPY services/orchestrator/ ./

# Pre-download Silero VAD ONNX model to eliminate cold-start latency
RUN curl -L -s --retry 3 -o /app/silero_vad.onnx https://github.com/snakers4/silero-vad/raw/master/files/silero_vad.onnx || true

# Copy migrations directly from infrastructure/migrations
COPY infrastructure/migrations/ ./migrations_sql/

RUN mkdir -p /tmp/markova-audio && chown -R 10001:10001 /app /tmp/markova-audio
USER 10001

ENV PORT=10000
ENV AUDIO_DIR=/tmp/markova-audio
ENV RUN_MIGRATIONS_ON_BOOT=false
EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT:-10000}/health || exit 1

CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-10000} --workers ${WEB_CONCURRENCY:-1}"]
