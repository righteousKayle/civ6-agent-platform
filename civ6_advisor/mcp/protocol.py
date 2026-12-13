"""The subset of MCP JSON-RPC needed by the advisor."""

import json
import sqlite3

from civ6_advisor.mcp.tools import TOOLS


SUPPORTED_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")


def error(request_id, code, message):
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def dispatch(message, game_tools):
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return error(None, -32600, "Invalid JSON-RPC request")
    method = message.get("method")
    if not isinstance(method, str):
        return error(None, -32600, "Invalid JSON-RPC method")
    if "id" not in message:
        return None
    request_id = message["id"]
    if type(request_id) not in (str, int):
        return error(None, -32600, "Invalid JSON-RPC request ID")
    params = message.get("params", {})
    if not isinstance(params, dict):
        return error(request_id, -32602, "Expected object params")

    if method == "initialize":
        version = params.get("protocolVersion")
        if not isinstance(version, str):
            return error(request_id, -32602, "Missing protocol version")
        result = {
            "protocolVersion": version if version in SUPPORTED_VERSIONS else SUPPORTED_VERSIONS[0],
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "civ6-advisor", "version": "0.2.0"},
        }
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": list(TOOLS.values())}
    elif method == "tools/call":
        tool = params.get("name")
        if not isinstance(tool, str) or tool not in TOOLS:
            return error(request_id, -32602, "Unknown tool")
        try:
            output = game_tools.call(tool, params.get("arguments", {}))
        except (ValueError, OSError, sqlite3.Error) as exc:
            result = {"isError": True, "content": [{"type": "text", "text": str(exc)}]}
        else:
            result = {"structuredContent": output, "content": [
                {"type": "text", "text": json.dumps(output, ensure_ascii=False)}
            ]}
    else:
        return error(request_id, -32601, "Method not found")
    return {"jsonrpc": "2.0", "id": request_id, "result": result}
