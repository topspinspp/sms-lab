FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/tsconfig.json ./shared/
COPY backend/package.json backend/tsconfig.json ./backend/
COPY frontend/package.json frontend/tsconfig.json ./frontend/
RUN npm ci

COPY shared ./shared
COPY backend ./backend
COPY frontend ./frontend
RUN npm run build

FROM node:24-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3100
ENV SMS_LAB_STUB_WORKERS=1
ENV SMS_LAB_DB_PATH=/app/backend/data/sms-lab.db

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
RUN npm ci --omit=dev --workspace=shared --workspace=backend --include-workspace-root=false && npm cache clean --force

COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/backend/assets ./backend/assets
COPY --from=builder /app/backend/dist ./backend/dist
RUN rm -rf ./backend/dist/__tests__
COPY --from=builder /app/frontend/dist ./frontend/dist

RUN mkdir -p /app/backend/data
EXPOSE 3100 7890 7891 8801 8802 8890
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3100) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "backend/dist/index.js"]
