"""Serve a built console and local JSON API together."""

import argparse
import json
import mimetypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
import sqlite3

from agent_v1.coordinator.development.bridge import Bridge
from agent_v1.coordinator.development.coach import Qwen
from .console import Console

ROOT = Path(__file__).resolve().parents[2]
DIST = ROOT / "xiaowen/web/dist"


class Handler(BaseHTTPRequestHandler):
    def send_data(self, data, kind, status=200):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
        )
        self.end_headers()
        self.wfile.write(data)

    def reply(self, obj, status=200):
        self.send_data(
            json.dumps(obj, ensure_ascii=False, allow_nan=False).encode(),
            "application/json",
            status,
        )

    def trusted(self):
        port = self.server.server_port
        return self.headers.get("Host") in (f"localhost:{port}", f"127.0.0.1:{port}")

    def do_GET(self):
        if not self.trusted():
            return self.send_error(403)
        url = urlsplit(self.path)
        try:
            if url.path == "/api/state":
                return self.reply(
                    self.server.console.state(parse_qs(url.query)["book"][0])
                )
            if url.path == "/api/books":
                return self.reply(
                    [
                        dict(name=k, synthetic=b.synthetic)
                        for k, b in self.server.console.books().items()
                    ]
                )
            if url.path == "/api/health":
                return self.reply(self.server.console.health())
            path = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
            if not path.is_relative_to(DIST) or not path.is_file():
                return self.send_error(404)
            self.send_data(
                path.read_bytes(),
                mimetypes.guess_type(path)[0] or "application/octet-stream",
            )
        except (ValueError, KeyError, OSError, sqlite3.Error) as exc:
            self.reply(dict(error=str(exc)), 400)

    def do_POST(self):
        origin = self.headers.get("Origin")
        if (
            not self.trusted()
            or self.headers.get("Content-Type") != "application/json"
            or self.headers.get("X-Xiaowen") != "v1"
            or (origin and origin != "http://" + self.headers["Host"])
        ):
            return self.send_error(403)
        try:
            length = int(self.headers["Content-Length"])
            if not 0 < length <= 16384 or not self.path.startswith("/api/"):
                raise ValueError("无效请求")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("请求必须是 JSON 对象")
            self.reply(self.server.console.action(self.path[5:], body))
        except (
            ValueError,
            KeyError,
            OSError,
            RuntimeError,
            sqlite3.Error,
            TypeError,
            IndexError,
        ) as exc:
            self.reply(dict(error=str(exc)), 400)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8771)
    p.add_argument("--data", type=Path, default=ROOT / ".civ6-ai/v1-lessons")
    p.add_argument("--bridge", default="http://127.0.0.1:8766/mcp")
    p.add_argument("--coach", default="http://127.0.0.1:18869/v1")
    p.add_argument("--model", default="qwen4-35b-a3b-compact")
    p.add_argument("--allow-submit", action="store_true")
    args = p.parse_args()
    if not (DIST / "index.html").is_file():
        p.error("先运行 npm --prefix xiaowen run build")
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.console = Console(
            args.data.resolve(),
            Bridge(args.bridge),
            Qwen(args.coach, args.model),
            args.allow_submit,
        )
        print(f"小文 V1 http://127.0.0.1:{args.port}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
