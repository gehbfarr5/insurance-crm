"""Manage only CRM-bound Apple Notes via the existing Seoul PyiCloud session."""
from contextlib import closing, contextmanager
from datetime import timezone
from hashlib import sha256
from pathlib import Path
import sqlite3
from uuid import UUID


class UnboundNote(Exception):
    """This transport has never bound this logical ID (it may belong to the Mac)."""


class NoteConflict(Exception):
    """The requested mutation was rejected before changing the original."""


class NotesUnavailable(Exception):
    """The scope, original, or outcome could not be verified."""


def canonical_id(value):
    if not isinstance(value, str) or str(UUID(value)) != value:
        raise ValueError("invalid UUID")
    return value


def plain_body(title, document):
    if not isinstance(document, str):
        raise NotesUnavailable("笔记正文未能解码")
    head, _, rest = document.partition("\n")
    if head != title:
        raise NotesUnavailable("原文首行和标题无法核对")
    # PyiCloud writes a blank paragraph after the title and a final paragraph
    # terminator. Phone-edited notes can also use a single title separator.
    return rest.removeprefix("\n").removesuffix("\n")


class CloudNotesAdapter:
    def __init__(self, state, folder_id, state_dir, write_enabled):
        self.state = state
        self.folder_id = folder_id
        self.state_dir = Path(state_dir)
        self.write_enabled = write_enabled
        self.account_key = sha256(state.cfg.apple_id.strip().lower().encode()).hexdigest()
        self.scope = sha256((self.account_key + "\0" + self.folder_id).encode()).hexdigest()
        if not folder_id or folder_id == "TrashFolder-CloudKit" or not self.state_dir.is_absolute():
            raise ValueError("需要有效的 Notes 文件夹编号和绝对映射目录")

    @contextmanager
    def _database(self):
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.state_dir.stat().st_mode & 0o077:
            raise NotesUnavailable("Notes 映射目录须仅授权服务账户访问")
        with closing(sqlite3.connect(self.state_dir / "cloud-notes.sqlite")) as db:
            db.row_factory = sqlite3.Row
            db.execute("""CREATE TABLE IF NOT EXISTS notes (
                id TEXT PRIMARY KEY, native_id TEXT UNIQUE, account_key TEXT NOT NULL, folder_id TEXT NOT NULL
            )""")
            yield db

    def _folder(self, notes):
        folder = next((f for f in notes.folders() if f.id == self.folder_id), None)
        if folder is None:
            raise NotesUnavailable("所选文件夹未能核对")
        # Apple's system default folder may have no localised TitleEncrypted.
        return "iCloud · " + (folder.name or self.folder_id)

    def _binding(self, db, logical):
        row = db.execute("SELECT * FROM notes WHERE id=?", (logical,)).fetchone()
        if not row:
            raise UnboundNote()
        if row["account_key"] != self.account_key or row["folder_id"] != self.folder_id:
            raise NoteConflict("原记录与当前账户或文件夹不符")
        if not row["native_id"]:
            raise NotesUnavailable("先前新增结果待核对，不能重复新增")
        return row["native_id"]

    def _inspect(self, notes, logical, native, folder):
        from pyicloud.services.notes.exceptions import NoteNotFound

        absent = {"status":"absent", "note_id":logical, "folder":folder}
        try:
            note = notes.get(native)
        except NoteNotFound:
            # get() also raises NoteNotFound on per-record permissions/service errors.
            # Verify the exact missing-record code before returning a deletion receipt.
            records = notes.raw.lookup([native], desired_keys=["Deleted"]).records
            if (len(records) == 1 and records[0].recordName == native and
                    getattr(records[0], "serverErrorCode", None) in ("NOT_FOUND", "UNKNOWN_ITEM")):
                return absent, None
            raise NotesUnavailable("未获得 Apple 对原编号的缺失证明") from None
        if note.id != native:
            raise NotesUnavailable("Apple 返回的原编号与请求不符")
        if note.is_deleted:
            return absent, None
        if note.folder_id != self.folder_id:
            raise NoteConflict("原笔记已移出所选文件夹")
        if not note.title or not note.record_change_tag or not note.modified_at or not note.modified_at.tzinfo:
            raise NotesUnavailable("原笔记的标题、版本或修改时间未能核对")
        return {"status":"present", "note_id":logical, "native_id":native, "title":note.title,
                "body":plain_body(note.title, note.text), "etag":note.record_change_tag, "folder":folder}, note.modified_at

    def list_managed(self):
        with self.state.lock, self._database() as db:
            notes = self.state._get_api_locked().notes
            folder = self._folder(notes)
            rows = db.execute("SELECT id,native_id FROM notes WHERE account_key=? AND folder_id=? AND native_id IS NOT NULL",
                              (self.account_key, self.folder_id)).fetchall()
        items = []
        for row in rows:
            # Release the shared session lock between originals so reminders can also refresh.
            with self.state.lock:
                notes = self.state._get_api_locked().notes
                try:
                    original, modified = self._inspect(notes, row["id"], row["native_id"], folder)
                except NoteConflict:
                    continue  # moved outside this explicitly selected folder
                if modified is not None:
                    items.append({**{k:v for k,v in original.items() if k not in ("status", "native_id")},
                                  "modified_at":modified.astimezone(timezone.utc).isoformat()})
        return {"items": sorted(items, key=lambda item:item["modified_at"], reverse=True)}

    def execute(self, command):
        from pyicloud.services.notes.exceptions import NoteRevisionConflict, NotesWriteRejected, NotesWriteUncertain

        op = command.get("op")
        if op not in {"probe", "get", "create", "update", "delete"}:
            raise ValueError("未知 Notes 操作")
        if op != "get" and not self.write_enabled:
            raise NoteConflict("首尔 iCloud 原笔记已停写")
        with self.state.lock, self._database() as db:
            notes = self.state._get_api_locked().notes
            folder = self._folder(notes)
            if op == "probe":
                return {"status":"ready", "folder":folder, "scope":self.scope}
            logical = canonical_id(command.get("note_id"))
            if op != "create":
                native = self._binding(db, logical)
                current, _ = self._inspect(notes, logical, native, folder)
                if op == "get":
                    return current
                if current["status"] != "present" or current["etag"] != command.get("expected_etag"):
                    raise NoteConflict("原笔记已变更，请重新载入")
            request_id = canonical_id(command.get("request_id"))
            if op in ("create", "update"):
                title, body = command.get("title"), command.get("body")
                if (not isinstance(title,str) or not title.strip() or title.splitlines() != [title] or len(title)>500 or
                        not isinstance(body,str) or len(body)>16000):
                    raise ValueError("笔记标题或正文格式不符")
                # Preserve a user-entered final newline as well as the SDK paragraph terminator.
                encoded = body + "\n" if body else ""
            if op == "create":
                if command.get("expected_scope") != self.scope:
                    raise NoteConflict("预览的账户或文件夹已改变，请重新预览")
                if request_id != logical:
                    raise ValueError("新增编号不匹配")
                if db.execute("SELECT 1 FROM notes WHERE id=?", (logical,)).fetchone():
                    raise NotesUnavailable("此编号已派发，请按原编号核对")
                # Commit BEFORE calling Apple. After a crash an unresolved logical ID
                # cannot be recreated or reported as deleted.
                with db:
                    db.execute("INSERT INTO notes VALUES(?,NULL,?,?)", (logical, self.account_key, self.folder_id))
                try:
                    result = notes.create_note(title, encoded, folder_id=self.folder_id)
                except NotesWriteUncertain as exc:
                    self._bind(db, logical, exc.note_id)
                    raise NotesUnavailable("Apple 写入结果待按原编号读回") from None
                except (NotesWriteRejected, ValueError) as exc:
                    # The SDK guarantees rejection before any successful write here.
                    with db:
                        db.execute("DELETE FROM notes WHERE id=? AND native_id IS NULL", (logical,))
                    raise NoteConflict("Apple 已拒绝此次新增，请核对内容及权限") from exc
                native = result.id
                self._bind(db, logical, native)
            else:
                try:
                    if op == "update":
                        result = notes.update_note(native, title=title, text=encoded, expected_change_tag=current["etag"])
                    else:
                        result = notes.trash_note(native, expected_change_tag=current["etag"])
                except (NoteRevisionConflict, NotesWriteRejected, ValueError) as exc:
                    raise NoteConflict("Apple 已拒绝此次更改，请重新核对原笔记和版本") from exc
                if result.id != native:
                    raise NotesUnavailable("变更回执的编号与原笔记不符")
            try:
                after, _ = self._inspect(notes, logical, native, folder)
            except NoteConflict as exc:
                raise NotesUnavailable("Apple 接受写入后原笔记已移动，请按原编号核对") from exc
            if op == "delete":
                if after["status"] != "absent":
                    raise NotesUnavailable("删除后原编号尚未显示已移除")
            elif after["status"] != "present" or (after["etag"],after["title"],after["body"]) != (result.record_change_tag,title,body):
                raise NotesUnavailable("写后版本、标题或正文未能核对")
            return after

    @staticmethod
    def _bind(db, logical, native):
        if not isinstance(native, str) or not native:
            raise NotesUnavailable("Apple 未返回原始编号")
        with db:
            db.execute("UPDATE notes SET native_id=? WHERE id=?", (native,logical))
