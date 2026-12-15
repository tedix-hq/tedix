import { spawn } from "node:child_process";
import { answerDeadline } from "./answer-deadline";

/** A command owns its process group. Cancellation cannot leave a model child running. */
export function agentProcess(
	command: string,
	args: string[],
	options: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		timeoutMs?: number;
		graceMs?: number;
		maxOutputBytes?: number;
		input?: string;
		signal?: AbortSignal;
	} = {},
) {
	return new Promise<{
		status: number | null;
		signal: NodeJS.Signals | null;
		error?: NodeJS.ErrnoException;
		stdout: string;
		stderr: string;
	}>((resolve) => {
		const cap = options.maxOutputBytes ?? 1024 * 1024;
		const chunks: { stdout: Buffer[]; stderr: Buffer[] } = {
			stdout: [],
			stderr: [],
		};
		let size = 0;
		let failure: NodeJS.ErrnoException | undefined;
		let escalation: ReturnType<typeof setTimeout> | undefined;
		let cancelDeadline: (() => void) | undefined;
		let closed:
			| { status: number | null; signal: NodeJS.Signals | null }
			| undefined;
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			detached: process.platform !== "win32",
			stdio: "pipe",
		});
		const kill = (signal: NodeJS.Signals) => {
			try {
				if (child.pid && process.platform !== "win32")
					process.kill(-child.pid, signal);
				else child.kill(signal);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH")
					failure ??= error as NodeJS.ErrnoException;
			}
		};
		const finish = () => {
			if (!closed || escalation) return;
			cancelDeadline?.();
			options.signal?.removeEventListener("abort", abort);
			resolve({
				...closed,
				error: failure,
				stdout: Buffer.concat(chunks.stdout).toString("utf8"),
				stderr: Buffer.concat(chunks.stderr).toString("utf8"),
			});
		};
		const stop = (code: string) => {
			if (failure) return;
			failure = Object.assign(new Error(`Agent process ${code}`), { code });
			kill("SIGTERM");
			// Keep escalation even if the group leader exits first: descendants may ignore TERM.
			escalation = setTimeout(() => {
				kill("SIGKILL");
				escalation = undefined;
				finish();
			}, options.graceMs ?? 1000);
		};
		const abort = () => stop("ABORT_ERR");
		for (const name of ["stdout", "stderr"] as const)
			child[name].on("data", (value: Buffer) => {
				const remaining = Math.max(0, cap - size);
				if (remaining > 0) chunks[name].push(value.subarray(0, remaining));
				size += value.length;
				if (size > cap) stop("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
			});
		child.on("error", (error) => {
			failure ??= error;
		});
		child.on("close", (status, signal) => {
			closed = { status, signal };
			finish();
		});
		child.stdin.on("error", () => {});
		child.stdin.end(options.input);
		if (options.timeoutMs !== undefined)
			cancelDeadline = answerDeadline(options.timeoutMs, () =>
				stop("ETIMEDOUT"),
			);
		options.signal?.addEventListener("abort", abort, { once: true });
		if (options.signal?.aborted) abort();
	});
}
