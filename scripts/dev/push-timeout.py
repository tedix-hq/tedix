"""Bound a push command and its process group, including grandchildren."""

import json
import os
import signal
import subprocess
import sys
import time


def main():
    limit, name, *command = sys.argv[1:]
    env = os.environ.copy()
    started = time.monotonic()
    # Leave a nested command time to kill its children and report a verdict
    # before the enclosing command's own deadline.
    parent = int(env.get("TEDIX_PUSH_DEADLINE_MS") or "0")
    deadline = int(time.time() * 1000) + int(limit)
    if parent:
        deadline = min(deadline, parent - 3000)
    env["TEDIX_PUSH_DEADLINE_MS"] = str(deadline)
    remaining = (deadline / 1000) - time.time()
    status = 124
    if remaining > 0:
        try:
            child = subprocess.Popen(command, env=env, start_new_session=True)
            try:
                code = child.wait(timeout=remaining)
                status = code if code >= 0 else 128 - code
            except subprocess.TimeoutExpired:
                pass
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
    if status == 124:
        print(f"pre-push: {name or command[0]} timed out", file=sys.stderr)
    if name and (parent or env.get("TEDIX_PUSH_TRAIN_RANGES")):
        outcome = "timed out" if status == 124 else "failed" if status else "passed"
        timing = {"name": name, "outcome": outcome, "ms": round((time.monotonic() - started) * 1000)}
        print(f"pre-push-timing: {json.dumps(timing)}", file=sys.stderr)
    return status


if __name__ == "__main__":
    sys.exit(main())
