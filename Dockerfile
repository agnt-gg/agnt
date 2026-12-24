# Multi-stage build for AGNT - AI Agent Framework (FULL VERSION)
# Using Node 22 LTS with Chromium for complete features. The server image runs
# Node 22 (20 is end-of-life); the desktop app's Node comes from Electron.
# ~1.5GB image size - includes Puppeteer browser automation
# Stage 1: Build frontend
FROM node:22-alpine AS frontend-builder

WORKDIR /app/frontend

# Copy frontend package files
COPY frontend/package*.json ./

# Install frontend dependencies (including devDependencies for build)
RUN npm ci

# Copy frontend source
COPY frontend/ ./

# The frontend build reaches OUTSIDE frontend/.
#
# `@llm` is a Vite alias onto ../backend/src/services/ai/descriptor — one shared
# provider descriptor imported by both the backend and the frontend so the two
# cannot disagree about which models can reason. That is the right call for the
# desktop build, where electron-builder already ships the whole tree.
#
# In Docker it is not free: this stage copies only frontend/, so the alias
# resolved to a path that does not exist and the build died with
#
#   [vite:load-fallback] Could not load
#   /app/backend/src/services/ai/descriptor/reasoningPredicates.js
#   (imported by src/store/app/aiProvider.js): ENOENT
#
# WORKDIR is /app/frontend, so the alias resolves to /app/backend/... — the
# destination below is that exact path, not a convenience location.
#
# Deliberately narrow: only the descriptor directory, which
# `descriptor.purity.test.js` already pins as isomorphic (no node builtins, no
# backend-only imports). Copying backend/ wholesale would put server code in a
# browser bundle's build context.
#
# If a future alias points somewhere new, add it here too — dockerAliasCoverage
# .spec.js fails the build when an alias target is not copied into this stage.
COPY backend/src/services/ai/descriptor /app/backend/src/services/ai/descriptor

# The same reach, without an alias: plain relative imports from frontend/src
# into backend/src/utils. Both are dependency-free helpers shared so the two
# sides frame the same bytes the same way. Each broke the container build the
# day it landed, because nothing built the container. The spec above now
# derives this list from the imports themselves — add a file here when it
# tells you to, one file at a time, never backend/ wholesale.
COPY backend/src/utils/compactedTranscript.js /app/backend/src/utils/compactedTranscript.js
COPY backend/src/utils/artifactPreviewUrls.js /app/backend/src/utils/artifactPreviewUrls.js
COPY backend/src/utils/reportTurns.js /app/backend/src/utils/reportTurns.js

# The in-app Docs and legal modal render the repository LICENSE.md directly, so
# the app can never show a different license than the one governing the code.
COPY LICENSE.md /app/LICENSE.md

# Build frontend
RUN npm run build

# Stage 2: Build backend dependencies
FROM node:22-alpine AS backend-builder

WORKDIR /app

# Install Python and build dependencies for native modules
RUN apk add --no-cache \
    python3 \
    make \
    g++ \
    cairo-dev \
    jpeg-dev \
    pango-dev \
    giflib-dev \
    pixman-dev

# Copy root package files
COPY package*.json ./

# Install backend dependencies (FULL VERSION - includes optional deps like puppeteer)
# Skip browser downloads (we use system Chromium)
ENV PUPPETEER_SKIP_DOWNLOAD=true
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# Install ALL dependencies including optionalDependencies (puppeteer-extra, etc.)
# Ignore postinstall scripts (electron-builder not needed in Docker)
RUN npm ci --omit=dev --ignore-scripts

# Rebuild native bindings for the Docker environment
RUN npm rebuild sqlite3 sharp

# Manually install onnxruntime packages (needed by @xenova/transformers)
# Use --production --no-save to avoid installing devDependencies (electron, etc.)
RUN npm install --production --no-save --ignore-scripts onnxruntime-node onnxruntime-web

# Remove devDependencies and unused packages that snuck in
RUN npm prune --production

# Remove ffmpeg npm packages (Docker uses system ffmpeg instead)
# Saves ~65MB - code uses system binary via 'ffmpeg' command, not npm packages
RUN rm -rf node_modules/@ffmpeg-installer node_modules/ffmpeg-static

# Patch transformers.js to use dynamic imports (fixes ESM resolution in Docker)
COPY scripts/patch-transformers-onnx.js ./scripts/
RUN node scripts/patch-transformers-onnx.js || echo "Transformers patch failed, continuing anyway"

# Run onnxruntime patch script (for web backend compatibility)
COPY scripts/patch-onnxruntime.js ./scripts/
RUN node scripts/patch-onnxruntime.js || echo "ONNX patch failed, continuing anyway"

# Stage 3: Final runtime image
FROM node:22-alpine

WORKDIR /app

# Install runtime dependencies
RUN apk add --no-cache \
    cairo \
    jpeg \
    pango \
    giflib \
    pixman \
    python3 \
    chromium \
    nss \
    freetype \
    harfbuzz \
    ca-certificates \
    ttf-freefont \
    sqlite \
    bubblewrap \
    libseccomp \
    ffmpeg \
    su-exec \
    tini \
    bash \
    git \
    curl \
    jq

# yt-dlp, pinned and checksum-verified: the YouTube tool's caption and audio paths run it, inside the
# tool sandbox. YouTube needs a JS runtime; node is in the sandbox, and agnt-tool-run mounts this config.
ARG YTDLP_VERSION=2026.10.26
ARG YTDLP_SHA256=e51e69e89489f199530f13d32a4342da3ddb2cf34842f364603a066db05afbf3
RUN curl -fsSL -o /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp" \
    && echo "${YTDLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum -c - \
    && chmod 755 /usr/local/bin/yt-dlp \
    && printf -- '--js-runtimes node\n' > /etc/yt-dlp.conf

# Set Puppeteer to use installed Chromium
ENV PUPPETEER_SKIP_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# Create necessary directories with correct ownership
# Note: /app/data/_logs is created here so the logger can write to it
# even when /app/data is mounted as a volume from the host
RUN mkdir -p /app/backend/plugins/installed \
    /app/backend/plugins/plugin-builds \
    /app/logs \
    /app/data \
    /app/data/_logs \
    && chown -R node:node /app/data /app/logs

# Declare /app/data as a volume so data persists across container removal
# even if users forget to pass -v. Named/bind mounts via -v take precedence.
VOLUME /app/data

# Copy built frontend from frontend-builder with correct ownership
COPY --from=frontend-builder --chown=root:root /app/frontend/dist /app/frontend/dist

# Copy dependencies from backend-builder with correct ownership
COPY --from=backend-builder --chown=root:root /app/node_modules /app/node_modules

# Copy application code with correct ownership
COPY --chown=root:root backend/ /app/backend/
COPY --chown=root:root scripts/ /app/scripts/
COPY --chown=root:root main.js /app/
COPY --chown=root:root preload.js /app/
COPY --chown=root:root package*.json /app/
COPY --chown=root:root assets/ /app/assets/
# get_agnt_api reads this at ../../../../docs from orchestrator/apiReference.js;
# without it Annie cannot look up any AGNT endpoint on a hosted instance.
COPY --chown=root:root docs/_API-DOCUMENTATION.md /app/docs/_API-DOCUMENTATION.md

# Tool code gets a kernel-enforced namespace, never the server's credentials.
COPY --chown=root:root scripts/agnt-tool-run.py /usr/local/bin/agnt-tool-run
COPY --chown=root:root scripts/sandbox-network.cjs scripts/egress-fetch.cjs /usr/local/lib/agnt/
COPY --chown=root:root scripts/agnt-chromium /usr/local/bin/agnt-chromium
COPY --chown=root:root scripts/tool-seccomp.c /tmp/agnt-tool-seccomp.c
COPY --chown=root:root scripts/remove-tool-fixtures.py /tmp/remove-tool-fixtures.py
RUN apk add --no-cache --virtual .tool-filter-build build-base libseccomp-dev \
    && mkdir -p /usr/local/lib/agnt \
    && cc -O2 /tmp/agnt-tool-seccomp.c -lseccomp -o /tmp/agnt-tool-filter \
    && /tmp/agnt-tool-filter > /usr/local/lib/agnt/tool-seccomp.bpf \
    && chmod 755 /usr/local/bin/agnt-tool-run /usr/local/bin/agnt-chromium \
    && ln -s /usr/local/bin/agnt-chromium /usr/local/bin/chromium-browser \
    && chmod 644 /usr/local/lib/agnt/tool-seccomp.bpf \
    && chmod u-s /usr/lib/chromium/chrome-sandbox \
    && rm /tmp/agnt-tool-seccomp.c /tmp/agnt-tool-filter \
    && apk del .tool-filter-build \
    && python3 /tmp/remove-tool-fixtures.py \
    && rm /tmp/remove-tool-fixtures.py
# No /app/.env symlink: hosted secrets are loaded by the trusted bootstrap,
# and are never part of a tool's filesystem or launch environment.

# ---------------------------------------------------------------------------
# THE APPLICATION TREE IS ROOT-OWNED; THE APP RUNS AS `node`.
# ---------------------------------------------------------------------------
# AGNT ships an agent with a shell, so the process that serves the product can
# also edit the product. That is not hypothetical. A tenant agent wanted a
# provider whose gateway publishes no /v1/models endpoint, found the supported
# path returned 404, and patched the running container instead: it hand-edited
# the minified entry bundle, saved it under a new name, and repointed
# index.html at it. The 160 lazily-imported route chunks still carried the
# ORIGINAL entry filename baked in at build time, and ES modules are keyed by
# URL — so the browser instantiated the entry graph twice, two Vue apps raced
# to mount #app, and the root mount threw. Blank page. Every HTTP-level check
# stayed 200 throughout, so nothing alerted.
#
# WHY OWNERSHIP RATHER THAN A POLICY CHECK. A path allowlist inside the app is
# unenforceable against code that can write and run a Node script — it would
# have to defend against itself. The filesystem is the only layer that holds.
# `node` is uid 1000 with no CAP_CHOWN, so it cannot chown its way back out.
#
# WHY /app ITSELF AND NOT ONLY ITS CHILDREN. Write permission on the DIRECTORY
# permits `mv /app/backend /app/backend.old` followed by a fresh tree, which
# defeats the point while leaving every child's mode untouched.
#
# WHAT THE AGENT KEEPS. Everything a user's work legitimately touches lives
# outside this tree and stays node-owned:
#   /app/data        USER_DATA_PATH — sqlite db, plugins/installed, plugin-builds,
#                    per-install secrets. PluginInstaller resolves every write
#                    path from USER_DATA_PATH, and npm install for a plugin runs
#                    with cwd inside it, so dependency installs are unaffected.
#   /app/logs        logger
#   /app/unfirehose  UNFIREHOSE_DIR — session JSONL
# Verified before shipping: on three long-running tenants, zero files under
# /app outside those three directories had been modified since the image was
# built, and /app/backend/node_modules held zero packages (runtime deps live at
# /app/node_modules and are read-only by design).
#
# These three are re-chowned at every boot by docker-entrypoint.sh, which still
# runs as root before `su-exec node`. That is what makes this safe for a bind
# mount whose host directory is owned by someone else, and it is why the chown
# here is belt-and-braces rather than the sole guarantee — a RUN that touches
# /app/data after the VOLUME declaration above would otherwise be discarded.
RUN mkdir -p /app/unfirehose \
    && chown -R node:node /app/data /app/logs /app/unfirehose \
    && chmod 755 /app

# Fleet enables the matching per-guest profile and file-backed secret bootstrap
# only for images carrying this contract. Old images remain rollback-compatible.
LABEL org.agnt.tool-sandbox="1"

# Copy and set up entrypoint script
COPY --chown=root:root scripts/docker-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# This image is a production artefact. The setting also selects the Docker
# path tier (utils/PathManager.js): with it, generated secrets and the
# database live under /app/data — the declared volume — and survive a
# container recreate. Without it they would land in the node user's home
# inside the container and be lost, taking every encrypted credential along.
# compose and the documented `docker run` already set this; the image now
# guarantees it.
ENV NODE_ENV=production

# Where the app lives. Plugins import the app's own helpers through APP_PATH (Electron sets it on desktop).
# Without it they fall back to <plugin dir>/../../.., which in this image is /app/data, not /app: every
# plugin step that loads an app helper (YouTube transcripts, Memory Toolkit, Plaid, Zapier...) failed.
ENV APP_PATH=/app

# Bind all interfaces inside the container. The server defaults to loopback
# for desktop installs; in a container the network namespace is the isolation
# boundary and the published port is the explicit opt-in.
ENV BIND_HOST=0.0.0.0

# A container is a network install, so it verifies session tokens by asking
# the issuer rather than holding the issuer's signing key. This also makes it
# a RESTRICTED install: it refuses to start until AGNT_TENANT_OWNER (or
# AGNT_TENANT_MEMBERS) names who may use it. Set here, not only in compose,
# so a plain `docker run` is correct too. See backend/src/services/auth/authMode.js.
ENV AGNT_AUTH_MODE=verify-remote
# Expose backend port
EXPOSE 3333

# Health check
HEALTHCHECK --interval=33s --timeout=9s --start-period=33s --retries=3 \
    CMD node -e "require('http').get('http://localhost:3333/api/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})" || exit 1

# Use entrypoint to fix permissions on mounted volumes, then run as node user
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "backend/server.js"]
