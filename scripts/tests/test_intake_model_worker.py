import io
import json
import importlib.util
import subprocess
import sys
import tempfile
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
SCHEMA = {"type":"object", "required":["items"], "properties":{
    "question":{"type":"string"},
    "items":{"type":"array", "maxItems":12, "items":{
        "type":"object", "required":["destination"], "properties":{
            "destination":{"type":"string", "enum":["crm_work_memo"]},
            "operation":{"type":"string", "enum":["create","update"]},
            "body":{"type":"string"},
            "contact_fields":{"type":"object", "properties":{"address":{"type":"string"}}}
        }
    }}
}}
CODEX_JOB = dict(JOB, provider="codex", output_schema=SCHEMA)
THREAD = '{"type":"thread.started"}\n'
TURN = '{"type":"turn.started"}\n'
DONE = '\n{"type":"turn.completed"}'


def agent_message(text):
    return json.dumps({"type":"item.completed","item":{"type":"agent_message","text":text}})


class CodexWorkerTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.config = {"crm":"http://127.0.0.1:3100", "token":CFG["token"], "codex":sys.executable,
                       "codex_home":home.name}
        env = patch.dict(worker.os.environ, {"CRM_CODEX_MODEL":"test-model", "CODEX_API_KEY":"not-for-cli",
                                             "CRM_INTAKE_WORKER_TOKEN":CFG["token"]}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def test_strict_transport_schema_and_isolated_process(self):
        def respond(args, **kw):
            self.assertEqual(args[:4], [sys.executable, "exec", "--model", "test-model"])
            self.assertEqual(args[-1], "-")
            self.assertNotIn("from-job", str(args))
            self.assertNotIn(CODEX_JOB["text"], str(args))
            self.assertIn(CODEX_JOB["text"], kw["input"])
            self.assertEqual(args[args.index("--sandbox")+1], "read-only")
            for value in ("--json","--ephemeral","--ignore-user-config","--skip-git-repo-check",
                          'web_search="disabled"', "mcp_servers={}", "project_doc_max_bytes=0", "agents.enabled=false"):
                self.assertIn(value, args)
            disabled = {args[i+1] for i, arg in enumerate(args) if arg == "--disable"}
            self.assertTrue({"apps","plugins","memories","shell_tool","hooks","browser_use","goals"} <= disabled)
            self.assertEqual(kw["env"]["CODEX_HOME"], self.config["codex_home"])
            self.assertEqual(kw["env"]["HOME"], kw["cwd"])
            self.assertNotIn("not-for-cli", str(kw))
            self.assertNotIn(CFG["token"], str(kw))
            self.assertTrue(kw["check"])
            self.assertLess(kw["timeout"], 90)
            filepath = Path(args[args.index("--output-schema")+1])
            self.assertEqual(filepath.parent, Path(kw["cwd"]))
            schema = json.loads(filepath.read_text())
            self.assertCountEqual(schema["required"], ["items", "question"])
            self.assertEqual(schema["properties"]["question"]["type"], ["string", "null"])
            item = schema["properties"]["items"]["items"]
            self.assertEqual(item["required"], list(item["properties"]))
            self.assertEqual(item["properties"]["destination"]["enum"], ["crm_work_memo"])
            self.assertEqual(item["properties"]["operation"]["enum"], ["create","update",None])
            self.assertFalse(item["properties"]["contact_fields"]["additionalProperties"])
            self.assertEqual(item["properties"]["contact_fields"]["required"], ["address"])
            body = json.dumps({"items":[{"destination":"crm_work_memo","body":"虚构备忘",
                                        "operation":None,"contact_fields":None}],"question":None})
            return subprocess.CompletedProcess(args, 0, THREAD+TURN+agent_message(body)+DONE)

        original = json.dumps(SCHEMA)
        with patch.object(worker.subprocess, "run", side_effect=respond) as run:
            raw = worker.draft(self.config, dict(CODEX_JOB, model="from-job"))
        self.assertEqual(json.loads(raw), {"items":[{"destination":"crm_work_memo","body":"虚构备忘"}]})
        self.assertEqual(json.dumps(SCHEMA), original)
        self.assertFalse(Path(run.call_args.kwargs["cwd"]).exists())

    def test_nested_question_preserved_and_errors_rejected(self):
        query = {"items":[], "question":json.dumps({"kind":"clarify","question":"范围？"})}
        message = agent_message(json.dumps(query))
        self.assertEqual(json.loads(worker.codex_result(THREAD+TURN+message+DONE)), query)
        for bad in (message, DONE, message+'\n'+message+DONE, message+'\n{"type":"turn.failed"}',
                    message+DONE+'\n{"type":"error"}', agent_message("抱歉，没有草稿")+DONE,
                    agent_message('{"items":[{}]}')+DONE, agent_message('{"items":"invalid"}')+DONE,
                    agent_message('{"items":[],"question":7}')+DONE):
            with self.assertRaises((ValueError, RuntimeError)):
                worker.codex_result(THREAD+TURN+bad)
        for task in ("command_execution","file_change","web_search","mcp_tool_call","collab_tool_call",JOB["text"]):
            event = json.dumps({"type":"item.started","item":{"type":task}})
            with self.assertRaises(worker.CodexUnexpectedItem) as error:
                worker.codex_result(THREAD+TURN+event+'\n'+message+DONE)
            self.assertNotIn(JOB["text"], str(error.exception))

    def test_only_exact_disabled_host_notice_before_turn_is_accepted(self):
        warning = json.dumps({"type":"item.completed","item":{"type":"error","message":worker.CODEX_HOST_DISABLED}})+'\n'
        answer = agent_message('{"items":[]}') + DONE
        with redirect_stdout(io.StringIO()) as log:
            self.assertEqual(worker.codex_result(THREAD+warning+TURN+answer), '{"items":[]}')
        self.assertEqual(log.getvalue(), "Codex Code Mode disabled\n")
        for stream in (THREAD+TURN+warning+answer, THREAD+warning.replace("Code Mode","Model rerouted")+TURN+answer,
                       THREAD+answer, THREAD+TURN+TURN+answer, THREAD+TURN+answer+DONE):
            with self.assertRaises(RuntimeError):
                worker.codex_result(stream)

    def test_missing_config_or_interactive_profile_never_claims(self):
        with patch.object(worker.subprocess, "run") as run, patch.object(worker, "post") as post:
            for patch_cfg in ({"codex":"codex"}, {"codex_home":"."}, {"apis":{"codex":{}}}):
                with self.assertRaises(ValueError):
                    worker.run(dict(self.config, **patch_cfg))
            with patch.dict(worker.os.environ, {"CRM_CODEX_MODEL":"--invalid"}), self.assertRaises(ValueError):
                worker.run(self.config)
            for name in ("AGENTS.md", "AGENTS.override.md"):
                path = Path(self.config["codex_home"]) / name
                path.touch()
                with self.assertRaisesRegex(ValueError, "global instructions"):
                    worker.run(self.config)
                path.unlink()
            run.assert_not_called()
            post.assert_not_called()

    def test_failed_login_never_claims(self):
        with patch.object(worker.subprocess, "run", side_effect=subprocess.CalledProcessError(1,"codex")), \
                patch.object(worker, "post") as post, self.assertRaises(subprocess.CalledProcessError):
            worker.run(self.config)
        post.assert_not_called()

    def test_claim_and_delivery_only_for_configured_provider(self):
        answer = THREAD+TURN+agent_message('{"items":[],"question":"什么时间？"}')+DONE
        with patch.object(worker.subprocess, "run", side_effect=[
                subprocess.CompletedProcess([],0), subprocess.CompletedProcess([],0,answer)]) as run, \
                patch.object(worker, "post", side_effect=[{"job":CODEX_JOB},{"ok":True}, KeyboardInterrupt]) as post, \
                redirect_stdout(io.StringIO()) as log, self.assertRaises(KeyboardInterrupt):
            worker.run(self.config)
        self.assertEqual(run.call_args_list[0].args[0], [sys.executable, "login", "status"])
        self.assertEqual(post.call_args_list[0].args, (URL+"claim", CFG["token"], {"providers":["codex"]}))
        report = post.call_args_list[1].args[2]
        self.assertEqual(json.loads(report["raw"]), {"items":[],"question":"什么时间？"})
        self.assertEqual(log.getvalue(), "Draft delivered\n")

    def test_codex_timeout_does_not_switch_providers_or_log_the_source(self):
        timeout = subprocess.TimeoutExpired("codex", 74, stderr=CODEX_JOB["text"])
        with patch.object(worker.subprocess, "run", side_effect=timeout) as run, \
                patch.object(worker, "post", return_value={"ok":True}) as post, redirect_stdout(io.StringIO()) as log:
            worker.serve_draft(dict(self.config, agy=CFG["agy"]), URL, ["antigravity", "codex"], CODEX_JOB)
        run.assert_called_once()
        self.assertFalse(Path(run.call_args.kwargs["cwd"]).exists())
        self.assertEqual(post.call_args.args, (URL+"result", CFG["token"], {"id":CODEX_JOB["id"]}))
        self.assertEqual(log.getvalue(), "Draft failed TimeoutExpired\n")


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
