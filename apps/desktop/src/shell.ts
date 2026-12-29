import { isolatedDesktop } from "./channel";
import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, join } from "node:path";

/** The CLI's own folder: `TEDIX_CONFIG_DIR`, else `~/.tedix`. */
export function configDir(): string {
	return process.env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
}

export const localBin = join(homedir(), ".local", "bin");

/** The person's shell, for reading their PATH and choosing their profile file. */
export function loginShell(): string {
	try {
		return process.env.SHELL || userInfo().shell || "/bin/zsh";
	} catch {
		return "/bin/zsh";
	}
}

/**
 * An app started from the Dock gets a short PATH without the folders a
 * person's shell adds, so `claude` or `codex` would not be found. This asks
 * their login shell once for its PATH; `refreshShellPath` asks again.
 */
let shellPath: string | undefined;
export function refreshShellPath(): Promise<void> {
	return new Promise((resolve) => {
		execFile(
			loginShell(),
			["-lic", 'printf "<path>%s</path>" "$PATH"'],
			{ timeout: 8000, env: personEnv() },
			(_error, stdout) => {
				const found = /<path>([^<]*)<\/path>/.exec(String(stdout))?.[1];
				if (found) shellPath = found;
				resolve();
			},
		).stdin?.end();
	});
}

/**
 * The app acts for the person, even when a coding agent started it (a
 * relaunch from a Codex or Claude Code session). Its environment then carries
 * that agent's session variables, and `tedix` would refuse the person's
 * sign-in and record their work as the agent's. Commands the app starts get
 * the environment without them.
 */
export function personEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env))
		if (
			(key === "CODEX_HOME" || !/^(ELECTRON_|CODEX_|CLAUDE_CODE_)/.test(key)) &&
			!["CLAUDECODE", "TEDIX_AGENT_SESSION", "TEDIX_EXTERNAL_AGENT"].includes(
				key,
			)
		)
			env[key] = value;
	return env;
}

/** True when the person's own shell already has `~/.local/bin` on its PATH. */
export function shellHasLocalBin(): boolean {
	return (shellPath ?? "").split(delimiter).includes(localBin);
}

/**
 * Where commands are looked up and what started commands get as PATH: the
 * login shell's PATH, then the usual install folders, since people install
 * coding tools in different ways.
 */
export function toolPath(): string {
	const home = homedir();
	const folders = [
		localBin,
		...(shellPath ?? process.env.PATH ?? "").split(delimiter),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		join(home, ".npm-global", "bin"),
		join(home, ".bun", "bin"),
		"/usr/bin",
		"/bin",
	];
	return [...new Set(folders.filter(Boolean))].join(delimiter);
}

/** The full path of a command, or undefined when it is in none of the folders. */
export function findCommand(
	name: string,
	accept: (path: string) => boolean = () => true,
): string | undefined {
	for (const folder of toolPath().split(delimiter)) {
		try {
			const path = join(folder, name);
			accessSync(path, constants.X_OK);
			if (accept(path)) return path;
		} catch {
			/* Not here. */
		}
	}
	return undefined;
}

/** The `tedix` command: `~/.local/bin` first, where the app links its copy. */
export function findTedix(): string | undefined {
	if (isolatedDesktop) return join(process.resourcesPath, "cli", "tedix");
	return findCommand("tedix");
}

export interface RunResult {
	ok: boolean;
	output: string;
}
export interface RunOptions {
	cwd?: string;
	env?: Record<string, string>;
	/** Keep diagnostic stderr out of machine-readable output. */
	stdoutOnly?: boolean;
	/** Called with each new line of output while the command runs. */
	onLine?: (line: string) => void;
	/** Keep stdin open, for a command that ends when this app does. */
	keepStdin?: boolean;
	/** Receives a function that stops the command. */
	onStart?: (stop: () => void) => void;
	signal?: AbortSignal;
	timeoutMs?: number;
}

/** Runs a command to its end, normally with stdin closed; by default, combines stdout and stderr. */
export function run(
	command: string,
	args: string[],
	options: RunOptions = {},
): Promise<RunResult> {
	return new Promise((resolve) => {
		let output = "";
		let done = false;
		let timedOut = false;
		const finish = (ok: boolean, extra = "") => {
			if (done) return;
			done = true;
			options.signal?.removeEventListener("abort", stop);
			resolve({ ok: ok && !timedOut, output: output || extra });
		};
		options.signal?.throwIfAborted();
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: { ...personEnv(), PATH: toolPath(), ...options.env },
			stdio: [options.keepStdin ? "pipe" : "ignore", "pipe", "pipe"],
		});
		// A process the command left behind can hold its output open, so the
		// end never comes: a timeout ends the wait whatever happens.
		const timer = options.timeoutMs
			? setTimeout(() => {
					timedOut = true;
					output += "\nStopped: it did not finish in time.";
					child.kill();
					setTimeout(() => {
						child.kill("SIGKILL");
						finish(false);
					}, 2000).unref();
				}, options.timeoutMs)
			: undefined;
		const stop = () => child.kill();
		options.signal?.addEventListener("abort", stop, { once: true });
		options.onStart?.(stop);
		const read = (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			if (output.length < 4 * 1024 * 1024) output += text;
			if (!options.onLine) return;
			for (const line of text.split(/\r?\n/))
				if (line.trim()) options.onLine(line.trim());
		};
		child.stdout!.on("data", read);
		child.stderr!.on("data", options.stdoutOnly ? () => {} : read);
		child.on("error", (error) => {
			clearTimeout(timer);
			finish(false, error.message);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			finish(code === 0);
		});
		// Once the command itself has exited, its output gets one second to
		// arrive, even if something it started still holds the output open.
		child.on("exit", (code) => {
			setTimeout(() => {
				clearTimeout(timer);
				finish(code === 0);
			}, 1000).unref();
		});
	});
}

export function lastLine(output: string): string {
	return output.trim().split(/\r?\n/).at(-1) ?? "";
}
