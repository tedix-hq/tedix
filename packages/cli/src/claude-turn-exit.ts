import {
	closeSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
} from "node:fs";
import { agentFailure } from "./agent-failure";
import { isObject } from "./hooks/hook-json";

type ClaudeExit = { code: number | null; signal: NodeJS.Signals | null };

export function readClaudeExit(path: string): ClaudeExit | undefined {
	try {
		const exit = JSON.parse(readFileSync(path, "utf8"));
		return isObject(exit)
			? {
					code: typeof exit.code === "number" ? exit.code : null,
					signal:
						typeof exit.signal === "string"
							? (exit.signal as NodeJS.Signals)
							: null,
				}
			: undefined;
	} catch {
		return undefined;
	}
}

/** The last non-empty line of a turn's stderr file, without terminal colors. */
function lastStderrLine(path: string): string | undefined {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch {
		return undefined;
	}
	try {
		const tail = Buffer.alloc(4096);
		const size = fstatSync(fd).size;
		const read = readSync(
			fd,
			tail,
			0,
			tail.length,
			Math.max(0, size - tail.length),
		);
		return tail
			.subarray(0, read)
			.toString("utf8")
			.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean)
			.pop()
			?.slice(0, 300);
	} finally {
		closeSync(fd);
	}
}

/**
 * Names why a `claude -p` process ended without a result line, from its exit
 * status and last stderr line. The kind says whether running it again can help.
 */
export function claudeExitFailure(
	exit: ClaudeExit | undefined,
	stderrPath: string,
) {
	const stderr = lastStderrLine(stderrPath);
	const status = !exit
		? "exit status unknown"
		: exit.signal
			? `signal ${exit.signal}`
			: `exit code ${exit.code}`;
	const [cause, kind] =
		/heap out of memory|out of memory|ENOMEM|allocation failed/i.test(
			stderr ?? "",
		)
			? ["ran out of memory", "transient"]
			: /prompt is too long|context (?:window|length)|maximum context|exceeds? the context/i.test(
						stderr ?? "",
				  )
				? ["context exhausted", "invalid"]
				: exit?.signal === "SIGKILL" || exit?.code === 137
					? [
							"killed with SIGKILL, usually by the system for memory",
							"transient",
						]
					: exit?.signal
						? [`stopped by ${exit.signal}`, "transient"]
						: exit && exit.code !== 0
							? ["Claude Code crashed", "fatal"]
							: exit
								? ["Claude Code ended without writing a result", "fatal"]
								: ["the process ended unobserved", "fatal"];
	return agentFailure(
		Object.assign(
			new Error(
				`Claude exited without a result: ${cause} (${status}); last stderr: ${stderr ?? "none"}`,
			),
			{ kind },
		),
		"turn",
	);
}
