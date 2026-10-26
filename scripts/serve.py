"""Local dev server for ./public with caching disabled (so edits to JS/data show up on reload)."""
import functools
import http.server
import os
import sys

PUBLIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public")


class NoCache(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5173
    handler = functools.partial(NoCache, directory=PUBLIC)
    print(f"Serving http://localhost:{port}")
    http.server.ThreadingHTTPServer(("", port), handler).serve_forever()
