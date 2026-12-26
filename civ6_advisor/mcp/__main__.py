"""Run the Civ VI game bridge (embedded Windows Lua.log collector + MCP Streamable HTTP)."""

import argparse
import json
import signal
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from civ6_advisor.actions.lifecycle import operate
from civ6_advisor.collector.monitor import Monitor
from civ6_advisor.collector.windows import ssh_reader
from civ6_advisor.mcp.protocol import SUPPORTED_VERSIONS, dispatch, error
from civ6_advisor.mcp.tools import GameTools
from civ6_advisor.settings import DATABASE, MCP_HOST, MCP_PORT, WINDOWS_HOST


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body=None):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else b""
        self.send_response(status)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        if status == 405:
            self.send_header("Allow", "POST")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if data:
            self.wfile.write(data)

    def _valid_origin_and_host(self):
        port = self.server.server_port
        bind_host = getattr(self.server, "server_address", ("127.0.0.1", port))[0]
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        if bind_host and bind_host not in ("127.0.0.1", "0.0.0.0", "::"):
            hosts.add(f"{bind_host}:{port}")
        origin = self.headers.get("Origin")
        if self.headers.get("Host") not in hosts or (
            origin is not None and origin not in {f"http://{host}" for host in hosts}
        ):
            self.reply(403)
            return False
        return True

    def valid_endpoint(self):
        if not self._valid_origin_and_host():
            return False
        if self.path != "/mcp":
            self.reply(404)
            return False
        return True

    def do_GET(self):
        if not self._valid_origin_and_host():
            return
        if self.path == "/health":
            state = self.server.game_tools.get_state()
            game = state.get("game") or {}
            self.reply(
                200,
                {
                    "status": "ok",
                    "service": "civ6-bridge-mcp",
                    "host": state.get("host"),
                    "connection": state.get("connection"),
                    "session": game.get("session"),
                    "turn": game.get("turn"),
                    "sync": state.get("sync"),
                    "checked_at": state.get("checked_at"),
                },
            )
            return
        if self.path == "/mcp":
            self.reply(405)
            return
        self.reply(404)

    def do_DELETE(self):
        if self.valid_endpoint():
            self.reply(405)

    def do_POST(self):
        lifecycle = self.path == "/autonomy/session"
        if lifecycle:
            # Keep switching saves private to the local runner, outside the model tool list.
            if not self._valid_origin_and_host():
                return
            if self.client_address[0] != "127.0.0.1" or self.headers.get("Origin") is not None:
                self.reply(403)
                return
        elif not self.valid_endpoint():
            return
        version = self.headers.get("MCP-Protocol-Version")
        if version is not None and version not in SUPPORTED_VERSIONS:
            self.reply(400, error(None, -32600, "Unsupported MCP-Protocol-Version"))
            return
        if self.headers.get_content_type() != "application/json":
            self.reply(415)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 16384:
                raise ValueError()
        except ValueError:
            self.reply(400)
            return

        self.connection.settimeout(5)
        try:
            message = json.loads(self.rfile.read(size))
        except (ValueError, TimeoutError):
            self.reply(400, error(None, -32700, "Invalid JSON request body"))
            return
        if lifecycle:
            tools = self.server.game_tools
            try:
                with tools.actions.lock:
                    result = operate(message, tools.actions.tuner, tools.host)
            except Exception as exc:
                self.reply(400, {"error": str(exc)[:300]})
                return
            self.reply(200, {"status": result})
            return
        response = dispatch(message, self.server.game_tools)
        self.reply(202 if response is None else 200, response)

    def log_message(self, *_args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bind", default=MCP_HOST)
    parser.add_argument("--port", type=int, default=MCP_PORT)
    parser.add_argument("--database", type=Path, default=DATABASE)
    parser.add_argument("--host", default=WINDOWS_HOST)
    recovery = parser.add_mutually_exclusive_group()
    recovery.add_argument(
        "--recover-via-tuner",
        dest="recover_via_tuner",
        action="store_true",
        default=True,
        help="Automatically request a FireTuner snapshot when sync gaps are detected (default).",
    )
    recovery.add_argument(
        "--no-recover-via-tuner",
        dest="recover_via_tuner",
        action="store_false",
        help="Disable automatic FireTuner snapshot recovery on sync gaps.",
    )
    parser.add_argument(
        "--no-collector",
        action="store_true",
        help="Disable embedded Windows Lua.log polling (serve MCP from existing SQLite only).",
    )
    args = parser.parse_args()

    def stop(_signal, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)

    monitor = None
    monitor_thread = None
    game_tools = GameTools(
        args.database,
        args.host,
        status_provider=None,
    )
    if not args.no_collector:
        recover_cb = game_tools.actions.request_snapshot if args.recover_via_tuner else None
        monitor = Monitor(
            args.host,
            args.database,
            ssh_reader(args.host),
            request_snapshot=recover_cb,
            recovery_interval=3,
        )
        game_tools.status_provider = lambda: monitor.status
        monitor_thread = threading.Thread(target=monitor.run, daemon=True)
        monitor_thread.start()

    with ThreadingHTTPServer((args.bind, args.port), Handler) as server:
        server.game_tools = game_tools
        display_host = args.bind if args.bind not in ("0.0.0.0", "::") else "127.0.0.1"
        print(
            f"Civ VI Bridge MCP at http://{display_host}:{server.server_port}/mcp "
            f"(health: http://{display_host}:{server.server_port}/health)",
            flush=True,
        )
        try:
            server.serve_forever()
        finally:
            if monitor is not None:
                monitor.stop.set()
            if monitor_thread is not None:
                monitor_thread.join(timeout=3)
            server.game_tools.actions.close()


if __name__ == "__main__":
    main()
