import tempfile
import threading
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pyicloud_notes_adapter import CloudNotesAdapter, NoteConflict, NotesUnavailable, UnboundNote

# Run using the bridge's pinned PyiCloud environment. The SDK codec is real;
# all Apple transport calls are isolated stand-ins.
from pyicloud.services.notes.decoding import BodyDecoder
from pyicloud.services.notes.encoding import encode_new_note
from pyicloud.services.notes.exceptions import NoteNotFound, NoteLockedError, NotesWriteUncertain


class CloudNotesTests(unittest.TestCase):
    def setUp(self):
        folder = SimpleNamespace(id="folder1", name="合成")
        self.cloud = Mock()
        self.cloud.folders.return_value = [folder]
        self.cloud.create_note.side_effect = self.create
        self.cloud.update_note.side_effect = self.update
        self.cloud.trash_note.side_effect = self.trash
        self.cloud.get.side_effect = lambda native:self.original if native == self.original.id else self.fail()
        state = Mock(cfg=SimpleNamespace(apple_id="fake@example.test"), lock=threading.Lock())
        state._get_api_locked.return_value.notes = self.cloud
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.adapter = CloudNotesAdapter(state, folder.id, directory.name, True)
        self.id = str(uuid4())
        self.native = str(uuid4())
        self.command = dict(op="create",note_id=self.id,request_id=self.id,expected_scope=self.adapter.execute({"op":"probe"})["scope"],title="合成话术",body="周末下午有空吗？\n\n")

    def create(self, title, text, *, folder_id):
        self.original = SimpleNamespace(id=self.native, title=title, folder_id=folder_id, record_change_tag="1",
            is_deleted=False, modified_at=datetime.now(timezone.utc), text=self.document(title,text))
        return self.original

    @staticmethod
    def document(title, text):
        return BodyDecoder().decode(encode_new_note(title,text).body).text

    def update(self, native, *, title, text, expected_change_tag):
        self.assertEqual((native,expected_change_tag), (self.original.id,self.original.record_change_tag))
        self.original.title = title
        self.original.text = self.document(title,text)
        self.original.record_change_tag = "3"
        return self.original

    def trash(self,native,*,expected_change_tag):
        self.assertEqual((native,expected_change_tag), (self.original.id,self.original.record_change_tag))
        self.original.is_deleted=True
        self.original.folder_id="TrashFolder-CloudKit"
        self.original.record_change_tag="4"
        return self.original

    def test_confirmed_original_tracks_external_edit_version_then_disappears(self):
        initial = self.adapter.execute(self.command)
        self.assertEqual((initial["body"],initial["native_id"]), (self.command["body"],self.native))
        self.original.record_change_tag = "2"
        self.original.text = self.command["title"]+"\n手机修改\n"
        listing = self.adapter.list_managed()["items"]
        self.assertEqual((listing[0]["body"],listing[0]["etag"]), ("手机修改","2"))
        self.assertNotIn("native_id",listing[0])
        edit = dict(self.command, op="update",request_id=str(uuid4()),expected_etag="1",body="改约明天")
        with self.assertRaises(NoteConflict):
            self.adapter.execute(edit)
        self.cloud.update_note.assert_not_called()
        self.assertEqual(self.adapter.execute(dict(edit, expected_etag="2"))["etag"],"3")
        deletion = dict(op="delete",note_id=self.id,request_id=str(uuid4()),expected_etag="3")
        self.assertEqual(self.adapter.execute(deletion)["status"],"absent")
        self.assertEqual(self.adapter.list_managed()["items"],[])
        self.cloud.create_note.assert_called_once()
        self.cloud.trash_note.assert_called_once()
        with self.assertRaises(UnboundNote):
            self.adapter.execute(dict(op="get",note_id=str(uuid4())))

    def test_uncertain_create_binds_reported_native_id_and_blocks_duplicate(self):
        def uncertain(*args, **kwargs):
            self.create(*args, **kwargs)
            raise NotesWriteUncertain(self.native)
        self.cloud.create_note.side_effect = uncertain
        with self.assertRaises(NotesUnavailable):
            self.adapter.execute(self.command)
        self.assertEqual(self.adapter.execute(dict(op="get",note_id=self.id))["native_id"],self.native)
        with self.assertRaises(NotesUnavailable):
            self.adapter.execute(self.command)
        self.cloud.create_note.assert_called_once()

    def test_missing_permission_differs_from_deleted_and_locked_original_cannot_be_mutated(self):
        self.adapter.execute(self.command)
        read = dict(op="get",note_id=self.id)
        self.cloud.get.side_effect = NoteLockedError("fixture")
        with self.assertRaises(NoteLockedError):
            self.adapter.execute(dict(self.command,op="update",expected_etag="1"))
        self.cloud.update_note.assert_not_called()
        self.cloud.get.side_effect = NoteNotFound("fixture")
        self.cloud.raw.lookup.return_value.records = [SimpleNamespace(recordName=self.native,serverErrorCode="ACCESS_DENIED")]
        with self.assertRaises(NotesUnavailable):
            self.adapter.execute(read)
        self.cloud.raw.lookup.return_value.records = [SimpleNamespace(recordName=self.native,serverErrorCode="NOT_FOUND")]
        self.assertEqual(self.adapter.execute(read)["status"],"absent")

    def test_previews_cannot_create_in_a_different_scope(self):
        with self.assertRaises(NoteConflict):
            self.adapter.execute(dict(self.command,expected_scope="different"))
        self.cloud.create_note.assert_not_called()

    def test_write_lock_retains_original_reads(self):
        self.adapter.execute(self.command)
        self.adapter.write_enabled = False
        self.assertEqual(self.adapter.list_managed()["items"][0]["note_id"],self.id)
        for command in ({"op":"probe"}, dict(self.command,op="delete",expected_etag="1")):
            with self.assertRaises(NoteConflict):
                self.adapter.execute(command)
        self.cloud.trash_note.assert_not_called()


class BridgeRoutingTests(unittest.TestCase):
    def test_remote_reminder_edited_after_preview_is_preserved(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("fixture_reminders", Path(__file__).resolve().parents[1] / "pyicloud-reminders-service.py")
        bridge = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(bridge)
        state = bridge.CloudKitRemindersState(bridge.BridgeConfig(dict(
            PYICLOUD_REMINDERS_WRITE_ENABLED="true", PYICLOUD_WRITE_ALLOWED_LISTS="工作待办 Work")))
        reminder = SimpleNamespace(id="synthetic", list_id="list", title="现有标题", desc="手机刚补充的文字",
            completed=False, all_day=True, due_date=datetime(2026, 12, 2))
        api = Mock()
        api.reminders.get.return_value = reminder
        api.reminders.lists.return_value = [SimpleNamespace(id="list", title="工作待办 Work")]
        state._get_api_locked = Mock(return_value=api)
        stale = {"expected": {"desc": "原备注"}}
        self.assertEqual(state.update_reminder(reminder.id, {**stale, "desc": "覆盖"})[0], 409)
        self.assertEqual(state.delete_reminder(reminder.id, stale)[0], 409)
        api.reminders.update.assert_not_called()
        api.reminders.delete.assert_not_called()
        fresh = {"expected": {"desc": reminder.desc, "due_date": "2026-12-02"}, "completed": True}
        self.assertEqual(state.update_reminder(reminder.id, fresh)[0], 200)
        self.assertTrue(reminder.completed)

    def test_notes_credential_is_independent_and_degraded_notes_keeps_reminders_reachable(self):
        import importlib.util
        from io import BytesIO
        spec = importlib.util.spec_from_file_location("seoul_fixture_bridge", Path(__file__).resolve().parents[1] / "pyicloud-reminders-service.py")
        bridge = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(bridge)
        with tempfile.TemporaryDirectory() as directory:
            cfg = bridge.BridgeConfig(dict(PYICLOUD_BRIDGE_TOKEN="only-reminders",PYICLOUD_NOTES_BRIDGE_TOKEN="only-notes",
                PYICLOUD_NOTES_STATE_DIR=directory,PYICLOUD_NOTES_FOLDER_ID="fixture-folder",PYICLOUD_APPLE_ID="fixture"))
            state = bridge.CloudKitRemindersState(cfg)
            notes = Mock()
            notes.folders.return_value = [SimpleNamespace(id="fixture-folder",name="合成")]
            state._get_api_locked = Mock(return_value=SimpleNamespace(notes=notes))
            state.get_health = Mock(return_value={"status":"ok"})
            handler = bridge.make_handler(state)

            def request(path, credential):
                payload=(f"GET {path} HTTP/1.0\r\nAuthorization: Bearer {credential}\r\n\r\n").encode()
                sock=Mock()
                sock.makefile.return_value=BytesIO(payload)
                output=bytearray()
                sock.sendall.side_effect=output.extend
                handler(sock,("127.0.0.1",1),Mock())
                return int(output.split(b" ",2)[1])
            self.assertEqual(request("/notes/managed","only-reminders"),401)
            self.assertEqual(request("/health","only-notes"),401)
            self.assertEqual(request("/notes/managed","only-notes"),200)
            notes.folders.side_effect=RuntimeError("fixture")
            self.assertEqual(request("/notes/managed","only-notes"),503)
            self.assertEqual(request("/health","only-reminders"),200)
