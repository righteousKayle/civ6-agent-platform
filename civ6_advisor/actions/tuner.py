"""Reach the Windows game's FireTuner socket through SSH without opening a local listener."""

import os
import re
import select
import struct
import subprocess
import time
import uuid
from contextlib import suppress

from civ6_advisor.settings import FIRETUNER_HOST, FIRETUNER_PORT


HEADER = struct.Struct("<Ii")

DISMISSIBLE_POPUP_CONTEXTS = (
    "NaturalWonderPopup",
    "WonderBuiltPopup",
    "NaturalDisasterPopup",
    "TechCivicCompletedPopup",
    "BoostUnlockedPopup",
    "EraCompletePopup",
    "ProjectBuiltPopup",
    "RockBandMoviePopup",
    "RockBandPopup",
)

LOCKED_TURN_END_POPUPS = frozenset({"NaturalDisasterPopup", "NaturalWonderPopup"})

_IS_POPUP_ACTIVE_LUA = """
local function isActive()
    if not ContextPtr then return false end
    if not ContextPtr:IsHidden() then return true end
    if UIManager and UIManager.IsInPopupQueue then
        local ok, queued = pcall(function() return UIManager:IsInPopupQueue(ContextPtr) end)
        if ok and queued == true then return true end
    end
    return false
end
""".strip()

DISMISS_POPUP_LUA = f"""
{_IS_POPUP_ACTIVE_LUA}
local closed = 0
for _ = 1, 6 do
    if not isActive() then break end
    local fn = (type(OnClose) == "function" and OnClose) or (type(Close) == "function" and Close)
    if not fn then break end
    local ok = pcall(fn)
    if not ok then break end
    closed = closed + 1
end
respond("closed|" .. tostring(closed))
""".strip()

DISMISS_LOCKED_POPUP_LUA = f"""
{_IS_POPUP_ACTIVE_LUA}
local closed = 0
for _ = 1, 6 do
    if not isActive() then break end
    local fn = (type(OnClose) == "function" and OnClose) or (type(Close) == "function" and Close)
    if not fn then break end
    local ok = pcall(fn)
    if not ok then break end
    closed = closed + 1
end
if closed == 0 and type(OnLocalPlayerTurnEnd) == "function" then
    local wasCinematic = UI and UI.GetInterfaceMode and InterfaceModeTypes
        and UI.GetInterfaceMode() == InterfaceModeTypes.CINEMATIC
    local ok = pcall(OnLocalPlayerTurnEnd)
    if ok and wasCinematic and UI.GetInterfaceMode() ~= InterfaceModeTypes.CINEMATIC then
        closed = closed + 1
    end
end
respond("closed|" .. tostring(closed))
""".strip()


class TunerScriptError(RuntimeError):
    """The game replied but the Lua command failed."""


class Connection:
    def __init__(self, process, port=FIRETUNER_PORT):
        self.process = process
        self.port = port
        self.buffer = bytearray()
        os.set_blocking(process.stdin.fileno(), False)

    def send(self, tag, payload, deadline):
        data = payload.encode("utf-8") + b"\0"
        pending = memoryview(HEADER.pack(len(data), tag) + data)
        fd = self.process.stdin.fileno()
        while pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([], [fd], [], remaining)[1]:
                # A partial frame makes the stream unusable. The caller closes it on OSError.
                raise ConnectionError("FireTuner did not accept the request before the deadline")
            try:
                written = os.write(fd, pending)
            except BlockingIOError:
                continue
            pending = pending[written:]

    def read(self, size, deadline):
        while len(self.buffer) < size:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.process.stdout], [], [], remaining)[0]:
                raise TimeoutError("FireTuner did not respond before the deadline")
            data = os.read(self.process.stdout.fileno(), 65536)
            if not data:
                raise ConnectionError(f"FireTuner is unreachable on Windows port {self.port}")
            self.buffer.extend(data)
        payload = bytes(self.buffer[:size])
        del self.buffer[:size]
        return payload

    def receive(self, deadline):
        size, _tag = HEADER.unpack(self.read(HEADER.size, deadline))
        if size > 4 * 1024 * 1024:
            raise ConnectionError("Unexpected FireTuner frame size")
        return self.read(size, deadline).rstrip(b"\0").decode("utf-8", errors="replace")

    def contexts(self, include_all=False):
        deadline = time.monotonic() + 5
        self.send(4, "LSQ:", deadline)
        found = {}
        soft_deadline = None
        while True:
            try:
                message = self.receive(soft_deadline if soft_deadline is not None else deadline)
            except TimeoutError:
                if include_all and found:
                    return found
                raise
            fields = re.split(r"[:\0\r\n]+", message)
            for index, name in zip(fields, fields[1:]):
                idx_s, name_s = index.strip(), name.strip()
                if idx_s.isdigit() and name_s:
                    found[name_s] = int(idx_s)
            if "InGame" in found:
                if not include_all:
                    return found
                soft_deadline = min(deadline, time.monotonic() + 0.25)

    def game_context(self):
        return self.contexts()["InGame"]


class Tuner:
    def __init__(self, host, tuner_host=None, tuner_port=None):
        self.tuner_host = tuner_host or FIRETUNER_HOST
        self.tuner_port = int(tuner_port or FIRETUNER_PORT)
        self.command = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4",
                        "-W", f"{self.tuner_host}:{self.tuner_port}", "--", host]
        self.connection = None

    def close(self):
        connection, self.connection = self.connection, None
        if connection is None:
            return
        process = connection.process
        if process.poll() is None:
            try:
                process.stdin.close()
                process.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                process.kill()
                process.wait()
        with suppress(OSError):
            process.stdin.close()
        with suppress(OSError):
            process.stdout.close()

    def _ensure_connection(self):
        if self.connection is not None and self.connection.process.poll() is not None:
            self.close()
        if self.connection is None:
            process = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            self.connection = Connection(process, port=self.tuner_port)
        return self.connection

    def _run_index(self, connection, index, lua, timeout=5.0):
        marker = f"CIV6_CONTROL_{uuid.uuid4().hex}|"
        deadline = time.monotonic() + timeout
        connection.send(3, f'CMD:{index}:local respond = function(line) print("{marker}" .. line) end\n{lua}', deadline)
        while True:
            message = connection.receive(deadline)
            if message.startswith("O") and marker in message:
                return message.split(marker, 1)[1].strip()
            if message.startswith("ERR:"):
                raise TunerScriptError(message.strip())

    def _contexts_with_reconnect(self, lookup):
        # Only reconnect on read-only LSQ: context lookup before any Lua CMD: is sent.
        try:
            connection = self._ensure_connection()
            return connection, lookup(connection)
        except OSError:
            self.close()
            connection = self._ensure_connection()
            return connection, lookup(connection)

    def run(self, lua, timeout=5.0):
        try:
            connection, index = self._contexts_with_reconnect(lambda conn: conn.game_context())
        except OSError:
            self.close()
            raise
        try:
            return self._run_index(connection, index, lua, timeout=timeout)
        except OSError:
            self.close()
            raise

    def dismiss_info_popups(self):
        """Close non-decision celebration/movie popups that lock PopupManager and block end_turn."""
        closed_names = []
        try:
            connection, ctx_map = self._contexts_with_reconnect(lambda conn: conn.contexts(include_all=True))
            for name in DISMISSIBLE_POPUP_CONTEXTS:
                index = ctx_map.get(name)
                if index is None:
                    continue
                script = DISMISS_LOCKED_POPUP_LUA if name in LOCKED_TURN_END_POPUPS else DISMISS_POPUP_LUA
                try:
                    reply = self._run_index(connection, index, script, timeout=2.5)
                    tag, _, count_s = reply.partition("|")
                    if tag == "closed" and count_s.isdigit() and int(count_s) > 0:
                        closed_names.append(name)
                except (TunerScriptError, TimeoutError):
                    continue
        except OSError:
            self.close()
            raise
        return closed_names
