FROM node:22-alpine
WORKDIR /app
COPY services/auth-service/package*.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY services/auth-service/ .
COPY kernel /kernel
COPY packages /packages
RUN chown -R node:node /app /kernel /packages
ENV NODE_PATH=/app/node_modules
USER node
EXPOSE 5001
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-5001}/health || exit 1
CMD ["npm", "start"]
