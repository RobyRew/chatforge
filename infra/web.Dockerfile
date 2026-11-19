# Multi-stage build for the Vite SPA. Build context = repo root (needs workspace packages).
FROM node:26-alpine AS build
WORKDIR /app
RUN npm install --global npm@11.19.1 --ignore-scripts --no-audit --no-fund
# git: npm installs @robyrew/chat-converter from a git tag (github:RobyRew/chat-converter#vX.Y.Z). With the
# lockfile's commit it downloads GitHub's tarball; git is there for when npm clones instead.
# Build stage only; the runtime image below does not carry it.
RUN apk add --no-cache git
COPY package.json package-lock.json tsconfig.base.json .npmrc ./
COPY packages ./packages
COPY apps ./apps
# --include=dev so the build toolchain (vite, tailwind, tsc) installs even if the build host
# defaults NODE_ENV=production.
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund
RUN npm run build --workspace @chatforge/web

# Published as nginx/nginx-unprivileged since nginx 1.30.7; the nginxinc/ name stopped at 1.30.6, which
# Trivy fails on (CVE-2026-121810, -123007, -123633, -113425, -118899, -123634).
FROM nginx/nginx-unprivileged:1.30-alpine AS runtime
USER root
RUN apk upgrade --no-cache && rm -f /etc/nginx/conf.d/default.conf
COPY --chown=nginx:nginx infra/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --chown=nginx:nginx infra/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build --chown=nginx:nginx /app/apps/web/dist /usr/share/nginx/html
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --quiet --spider http://127.0.0.1:8080/ || exit 1
CMD ["nginx", "-g", "daemon off;"]
