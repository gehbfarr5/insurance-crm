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

        payload = state.list_lists()

        self.assertEqual(payload["lists"][0]["count"], 1)
        self.assertEqual(payload["lists"][0]["metadata_count"], 0)
        self.assertEqual(payload["lists"][0]["total_count"], 2)
        self.assertEqual(payload["lists"][0]["completed_count"], 1)
        self.assertEqual(payload["lists"][0]["count_source"], "live")
        api.reminders.list_reminders.assert_called_once_with(api.reminders.lists.return_value[0], include_completed=True)


if __name__ == "__main__":
    unittest.main()
