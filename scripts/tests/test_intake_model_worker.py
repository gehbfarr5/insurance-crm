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
    def test_input_is_stdin_and_workspace_discarded(self):
        event = {"event":"result", "result":{"status":"SUCCESS", "response":'{"items":[]}'}}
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
