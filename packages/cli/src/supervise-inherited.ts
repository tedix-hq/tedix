import { dlopen, FFIType } from "bun:ffi";
import { spawnSync } from "node:child_process";

/** exec keeps children but loses their JS exit handlers. Snapshot before
 * starting any new child. Never wait for Bun's new children or use waitpid(-1). */
export function inheritedChildren() {
	if (process.platform !== "darwin" && process.platform !== "linux") return;
	const listing = spawnSync("/bin/ps", ["-axo", "pid=,ppid="], {
		encoding: "utf8",
		timeout: 2000,
	});
	if (listing.status !== 0) return;
	const pending = new Set<number>();
	for (const row of listing.stdout.trim().split("\n")) {
		const [pid, parent] = row.trim().split(/\s+/).map(Number);
		if (parent === process.pid && pid && pid > 1 && pid !== listing.pid)
			pending.add(pid);
	}
	if (!pending.size) return;
	let lib;
	try {
		lib = dlopen(
			process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6",
			{
				waitpid: {
					args: [FFIType.i32, FFIType.ptr, FFIType.i32],
					returns: FFIType.i32,
				},
			},
		);
	} catch {
		return;
	}
	const wait = lib.symbols.waitpid;
	const reap = () => {
		for (const pid of pending) {
			// WNOHANG returns zero only while this particular child is still running.
			if (wait(pid, null, 1) !== 0) pending.delete(pid);
		}
	};
	reap();
	return pending.size ? reap : undefined;
}
