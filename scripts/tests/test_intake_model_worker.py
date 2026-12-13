import io
import json
import importlib.util
import subprocess
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("worker", Path(__file__).resolve().parents[1] / "intake-model-worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
CFG = {"token":"synthetic-token", "agy":"/opt/synthetic/agy"}
URL = "http://127.0.0.1:3100/intake-worker/v1/"
JOB = {"provider":"antigravity", "text":"sample-source", "instructions":"rules",
       "id":"synthetic-id", "output_schema":{"type":"object"}}


class DraftWorkerTests(unittest.TestCase):
    def test_optional_model_is_controlled_by_service_only(self):
        with patch.dict(worker.os.environ, {}, clear=True):
            self.assertEqual(worker.agy_model_args(), [])
        with patch.dict(worker.os.environ, {"CRM_AGY_MODEL":"claude-sonnet-5-5-low"}), \
                patch.object(worker.subprocess, "run", side_effect=subprocess.CalledProcessError(3, "agy")) as run:
            with self.assertRaises(subprocess.CalledProcessError):
                worker.draft(CFG, dict(JOB, model="ignored"))
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0][:3], [CFG["agy"], "--model", "claude-sonnet-5-5-low"])
        self.assertNotIn("ignored", run.call_args.args[0])

    def test_invalid_pin_fails_before_polling(self):
        for name in ("", " ", "--flag", "two models", "invalid\n"):
            with patch.dict(worker.os.environ, {"CRM_AGY_MODEL":name}), \
                    patch.object(worker.os, "access", return_value=True), patch.object(worker, "post") as post:
                with self.assertRaisesRegex(ValueError,"CRM_AGY_MODEL"):
                    worker.run(dict(CFG, crm="http://127.0.0.1:3100"))
                post.assert_not_called()

    def test_input_is_stdin_and_workspace_discarded(self):
        event = {"event":"result", "result":{"status":"SUCCESS", "response":'说明文字，不得作为草稿',
                                             "structured_output":{"items":[]}}}
        with patch.object(worker.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(event))) as run:
            self.assertEqual(json.loads(worker.draft(CFG, JOB)), {"items":[]})
        args = run.call_args.args[0]
        self.assertIn("--sandbox", args)
        self.assertIn("--disable-slash-commands", args)
        settings = json.loads(args[args.index("--settings")+1])
        self.assertEqual(settings["historySize"], 0)
        self.assertIn("mcp(*)", settings["permissions"]["deny"])
        self.assertNotIn(CFG["token"], str(run.call_args))
        self.assertNotIn(JOB["text"], str(args))
        self.assertIn(JOB["text"], run.call_args.kwargs["input"])
        self.assertFalse(Path(run.call_args.kwargs["cwd"]).exists())

    def test_structured_result_is_required_even_if_message_is_json(self):
        for invalid in (None, "{}", [], {}, {"items":"not a list"}):
            result = {"status":"SUCCESS", "response":'{"items":[]}'}
            if invalid is not None:
                result["structured_output"] = invalid
            event = json.dumps({"event":"result","result":result})
            with patch.object(worker.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, event)):
                with self.assertRaisesRegex(ValueError, "structured draft"):
                    worker.draft(CFG, JOB)

    def deliver(self, raw, ack):
        out = io.StringIO()
        with patch.object(worker, "draft", return_value=raw), patch.object(worker, "post", return_value=ack) as post, redirect_stdout(out):
            worker.serve_draft(CFG, URL, ["antigravity"], JOB)
        self.assertNotIn("synthetic", out.getvalue())
        self.assertNotIn("sample-source", out.getvalue())
        self.assertEqual(post.call_count, 1)
        self.assertEqual(post.call_args.args[:2], (URL+"result", CFG["token"]))
        return post.call_args.args[2], out.getvalue()

    def test_success_logged_only_after_ack(self):
        raw = '{"items":[],"question":"sample-source"}'
        result, log = self.deliver(raw, {"ok":True})
        self.assertEqual(result, {"id":JOB["id"], "raw":raw})
        self.assertEqual(log, "Draft delivered\n")
        with self.assertRaises(RuntimeError):
            self.deliver(raw, {"ok":False})

    def test_invalid_result_finishes_without_false_success(self):
        for raw in ["[]", "sample-source", "x"*60001]:
            result, log = self.deliver(raw, {"ok":True})
            self.assertEqual(result, {"id":JOB["id"]})
            self.assertIn("Draft failed", log)
            self.assertNotIn("delivered", log)

    def test_only_local_loopback_allows_plain_http(self):
        with self.assertRaises(ValueError):
            worker.post("http://example.invalid", "synthetic", {})


if __name__ == "__main__":
    unittest.main()
