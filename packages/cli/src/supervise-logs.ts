import {
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	readSync,
	statSync,
} from "node:fs";
import { join } from "node:path";

const DEFAULT_LINES = 50;
const POLL_MS = 500;

export interface LogsOptions {
	app: boolean;
	follow: boolean;
	lines: number;
}

/** Parses `[--app] [--follow|-f] [-n N]`; returns an error message for bad input. */
export function parseLogsArgs(args: string[]): LogsOptions | string {
	const options: LogsOptions = {
		app: false,
		follow: false,
		lines: DEFAULT_LINES,
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--app") options.app = true;
		else if (arg === "--follow" || arg === "-f") options.follow = true;
		else if (arg === "-n" || arg === "--lines") {
			const value = Number(args[++i]);
			if (!Number.isInteger(value) || value < 0)
				return `${arg} needs a whole number of lines.`;
			options.lines = value;
		} else return `Unknown logs argument "${arg}".`;
	}
	return options;
}

export function logFilePath(configRoot: string, app: boolean): string {
	return join(configRoot, app ? "supervisor.app.log" : "supervisor.log");
}

function readRange(fd: number, start: number, end: number): string {
	const buffer = Buffer.alloc(Math.max(0, end - start));
	let read = 0;
	while (read < buffer.length) {
		const n = readSync(fd, buffer, read, buffer.length - read, start + read);
		if (n === 0) break;
		read += n;
	}
	return buffer.subarray(0, read).toString("utf8");
}

/** The last `count` lines of a file, reading only its end. */
export function tailLines(
	path: string,
	count: number,
	end?: number,
	maxBytes = Infinity,
): string {
	if (count === 0) return "";
	const fd = openSync(path, "r");
	try {
		const size = end ?? fstatSync(fd).size;
		const limit = Math.max(0, size - maxBytes);
		let start = size;
		let text = "";
		const chunk = 64 * 1024;
		while (start > limit) {
			start = Math.max(limit, start - chunk);
			text = readRange(fd, start, size);
			const breaks = text.split("\n").length - 1;
			if (breaks > count) break;
		}
		const lines = text.split("\n");
		if (start > 0) lines.shift();
		if (lines[lines.length - 1] === "") lines.pop();
		return lines.slice(-count).join("\n");
	} finally {
		closeSync(fd);
	}
}

export interface RunLogsDeps {
	write: (text: string) => void;
	error: (text: string) => void;
	sleep?: (ms: number) => Promise<void>;
	/** Stops a --follow loop; the CLI stops on Ctrl-C. */
	signal?: AbortSignal;
}

/** Prints the log tail; with --follow keeps printing appended text across rotation. */
export async function runLogs(
	configRoot: string,
	options: LogsOptions,
	deps: RunLogsDeps,
): Promise<number> {
	const path = logFilePath(configRoot, options.app);
	const sleep =
		deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
	let offset = 0;
	let identity = "";
	if (existsSync(path)) {
		const stat = statSync(path);
		offset = stat.size;
		identity = `${stat.dev}:${stat.ino}`;
		const out = tailLines(path, options.lines, offset);
		if (out) deps.write(`${out}\n`);
	} else {
		deps.error(
			`No log at ${path} yet.${options.follow ? " Waiting for it to appear." : ""}`,
		);
		if (!options.follow) return 1;
	}
	if (!options.follow) return 0;
	while (!deps.signal?.aborted) {
		await sleep(POLL_MS);
		if (deps.signal?.aborted) break;
		let fd: number;
		try {
			fd = openSync(path, "r");
		} catch {
			continue; // missing, or between rotation steps
		}
		try {
			const stat = fstatSync(fd);
			const id = `${stat.dev}:${stat.ino}`;
			// A new file or a shorter one means the log rotated: read it from the top.
			if ((identity && id !== identity) || stat.size < offset) offset = 0;
			identity = id;
			if (stat.size > offset) {
				deps.write(readRange(fd, offset, stat.size));
				offset = stat.size;
			}
		} finally {
			closeSync(fd);
		}
	}
	return 0;
}
