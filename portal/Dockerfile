# The offmenu portal: dependency-free Node modules, the recipe catalog and its filler,
# the platform's Cloud Storage store it reads the buckets with (providers/storage), and the
# platform configuration they read (the apps' domain and the buckets). The build context is the repository root, so the
# loader, the store and the configuration travel at the same relative paths as in the repository:
#   docker build -f portal/Dockerfile .      (offmenu deploy portal --context . --dockerfile portal/Dockerfile)
# The image is built for one installation: the configuration is baked in. Same pinned base as
# platform/sqlite/test/notes and the access-log collector. Runs as any non-root uid (the cluster
# uses 10001) with a read-only root filesystem: it writes no file.
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
# No package managers at run time. npm ships its own .npmrc, which the deploy command's secret
# screen refuses.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm \
  /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
LABEL org.opencontainers.image.title="portal" \
      org.opencontainers.image.description="offmenu portal: whoami, apps I can open, apps I own" \
      org.opencontainers.image.base.name="docker.io/library/node:26.13.1-alpine"
WORKDIR /app
COPY portal/server.ts portal/portal.ts portal/data.ts portal/catalog.ts portal/security.ts portal/warnings.ts portal/refusals.ts /app/portal/
COPY recipes/fill.ts recipes/catalog.json /app/recipes/
COPY config/load.ts /app/config/
COPY generator/records.ts generator/platform.json /app/generator/
COPY providers/storage/gcs.ts providers/storage/types.ts providers/storage/s3.ts providers/storage/sigv4.ts providers/storage/probe.ts providers/storage/sts.ts /app/providers/storage/
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["node", "--max-old-space-size=64", "/app/portal/server.ts"]
