import type { ChildProcess } from "node:child_process";
import type { AcpLaneSession } from "./acp-lane-session";
import type { LaneAgent } from "./lane-agent";

export function createSessionSignals({
	nativeAgent,
	getNativePid,
	acp,
	getChild,
	detached,
}: {
	nativeAgent: LaneAgent | undefined;
	getNativePid: () => number | undefined;
	acp: AcpLaneSession | undefined;
	getChild: () => ChildProcess | undefined;
	detached: boolean;
}) {
	const forward = (signal: NodeJS.Signals) => {
		if (nativeAgent) {
			if (signal !== "SIGKILL") {
				void nativeAgent.interrupt().catch(() => {});
			} else {
				const pid = getNativePid();
				if (pid) {
					try {
						process.kill(process.platform === "win32" ? pid : -pid, signal);
					} catch {
						/* The child may have just exited. */
					}
				}
			}
			return;
		}
		if (acp) {
			if (signal === "SIGKILL") void acp.close();
			else void acp.cancel();
			return;
		}
		const child = getChild();
		try {
			if (detached && child?.pid) process.kill(-child.pid, signal);
			else child?.kill(signal);
		} catch {
			/* The child may have just exited. */
		}
	};
	const interrupt = () => forward("SIGINT");
	const terminate = () => forward("SIGTERM");
	return {
		forward,
		terminate,
		listen() {
			process.on("SIGINT", interrupt);
			process.on("SIGTERM", terminate);
		},
		close() {
			process.off("SIGINT", interrupt);
			process.off("SIGTERM", terminate);
		},
	};
}
