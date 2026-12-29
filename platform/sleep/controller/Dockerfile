# offmenu sleep controller: one dependency-free Node program, sleep.ts. Same pinned base
# as the access-log collector (platform/accesslog/collector/Dockerfile). Runs as any non-root uid
# (the pod uses 10001) with a read-only root filesystem: it writes no file.
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
# No package managers at run time.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm \
  /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
LABEL org.opencontainers.image.title="offmenu-sleep" \
      org.opencontainers.image.description="offmenu sleep controller: replicas 0 or 1 for apps marked asleep, woken by a permitted visit in Envoy's log" \
      org.opencontainers.image.base.name="docker.io/library/node:26.13.1-alpine"
WORKDIR /app
COPY sleep.ts /app/sleep.ts
USER 10001:10001
ENTRYPOINT ["node", "--max-old-space-size=32", "/app/sleep.ts"]
