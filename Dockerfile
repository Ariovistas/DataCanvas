# syntax=docker/dockerfile:1
# Stage 1: build the static app (TypeScript + Vite + DuckDB-Wasm assets).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
COPY fixtures ./fixtures
RUN npm run build

# Stage 2: serve it as plain files from an unprivileged nginx. No Node, no backend, no data.
FROM nginxinc/nginx-unprivileged:1.27-alpine
LABEL org.opencontainers.image.title="DataCanvas" \
      org.opencontainers.image.description="Private, in-browser analytical visualization studio" \
      org.opencontainers.image.licenses="MIT"
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
USER 101
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
