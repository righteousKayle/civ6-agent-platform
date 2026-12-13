"""Read Windows Lua.log over SSH with a restartable byte cursor."""

import base64
import json
import subprocess
from pathlib import Path

from civ6_advisor.settings import LOG_CHUNK_SIZE, LUA_LOG_PATH


def ssh_reader(host, log_path=None):
    resolved_log_path = LUA_LOG_PATH if log_path is None else log_path
    script = Path(__file__).with_name("read-log.ps1").read_text(encoding="utf-8")
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    command = f"powershell -NoProfile -NonInteractive -EncodedCommand {encoded}"
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", host, command]

    def read(checkpoint):
        request = {
            "identity": None,
            "offset": 0,
            "anchor": "",
            "chunk_size": LOG_CHUNK_SIZE,
            "log_path": resolved_log_path,
        }
        if checkpoint:
            request.update(
                identity=checkpoint["identity"],
                offset=checkpoint["offset"],
                anchor=base64.b64encode(checkpoint["anchor"]).decode("ascii"),
            )
        result = subprocess.run(
            ssh, input=json.dumps(request).encode("ascii"), capture_output=True, timeout=10
        )
        if result.returncode:
            detail = result.stderr.decode("utf-8", errors="replace").strip()
            if detail.startswith("#< CLIXML"):
                detail = detail.splitlines()[1] if len(detail.splitlines()) > 1 else ""
            raise OSError(detail or f"SSH exited with status {result.returncode}")
        response = json.loads(result.stdout)
        response["data"] = base64.b64decode(response["data"], validate=True)
        return response

    return read
