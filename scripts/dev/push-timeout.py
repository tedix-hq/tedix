"""Bound a push command and its process group, including grandchildren."""

import json
import os
import signal
import subprocess
import sys
import tempfile
import time

sys.dont_write_bytecode = True  # Keep __pycache__ out of checkouts.
import type_check_wait  # noqa: E402


def main():
    limit, name, *command = sys.argv[1:]
    env = os.environ.copy()
    started = time.monotonic()
    # Leave a nested command time to kill its children and report a verdict
    # before the enclosing command's own deadline.
    parent = int(env.get("TEDIX_PUSH_DEADLINE_MS") or "0")
    now = time.time()
    deadline = int(now * 1000) + int(limit)
    # Waiting for a type-check slot does not count against any of these limits.
    log = env.get(type_check_wait.ENV)
    own_log = None
    if not log:
        fd, own_log = tempfile.mkstemp(prefix="tedix-type-check-wait-")
        os.close(fd)
        log = env[type_check_wait.ENV] = own_log
    if parent:
        since = float(env.get("TEDIX_PUSH_STARTED_S") or now)
        extra = type_check_wait.waited(log, since, now)
        deadline = min(deadline, parent + int(extra * 1000) - 3000)
    env["TEDIX_PUSH_DEADLINE_MS"] = str(deadline)
    env["TEDIX_PUSH_STARTED_S"] = str(now)
    remaining = (deadline / 1000) - time.time()
    status = 124
    if remaining > 0:
        try:
            child = subprocess.Popen(command, env=env, start_new_session=True)
            try:
                while True:
                    at = time.time()
                    left = deadline / 1000 + type_check_wait.waited(log, now, at) - at
                    if left <= 0:
                        break
                    try:
                        code = child.wait(timeout=min(left, 1))
                    except subprocess.TimeoutExpired:
                        continue
                    status = code if code >= 0 else 128 - code
                    break
            finally:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                except PermissionError:
                    # macOS answers EPERM, not ESRCH, when every process left
                    # in the group has exited and only awaits reaping (an
                    # esbuild service outliving the bundler that started it).
                    pass
                child.wait()
        except OSError as error:
            print(f"pre-push: {error}", file=sys.stderr)
            status = 125
    if own_log:
        os.unlink(own_log)
    if status == 124:
        print(f"pre-push: {name or command[0]} timed out", file=sys.stderr)
    if name and (parent or env.get("TEDIX_PUSH_TRAIN_RANGES")):
        outcome = "timed out" if status == 124 else "failed" if status else "passed"
        timing = {"name": name, "outcome": outcome, "ms": round((time.monotonic() - started) * 1000)}
        print(f"pre-push-timing: {json.dumps(timing)}", file=sys.stderr)
    return status


if __name__ == "__main__":
    sys.exit(main())
