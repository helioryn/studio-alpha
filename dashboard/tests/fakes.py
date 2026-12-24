"""Fake CLI tools (opencode, gh, node) used by the control-plane tests.

Each fake is a small Python script installed under a temp ``bin/`` directory,
with JSON state/config/log files next to it. They exercise the real argv
subprocess path (no shell) without touching OpenCode, GitHub or Studio.
"""

from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path
from typing import Any

OPENCODE_SCRIPT = r'''#!{python}
import json, os, sys, time
from pathlib import Path
from urllib.parse import unquote_plus
try:
    import fcntl
except ImportError:  # non-POSIX: the atomic replace still prevents torn reads
    fcntl = None

BASE = Path(__file__).resolve().parent.parent
def load(p, default):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return default
def save(p, obj):
    # Atomic write: readers see the old file or the new one, never a half-written one.
    tmp = p.with_name("%s.tmp-%d" % (p.name, os.getpid()))
    tmp.write_text(json.dumps(obj), encoding="utf-8")
    os.replace(tmp, p)
def lock_state(path):
    # Serialise load-modify-save across concurrent fake invocations (parallel wake workers).
    if fcntl is None:
        return None
    try:
        fh = open(str(path) + ".lock", "a+")
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        return fh
    except OSError:
        return None
def fail(tag, message, http="HTTP 400 Bad Request"):
    print(json.dumps({{"_tag": tag, "message": message}}))
    print(http, file=sys.stderr)
    sys.exit(1)

LOG = BASE / "opencode-log.jsonl"
CONFIG = BASE / "opencode-config.json"
STATE = BASE / "opencode-state.json"
args = sys.argv[1:]
cfg = load(CONFIG, {{}})
if cfg.get("delay"):
    time.sleep(float(cfg["delay"]))
if args and args[0] == "models":
    if cfg.get("models_fail"):
        print(cfg.get("models_error", "models unavailable"), file=sys.stderr)
        sys.exit(1)
    for line in cfg.get("models", ["opencode/default-chat", "example/pinned", "example/other-model#fast"]):
        print(line)
    sys.exit(0)
with LOG.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"argv": args}}) + "\n")
if not args or args[0] != "api":
    fail("InvalidRequest", "expected api subcommand")
rest = args[1:]
method = rest[0].upper() if rest else ""
raw_path = rest[1] if len(rest) > 1 else ""
path = raw_path
params = {{}}
if "?" in raw_path:
    path, _, qs = raw_path.partition("?")
    for pair in qs.split("&"):
        if not pair:
            continue
        k, _, v = pair.partition("=")
        params[unquote_plus(k)] = unquote_plus(v)
data = None
i = 2
while i < len(rest):
    if rest[i] == "--param" and i + 1 < len(rest):
        if method == "GET":
            fail("InvalidRequest", "--param query params are ignored on GET; use the path query string")
        k, _, v = rest[i + 1].partition("=")
        params[k] = v
        i += 2
    elif rest[i] == "--data" and i + 1 < len(rest):
        try:
            data = json.loads(rest[i + 1])
        except Exception:
            fail("InvalidRequest", "bad data json")
        i += 2
    else:
        i += 1

STATE_LOCK = lock_state(STATE)  # held for the life of this fake invocation
state = load(STATE, {{"sessions": {{}}, "seq": 1000}})

def tick(s):
    s["clock"] = s.get("clock", 1700000000000) + 10
    return s["clock"]

def session_info(sid, s):
    return {{"data": {{"id": sid, "title": s.get("title"), "agent": s.get("agent"), "model": s.get("model"), "location": s.get("location")}}}}

def current_turn(s):
    turn = s.get("current")
    if turn is None:
        return None
    if turn.get("finished"):
        return turn
    polls_left = turn.get("polls_left", 0)
    if turn.get("interrupted"):
        turn["finished"] = "interrupted"
    elif cfg.get("never_idle"):
        pass
    else:
        turn["polls_left"] = polls_left - 1
        if turn["polls_left"] <= 0:
            turn["finished"] = turn.get("desired_outcome") or cfg.get("outcome", "success")
    return turn

def current_messages(s):
    turn = s.get("current")
    if turn is None:
        return []
    turn = current_turn(s)
    out = [{{"id": turn["user_id"], "type": "user", "text": turn["text"], "time": {{"created": turn["user_time"]}}}}]
    finished = turn.get("finished")
    if finished is not None:
        for n in range(int(cfg.get("padding_messages", 0))):
            out.append({{"id": "msg_p%d_%s" % (n, turn["user_id"][4:]), "type": "assistant", "agent": "studio", "model": {{"id": "m", "providerID": "p"}}, "time": {{"created": turn["assistant_time"]}}, "content": [{{"type": "reasoning", "text": "padding step %d" % n}}]}})
    if finished is None:
        partial = cfg.get("stream_partial")
        if partial:
            out.append({{"id": turn["assistant_id"], "type": "assistant", "agent": "studio", "model": {{"id": "m", "providerID": "p"}}, "time": {{"created": turn["assistant_time"]}}, "content": [{{"type": "text", "text": partial}}]}})
        return out
    reply_text = turn.get("reply_text")
    if reply_text is None:
        reply_text = cfg.get("reply_text")
    if reply_text is None:
        reply_text = ("ECHO: " + turn["text"]) if cfg.get("echo") else "Pong from fake master"
    if finished == "success":
        out.append({{"id": turn["assistant_id"], "type": "assistant", "agent": "studio", "model": {{"id": "m", "providerID": "p"}}, "time": {{"created": turn["assistant_time"]}}, "content": [{{"type": "text", "text": reply_text}}]}})
        out.append({{"id": turn["idle_id"], "type": "idle", "time": {{"created": turn["idle_time"]}}, "outcome": "succeeded"}})
    elif finished == "failed":
        err = {{"type": "provider", "message": turn.get("idle_error") or cfg.get("idle_error", "provider failed")}}
        out.append({{"id": turn["assistant_id"], "type": "assistant", "agent": "studio", "model": {{"id": "m", "providerID": "p"}}, "time": {{"created": turn["assistant_time"]}}, "content": [], "error": err}})
        out.append({{"id": turn["idle_id"], "type": "idle", "time": {{"created": turn["idle_time"]}}, "outcome": "failed", "error": err}})
    else:
        out.append({{"id": turn["idle_id"], "type": "idle", "time": {{"created": turn["idle_time"]}}, "outcome": "interrupted"}})
    return out

def all_messages(s):
    out = []
    for turn in s.get("turns", []):
        out.extend(turn)
    out.extend(current_messages(s))
    return out

if method == "GET" and path == "/api/info":
    if cfg.get("info_fail"):
        fail("ServerError", "info unavailable", "HTTP 500")
    print(json.dumps({{"version": cfg.get("version", "2.6.1-fake"), "hostname": "fake-host", "pid": 1, "urls": [], "paths": {{}}, "capabilities": {{}}}}))
    sys.exit(0)

if method == "GET" and path == "/api/model":
    if cfg.get("model_api_fail"):
        fail("ServerError", "model metadata unavailable", "HTTP 500")
    print(json.dumps({{"data": cfg.get("model_api", [])}}))
    sys.exit(0)

if method == "GET" and path == "/api/model/default":
    if cfg.get("model_default_fail"):
        fail("ServerError", cfg.get("model_default_error", "default model unavailable"), "HTTP 500")
    dm = cfg.get("model_default", {{"providerID": "opencode", "modelID": "default-chat", "id": "default-chat"}})
    if dm is None:
        print(json.dumps({{"data": None}}))
    else:
        print(json.dumps({{"data": dm}}))
    sys.exit(0)

if method == "GET" and path == "/api/experimental/session/stats":
    if cfg.get("stats_fail"):
        fail(cfg.get("stats_error_tag", "ServerError"), cfg.get("stats_error", "session stats unavailable"), "HTTP 500")
    print(json.dumps({{"data": cfg.get("stats", {{}})}}))
    sys.exit(0)

if method == "GET" and path == "/api/session":
    if cfg.get("sessions_fail"):
        fail(cfg.get("sessions_error_tag", "ServerError"), cfg.get("sessions_error", "session list unavailable"), "HTTP 500")
    session_list = list(cfg.get("session_list", []))
    if cfg.get("include_state_sessions", False):
        for sid, s in state.get("sessions", {{}}).items():
            session_list.append({{"id": sid, "title": s.get("title"), "agent": s.get("agent"), "location": s.get("location")}})
    if str(params.get("order", "")).lower() == "desc":
        session_list = list(reversed(session_list))
    try:
        limit = int(params.get("limit", "50"))
    except ValueError:
        limit = 50
    limit = max(1, limit)
    if cfg.get("session_page_size"):
        limit = min(limit, max(1, int(cfg["session_page_size"])))
    cursor = params.get("cursor")
    start = 0
    if cursor and cursor.startswith("page:"):
        try:
            start = int(cursor.split(":", 1)[1])
        except ValueError:
            start = 0
    if cfg.get("sessions_fail_page") and start > 0:
        fail(cfg.get("sessions_error_tag", "ServerError"), cfg.get("sessions_error", "session page unavailable"), "HTTP 500")
    page = session_list[start:start + limit]
    end = start + limit
    next_cursor = ("page:%d" % end) if end < len(session_list) else None
    print(json.dumps({{"data": page, "cursor": {{"previous": None, "next": next_cursor}}}}))
    sys.exit(0)

if method == "GET" and path == "/api/session/active":
    if cfg.get("active_fail"):
        fail(cfg.get("active_error_tag", "ServerError"), cfg.get("active_error", "active sessions unavailable"), "HTTP 500")
    active = cfg.get("active_sessions", {{}})
    if isinstance(active, list):
        active = {{sid: {{"type": "running"}} for sid in active}}
    print(json.dumps({{"data": active}}))
    sys.exit(0)

if method == "POST" and path == "/api/session":
    if cfg.get("create_fail"):
        fail("ServerError", cfg.get("create_error", "session create failed"), "HTTP 500")
    if not isinstance(data, dict):
        fail("InvalidRequest", "bad body")
    sid = data.get("id") or ("ses_fake_%d" % state["seq"])
    state["seq"] += 1
    if sid not in state["sessions"]:
        state["sessions"][sid] = {{
            "id": sid, "title": data.get("title"), "agent": data.get("agent"),
            "model": data.get("model"), "location": data.get("location"),
            "turns": [], "current": None, "clock": 1700000000000, "interrupts": 0,
        }}
    save(STATE, state)
    print(json.dumps(session_info(sid, state["sessions"][sid])))
    sys.exit(0)

parts = [p for p in path.split("/") if p]
if len(parts) >= 3 and parts[0] == "api" and parts[1] == "session":
    sid = parts[2]
    s = state["sessions"].get(sid)
    tail = "/".join(parts[3:])
    conf_messages = cfg.get("session_messages") or {{}}
    if s is None and method == "GET" and tail == "message" and isinstance(conf_messages, dict) and sid in conf_messages:
        if cfg.get("messages_fail"):
            fail(cfg.get("messages_error_tag", "ServerError"), cfg.get("messages_error", "messages unavailable"), "HTTP 500")
        spec = conf_messages[sid]
        msgs = spec if isinstance(spec, list) else (spec.get("messages", []) if isinstance(spec, dict) else [])
        ordered = list(reversed(msgs))
        try:
            limit = int(params.get("limit", "50"))
        except ValueError:
            limit = 50
        print(json.dumps({{"data": ordered[:limit], "cursor": {{"previous": None, "next": None}}}}))
        sys.exit(0)
    if s is None:
        fail("SessionNotFoundError", "Session not found: " + sid, "HTTP 404 Not Found")
    if method == "GET" and tail == "":
        print(json.dumps(session_info(sid, s)))
        sys.exit(0)
    if method == "POST" and tail == "agent":
        s["agent"] = data.get("agent")
        save(STATE, state)
        print("{{}}")
        sys.exit(0)
    if method == "POST" and tail == "model":
        s["model"] = data.get("model")
        save(STATE, state)
        print("{{}}")
        sys.exit(0)
    if method == "POST" and tail == "interrupt":
        s["interrupts"] = s.get("interrupts", 0) + 1
        if s.get("current") and not s["current"].get("finished"):
            s["current"]["interrupted"] = True
        save(STATE, state)
        print("{{}}")
        sys.exit(0)
    if method == "POST" and tail == "prompt":
        if cfg.get("prompt_fail"):
            fail("ProviderError", cfg.get("prompt_error", "usage limit reached"), "HTTP 500")
        model_obj = s.get("model") if isinstance(s.get("model"), dict) else {{}}
        model_key = str(model_obj.get("providerID") or "") + "/" + str(model_obj.get("id") or "")
        outcome_spec = (cfg.get("model_outcomes") or {{}}).get(model_key)
        if isinstance(outcome_spec, dict) and outcome_spec.get("prompt_fail"):
            fail("ProviderError", outcome_spec.get("prompt_error", "usage limit reached"), "HTTP 500")
        text = data.get("text", "") if isinstance(data, dict) else ""
        mid = (data.get("id") if isinstance(data, dict) else None) or ("msg_%d" % state["seq"])
        state["seq"] += 1
        prior = s.get("current")
        if prior is not None and prior.get("finished"):
            s.setdefault("turns", []).append(current_messages(s))
        spec = outcome_spec if isinstance(outcome_spec, dict) else {{}}
        s["current"] = {{
            "user_id": mid, "text": text, "user_time": tick(s),
            "polls_left": int(cfg.get("polls_before_reply", 1)),
            "assistant_id": "msg_a" + mid[4:], "assistant_time": tick(s),
            "idle_id": "msg_i" + mid[4:], "idle_time": tick(s),
            "finished": None, "interrupted": False,
            "desired_outcome": spec.get("outcome") or cfg.get("outcome", "success"),
            "idle_error": spec.get("idle_error") or cfg.get("idle_error", "provider failed"),
            "reply_text": spec.get("reply_text"),
        }}
        save(STATE, state)
        print(json.dumps({{"data": {{"id": mid, "sessionID": sid, "type": "user", "time": {{"created": s["current"]["user_time"]}}, "payload": {{}}, "delivery": "queue"}}}}))
        sys.exit(0)
    if method == "GET" and tail == "message":
        msgs = all_messages(s)
        save(STATE, state)
        ordered = list(reversed(msgs))
        cursor = params.get("cursor")
        start = 0
        if cursor and cursor.startswith("page:"):
            try:
                start = int(cursor.split(":", 1)[1])
            except ValueError:
                start = 0
        cfg_page = cfg.get("page_size")
        page_size = int(cfg_page) if cfg_page else int(params.get("limit", "50"))
        page = ordered[start:start + page_size]
        end = start + page_size
        next_cursor = ("page:%d" % end) if end < len(ordered) else None
        print(json.dumps({{"data": page, "cursor": {{"previous": None, "next": next_cursor}}}}))
        sys.exit(0)
fail("NotFound", "unknown route " + method + " " + path, "HTTP 404 Not Found")
'''

GH_SCRIPT = r'''#!{python}
import json, sys
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
def load(p, default):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return default

LOG = BASE / "gh-log.jsonl"
CONFIG = BASE / "gh-config.json"
args = sys.argv[1:]
cfg = load(CONFIG, {{}})
with LOG.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"argv": args}}) + "\n")

if args[:2] == ["auth", "status"]:
    rc = int(cfg.get("auth_rc", 0))
    if rc == 0:
        acct = cfg.get("account", "example-user")
        print("github.com")
        print("  OK Logged in to github.com account " + acct + " (~/.config/gh/hosts.yml)")
    else:
        print("You are not logged into any GitHub hosts.", file=sys.stderr)
    sys.exit(rc)

if len(args) >= 2 and args[0] == "run" and args[1] == "view":
    if cfg.get("view_fail"):
        print(cfg.get("view_error", "run not found"), file=sys.stderr)
        sys.exit(1)
    print(json.dumps(cfg.get("run_view", {{"conclusion": "failure", "status": "completed", "headBranch": "feat/x", "workflowName": "CI", "url": "https://github.com/x/y/actions/runs/1", "event": "pull_request"}})))
    sys.exit(0)

if len(args) >= 2 and args[0] == "run" and args[1] == "rerun":
    rest = list(args[2:])
    repos = []
    positionals = []
    failed = False
    malformed = False
    idx = 0
    while idx < len(rest):
        arg = rest[idx]
        if arg == "--failed":
            failed = True
            idx += 1
        elif arg == "-R":
            if idx + 1 >= len(rest):
                malformed = True
                break
            repos.append(rest[idx + 1])
            idx += 2
        elif arg.startswith("-"):
            malformed = True
            break
        else:
            positionals.append(arg)
            idx += 1
    allowed = ("example/demo", "example/site")
    if malformed or not failed or len(repos) != 1 or repos[0] not in allowed or len(positionals) != 1 or not positionals[0].isdigit():
        print("bad gh run rerun argv: " + repr(args), file=sys.stderr)
        sys.exit(2)
    rc = int(cfg.get("rerun_rc", 0))
    if rc != 0:
        print(cfg.get("rerun_error", "cannot rerun"), file=sys.stderr)
    sys.exit(rc)

print("unexpected gh argv: " + repr(args), file=sys.stderr)
sys.exit(2)
'''

NODE_SCRIPT = r'''#!{python}
import json, sys, time
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
def load(p, default):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return default

LOG = BASE / "node-log.jsonl"
CONFIG = BASE / "node-config.json"
args = sys.argv[1:]
cfg = load(CONFIG, {{}})
with LOG.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"argv": args}}) + "\n")
script = Path(args[0]).name if args else ""
if script == "github-radar.mjs":
    spec = cfg.get("radar", {{}})
    sleep = float(spec.get("sleep", 0))
    if sleep:
        time.sleep(sleep)
        (BASE / "radar-finished.marker").write_text("finished", encoding="utf-8")
    if spec.get("stdout") is not None:
        sys.stdout.write(spec["stdout"])
    if spec.get("stderr") is not None:
        sys.stderr.write(spec["stderr"])
    sys.exit(int(spec.get("rc", 0)))
if script == "sitrep.mjs":
    spec = cfg.get("sitrep", {{}})
    sleep = float(spec.get("sleep", 0))
    if sleep:
        time.sleep(sleep)
    if spec.get("stdout") is not None:
        sys.stdout.write(spec["stdout"])
    if spec.get("stderr") is not None:
        sys.stderr.write(spec["stderr"])
    sys.exit(int(spec.get("rc", 0)))
print("unexpected node script: " + script, file=sys.stderr)
sys.exit(2)
'''


def _write_executable(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


class FakeEnv:
    """Container for a temp root with fake binaries, configs and logs."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.bin_dir = root / "bin"
        self.opencode = self.bin_dir / "opencode"
        self.gh = self.bin_dir / "gh"
        self.node = self.bin_dir / "node"
        python = sys.executable
        _write_executable(self.opencode, OPENCODE_SCRIPT.format(python=python))
        _write_executable(self.gh, GH_SCRIPT.format(python=python))
        _write_executable(self.node, NODE_SCRIPT.format(python=python))
        self.write_config("opencode", {})
        self.write_config("gh", {})
        self.write_config("node", {})

    def _path(self, name: str) -> Path:
        return self.root / name

    def write_config(self, tool: str, config: dict[str, Any]) -> None:
        self._path(f"{tool}-config.json").write_text(json.dumps(config), encoding="utf-8")

    def read_log(self, tool: str) -> list[dict[str, Any]]:
        path = self._path(f"{tool}-log.jsonl")
        if not path.is_file():
            return []
        entries = []
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                entries.append(json.loads(line))
        return entries

    def opencode_api_calls(self) -> list[list[str]]:
        return [entry["argv"] for entry in self.read_log("opencode")]

    def gh_calls(self) -> list[list[str]]:
        return [entry["argv"] for entry in self.read_log("gh")]

    def node_calls(self) -> list[list[str]]:
        return [entry["argv"] for entry in self.read_log("node")]

    def clear_logs(self) -> None:
        for tool in ("opencode", "gh", "node"):
            path = self._path(f"{tool}-log.jsonl")
            if path.exists():
                path.unlink()
        marker = self._path("radar-finished.marker")
        if marker.exists():
            marker.unlink()

    def reset_opencode_state(self) -> None:
        path = self._path("opencode-state.json")
        if path.exists():
            path.unlink()


def ledger_fixture() -> str:
    return """# Studio work ledger

Last updated: 2026-12-23 05:30Z

## Active

| ID | Task | Projects | Owner | Status | Next step / link |
| --- | --- | --- | --- | --- | --- |
| T-1 | Sample control-plane task | demo | engineer | in progress | Build the backend |

## Waiting on owner

| ID | Question | Projects | Risk | Asked | Next step |
| --- | --- | --- | --- | --- | --- |
| — | Should we enable the amber thing? | demo | amber | 2026-12-23 05:00Z | Wait for the owner. |
| — | Is the neutral name list approved? | demo | question | 2026-12-23 05:10Z | Keep current names. |

## Radar sweep log

| Sweep (UTC) | Window | Incidents | New items | Action |
| --- | --- | --- | --- | --- |
| 2026-12-23 05:00 | since 03:00Z | none | none | no action |
"""


def registry_fixture() -> dict[str, Any]:
    return {
        "schema": 1,
        "owner": "example-user",
        "projects": [
            {
                "id": "demo",
                "name": "Demo",
                "managed": True,
                "repo": "example/demo",
                "aliases": ["demo", "demo app", "demo desktop"],
                "path": "~/Projects/Demo",
            },
            {
                "id": "site",
                "name": "Site",
                "managed": True,
                "repo": "example/site",
                "aliases": ["site", "website", "web", "example-site"],
                "path": "~/Projects/ExampleSite",
            },
            {
                "id": "lab",
                "name": "Lab",
                "managed": False,
                "repo": "example/lab",
                "aliases": ["lab", "experiment"],
                "path": "~/Projects/Lab",
            },
            {
                "id": "studio-dash",
                "name": "Studio Dashboard",
                "managed": True,
                "repo": "example/studio-dash",
                "aliases": ["dash", "studio dashboard", "dashboard", "studio-dash"],
                "path": "~/Projects/Dash",
            },
        ],
    }


def install_studio_fixture(studio_dir: Path) -> None:
    (studio_dir / "work").mkdir(parents=True, exist_ok=True)
    (studio_dir / "registry").mkdir(parents=True, exist_ok=True)
    (studio_dir / "scripts").mkdir(parents=True, exist_ok=True)
    (studio_dir / "work" / "ledger.md").write_text(ledger_fixture(), encoding="utf-8")
    (studio_dir / "work" / "decisions.md").write_text("# Standing decisions\n\nInitial note.\n", encoding="utf-8")
    (studio_dir / "work" / "radar-state.json").write_text('{"last_run": "2026-12-23T05:00:00Z"}\n', encoding="utf-8")
    (studio_dir / "registry" / "projects.json").write_text(json.dumps(registry_fixture(), indent=2), encoding="utf-8")
    (studio_dir / "scripts" / "github-radar.mjs").write_text("// placeholder; tests use fake node\n", encoding="utf-8")
    (studio_dir / "scripts" / "sitrep.mjs").write_text("// placeholder; tests use fake node\n", encoding="utf-8")
