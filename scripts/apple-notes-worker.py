#!/usr/bin/env python3
"""Run the CRM's confirmed Apple Notes operations in the logged-in Mac session."""
import argparse
import json
import os
from pathlib import Path
import stat
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request

from apple_notes_adapter import AppleNotesAdapter, startup_probe


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def post(opener, url, token, data):
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    request = Request(url, json.dumps(data, ensure_ascii=False).encode(), headers=headers, method="POST")
    with opener.open(request, timeout=15) as response:
        return json.load(response)


def run(config_file):
    if config_file.stat().st_uid != os.getuid() or stat.S_IMODE(config_file.stat().st_mode) & 0o077:
        raise ValueError("Notes worker configuration must be private to this user")
    config = json.loads(config_file.read_text())
    url = urlsplit(config["crm"])
    if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError("Use the HTTPS root of the CRM")
    if len(config["token"]) < 32:
        raise ValueError("Dedicated Notes worker token is missing or too short")

    root = config["crm"].rstrip("/") + "/notes-worker/v1/"
    adapter = AppleNotesAdapter(account=config["account"], folder=config.get("folder"),
                                state_dir=config_file.parent / "state")
    print("Native Notes startup: waiting for automation access", flush=True)
    startup = startup_probe(adapter)
    print("Native Notes probe:", startup["status"], startup.get("message", ""), flush=True)
    opener = build_opener(NoRedirects())
    pending = None
    idle_interval = 3
    retry_interval = idle_interval
    last_error = None
    while True:
        try:
            if pending is not None:
                try:
                    post(opener, root + "result", config["token"], pending)
                except HTTPError as error:
                    if error.code != 409:
                        raise
                    # The server will read back a timed-out operation by its original note ID.
                pending = None
            job = post(opener, root + "claim", config["token"], {}).get("job")
            retry_interval = idle_interval
            last_error = None
            if job:
                result = adapter.execute(job["command"])
                pending = {"id": job["id"], "result": result}
                continue
            time.sleep(idle_interval)
        except (HTTPError, URLError, OSError, ValueError) as error:
            status = getattr(error, "code", type(error).__name__)
            if status != last_error:
                print("CRM Notes worker connection:", status, flush=True)
            last_error = status
            time.sleep(retry_interval)
            retry_interval = min(30, retry_interval * 2)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    run(parser.parse_args().config)
