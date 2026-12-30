import { heavyCommand } from "./utility-clamp";
import { spawn } from "node:child_process";
import { closeSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import {
	checkoutCommandScript,
	type checkoutCommandIsolation,
} from "./lane-machine-command-isolation";

const KILL_GRACE_MS = 2_000;
/** Kept from each end of a long output; together under the stored limit. */
const OUTPUT_HEAD_CHARS = 9_000;
const OUTPUT_TAIL_CHARS = 9_000;

/** The owner's shell when it is bash or zsh, else the system's own. */
export function loginShell(env: NodeJS.ProcessEnv): string {
	const named = env.SHELL ?? "";
	return /\/(?:bash|zsh)$/.test(named)
		? named
		: process.platform === "darwin"
			? "/bin/zsh"
			: "/bin/bash";
}

/**
 * Runs one command line through the login shell in its own process group,
 * with standard output and error combined in arrival order. On the timeout the
 * whole group is asked to end and, two seconds later, killed. A long output
 * keeps its start and its end.
 */
export function runShellCommand(
	command: string,
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		timeoutMs: number;
		killGraceMs?: number;
		signal?: AbortSignal;
		onStdout?: (chunk: string) => void;
		onStderr?: (chunk: string) => void;
		onStart?: (output: () => string) => void;
		trackCwd?: boolean;
		isolation?: Awaited<ReturnType<typeof checkoutCommandIsolation>>;
		openOutputLog?: () => { path: string; fd: number };
	},
): Promise<{
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	cancelled: boolean;
	output: string;
	cwd?: string;
}> {
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) {
			resolve({
				exitCode: null,
				signal: null,
				timedOut: false,
				cancelled: true,
				output: "",
			});
			return;
		}
		const shell = loginShell(options.env);
		// Keep the directory out of stdout and stderr. The EXIT trap also runs
		// after a nonzero exit, as long as the shell had a chance to exit normally.
		const isolation = options.isolation;
		const script = isolation
			? checkoutCommandScript(command)
			: options.trackCwd
				? `trap 'builtin pwd -P >&3' EXIT
${command}`
				: command;
		const child = spawn(
			...heavyCommand(
				isolation?.launcher ?? shell,
				isolation
					? [
							...isolation.args,
							"/bin/bash",
							"--noprofile",
							"--norc",
							"-c",
							script,
						]
					: ["-lc", script],
				{ cwd: options.cwd, env: isolation?.env ?? options.env },
			),
			{
				cwd: options.cwd,
				env: isolation?.env ?? options.env,
				detached: true,
				stdio: [
					"ignore",
					"pipe",
					"pipe",
					isolation || options.trackCwd ? "pipe" : "ignore",
				],
			},
		);
		// A fourth stdio entry widens spawn's return type; the first three are fixed.
		const [, stdout, stderr, folderPipe] = child.stdio as [
			unknown,
			Readable,
			Readable,
			Readable | null | undefined,
			unknown,
		];
		let finalFolder = "";
		folderPipe?.setEncoding("utf8").on("data", (chunk: string) => {
			finalFolder = (finalFolder + chunk).slice(0, 16_384);
		});
		let head = "";
		let tail = "";
		let total = 0;
		let log: { path: string; fd: number } | undefined;
		let logFailed = false;
		let logClosed = false;
		const closeLog = () => {
			if (!log || logClosed) return;
			logClosed = true;
			closeSync(log.fd);
		};
		const collect = (text: string) => {
			if (options.openOutputLog && !logFailed) {
				try {
					if (
						!log &&
						total + text.length > OUTPUT_HEAD_CHARS + OUTPUT_TAIL_CHARS
					) {
						log = options.openOutputLog();
						writeFileSync(log.fd, head + tail);
					}
					if (log) writeFileSync(log.fd, text);
				} catch {
					closeLog();
					log = undefined;
					logFailed = true;
				}
			}
			total += text.length;
			const room = OUTPUT_HEAD_CHARS - head.length;
			head += text.slice(0, Math.max(room, 0));
			tail = (tail + text.slice(Math.max(room, 0))).slice(-OUTPUT_TAIL_CHARS);
		};
		stdout.setEncoding("utf8").on("data", collect);
		stderr.setEncoding("utf8").on("data", collect);
		if (options.onStdout) stdout.on("data", options.onStdout);
		if (options.onStderr) stderr.on("data", options.onStderr);
		const output = () => {
			const omitted = total - head.length - tail.length;
			if (omitted <= 0) return head + tail;
			const location = log
				? `Full output on this machine: ${log.path}\n`
				: logFailed
					? "The full output could not be saved on this machine.\n"
					: "";
			return `${location}${head}\n[... ${omitted} characters left out ...]\n${tail}`;
		};
		options.onStart?.(output);
		const signalGroup = (signal: NodeJS.Signals) => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, signal);
			} catch {
				// The group already ended.
			}
		};
		let timedOut = false;
		let cancelled = false;
		let force: ReturnType<typeof setTimeout> | undefined;
		const stop = () => {
			if (force) return;
			signalGroup("SIGTERM");
			force = setTimeout(
				() => signalGroup("SIGKILL"),
				options.killGraceMs ?? KILL_GRACE_MS,
			);
		};
		const cancel = () => {
			cancelled = true;
			stop();
		};
		options.signal?.addEventListener("abort", cancel, { once: true });
		const deadline = setTimeout(() => {
			timedOut = true;
			stop();
		}, options.timeoutMs);
		const cleanup = () => {
			closeLog();
			clearTimeout(deadline);
			clearTimeout(force);
			options.signal?.removeEventListener("abort", cancel);
		};
		child.on("error", (error) => {
			cleanup();
			reject(new Error(`The command could not start: ${error.message}`));
		});
		child.on("close", (exitCode, signal) => {
			// A descendant may have closed its pipes and ignored SIGTERM.
			if (force) signalGroup("SIGKILL");
			cleanup();
			const cwd = finalFolder.endsWith("\n") ? finalFolder.slice(0, -1) : "";
			resolve({
				exitCode,
				signal,
				timedOut,
				cancelled,
				output: output(),
				...(isAbsolute(cwd) ? { cwd } : {}),
			});
		});
	});
}
