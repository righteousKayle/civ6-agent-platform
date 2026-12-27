"""Direct loopback only. Do not inherit proxy settings or follow redirects."""

from http.client import HTTPConnection
from urllib.parse import urlsplit
import json


class Endpoint:
    def __init__(self, url, *, timeout=90):
        target = urlsplit(url)
        if (
            target.scheme != "http"
            or target.hostname not in ("127.0.0.1", "localhost", "::1")
            or target.username is not None
            or target.password is not None
            or target.query
            or target.fragment
        ):
            raise ValueError("expected a loopback HTTP service")
        self.host = target.hostname
        self.port = target.port or 80
        self.path = target.path.rstrip("/")
        self.timeout = timeout

    def request(self, suffix, payload=None):
        conn = HTTPConnection(self.host, self.port, timeout=self.timeout)
        try:
            body = (
                json.dumps(payload, ensure_ascii=False, allow_nan=False).encode()
                if payload is not None
                else None
            )
            conn.request(
                "POST" if body is not None else "GET",
                self.path + suffix,
                body=body,
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
            )
            reply = conn.getresponse()
            if reply.status != 200:
                raise RuntimeError(f"local service returned HTTP {reply.status}")
            data = reply.read(8_388_609)
            if len(data) > 8_388_608:
                raise ValueError("oversized response")
            return json.loads(data)
        finally:
            conn.close()
