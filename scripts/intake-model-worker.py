#!/usr/bin/env python3
"""Outbound-only text drafting worker for an already signed-in Antigravity CLI."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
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


def draft(cfg, job):
    if job["provider"] == "antigravity":
        settings = {"allowNonWorkspaceAccess": False, "permissions": {"allow": [], "deny": [
            f"{tool}(*)" for tool in ("command", "mcp", "read_file", "write_file", "read_url", "execute_url")
        ]}}
        # Customer text travels on stdin. Only fixed program arguments appear in process listings.
        args = [cfg["agy"], "--input-format", "stream-json",
                "--sandbox", "--disable-slash-commands", "--output-format", "stream-json",
                "--print-timeout", "68s", "--settings", json.dumps(settings)]
        schema = {"type":"object", "required":["items"], "properties":{
            "items":{"type":"array","items":{"type":"object","required":["destination"],
                "properties":{"destination":{"type":"string","enum":["crm_timeline","crm_work_memo","icloud_reminder",
                    "icloud_calendar","contact_note","apple_note"]},
                    **{key:{"type":"string"} for key in ("operation","title","body","due_at","start","end","status","outcome")}},
                "additionalProperties":False}}, "question":{"type":"string"}}, "additionalProperties":False}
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
        raw = envelope["response"].strip()
        if raw.startswith("```") and raw.endswith("```"):
            raw = raw.split("\n", 1)[1].rsplit("```", 1)[0].strip()
        return raw
    api = cfg["apis"][job["provider"]]
    payload = {"model": api["model"], "response_format": {"type": "json_object"},
               "messages": [{"role": "system", "content": job["instructions"]},
                            {"role": "user", "content": job["text"]}]}
    data = post(api["endpoint"], api["key"], payload, timeout=60)
    return data["choices"][0]["message"]["content"]


def run(cfg):
    root = cfg["crm"].rstrip("/") + "/intake-worker/v1/"
    providers = list(cfg.get("apis", {}))
    if cfg.get("agy") and os.access(cfg["agy"], os.X_OK):
        providers.append("antigravity")
    if not providers:
        raise ValueError("No model configured")
    while True:
        try:
            job = post(root + "claim", cfg["token"], {"providers": providers}).get("job")
            if job:
                result = {"id": job["id"]}
                try:
                    raw = draft(cfg, job)
                    if len(raw) <= 60000 and isinstance(json.loads(raw), dict):
                        result["raw"] = raw
                except Exception as error:
                    print("Draft failed", type(error).__name__, flush=True)
                post(root + "result", cfg["token"], result)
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
