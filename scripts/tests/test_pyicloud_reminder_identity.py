import importlib.util
import logging
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from pyicloud.common.cloudkit import CKRecord
from pyicloud.services.reminders._protocol import _decode_crdt_document
from pyicloud.services.reminders._writes import RemindersWriteAPI
from pyicloud.services.reminders.exceptions import RemindersApiError


SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
spec = importlib.util.spec_from_file_location("fixture_reminder_bridge", SCRIPTS / "pyicloud-reminders-service.py")
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

RECORD_ID = "Reminder/12345678-9ABC-4DEF-8ABC-1234567890AB"
LIST_TITLE = "工作待办 Work"
LIST_ID = "List/fixture"


class ReminderIdentityTests(unittest.TestCase):
    def test_pinned_sdk_sends_and_reads_the_supplied_record_name(self):
        cloud = Mock()
        cloud.modify.return_value = SimpleNamespace(records=[])
        cloud.lookup.return_value = SimpleNamespace(
            records=[CKRecord(recordName=RECORD_ID, recordType="Reminder")])
        mapper = Mock()
        writer = RemindersWriteAPI(lambda: cloud, mapper, logging.getLogger(__name__))
        service = Mock()
        service._apis_for.return_value = (None, writer)
        target = SimpleNamespace(id=LIST_ID, scope="private")
        bridge.create_with_record_id(service, target, RECORD_ID, title="合成动作", desc="原样备注\n第二行")
        [operation] = cloud.modify.call_args.kwargs["operations"]
        self.assertEqual(operation.operationType, "create")
        self.assertEqual(operation.record.recordName, RECORD_ID)
        self.assertEqual(operation.record.parent.recordName, LIST_ID)
        encoded = operation.record.model_dump(mode="json")["fields"]
        self.assertEqual(_decode_crdt_document(encoded["TitleDocument"]["value"]), "合成动作")
        self.assertEqual(_decode_crdt_document(encoded["NotesDocument"]["value"]), "原样备注\n第二行")
        self.assertEqual(cloud.lookup.call_args.kwargs["record_names"], [RECORD_ID])

    def test_identified_read_is_list_scoped_and_deleted_records_cannot_be_created_again(self):
        state = bridge.CloudKitRemindersState(bridge.BridgeConfig({
            "PYICLOUD_READ_ALLOWED_LISTS": LIST_TITLE,
            "PYICLOUD_WRITE_ALLOWED_LISTS": LIST_TITLE,
            "PYICLOUD_REMINDERS_WRITE_ENABLED": "true",
        }))
        api = Mock()
        state._get_api_locked = Mock(return_value=api)
        service = api.reminders
        service.lists.return_value = [SimpleNamespace(title=LIST_TITLE, id=LIST_ID, deleted=False)]
        rem = SimpleNamespace(id=RECORD_ID, list_id="List/other", title="合成动作", desc="原样备注",
                              completed=False, all_day=False, deleted=False)
        service.get.return_value = rem
        self.assertEqual(state.read_identified_reminder("其他列表", RECORD_ID)[0], 403)
        self.assertEqual(state.read_identified_reminder(LIST_TITLE, RECORD_ID)[0], 409)
        rem.list_id = LIST_ID
        code, found = state.read_identified_reminder(LIST_TITLE, RECORD_ID)
        self.assertEqual((code, found["id"], found["desc"]), (200, RECORD_ID, "原样备注"))
        rem.deleted = True
        self.assertEqual(state.read_identified_reminder(LIST_TITLE, RECORD_ID)[0], 404)
        args = {"list_title": LIST_TITLE, "title": "合成动作", "record_id": RECORD_ID}
        self.assertEqual(state.create_reminder(args, identified=True)[0], 409)
        service.create.assert_not_called()
        service._apis_for.assert_not_called()
        service.get.side_effect = RemindersApiError("record missing", [
            {"recordName": RECORD_ID, "serverErrorCode": "NOT_FOUND"},
        ])
        self.assertEqual(state.read_identified_reminder(LIST_TITLE, RECORD_ID)[0], 404)
        service.get.side_effect = RemindersApiError("transport error", {"reason": "synthetic"})
        with self.assertRaises(RemindersApiError):
            state.read_identified_reminder(LIST_TITLE, RECORD_ID)

    def test_list_counts_use_live_reminders_when_cloudkit_metadata_is_stale(self):
        state = bridge.CloudKitRemindersState(bridge.BridgeConfig({}))
        api = Mock()
        state._get_api_locked = Mock(return_value=api)
        api.reminders.lists.return_value = [SimpleNamespace(
            id=LIST_ID,
            title=LIST_TITLE,
            count=0,
            color="blue",
            is_group=False,
            deleted=False,
        )]
        api.reminders.list_reminders.return_value = SimpleNamespace(reminders=[
            SimpleNamespace(completed=False),
            SimpleNamespace(completed=True),
        ])

        payload = state.list_lists(include_completed=True)

        self.assertEqual(payload["lists"][0]["count"], 1)
        self.assertEqual(payload["lists"][0]["metadata_count"], 0)
        self.assertEqual(payload["lists"][0]["total_count"], 2)
        self.assertEqual(payload["lists"][0]["completed_count"], 1)
        self.assertEqual(payload["lists"][0]["count_source"], "live")
        api.reminders.list_reminders.assert_called_once_with(api.reminders.lists.return_value[0], include_completed=True)

    def test_list_counts_open_only_mode_and_excludes_deleted_tombstones(self):
        state = bridge.CloudKitRemindersState(bridge.BridgeConfig({
            "PYICLOUD_READ_ALLOWED_LISTS": LIST_TITLE,
        }))
        api = Mock()
        state._get_api_locked = Mock(return_value=api)
        lst = SimpleNamespace(
            id=LIST_ID,
            title=LIST_TITLE,
            count=99,
            color="blue",
            is_group=False,
            deleted=False,
        )
        group = SimpleNamespace(
            id="List/group",
            title=LIST_TITLE,
            count=0,
            color=None,
            is_group=True,
            deleted=False,
        )
        api.reminders.lists.return_value = [group, lst]
        api.reminders.list_reminders.return_value = SimpleNamespace(reminders=[
            SimpleNamespace(id="Reminder/1", list_id=LIST_ID, title="待办1", desc="", completed=False, all_day=False, due_date=None, deleted=False),
            SimpleNamespace(id="Reminder/2", list_id=LIST_ID, title="已删墓碑", desc="", completed=False, all_day=False, due_date=None, deleted=True),
        ])

        payload = state.list_lists()
        live_row = next(row for row in payload["lists"] if row["list_id"] == LIST_ID)
        self.assertEqual(live_row["count"], 1)
        self.assertEqual(live_row["metadata_count"], 99)
        self.assertIsNone(live_row["total_count"])
        self.assertIsNone(live_row["completed_count"])
        self.assertEqual(live_row["count_source"], "live")
        api.reminders.list_reminders.assert_called_once_with(lst, include_completed=False)

        code, listed = state.list_reminders(LIST_TITLE, include_completed=False)
        self.assertEqual(code, 200)
        self.assertEqual([r["id"] for r in listed["reminders"]], ["Reminder/1"])

    def test_update_and_delete_return_404_for_missing_or_deleted_and_reconcile_timezone(self):
        state = bridge.CloudKitRemindersState(bridge.BridgeConfig({
            "PYICLOUD_WRITE_ALLOWED_LISTS": LIST_TITLE,
            "PYICLOUD_REMINDERS_WRITE_ENABLED": "true",
        }))
        api = Mock()
        state._get_api_locked = Mock(return_value=api)
        api.reminders.lists.return_value = [SimpleNamespace(id=LIST_ID, title=LIST_TITLE, deleted=False)]

        # Missing record -> 404 instead of 502
        api.reminders.get.side_effect = RemindersApiError("missing", [
            {"recordName": RECORD_ID, "serverErrorCode": "NOT_FOUND"},
        ])
        self.assertEqual(state.update_reminder(RECORD_ID, {"title": "改名"})[0], 404)
        self.assertEqual(state.delete_reminder(RECORD_ID, {})[0], 404)

        # Soft-deleted record -> 404 instead of mutating tombstone
        api.reminders.get.side_effect = None
        rem = SimpleNamespace(
            id=RECORD_ID,
            list_id=LIST_ID,
            title="原题",
            desc="",
            completed=False,
            all_day=False,
            due_date=None,
            time_zone=None,
            priority=0,
            flagged=False,
            deleted=True,
        )
        api.reminders.get.return_value = rem
        self.assertEqual(state.update_reminder(RECORD_ID, {"title": "改名"})[0], 404)
        self.assertEqual(state.delete_reminder(RECORD_ID, {})[0], 404)

        # Active record: adding timed due_date sets Asia/Shanghai; switching to all_day or clearing due_date clears time_zone
        rem.deleted = False
        code, updated = state.update_reminder(RECORD_ID, {"due_date": "2026-12-25T15:00:00+08:00"})
        self.assertEqual(code, 200)
        self.assertEqual(rem.time_zone, "Asia/Shanghai")
        self.assertFalse(rem.all_day)

        code, updated = state.update_reminder(RECORD_ID, {"due_date": "2026-12-25", "all_day": True})
        self.assertEqual(code, 200)
        self.assertTrue(rem.all_day)
        self.assertIsNone(rem.time_zone)

        code, updated = state.update_reminder(RECORD_ID, {"due_date": None})
        self.assertEqual(code, 200)
        self.assertIsNone(rem.due_date)
        self.assertFalse(rem.all_day)
        self.assertIsNone(rem.time_zone)


if __name__ == "__main__":
    unittest.main()
