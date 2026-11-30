FROM node:22-alpine
WORKDIR /app
COPY services/agent-builder/package*.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY services/agent-builder/ .
COPY kernel /kernel
COPY packages /packages
RUN chown -R node:node /app /kernel /packages
ENV NODE_PATH=/app/node_modules
USER node
EXPOSE 5003
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-5003}/health || exit 1
CMD ["npm", "start"]
