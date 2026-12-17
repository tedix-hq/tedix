"""Serialize pre-push checks across a repository's worktrees when possible."""

import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def record_wait(started, outcome):
    if os.environ.get("TEDIX_PUSH_DEADLINE_MS"):
        timing = {
            "name": "pre-push gate lock",
            "outcome": outcome,
            "ms": round((time.monotonic() - started) * 1000),
        }
        print(f"pre-push-timing: {json.dumps(timing)}", file=sys.stderr, flush=True)


started = time.monotonic()
fd = None
try:
    lock_dir = Path(subprocess.check_output(
        ["git", "rev-parse", "--git-common-dir"], text=True, stderr=subprocess.DEVNULL,
        timeout=5,
    ).strip())
    # Never unlink this file: waiters must keep locking the same inode.
    fd = os.open(lock_dir / "pre-push-gates.lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("pre-push: waiting for this repository's running gates", file=sys.stderr, flush=True)
        while True:
            if time.monotonic() - started >= 30:
                record_wait(started, "timed out")
                print('pre-push-verdict: {"kind":"infrastructure","gate":"pre-push gate lock","timedOut":true}',
                      file=sys.stderr, flush=True)
                sys.exit(1)
            time.sleep(0.1)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                continue

    # Keep the kernel lock through exec and all gate descendants, even if the
    # original push or hook is killed. The last descriptor close releases it.
    os.set_inheritable(fd, True)
except (OSError, subprocess.SubprocessError):
    if fd is not None:
        os.close(fd)
    print("pre-push: gate lock unavailable; running all gates unserialized", file=sys.stderr, flush=True)
    record_wait(started, "unavailable")
else:
    record_wait(started, "acquired")

os.execvp("bash", ["bash", *sys.argv[1:]])
