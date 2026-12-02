"""Bound Apple Notes operations for the outbound CRM worker. No network or account credentials."""
import contextlib
import fcntl
import hashlib
import html
import json
import os
from pathlib import Path
import sqlite3
import re
from html.parser import HTMLParser
import subprocess
from uuid import UUID


class Conflict(Exception):
    pass


class NotesUnavailable(Exception):
    pass


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def canonical_id(value):
    if not isinstance(value, str) or str(UUID(value)) != value:
        raise ValueError("需要标准 UUID")
    return value


def note_html(title, body):
    def block(line):
        # Apple Notes uses one block per line. An empty block needs an explicit line break.
        return "<div>" + (html.escape(line, quote=False) if line else "<br>") + "</div>"
    return block(title) + "".join(block(line) for line in body.split("\n"))


class PlainNoteHTML(HTMLParser):
    """Only block/line tags are safe to overwrite from a plain text editor."""
    def __init__(self):
        super().__init__()
        self.safe = True

    def handle_starttag(self, tag, attrs):
        if attrs or tag not in ("div", "p", "br", "html", "body"):
            self.safe = False


def is_plain_html(raw):
    parser = PlainNoteHTML()
    parser.feed(raw)
    parser.close()
    return parser.safe


def system_trash(folder_id):
    # Notes exposes the folder ID but not its role in Apple Events. Read only the role of
    # this exact folder. An unrecognized store or schema must not turn a move into a delete.
    parts = re.fullmatch(r"x-coredata://([a-zA-Z0-9-]+)/ICFolder/p([0-9]+)", str(folder_id))
    if not parts:
        return False
    store = Path.home() / "Library/Group Containers/group.com.apple.notes/NoteStore.sqlite"
    with contextlib.closing(sqlite3.connect(store.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        row = db.execute("""
            SELECT EXISTS(
                SELECT 1 FROM Z_METADATA m, ZICCLOUDSYNCINGOBJECT f
                WHERE lower(m.Z_UUID)=lower(?) AND f.Z_PK=? AND f.ZFOLDERTYPE=1
                AND f.Z_ENT=(SELECT Z_ENT FROM Z_PRIMARYKEY WHERE Z_NAME='ICFolder')
                AND (f.ZIDENTIFIER='TrashFolder' OR f.ZIDENTIFIER LIKE 'TrashFolder-%')
            )
        """, (parts[1], int(parts[2]))).fetchone()
        return bool(row[0])


# The first Apple Event can display a system consent sheet. Set both the Apple Event
# timeout and the child process timeout; normal CRM requests keep their shorter limit.
STARTUP_APPLE_EVENT_SECONDS = 360
STARTUP_PERMISSION_PROBE = f"""on run argv
    set wantedAccount to item 1 of argv
    with timeout of {STARTUP_APPLE_EVENT_SECONDS} seconds
        tell application id "com.apple.Notes"
            set matchingAccounts to every account whose name is wantedAccount
            return count of matchingAccounts
        end tell
    end timeout
end run"""


def startup_probe(adapter):
    try:
        process = subprocess.run(
            ["/usr/bin/osascript", "-e", STARTUP_PERMISSION_PROBE, "--", adapter.account],
            capture_output=True, text=True, timeout=STARTUP_APPLE_EVENT_SECONDS + 15,
        )
    except subprocess.TimeoutExpired:
        return {"status": "error", "message": "启动探测等待系统授权或备忘录响应超时"}
    except OSError:
        return {"status": "error", "message": "启动探测无法调用系统 osascript"}
    if process.returncode:
        if re.search(r"(?<!\d)-1743(?!\d)", process.stderr):
            reason = "macOS 拒绝工作机访问备忘录（-1743）"
        elif re.search(r"(?<!\d)-1712(?!\d)", process.stderr):
            reason = "启动探测等待 Apple Events 响应超时（-1712）"
        elif re.search(r"(?<!\d)-128(?!\d)", process.stderr):
            reason = "用户取消了启动探测（-128）"
        else:
            reason = "启动时未能核对备忘录自动化权限"
        return {"status": "error", "message": reason}
    if process.stdout.strip() != "1":
        return {"status": "error", "message": "启动时未能唯一定位配置的 iCloud 账户"}
    return adapter.execute({"op": "probe"})


def run_native(payload):
    script = Path(__file__).with_name("apple_notes_jxa.js")
    process = subprocess.run(
        ["/usr/bin/osascript", "-l", "JavaScript", str(script)], input=json.dumps(payload),
        capture_output=True, text=True, timeout=28,
    )
    if process.returncode:
        # Apple Events can include the full offending record/body in its error string.
        if "-1743" in process.stderr:
            raise NotesUnavailable("Mac 的备忘录自动化权限未获准")
        raise NotesUnavailable("Mac 备忘录 Apple Events 调用失败，请核对工作机、账户及文件夹")
    return json.loads(process.stdout)


class AppleNotesAdapter:
    def __init__(self, account, folder, state_dir, native=run_native, is_trash=system_trash):
        if not isinstance(account, str) or not account or (folder is not None and not folder):
            raise ValueError("需要配置 iCloud 账户及有效的文件夹")
        self.account = account
        self.folder = folder
        self.state_dir = Path(state_dir)
        self.native = native
        self.is_trash = is_trash

    def _call(self, action, **fields):
        result = self.native(dict(action=action, account=self.account, folder=self.folder, **fields))
        if "conflict" in result:
            raise Conflict(result["conflict"])
        return result

    @contextlib.contextmanager
    def _journal(self):
        self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.state_dir.stat().st_mode & 0o077:
            raise NotesUnavailable("工作机映射目录仅允许当前用户访问")
        with (self.state_dir / "apple-notes.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with contextlib.closing(sqlite3.connect(self.state_dir / "apple-notes.sqlite")) as db:
                db.row_factory = sqlite3.Row
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS bindings (
                        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, folder_id TEXT NOT NULL,
                        native_id TEXT NOT NULL UNIQUE, deleted INTEGER NOT NULL DEFAULT 0, plain_hash TEXT
                    );
                    CREATE TABLE IF NOT EXISTS commands (
                        id TEXT PRIMARY KEY, note_id TEXT NOT NULL, signature TEXT NOT NULL, state TEXT NOT NULL
                    );
                """)
                yield db

    @staticmethod
    def _target(scope, binding):
        if any(binding[key] != scope[key] for key in ("account_id", "folder_id")):
            raise Conflict("工作账户或文件夹与笔记绑定不符")
        return {"id": binding["native_id"], "account_id": scope["account_id"], "folder_id": scope["folder_id"]}

    def _inspect(self, scope, binding):
        target = self._target(scope, binding)
        snap = self._call("inspect", **target)
        base = {"note_id": binding["id"], "folder": scope["folder"]}
        if "outside_folder" in snap:
            if not self.is_trash(snap["outside_folder"]):
                raise Conflict("原笔记已移动到其他文件夹")
            return {**base, "status": "absent"}, None
        if snap.get("absent"):
            return {**base, "status": "absent"}, None
        title = snap["title"]
        text = snap["plaintext"].replace("\r\n", "\n").replace("\r", "\n")
        head, _, body = text.partition("\n")
        if head != title:
            raise NotesUnavailable("原生标题与正文首行不一致")
        if body.endswith("\n"):
            body = body[:-1]
        return {**base, "status": "present", "native_id": target["id"], "title": title, "body": body,
                "etag": digest([scope["account_id"], scope["folder_id"], target["id"], title, snap["html"]])}, snap["html"]

    def execute(self, command):
        try:
            return self._execute(command)
        except (Conflict, ValueError) as err:
            return {"status": "conflict", "message": str(err)}
        except NotesUnavailable as err:
            return {"status": "error", "message": str(err)}
        except (OSError, sqlite3.Error, subprocess.TimeoutExpired, KeyError, TypeError) as err:
            return {"status": "error", "message": "Mac 原笔记或本地映射未能核对：" + type(err).__name__}

    def _execute(self, command):
        op = command.get("op")
        if op not in ("probe", "get", "create", "update", "delete"):
            raise ValueError("未知备忘录操作")
        scope = self._call("probe")
        if not all(scope.get(k) for k in ("folder_id", "account_id", "folder")):
            raise NotesUnavailable("未能定位 iCloud 文件夹")
        if op == "probe":
            return {"status": "ready", "folder": scope["folder"]}
        logical = canonical_id(command.get("note_id"))
        with self._journal() as db:
            row = db.execute("SELECT * FROM bindings WHERE id=?", (logical,)).fetchone()
            if op == "get":
                if row is None:
                    raise NotesUnavailable("本机没有这篇 CRM 笔记的原编号映射")
                return self._inspect(scope, row)[0]
            key = canonical_id(command.get("request_id"))
            if op == "create" and key != logical:
                raise ValueError("新增请求与逻辑笔记编号不符")
            title, body = command.get("title"), command.get("body")
            if op in ("create", "update"):
                if not isinstance(title, str) or not title.strip() or "\n" in title or "\r" in title:
                    raise ValueError("笔记标题必须为非空单行")
                if not isinstance(body, str) or "\r" in body:
                    raise ValueError("笔记正文需要使用标准换行")
            signature = digest(command)
            prior = db.execute("SELECT * FROM commands WHERE id=?", (key,)).fetchone()
            if prior and prior["signature"] != signature:
                raise Conflict("同一请求编号的内容已变化")
            if op == "create" and row is None and prior:
                raise NotesUnavailable("上次新增的原编号未收到，需人工核对；不会重复创建")
            if op != "create" and row is None:
                raise NotesUnavailable("本机没有这篇 CRM 笔记的原编号映射")
            if row is not None:
                before, original_html = self._inspect(scope, row)
                if op == "create" and not prior:
                    raise Conflict("逻辑笔记编号已占用")
                if prior:
                    if op == "delete" and before["status"] == "absent":
                        self._finish(db, key, logical, True)
                        return before
                    if op in ("create", "update") and self._matches(before, title, body):
                        self._finish(db, key, logical, False)
                        return before
                    raise Conflict("上次操作后的原笔记状态不同，请重新读取")
                if row["deleted"] or before["status"] != "present":
                    raise Conflict("原笔记已移除")
                if op == "update" and row["plain_hash"] != digest(original_html) and not is_plain_html(original_html):
                    raise Conflict("原笔记已添加格式、清单或对象，此次纯文本修改会覆盖它们")
                if not command.get("expected_etag") or command["expected_etag"] != before["etag"]:
                    raise Conflict("原笔记版本已变化，请重新读取")

            # Commit intent before crossing Apple Events. A lost result must never issue a second native create.
            with db:
                db.execute("INSERT INTO commands VALUES(?,?,?,'dispatching')", (key, logical, signature))
            if op == "create":
                native_id = self._call("make", account_id=scope["account_id"], folder_id=scope["folder_id"],
                                       html=note_html(title, body)).get("id")
                if not isinstance(native_id, str) or not native_id:
                    raise NotesUnavailable("原生新增未返回笔记编号")
                with db:
                    db.execute("INSERT INTO bindings (id,account_id,folder_id,native_id) VALUES(?,?,?,?)",
                               (logical, scope["account_id"], scope["folder_id"], native_id))
                row = db.execute("SELECT * FROM bindings WHERE id=?", (logical,)).fetchone()
            else:
                target = self._target(scope, row)
                if op == "update":
                    self._call("set", **target, original_html=original_html, html=note_html(title, body))
                else:
                    self._call("remove", **target, original_html=original_html)
            after, verified_html = self._inspect(scope, row)
            if op == "delete":
                if after["status"] != "absent":
                    raise NotesUnavailable("删除后仍能从原文件夹读到笔记")
            elif not self._matches(after, title, body):
                raise NotesUnavailable("按原编号读回的标题或正文不符")
            if verified_html is not None:
                with db:
                    db.execute("UPDATE bindings SET plain_hash=? WHERE id=?", (digest(verified_html), logical))
            self._finish(db, key, logical, op == "delete")
            return after

    @staticmethod
    def _finish(db, key, logical, deleted):
        with db:
            db.execute("UPDATE commands SET state='done' WHERE id=?", (key,))
            if deleted:
                db.execute("UPDATE bindings SET deleted=1 WHERE id=?", (logical,))

    @staticmethod
    def _matches(snap, title, body):
        return snap["status"] == "present" and snap["title"] == title and snap["body"] == body
