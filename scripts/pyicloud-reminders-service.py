#!/usr/bin/env python3
"""
Isolated MacServer-free PyiCloud CloudKit Reminders local HTTP bridge.

Runs outside Docker in its own venv, exposes loopback/Docker-bridge HTTP
protected by Bearer token auth (`PYICLOUD_BRIDGE_TOKEN`), and enforces a
fail-closed write lock (`PYICLOUD_REMINDERS_WRITE_ENABLED=false` by default).
Zero real Apple credentials, hosts, or customer PII are stored here.
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import sys
import threading
import time
import urllib.parse
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import UUID

TRACKED_COOKIE_NAMES = (
    "X-APPLE-WEBAUTH-TOKEN",
    "X-APPLE-WEBAUTH-PCS-Cloudkit",
    "X-APPLE-WEBAUTH-HSA-TRUST",
)


def parse_bool(raw: str | None, default: bool = False) -> bool:
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def parse_csv_set(raw: str | None) -> set[str]:
    if not raw:
        return set()
    return {part.strip() for part in raw.split(",") if part.strip()}


def extract_cookie_ttls(cookies) -> tuple[float | None, float | None]:
    now = time.time()
    tracked_days: list[float] = []
    hsa_days: float | None = None
    for c in cookies:
        if c.name in TRACKED_COOKIE_NAMES and c.expires:
            rem = round((c.expires - now) / 86400, 1)
            tracked_days.append(rem)
            if c.name == "X-APPLE-WEBAUTH-HSA-TRUST":
                hsa_days = rem
    return (min(tracked_days) if tracked_days else None, hsa_days)


def serialize_reminder(rem, list_title: str | None = None) -> dict:
    payload = {
        "id": rem.id,
        "list_id": rem.list_id,
        "title": rem.title,
        "desc": getattr(rem, "desc", "") or "",
        "completed": bool(rem.completed),
        "all_day": rem.all_day,
        "due_date": rem.due_date.isoformat() if getattr(rem, "due_date", None) else None,
        "priority": getattr(rem, "priority", 0),
        "flagged": bool(getattr(rem, "flagged", False)),
    }
    if list_title is not None:
        payload["list_title"] = list_title
    return payload


def matches_expected_reminder(rem, list_title, expected):
    actual = serialize_reminder(rem, list_title)
    if not isinstance(expected, dict):
        return False
    for key, value in expected.items():
        if key not in actual:
            return False
        current = actual[key]
        if key == "due_date" and actual["all_day"] and isinstance(value, str) and len(value) == 10:
            current = current[:10] if current else None
        if current != value:
            return False
    return True


def native_reminder_id(value: str) -> str:
    prefix, separator, identifier = value.partition("/")
    if prefix != "Reminder" or not separator:
        raise ValueError("expected a Reminder record ID")
    return f"Reminder/{str(UUID(identifier)).upper()}"


def lookup_reminder(service, target, record_id):
    from pyicloud.services.reminders.exceptions import RemindersApiError

    try:
        return service.get(record_id, list_context=target)
    except RemindersApiError as error:
        if isinstance(error.payload, list) and error.payload and all(
            isinstance(record, dict) and record.get("recordName") == record_id
            and record.get("serverErrorCode") == "NOT_FOUND" for record in error.payload
        ):
            return None
        raise
    except LookupError as error:
        if type(error) is LookupError and str(error) == f"Reminder not found: {record_id}":
            return None
        raise


def create_with_record_id(service, target, record_id, **fields):
    from importlib.metadata import version
    from pyicloud.services.reminders._writes import RemindersWriteAPI

    # 2026.11.2 generates its own recordName. Reuse its create operation, tokens
    # and CRDT encoding, replacing only the name sent to CloudKit and read back.
    if version("pyicloud") != "2026.11.2":
        raise RuntimeError("fixed reminder IDs require the verified PyiCloud 2026.11.2 writer")
    original = service._apis_for(target)[1]

    class IdentifiedWriter(RemindersWriteAPI):
        def _write_record(self, **record):
            if record["record_type"] != "Reminder" or record.get("record_change_tag") is not None:
                raise RuntimeError("unexpected identified reminder operation")
            return super()._write_record(**{**record, "record_name": record_id})

        def _lookup_created_reminder(self, _generated_id):
            return super()._lookup_created_reminder(record_id)

    writer = IdentifiedWriter(original._get_raw, original._mapper, original._logger,
                              zone_id=original._zone_id, scope=target.scope)
    return writer.create(target.id, **fields)


class BridgeConfig:
    def __init__(self, env: dict[str, str]):
        self.host = env.get("PYICLOUD_BRIDGE_HOST", "127.0.0.1")
        self.port = int(env.get("PYICLOUD_BRIDGE_PORT", "18768"))
        self.token = env.get("PYICLOUD_BRIDGE_TOKEN", "").strip()
        self.notes_token = env.get("PYICLOUD_NOTES_BRIDGE_TOKEN", "").strip()
        self.notes_state_dir = env.get("PYICLOUD_NOTES_STATE_DIR", "").strip()
        self.notes_folder = env.get("PYICLOUD_NOTES_FOLDER_ID", "").strip()
        self.notes_write_enabled = parse_bool(env.get("PYICLOUD_NOTES_WRITE_ENABLED"))
        self.apple_id = env.get("PYICLOUD_APPLE_ID", "").strip()
        self.cookie_dir = env.get("PYICLOUD_COOKIE_DIR", "").strip()
        self.china_mainland = parse_bool(env.get("PYICLOUD_CHINA_MAINLAND"), False)
        self.read_allowed_lists = parse_csv_set(env.get("PYICLOUD_READ_ALLOWED_LISTS"))
        self.write_allowed_lists = parse_csv_set(env.get("PYICLOUD_WRITE_ALLOWED_LISTS"))
        self.write_enabled = parse_bool(env.get("PYICLOUD_REMINDERS_WRITE_ENABLED"), False)


class CloudKitRemindersState:
    def __init__(self, cfg: BridgeConfig):
        self.cfg = cfg
        self.lock = threading.Lock()
        self._api = None
        self._validated_at = 0.0
        self._last_error: str | None = None

    def _harden_cookies(self) -> None:
        cdir = Path(self.cfg.cookie_dir)
        cdir.mkdir(parents=True, exist_ok=True)
        os.chmod(cdir, 0o700)
        for child in cdir.iterdir():
            if child.is_file():
                os.chmod(child, 0o600)

    def _get_api_locked(self, force_revalidate: bool = False):
        from pyicloud import PyiCloudService

        now = time.monotonic()
        if not force_revalidate and self._api is not None and (now - self._validated_at) < 300.0:
            return self._api

        self._harden_cookies()
        api = PyiCloudService(
            apple_id=self.cfg.apple_id,
            password=None,
            cookie_directory=self.cfg.cookie_dir,
            china_mainland=self.cfg.china_mainland,
            authenticate=False,
        )
        data = api._validate_token()
        api.data = data
        api._update_state()
        if hasattr(api.session.cookies, "save"):
            api.session.cookies.save(ignore_discard=True, ignore_expires=False)
        self._harden_cookies()
        self._api = api
        self._validated_at = now
        self._last_error = None
        return api

    def get_health(self) -> dict:
        with self.lock:
            try:
                api = self._get_api_locked()
                min_days, hsa_days = extract_cookie_ttls(api.session.cookies)
                active_lists = [lst for lst in api.reminders.lists() if not getattr(lst, "deleted", False)]
                trusted = bool(api.is_trusted_session)
                needs_2fa = bool(getattr(api, "requires_2fa", False) or getattr(api, "requires_2sa", False))
                authed = trusted and not needs_2fa
                return {
                    "status": "ok" if authed else "degraded",
                    "engine": "pyicloud-cloudkit",
                    "macserver_dependency": False,
                    "authenticated": authed,
                    "trusted": trusted,
                    "active_lists_count": len(active_lists),
                    "write_enabled": self.cfg.write_enabled,
                    "cookie_min_remaining_days": min_days,
                    "hsa_trust_remaining_days": hsa_days,
                }
            except Exception as exc:
                self._api = None
                self._last_error = str(exc)
                return {
                    "status": "degraded",
                    "engine": "pyicloud-cloudkit",
                    "macserver_dependency": False,
                    "authenticated": False,
                    "trusted": False,
                    "active_lists_count": 0,
                    "write_enabled": self.cfg.write_enabled,
                    "cookie_min_remaining_days": None,
                    "hsa_trust_remaining_days": None,
                    "error": self._last_error,
                }

    def list_lists(self, include_completed: bool = False) -> dict:
        with self.lock:
            api = self._get_api_locked()
            raw = list(api.reminders.lists())
            lists = []
            for lst in raw:
                if getattr(lst, "deleted", False):
                    continue

                metadata_count = int(getattr(lst, "count", 0) or 0)
                count_payload = {
                    "count": metadata_count,
                    "metadata_count": metadata_count,
                    "total_count": None,
                    "completed_count": None,
                    "count_source": "metadata",
                }
                if not getattr(lst, "is_group", False):
                    try:
                        reminders = [
                            rem
                            for rem in api.reminders.list_reminders(
                                lst, include_completed=include_completed
                            ).reminders
                            if not getattr(rem, "deleted", False)
                        ]
                        if include_completed:
                            completed_count = sum(bool(rem.completed) for rem in reminders)
                            count_payload = {
                                "count": len(reminders) - completed_count,
                                "metadata_count": metadata_count,
                                "total_count": len(reminders),
                                "completed_count": completed_count,
                                "count_source": "live",
                            }
                        else:
                            open_count = sum(not bool(rem.completed) for rem in reminders)
                            count_payload = {
                                "count": open_count,
                                "metadata_count": metadata_count,
                                "total_count": None,
                                "completed_count": None,
                                "count_source": "live",
                            }
                    except Exception as exc:
                        # Keep the list discoverable while making a stale or
                        # unavailable count explicit to callers.
                        count_payload["count_source"] = "metadata_fallback"
                        count_payload["count_error"] = type(exc).__name__

                lists.append({
                    "list_id": lst.id,
                    "title": lst.title,
                    "color": getattr(lst, "color", None),
                    **count_payload,
                })
            return {"engine": "pyicloud-cloudkit", "lists": lists}

    def list_reminders(self, list_title: str, include_completed: bool) -> tuple[int, dict]:
        if not list_title or list_title not in self.cfg.read_allowed_lists:
            return 403, {
                "error": "LIST_NOT_IN_READ_ALLOWLIST",
                "message": f"List '{list_title}' is not permitted by PYICLOUD_READ_ALLOWED_LISTS",
            }
        with self.lock:
            api = self._get_api_locked()
            target = next(
                (
                    lst
                    for lst in api.reminders.lists()
                    if not getattr(lst, "deleted", False)
                    and not getattr(lst, "is_group", False)
                    and lst.title == list_title
                ),
                None,
            )
            if not target:
                return 404, {"error": "LIST_NOT_FOUND", "message": f"List '{list_title}' not found"}
            res = api.reminders.list_reminders(target, include_completed=include_completed)
            active = [r for r in res.reminders if not getattr(r, "deleted", False)]
            return 200, {
                "list_id": target.id,
                "list_title": target.title,
                "reminders": [serialize_reminder(r, target.title) for r in active],
            }

    def _check_write_gate(self, list_title: str | None) -> tuple[int, dict] | None:
        if not self.cfg.write_enabled:
            return 403, {
                "error": "REMINDERS_WRITE_LOCKED",
                "message": "PyiCloud Reminders write gate is locked (PYICLOUD_REMINDERS_WRITE_ENABLED=false)",
            }
        if list_title is not None and list_title not in self.cfg.write_allowed_lists:
            return 403, {
                "error": "LIST_NOT_IN_WRITE_ALLOWLIST",
                "message": f"List '{list_title}' is not permitted by PYICLOUD_WRITE_ALLOWED_LISTS",
            }
        return None

    def read_identified_reminder(self, list_title: str, record_id: str) -> tuple[int, dict]:
        if list_title not in self.cfg.read_allowed_lists:
            return 403, {"error": "LIST_NOT_IN_READ_ALLOWLIST"}
        try:
            record_id = native_reminder_id(record_id)
        except ValueError:
            return 400, {"error": "INVALID_REMINDER_ID"}
        with self.lock:
            service = self._get_api_locked().reminders
            targets = [row for row in service.lists() if not row.deleted and row.title == list_title]
            if len(targets) != 1:
                return 409, {"error": "REMINDER_LIST_NOT_UNIQUE_OR_UNAVAILABLE"}
            rem = lookup_reminder(service, targets[0], record_id)
            if rem is None or rem.deleted:
                return 404, {"error": "REMINDER_NOT_FOUND"}
            if rem.id != record_id or rem.list_id != targets[0].id:
                return 409, {"error": "REMINDER_ID_OR_LIST_CHANGED"}
            return 200, serialize_reminder(rem, list_title)

    def create_reminder(self, body: dict, *, identified: bool = False) -> tuple[int, dict]:
        list_title = str(body.get("list_title") or "").strip()
        gate_err = self._check_write_gate(list_title)
        if gate_err:
            return gate_err
        title = str(body.get("title") or "").strip()
        if not title:
            return 400, {"error": "INVALID_INPUT", "message": "title is required"}

        record_id = None
        if identified:
            try:
                record_id = native_reminder_id(str(body.get("record_id") or ""))
            except ValueError:
                return 400, {"error": "INVALID_REMINDER_ID"}
        due_dt = None
        if body.get("due_date"):
            due_dt = datetime.fromisoformat(str(body["due_date"]))
        all_day = body.get("all_day", False)
        if not isinstance(all_day, bool):
            return 400, {"error": "INVALID_INPUT", "message": "all_day must be boolean"}
        if due_dt is None:
            all_day = False
            time_zone = None
        elif all_day:
            time_zone = None
        else:
            time_zone = body.get("time_zone") or "Asia/Shanghai"

        with self.lock:
            api = self._get_api_locked()
            service = api.reminders
            targets = [row for row in service.lists() if not row.deleted and row.title == list_title]
            if not targets:
                return 404, {"error": "LIST_NOT_FOUND", "message": f"List '{list_title}' not found"}
            if identified and len(targets) != 1:
                return 409, {"error": "REMINDER_LIST_NOT_UNIQUE"}
            target = targets[0]
            fields=dict(
                title=title,
                desc=str(body.get("desc") or ""),
                due_date=due_dt,
                priority=int(body.get("priority") or 0),
                flagged=bool(body.get("flagged", False)),
                all_day=all_day,
                time_zone=time_zone,
            )
            if record_id:
                # An existing ID, including a deleted record, cannot be overwritten or resurrected.
                if lookup_reminder(service, target, record_id) is not None:
                    return 409, {"error": "REMINDER_RECORD_EXISTS"}
                created = create_with_record_id(service, target, record_id, **fields)
                if created.id != record_id or created.list_id != target.id:
                    raise RuntimeError("identified reminder failed its original-record check")
            else:
                created = service.create(target.id, **fields)
            return 201, serialize_reminder(created, target.title)

    def update_reminder(self, reminder_id: str, body: dict) -> tuple[int, dict]:
        gate_err = self._check_write_gate(None)
        if gate_err:
            return gate_err
        if "all_day" in body and not isinstance(body["all_day"], bool):
            return 400, {"error": "INVALID_INPUT", "message": "all_day must be boolean"}
        with self.lock:
            api = self._get_api_locked()
            rem = lookup_reminder(api.reminders, None, reminder_id)
            if rem is None or getattr(rem, "deleted", False):
                return 404, {"error": "REMINDER_NOT_FOUND"}
            list_obj = next(
                (lst for lst in api.reminders.lists() if not getattr(lst, "deleted", False) and lst.id == rem.list_id),
                None,
            )
            if not list_obj or list_obj.title not in self.cfg.write_allowed_lists:
                return 403, {"error": "LIST_NOT_IN_WRITE_ALLOWLIST"}
            if "expected" in body and not matches_expected_reminder(rem, list_obj.title, body["expected"]):
                return 409, {"error": "REMINDER_VERSION_CHANGED"}
            if "title" in body and body["title"] is not None:
                rem.title = str(body["title"])
            if "desc" in body and body["desc"] is not None:
                rem.desc = str(body["desc"])
            if "completed" in body and body["completed"] is not None:
                rem.completed = bool(body["completed"])
            if "priority" in body and body["priority"] is not None:
                rem.priority = int(body["priority"])
            if "flagged" in body and body["flagged"] is not None:
                rem.flagged = bool(body["flagged"])
            if "due_date" in body:
                if body["due_date"] is None:
                    rem.due_date = None
                    rem.all_day = False
                    rem.time_zone = None
                else:
                    rem.due_date = datetime.fromisoformat(str(body["due_date"]))
            if "all_day" in body:
                rem.all_day = False if rem.due_date is None else body["all_day"]
            if rem.due_date is None or rem.all_day:
                rem.time_zone = None
            elif "time_zone" in body:
                rem.time_zone = body["time_zone"] or "Asia/Shanghai"
            elif not getattr(rem, "time_zone", None):
                rem.time_zone = "Asia/Shanghai"
            api.reminders.update(rem)
            return 200, serialize_reminder(rem, list_obj.title)

    def delete_reminder(self, reminder_id: str, body: dict) -> tuple[int, dict]:
        gate_err = self._check_write_gate(None)
        if gate_err:
            return gate_err
        with self.lock:
            api = self._get_api_locked()
            rem = lookup_reminder(api.reminders, None, reminder_id)
            if rem is None or getattr(rem, "deleted", False):
                return 404, {"error": "REMINDER_NOT_FOUND"}
            list_obj = next(
                (lst for lst in api.reminders.lists() if not getattr(lst, "deleted", False) and lst.id == rem.list_id),
                None,
            )
            if not list_obj or list_obj.title not in self.cfg.write_allowed_lists:
                return 403, {"error": "LIST_NOT_IN_WRITE_ALLOWLIST"}
            if "expected" in body and not matches_expected_reminder(rem, list_obj.title, body["expected"]):
                return 409, {"error": "REMINDER_VERSION_CHANGED"}
            api.reminders.delete(rem)
            return 200, {"deleted": True, "id": reminder_id}


def check_bearer_auth(auth_header: str | None, expected_token: str) -> bool:
    if not auth_header or not auth_header.startswith("Bearer "):
        return False
    supplied = auth_header[len("Bearer ") :].strip()
    if not supplied or not expected_token:
        return False
    return hmac.compare_digest(supplied, expected_token)


def make_handler(state: CloudKitRemindersState):
    notes = None
    if state.cfg.notes_token and state.cfg.notes_token != state.cfg.token and state.cfg.notes_folder and state.cfg.notes_state_dir:
        from pyicloud_notes_adapter import CloudNotesAdapter
        try:
            notes = CloudNotesAdapter(state, state.cfg.notes_folder, state.cfg.notes_state_dir, state.cfg.notes_write_enabled)
        except ValueError:
            sys.stderr.write("[notes-bridge] invalid Notes scope or state directory; Notes unavailable\n")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            sys.stderr.write(f"[pyicloud-bridge] {self.address_string()} - {format % args}\n")

        def _send_json(self, code: int, payload: dict) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _require_auth(self) -> bool:
            if not check_bearer_auth(self.headers.get("Authorization"), state.cfg.token):
                self._send_json(401, {"error": "UNAUTHORIZED", "message": "Valid Bearer token required"})
                return False
            return True

        def _notes_request(self, command=False):
            if (not state.cfg.notes_token or state.cfg.notes_token == state.cfg.token or
                    not check_bearer_auth(self.headers.get("Authorization"), state.cfg.notes_token)):
                self._send_json(401, {"error":"UNAUTHORIZED"})
                return
            if notes is None:
                self._send_json(503, {"error":"NOTES_NOT_CONFIGURED"})
                return
            from pyicloud_notes_adapter import NoteConflict, UnboundNote
            try:
                if command:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 200_000:
                        raise ValueError("invalid command size")
                    body = self._read_json()
                    if not isinstance(body, dict):
                        raise ValueError("invalid command")
                    result = notes.execute(body)
                else:
                    result = notes.list_managed()
                self._send_json(200, result)
            except UnboundNote:
                self._send_json(404, {"error":"UNBOUND_NOTE"})
            except NoteConflict as exc:
                self._send_json(200, {"status":"conflict","message":str(exc)})
            except (ValueError, TypeError):
                self._send_json(400, {"error":"INVALID_NOTES_COMMAND"})
            except Exception as exc:
                # No account IDs, note text, folder IDs, or upstream response bodies in logs.
                sys.stderr.write(f"[notes-bridge] request failed: {type(exc).__name__}\n")
                self._send_json(503, {"error":"NOTES_UNAVAILABLE"})

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0:
                return {}
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def do_GET(self) -> None:
            if urllib.parse.urlparse(self.path).path.rstrip("/") == "/notes/managed":
                return self._notes_request()
            if not self._require_auth():
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            qs = urllib.parse.parse_qs(parsed.query)
            try:
                if path == "/health":
                    self._send_json(200, state.get_health())
                elif path == "/lists":
                    inc_comp = parse_bool((qs.get("include_completed") or ["false"])[0], False)
                    self._send_json(200, state.list_lists(include_completed=inc_comp))
                elif path == "/reminders":
                    list_title = (qs.get("list_title") or [""])[0]
                    inc_comp = parse_bool((qs.get("include_completed") or ["false"])[0], False)
                    code, data = state.list_reminders(list_title, inc_comp)
                    self._send_json(code, data)
                elif path == "/reminders/identified":
                    code, data = state.read_identified_reminder(
                        (qs.get("list_title") or [""])[0], (qs.get("record_id") or [""])[0])
                    self._send_json(code, data)
                else:
                    self._send_json(404, {"error": "NOT_FOUND"})
            except Exception as exc:
                self._send_json(502, {"error": "UPSTREAM_ERROR", "message": str(exc)})

        def do_POST(self) -> None:
            if urllib.parse.urlparse(self.path).path.rstrip("/") == "/notes/command":
                return self._notes_request(command=True)
            if not self._require_auth():
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/")
            try:
                if path in ("/reminders", "/reminders/identified"):
                    body = self._read_json()
                    code, data = state.create_reminder(body, identified=path.endswith("/identified"))
                    self._send_json(code, data)
                else:
                    self._send_json(404, {"error": "NOT_FOUND"})
            except Exception as exc:
                self._send_json(502, {"error": "UPSTREAM_ERROR", "message": str(exc)})

        def do_PATCH(self) -> None:
            if not self._require_auth():
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/")
            try:
                if path.startswith("/reminders/"):
                    rem_id = urllib.parse.unquote(path[len("/reminders/") :])
                    body = self._read_json()
                    code, data = state.update_reminder(rem_id, body)
                    self._send_json(code, data)
                else:
                    self._send_json(404, {"error": "NOT_FOUND"})
            except Exception as exc:
                self._send_json(502, {"error": "UPSTREAM_ERROR", "message": str(exc)})

        def do_DELETE(self) -> None:
            if not self._require_auth():
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/")
            try:
                if path.startswith("/reminders/"):
                    rem_id = urllib.parse.unquote(path[len("/reminders/") :])
                    code, data = state.delete_reminder(rem_id, self._read_json())
                    self._send_json(code, data)
                else:
                    self._send_json(404, {"error": "NOT_FOUND"})
            except Exception as exc:
                self._send_json(502, {"error": "UPSTREAM_ERROR", "message": str(exc)})

    return Handler


def run_self_test() -> int:
    from pyicloud.services.reminders import RemindersService  # noqa: F401

    cfg = BridgeConfig(
        {
            "PYICLOUD_BRIDGE_TOKEN": "unit-test-secret",
            "PYICLOUD_APPLE_ID": "test@example.com",
            "PYICLOUD_COOKIE_DIR": "/tmp/nonexistent",
            "PYICLOUD_READ_ALLOWED_LISTS": "工作待办 Work,MUSE-R1-04-SYNTEST",
            "PYICLOUD_WRITE_ALLOWED_LISTS": "MUSE-R1-04-SYNTEST",
            "PYICLOUD_REMINDERS_WRITE_ENABLED": "false",
        }
    )
    state = CloudKitRemindersState(cfg)
    assert check_bearer_auth("Bearer unit-test-secret", cfg.token) is True
    assert check_bearer_auth("Bearer wrong", cfg.token) is False
    assert check_bearer_auth(None, cfg.token) is False

    code_write, err_write = state.create_reminder({"list_title": "MUSE-R1-04-SYNTEST", "title": "x"})
    assert code_write == 403 and err_write["error"] == "REMINDERS_WRITE_LOCKED"

    code_read, err_read = state.list_reminders("Unauthorized List", False)
    assert code_read == 403 and err_read["error"] == "LIST_NOT_IN_READ_ALLOWLIST"

    cfg_unlocked = BridgeConfig(
        {
            "PYICLOUD_BRIDGE_TOKEN": "unit-test-secret",
            "PYICLOUD_APPLE_ID": "test@example.com",
            "PYICLOUD_COOKIE_DIR": "/tmp/nonexistent",
            "PYICLOUD_READ_ALLOWED_LISTS": "工作待办 Work,MUSE-R1-04-SYNTEST",
            "PYICLOUD_WRITE_ALLOWED_LISTS": "MUSE-R1-04-SYNTEST",
            "PYICLOUD_REMINDERS_WRITE_ENABLED": "true",
        }
    )
    state_unlocked = CloudKitRemindersState(cfg_unlocked)
    from types import SimpleNamespace
    fixture = SimpleNamespace(id="fixture", list_id="list", title="synthetic", completed=False, due_date=None, all_day=True)
    assert serialize_reminder(fixture)["all_day"] is True
    fixture.all_day = False
    assert serialize_reminder(fixture)["all_day"] is False
    code_invalid, _ = state_unlocked.create_reminder({"list_title":"MUSE-R1-04-SYNTEST","title":"x","all_day":"false"})
    assert code_invalid == 400
    code_unlisted, err_unlisted = state_unlocked.create_reminder({"list_title": "工作待办 Work", "title": "x"})
    assert code_unlisted == 403 and err_unlisted["error"] == "LIST_NOT_IN_WRITE_ALLOWLIST"

    print(
        json.dumps(
            {
                "ok": True,
                "mode": "service_self_test",
                "write_lock": "verified",
                "allowlist": "verified",
                "auth": "verified",
            }
        )
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Isolated PyiCloud CloudKit Reminders HTTP bridge")
    parser.add_argument("--self-test", action="store_true", help="Run offline unit verification without network")
    args = parser.parse_args()
    if args.self_test:
        return run_self_test()

    cfg = BridgeConfig(dict(os.environ))
    if not cfg.token or not cfg.apple_id or not cfg.cookie_dir:
        sys.stderr.write("FATAL: PYICLOUD_BRIDGE_TOKEN, PYICLOUD_APPLE_ID, and PYICLOUD_COOKIE_DIR are required\n")
        return 1

    state = CloudKitRemindersState(cfg)
    server = ThreadingHTTPServer((cfg.host, cfg.port), make_handler(state))
    sys.stderr.write(
        f"[pyicloud-bridge] listening on http://{cfg.host}:{cfg.port} "
        f"(write_enabled={cfg.write_enabled})\n"
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
