# offmenu static base image, version 3: the one image every `type: static` pod
# runs, twice. Container `web` runs nginx and serves /site/current; native sidecar `fetch` runs
# /usr/local/bin/offmenu-fetch, which polls the app's folder in the static bucket and unpacks the
# newest release onto the shared emptyDir /site.
#
# Contract (generator/generate.ts STATIC): listens on 8080; GET /healthz is 200 "ok" once
# /site/current/index.html exists, 503 before; GET /livez is always 200; runs as any non-root uid
# (the cluster runs both containers as 10001); writes only under /tmp and /site (emptyDirs);
# read-only root filesystem; no capabilities. The fetcher uses BusyBox, and openssl only to sign an
# S3 read (HMAC-SHA256 for AWS Signature Version 4; BusyBox has no HMAC).
#
# nginxinc/nginx-unprivileged 1.30.6-alpine-slim (nginx 1.30.6, published 2026-10-19), index
# digest. "slim" drops njs and the envsubst template tooling, neither of which is used here.
FROM docker.io/nginxinc/nginx-unprivileged:1.30.6-alpine-slim@sha256:5d8bb9437d74a600ec5dbf90c035451c724dc33eac8d3a71078f6f8612c345f6

LABEL org.opencontainers.image.title="offmenu-static-base" \
      org.opencontainers.image.description="offmenu static site server and fetcher: nginx-unprivileged on 8080 serving /site/current, offmenu-fetch filling /site from the app's bucket folder" \
      org.opencontainers.image.base.name="docker.io/nginxinc/nginx-unprivileged:1.30.6-alpine-slim" \
      org.opencontainers.image.base.digest="sha256:5d8bb9437d74a600ec5dbf90c035451c724dc33eac8d3a71078f6f8612c345f6" \
      dev.offmenu.contract="port=8080 ready=/healthz live=/livez root=/site/current writes=/tmp,/site uid=any-non-root fetch=/usr/local/bin/offmenu-fetch fetch-modes=gcs,s3,s3-vhost"

# The upstream default server block and entrypoint scripts write under /etc/nginx at start, which
# fails on a read-only root filesystem; this nginx.conf includes nothing from conf.d. /site is the
# mount point of the pod's shared emptyDir.
# openssl: the version in Alpine 3.24's main repository when this was written (2026-12-03); it also
# moves libssl3 and libcrypto3 from 3.5.9-r0 to the same version. Alpine drops a version once it is
# replaced, so a later build that fails here takes the version `apk policy openssl` names.
USER 0
RUN apk add --no-cache openssl=3.5.10-r0 \
 && rm -f /etc/nginx/conf.d/default.conf \
 && rm -rf /usr/share/nginx/html \
 && mkdir -m 0755 /site
COPY nginx.conf /etc/nginx/nginx.conf
COPY offmenu-fetch /usr/local/bin/offmenu-fetch
RUN chmod 0644 /etc/nginx/nginx.conf && chmod 0755 /usr/local/bin/offmenu-fetch

# Any non-root uid works: everything nginx reads is world-readable and everything it writes is
# under /tmp; the fetcher writes only /tmp and /site.
USER 101
EXPOSE 8080
STOPSIGNAL SIGQUIT
ENTRYPOINT ["nginx", "-g", "daemon off;"]
