# The flui-mail control plane as one image: the API, the console it serves, and
# a SQLite file. Nothing else — no mail server, no queue, no second container.
#
# Multi-stage so the shipped layer carries neither the Angular toolchain nor the
# TypeScript sources. Node 22.22 is the floor the Angular 22 CLI states, not a
# preference; the runtime itself only needs 22.5 for `node:sqlite`.

FROM docker.io/library/node:22.22-alpine AS build
WORKDIR /src

RUN corepack enable

# Manifests first, so a change to source code does not re-resolve the graph.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/ui-element/package.json packages/ui-element/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile

COPY . .
# Core first and on its own: both apps resolve it through dist/, so building it
# late would fail them in a way that reads as a source error.
RUN pnpm --filter @flui-cloud/mail build \
 && pnpm --filter @flui-cloud/mail-api build \
 && pnpm --filter web build

FROM docker.io/library/node:22.22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    FLUI_MAIL_DB=/data/mail.sqlite \
    FLUI_MAIL_WEB_ROOT=/app/web

RUN corepack enable

COPY --from=build /src/package.json /src/pnpm-lock.yaml /src/pnpm-workspace.yaml ./
COPY --from=build /src/packages/core/package.json packages/core/
COPY --from=build /src/apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --prod --filter @flui-cloud/mail-api... \
 && pnpm store prune

COPY --from=build /src/packages/core/dist packages/core/dist
COPY --from=build /src/apps/api/dist apps/api/dist
COPY --from=build /src/apps/web/dist/web/browser web

# The database is the only thing that must outlive the container, and it holds
# other people's addresses — so it lives on a volume the operator can see, back
# up and delete, rather than inside a layer.
VOLUME ["/data"]
RUN mkdir -p /data && chown -R node:node /data

USER node
EXPOSE 8080

# Buildah and podman drop this unless you pass `--format docker`; the OCI image
# spec has no healthcheck field. Kept anyway — it costs nothing where it is
# honoured, and `/healthz` is the real contract: a Kubernetes probe or a systemd
# unit reads the endpoint, not this line.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "apps/api/dist/index.js"]
