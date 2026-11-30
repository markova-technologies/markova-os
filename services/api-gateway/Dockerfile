FROM node:22-alpine AS builder
WORKDIR /app
COPY services/api-gateway/package*.json ./
RUN npm install
COPY services/api-gateway/ .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY services/api-gateway/package*.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY openapi.yaml /openapi.yaml
COPY openapi.yaml ./openapi.yaml
RUN chown -R node:node /app
USER node
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-8000}/health || exit 1
CMD ["node", "dist/main"]
