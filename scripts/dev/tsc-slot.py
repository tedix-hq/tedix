"""Run tsc once this computer has memory for it.

Every type-check script in the repository starts tsc through this file. A slot
is a kernel lock on a file shared by every checkout on the computer. tsc itself
holds the lock, so the slot is free as soon as that process is gone, however it
ended. No check is skipped: a check without a slot waits for one.
"""

import os
import shutil
import subprocess
import sys
import threading
import time

sys.dont_write_bytecode = True  # Keep __pycache__ out of checkouts.
import type_check_wait  # noqa: E402

try:
    import fcntl
except ImportError:  # Windows has no flock.
    os.execvp("tsc.cmd", ["tsc.cmd", *sys.argv[1:]])

GIB = 1024**3
# Free memory the Tedix runner needs before it starts a task.
FLOOR = 5 * GIB
# The most one tsc is expected to use: apps/api, the largest workspace, was
# measured at 4.6 to 5.2 GB with one checker.
BUDGET = int(5.5 * GIB)
MAX_SLOTS = 64
SLOT_DIR = os.environ.get("TEDIX_TYPE_CHECK_SLOT_DIR") or "/tmp/tedix-type-check-slots"


def open_shared(name):
    path = os.path.join(SLOT_DIR, name)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o666)
    try:
        os.fchmod(fd, 0o666)  # Another account on this computer shares it.
    except PermissionError:
        pass
    return fd


def try_lock(fd):
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def output(*command):
    return subprocess.run(
        command, capture_output=True, text=True, timeout=10, check=True
    ).stdout


def available_memory():
    """Bytes the computer can hand out, counted as the Tedix runner does."""
    if sys.platform == "darwin":
        stats = output("/usr/bin/vm_stat")
        page = int(stats.split("page size of ")[1].split()[0])
        pages = {}
        for line in stats.splitlines()[1:]:
            name, _, value = line.partition(":")
            pages[name] = value.strip().rstrip(".")
        free = sum(
            int(pages[f"Pages {kind}"]) for kind in ("free", "inactive", "speculative")
        )
        critical = output("/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level")
        return 0 if critical.strip() == "4" else free * page
    with open("/proc/meminfo") as meminfo:
        for line in meminfo:
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) * 1024
    raise OSError("no MemAvailable in /proc/meminfo")


def resident(pids):
    """Resident bytes of each process together with its direct children."""
    total = dict.fromkeys(pids, 0)
    for line in output("ps", "-axo", "pid=,ppid=,rss=").splitlines():
        pid, parent, rss = map(int, line.split())
        for owner in (pid, parent):
            if owner in total:
                total[owner] += rss * 1024
                break
    return total


def survey():
    """The running checks as {pid: label}, and the first free slot."""
    running, free = {}, None
    for index in range(MAX_SLOTS):
        fd = open_shared(f"slot-{index}")
        if try_lock(fd):
            if free is None:
                free = index
        else:
            pid, _, label = os.pread(fd, 500, 0).decode(errors="replace").partition(" ")
            running[int(pid) if pid.isdigit() else -index - 1] = label.strip()
        os.close(fd)
    return running, free


def say(message):
    print(f"type-check: {message}", file=sys.stderr, flush=True)


def record_waiting(stop):
    """Report the wait to the time limits around this check, twice a second."""
    path = os.environ.get(type_check_wait.ENV)
    if not path:
        return
    since = time.time()
    while True:
        stopped = stop.wait(0.5)
        now = time.time()
        try:
            with open(path, "a") as log:
                log.write(f"{since:.3f} {now:.3f}\n")
        except OSError:
            return
        since = now
        if stopped:
            return


def take_slot(label):
    """Returns a locked descriptor that must stay open while tsc runs."""
    os.makedirs(SLOT_DIR, exist_ok=True)
    try:
        os.chmod(SLOT_DIR, 0o1777)
    except PermissionError:
        pass

    stop = threading.Event()
    recorder = threading.Thread(target=record_waiting, args=(stop,), daemon=True)

    def waiting(message):
        say(message)
        if recorder.ident is None:  # Not started yet.
            recorder.start()

    # One waiter at a time looks for room; the others queue on this lock, which
    # the kernel drops if its holder dies.
    queue = open_shared("queue")
    if not try_lock(queue):
        running = survey()[0]
        waiting(
            f"{label} is waiting in line behind other type-checks on this computer"
            f" ({len(running)} running)"
        )
        fcntl.flock(queue, fcntl.LOCK_EX)
    started, said = time.monotonic(), None
    while True:
        running, free = survey()
        if free is not None:
            if not running:  # There is always at least one slot.
                break
            available = available_memory()
            # Running checks have not reached their peak yet; leave room for it.
            growth = sum(max(0, BUDGET - used) for used in resident(running).values())
            if available - growth - BUDGET >= FLOOR:
                break
        now = time.monotonic()
        if said is None or now - said >= 60:
            said = now
            names = ", ".join(sorted(running.values()))
            waiting(
                f"{label} is waiting for memory: {len(running)} type-check(s) running"
                f" on this computer ({names}), {available_memory() / GIB:.1f} GB free;"
                f" another needs {BUDGET / GIB:.1f} GB above the {FLOOR / GIB:.0f} GB floor"
                + (f" (waited {now - started:.0f} s)" if now - started >= 1 else "")
            )
        time.sleep(1)

    slot = open_shared(f"slot-{free}")
    fcntl.flock(slot, fcntl.LOCK_EX)
    os.ftruncate(slot, 0)
    os.pwrite(slot, f"{os.getpid()} {label}\n".encode(), 0)
    os.close(queue)
    if recorder.ident is not None:
        stop.set()
        recorder.join()
        say(f"{label} has a slot and is starting")
    return slot


def label():
    """The workspace being checked, e.g. apps/api."""
    cwd = os.getcwd()
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    name = os.path.relpath(cwd, root)
    return os.path.basename(cwd) if name == "." or name.startswith("..") else name


def compiler():
    """The program that will do the check.

    TypeScript's `tsc` is a Node launcher that replaces itself with a native
    compiler, and Node closes the files it inherited when it does, the slot
    lock among them. So start that compiler ourselves.
    """
    launcher = shutil.which("tsc")
    if not launcher:
        return "tsc"
    paths = os.path.join(os.path.dirname(os.path.realpath(launcher)), "..", "lib")
    paths = os.path.join(paths, "getExePath.js")
    if not os.path.exists(paths):
        return launcher  # A compiler written in JavaScript keeps the lock.
    ask = (
        'import fs from "node:fs"; import module from "node:module";'
        'import path from "node:path"; import url from "node:url";'
        "const { default: find } = await import(process.argv[1]);"
        "process.stdout.write(find({ fs, module, path, url }));"
    )
    return output("node", "--input-type=module", "-e", ask, os.path.realpath(paths))


def main():
    program = "tsc"
    try:
        program = compiler()
        os.set_inheritable(take_slot(label()), True)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        say(f"slots unavailable ({error}); running without one")
    os.execvp(program, [program, *sys.argv[1:]])


if __name__ == "__main__":
    main()
