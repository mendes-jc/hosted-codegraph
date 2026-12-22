# SPDX-License-Identifier: MIT
# cg-server: self-hosted backend for spannercg (snapshots + Postgres registry + Keycloak auth).
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

FROM node:22-slim AS runtime
ENV NODE_ENV=production \
    CG_LISTEN=0.0.0.0:7400 \
    CG_SNAPSHOT_DIR=/data/snapshots
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
RUN mkdir -p /data/snapshots && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 7400
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:7400/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server/main.js"]
