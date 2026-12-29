# {{name}}: a web page that shows who the visitor is (the X-User header). Standard library only.
import html
import json
import os
import signal
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8080"))


def visitor(headers):
    # The platform's gateway sets X-User from the visitor's verified token and removes any copy the browser sent.
    return headers.get("X-User")


PAGE = """<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>{{name}}</title></head>
<body>
  <h1>{{name}}</h1>
  <p>Hello, <strong>%s</strong>.</p>
  <p>Edit <code>server.py</code> and deploy again.</p>
</body>
</html>
"""


def page(user):
    return PAGE % (html.escape(user) if user else "nobody: no X-User header (not behind the platform)")


class Handler(BaseHTTPRequestHandler):
    server_version = "app"
    sys_version = ""

    def reply(self, status, content_type, body):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/healthz":
            self.reply(200, "text/plain", "ok\n")
        elif path == "/whoami":
            self.reply(200, "application/json", json.dumps({"user": visitor(self.headers)}) + "\n")
        elif path == "/":
            self.reply(200, "text/html; charset=utf-8", page(visitor(self.headers)))
        else:
            self.reply(404, "text/plain", "not found\n")

    do_HEAD = do_GET


server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
# The container's first process gets no default action for SIGTERM, so stop the server by hand.
signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
print("{{name}}: listening on %d" % PORT, flush=True)
server.serve_forever()
