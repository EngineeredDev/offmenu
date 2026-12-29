# {{name}}: standard library only. Runs as any non-root uid (the platform uses 10001) with a read-only root filesystem.
FROM python:3.14-alpine@sha256:5862d971d1f0ae26b258cefa4e893556b1d3aba81bd2ff30888704ad378bab67
# No bytecode files: the root filesystem is read-only.
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
# pip carries a certificate bundle (cacert.pem), which the deploy command's secret screen refuses, and the app needs no package manager.
RUN rm -rf /usr/local/lib/python3.14/site-packages/pip* /usr/local/bin/pip*
WORKDIR /app
COPY --chmod=0644 server.py /app/server.py
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["python", "/app/server.py"]
