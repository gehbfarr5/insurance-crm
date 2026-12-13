#!/usr/bin/env python3
"""Outbound-only text drafting worker for an already signed-in Antigravity CLI."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import threading
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def post(url, token, body, timeout=20):
    parsed = urlsplit(url)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "::1", "localhost")):
        raise ValueError("HTTPS endpoint required")
    req = Request(url, data=json.dumps(body).encode(), method="POST", headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json",
    })
    with build_opener(NoRedirects()).open(req, timeout=timeout) as response:
        return json.loads(response.read(500000))


def agy_model_args():
    # Only the service owner selects the model. Never accept it from a queued job.
    model = os.environ.get("CRM_AGY_MODEL")
    if model is None:
        return []
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", model):
        raise ValueError("Invalid CRM_AGY_MODEL")
    return ["--model", model]


def draft(cfg, job):
    if job["provider"] == "antigravity":
        settings = {"historySize": 0, "allowNonWorkspaceAccess": False, "permissions": {"allow": [], "deny": [
            f"{tool}(*)" for tool in ("command", "mcp", "read_file", "write_file", "read_url", "execute_url")
        ]}}
        # Customer text travels on stdin. Only fixed program arguments appear in process listings.
        args = [cfg["agy"], *agy_model_args(), "--input-format", "stream-json",
                "--sandbox", "--disable-slash-commands", "--output-format", "stream-json",
                "--print-timeout", "68s", "--settings", json.dumps(settings)]
        # Deployed together with the API. The server supplies the exact shared destination list.
        schema = job["output_schema"]
        args.extend(["--json-schema", json.dumps(schema)])
        content = job["instructions"] + "\n以下为需要整理的原文：\n" + job["text"]
        message = {"event": "user", "message": {"content": content}}
        with tempfile.TemporaryDirectory(prefix="crm-text-") as workspace:
            result = subprocess.run(args, cwd=workspace, text=True, input=json.dumps(message, ensure_ascii=False) + "\n",
                capture_output=True, timeout=74, check=True)
        events = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
        envelope = next(event["result"] for event in events if event.get("event") == "result")
        if envelope.get("status") != "SUCCESS":
            raise RuntimeError("CLI returned no draft")
        # With --json-schema, response may include prose. Only the final parsed
        # object is a CRM draft. Never try to extract JSON from model commentary.
        output = envelope.get("structured_output")
        if not isinstance(output, dict) or not isinstance(output.get("items"), list):
            raise ValueError("CLI returned no structured draft")
        return json.dumps(output, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    api = cfg["apis"][job["provider"]]
    payload = {"model": api["model"], "response_format": {"type": "json_object"},
               "messages": [{"role": "system", "content": job["instructions"]},
                            {"role": "user", "content": job["text"]}]}
    data = post(api["endpoint"], api["key"], payload, timeout=60)
    return data["choices"][0]["message"]["content"]


def keep_alive(root, token, providers, stopped):
    while not stopped.wait(12):
        try:
            post(root + "heartbeat", token, {"providers": providers}, timeout=8)
        except Exception as error:
            print("Heartbeat unavailable", type(error).__name__, flush=True)


def serve_draft(cfg, root, providers, job):
    result = {"id": job["id"]}
    stopped = threading.Event()
    heartbeat = threading.Thread(target=keep_alive, daemon=True,
                                 args=(root, cfg["token"], providers, stopped))
    heartbeat.start()
    try:
        raw = draft(cfg, job)
        if len(raw) > 60000 or not isinstance(json.loads(raw), dict):
            raise ValueError("Invalid draft envelope")
        result["raw"] = raw
    except Exception as error:
        print("Draft failed", type(error).__name__, flush=True)
    finally:
        stopped.set()
    # A missing raw field tells the queue to finish the request with an error.
    reply = post(root + "result", cfg["token"], result)
    if reply.get("ok") is not True:
        raise RuntimeError("Draft result was not acknowledged")
    if "raw" in result:
        print("Draft delivered", flush=True)


def run(cfg):
    root = cfg["crm"].rstrip("/") + "/intake-worker/v1/"
    providers = list(cfg.get("apis", {}))
    if cfg.get("agy") and os.access(cfg["agy"], os.X_OK):
        agy_model_args()
        providers.append("antigravity")
    if not providers:
        raise ValueError("No model configured")
    while True:
        try:
            job = post(root + "claim", cfg["token"], {"providers": providers}).get("job")
            if job:
                serve_draft(cfg, root, providers, job)
                continue
        except Exception as error:
            print("Worker unavailable", type(error).__name__, flush=True)
        time.sleep(5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path)
    args = parser.parse_args()
    if args.config.stat().st_mode & 0o077:
        parser.error("Worker configuration must be accessible only by its owner")
    run(json.loads(args.config.read_text()))
