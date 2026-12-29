# {{name}}: no dependencies; node:sqlite is built into Node. Runs as any non-root uid (the platform uses 10001) with a
# read-only root filesystem.
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
# npm ships its own .npmrc, which the deploy command's secret screen refuses, and the app needs no package manager.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm \
  /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --chmod=0644 server.mjs /app/server.mjs
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["node", "/app/server.mjs"]
