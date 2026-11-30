FROM node:22-alpine
WORKDIR /app
COPY services/tool-engine/package*.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY services/tool-engine/ .
COPY kernel /kernel
COPY packages /packages
RUN chown -R node:node /app /kernel /packages
ENV NODE_PATH=/app/node_modules
USER node
EXPOSE 5004
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-5004}/health || exit 1
CMD ["npm", "start"]
