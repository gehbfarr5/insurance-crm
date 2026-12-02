import re
import sys
import tempfile
import unittest
from html import unescape
from pathlib import Path
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from apple_notes_adapter import AppleNotesAdapter, NotesUnavailable


class Fixture:
    def __init__(self):
        self.scope = {"account_id": "a", "folder_id": "f", "folder": "Work"}
        self.notes = {}
        self.outside = {}
        self.creates = 0
        self.break_after_create = False

    def __call__(self, req):
        action = req["action"]
        if action == "probe":
            return self.scope
        if req["account_id"] != self.scope["account_id"] or req["folder_id"] != self.scope["folder_id"]:
            return {"conflict": "scope changed"}
        if action == "make":
            self.creates += 1
            native_id = "original-" + str(self.creates)
            self.notes[native_id] = req["html"]
            if self.break_after_create:
                raise NotesUnavailable("lost response")
            return {"id": native_id}
        native_id = req["id"]
        raw = self.notes.get(native_id)
        if raw is None:
            return {"outside_folder": self.outside[native_id]} if native_id in self.outside else {"absent": True}
        if action == "inspect":
            text = "\n".join(unescape(block.replace("<br>", "")) for block in re.findall(r"<div>(.*?)</div>", raw))
            return {"html": raw, "title": text.split("\n")[0], "plaintext": text+"\n"}
        if raw != req["original_html"]:
            return {"conflict": "stale"}
        if action == "set":
            self.notes[native_id] = req["html"]
        if action == "remove":
            del self.notes[native_id]
        return {"dispatched": True}


class NotesTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.mac = Fixture()
        self.worker = AppleNotesAdapter("iCloud", None, self.directory.name, self.mac)
        self.run_job = self.worker.execute
        self.note_id = str(uuid4())
        self.create = {"op": "create", "note_id": self.note_id, "request_id": self.note_id,
                       "title": "临时话术", "body": "一行 <a> &\n\n第二行"}
        self.get = {"op": "get", "note_id": self.note_id}

    def test_same_note_create_read_modify_and_delete_with_durable_readbacks(self):
        before = self.run_job(self.create)
        self.assertEqual(before["status"], "present")
        self.assertEqual(before["body"], self.create["body"])
        self.assertEqual(self.run_job(self.create), before)
        self.assertEqual(self.run_job(self.get), before)
        update = {**self.create, "op": "update", "body":"改过的话术", "title":"新的标题",
                  "request_id": str(uuid4()), "expected_etag": before["etag"]}
        after = self.run_job(update)
        self.assertEqual(after["native_id"], before["native_id"])
        self.assertNotEqual(after["etag"], before["etag"])
        self.assertEqual(after, self.run_job(update))
        self.assertEqual(self.run_job({**update, "request_id":str(uuid4())})["status"], "conflict")
        delete = {"op":"delete", "note_id":self.note_id, "request_id":str(uuid4()), "expected_etag":after["etag"]}
        self.assertEqual(self.run_job(delete)["status"], "absent")
        restarted = AppleNotesAdapter("iCloud", None, self.directory.name, self.mac)
        self.assertEqual(restarted.execute(self.get)["status"], "absent")
        self.assertEqual(restarted.execute(delete)["status"], "absent")
        self.assertEqual(restarted.execute(self.create)["status"], "conflict")
        self.assertEqual(self.mac.creates, 1)

    def test_never_turn_missing_map_changed_scope_or_ambiguous_create_into_absence(self):
        self.assertEqual(self.run_job(self.get)["status"], "error")
        self.mac.break_after_create = True
        self.assertEqual(self.run_job(self.create)["status"], "error")
        self.assertEqual(self.run_job(self.create)["status"], "error")
        self.assertEqual(self.mac.creates, 1)

    def test_move_is_not_a_deleted_receipt_and_trash_role_must_be_proven(self):
        original = self.run_job(self.create)
        del self.mac.notes[original["native_id"]]
        self.mac.outside[original["native_id"]] = "other active folder"
        self.worker.is_trash = lambda native_folder: native_folder == "system trash"
        self.assertEqual(self.run_job(self.get)["status"], "conflict")
        self.mac.outside[original["native_id"]] = "system trash"
        self.assertEqual(self.run_job(self.get)["status"], "absent")

    def test_plain_text_update_refuses_to_flatten_existing_rich_content(self):
        original = self.run_job(self.create)
        self.mac.notes[original["native_id"]] = "<div>临时话术</div><div><b>原生格式</b></div>"
        externally_edited = self.run_job(self.get)
        result = self.run_job({**self.create, "op":"update", "request_id":str(uuid4()),
                               "expected_etag":externally_edited["etag"], "body":"新的正文"})
        self.assertEqual(result["status"], "conflict")
        self.assertIn("<b>", self.mac.notes[original["native_id"]])

    def test_scope_and_command_fingerprint_are_pinned_to_original(self):
        before = self.run_job(self.create)
        self.assertEqual(self.run_job({**self.create, "body":"different"})["status"], "conflict")
        self.mac.scope["folder_id"] = "replacement"
        self.assertEqual(self.run_job(self.get)["status"], "conflict")
        self.assertIn(before["native_id"], self.mac.notes)


if __name__ == "__main__":
    unittest.main()
