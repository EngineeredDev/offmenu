# The services acceptance app, for throwaway-pg and
# throwaway-svc. No dependencies. Same pinned base as the acceptance app
# (platform/sqlite/test/notes/Dockerfile). Runs as any non-root uid (the cluster uses 10001) with
# a read-only root filesystem.
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
# No package managers at run time. npm ships its own .npmrc, which the deploy command's secret
# screen refuses.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm \
  /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY server.ts /app/server.ts
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["node", "/app/server.ts"]
