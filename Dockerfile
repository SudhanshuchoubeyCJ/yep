# syntax=docker/dockerfile:1.7
#
# VOGU runtime image: multi-stage, non-root, no dev dependencies,
# read-only-rootfs friendly (the only writable path is DATA_DIR, mounted as a volume).
#
# ---- Base image pinning ------------------------------------------------------
# Tags move. For production, pin the base image by tag AND digest, e.g.
#   NODE_IMAGE=node:22.12.0-bookworm-slim@sha256:<DIGEST>
# Get the digest with:  docker buildx imagetools inspect node:22.12.0-bookworm-slim
# Pass it as --build-arg NODE_IMAGE=... (CI does this from the repo variable
# NODE_IMAGE) so the value lives in one reviewed place. The default below is
# tag-only and therefore NOT reproducible until you add the digest.
# Check the Node 22 patch tag is current (and that Node 22 is still in LTS
# maintenance) before you release; bump deliberately, let Dependabot/Renovate propose it.
ARG NODE_IMAGE=node:22.12.0-bookworm-slim

# ---- Stage 1: build the React app (web/) -------------------------------------
FROM ${NODE_IMAGE} AS web-build
WORKDIR /build/web
# Copy manifests first so the dependency layer is cached.
COPY web/package.json web/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY web/ ./
RUN npm run build && test -f dist/index.html

# ---- Stage 2: production dependencies of the server (no dev deps) ------------
FROM ${NODE_IMAGE} AS server-deps
WORKDIR /app
COPY package.json ./
# The root package-lock.json is optional while the server has no dependencies;
# once it has any, commit the lockfile so this is reproducible.
COPY package-lock.jso[n] ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --ignore-scripts --no-audit --no-fund; \
    else npm install --omit=dev --ignore-scripts --no-audit --no-fund; fi \
 && npm cache clean --force

# ---- Stage 3: slim runtime ----------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/var/lib/vogu/data \
    NODE_OPTIONS=--disable-proto=delete

# Fixed numeric UID/GID so Kubernetes runAsNonRoot can verify it, and so
# fsGroup / volume ownership are predictable.
RUN groupadd --system --gid 10001 vogu \
 && useradd  --system --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin vogu \
 && mkdir -p /var/lib/vogu/data \
 && chown -R 10001:10001 /var/lib/vogu \
 && chmod 0700 /var/lib/vogu/data

WORKDIR /app
# Files are root-owned and not writable by the app user: the code tree is immutable at runtime.
COPY --from=server-deps /app/node_modules ./node_modules
# Server code. Wildcards copy root *.js / *.json (server.js, package.json, ...);
# server/ and core/ are directories. Adjust if the application layout changes.
# Tests, docs, infra, .env and data/ are excluded by .dockerignore.
COPY *.js *.json ./
COPY server/ ./server/
COPY core/ ./core/
COPY --from=web-build /build/web/dist ./web/dist

USER 10001:10001
EXPOSE 8080
VOLUME ["/var/lib/vogu/data"]

# No curl/wget in the slim image: use Node's built-in fetch (Node 18+).
# In Kubernetes the kubelet probes (see infra/k8s) are authoritative; this is for plain `docker run`.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Run node directly (not npm): proper SIGTERM delivery, no extra process, no writes to $HOME.
CMD ["node", "server.js"]
