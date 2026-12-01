FROM python:3.11-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
RUN groupadd -g 10001 markova && useradd -u 10001 -g markova -m -s /usr/sbin/nologin markova
WORKDIR /app
COPY services/knowledge-service/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir --retries 10 --timeout 120 -r requirements.txt
COPY services/knowledge-service/ ./
RUN chown -R 10001:10001 /app
USER 10001
ENV PORT=5006
EXPOSE 5006
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT:-5006}/health || exit 1
CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-5006}"]
