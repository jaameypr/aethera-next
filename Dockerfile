# ---- Dependencies ----
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm cache clean --force

# ---- Builder ----
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build
# The backup worker, built from the host code into one file (scripts/build-runtime.mjs)
RUN npm run build:runtime -- dist/runtime backup-worker

# ---- Runner ----
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# The runner image of this panel's version, pinned by digest
# (registry/aethera-runner:<version>@sha256:<digest>). The workflows build the
# runner image first and hand its digest in. Without it the panel cannot add
# nodes, and says so.
ARG AETHERA_RUNNER_IMAGE=
ENV AETHERA_RUNNER_IMAGE=${AETHERA_RUNNER_IMAGE}

# The CloudNet runner a release installs on a CloudNet node: its version and
# the SHA-256 of each architecture's executable ("<version> <sha256 amd64>
# <sha256 arm64>"), from the release's signed manifest. An edge or
# development build has none, and cannot add CloudNet nodes.
ARG AETHERA_CLOUDNET_RUNNER=
ENV AETHERA_CLOUDNET_RUNNER=${AETHERA_CLOUDNET_RUNNER}

RUN groupadd --system --gid 1001 nodejs && \
    useradd  --system --uid 1001 --gid nodejs nextjs

# Standalone output includes server.js + minimal node_modules
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static      ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public             ./public
# Started through scripts/backup-worker.js, which loads it from beside itself.
COPY --from=builder --chown=nextjs:nodejs /app/dist/runtime/backup-worker.cjs ./scripts/backup-worker.bundle.cjs

COPY docker-entrypoint.sh ./
RUN sed -i 's/\r$//' docker-entrypoint.sh && chmod +x docker-entrypoint.sh

EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "server.js"]
