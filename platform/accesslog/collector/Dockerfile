# offmenu access-log collector: one dependency-free Node program, collector.ts, and the platform's
# Cloud Storage store it reads and writes the bucket with (providers/storage). The build context
# is the repository root, so the files travel at the same relative paths as in the repository:
#   docker build -f platform/accesslog/collector/Dockerfile .
# Same pinned base as the acceptance app (platform/sqlite/test/notes/Dockerfile), Node 26.
# Runs as any non-root uid (the pod uses 10001) with a read-only root filesystem: it writes no file.
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
# No package managers at run time.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm \
  /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
LABEL org.opencontainers.image.title="offmenu-access-log" \
      org.opencontainers.image.description="offmenu access-log collector: Envoy access records from pods/log to a bucket" \
      org.opencontainers.image.base.name="docker.io/library/node:26.13.1-alpine"
WORKDIR /app
COPY platform/accesslog/collector/collector.ts /app/platform/accesslog/collector/
COPY providers/storage/gcs.ts providers/storage/types.ts providers/storage/s3.ts providers/storage/sigv4.ts providers/storage/probe.ts providers/storage/sts.ts /app/providers/storage/
USER 10001:10001
# A small heap: the program holds at most a few MiB of records (maxBytes per read, flushed after).
ENTRYPOINT ["node", "--max-old-space-size=32", "/app/platform/accesslog/collector/collector.ts"]
