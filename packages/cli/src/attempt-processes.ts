import { spawn } from "node:child_process";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { attemptSandboxName } from "./attempt-sandbox";

/**
 * Finds and ends every process of one Attempt's sandbox. A process can leave
 * its group and its parent, but never its sandbox, so the sandbox is what is
 * asked: only this Attempt's may look up this Attempt's name.
 */

const PROC_UID_ONLY = 4;
const FILTER_GLOBAL_NAME = 2;
const NO_REPORT = 0x40000000;
const text = (value: string) => Buffer.from(`${value}\0`);

type Native = {
	list(): number[];
	allowed(pid: number, name: string): boolean;
};
let native: Promise<Native> | undefined;

async function loadNative(): Promise<Native> {
	const { dlopen, ptr } = await import("bun:ffi");
	const { symbols } = dlopen("libSystem.B.dylib", {
		// The name is a variadic argument; on arm64 those go on the stack, so
		// the unused registers before it are filled first.
		sandbox_check: {
			args: ["i32", "ptr", "i32", "u64", "u64", "u64", "u64", "u64", "ptr"],
			returns: "i32",
		},
		proc_listpids: { args: ["u32", "u32", "ptr", "i32"], returns: "i32" },
	});
	const operation = text("mach-lookup");
	return {
		list() {
			const found = new Int32Array(65_536);
			const bytes = symbols.proc_listpids(
				PROC_UID_ONLY,
				process.getuid!(),
				ptr(found),
				found.byteLength,
			);
			return [...found.subarray(0, Math.max(bytes, 0) / 4)].filter(
				(pid) => pid > 1 && pid !== process.pid,
			);
		},
		allowed(pid, name) {
			const wanted = text(name);
			return (
				symbols.sandbox_check(
					pid,
					ptr(operation),
					FILTER_GLOBAL_NAME | NO_REPORT,
					0,
					0,
					0,
					0,
					0,
					ptr(wanted),
				) === 0
			);
		},
	};
}

async function members(directory: string) {
	const { list, allowed } = await (native ??= loadNative());
	const name = attemptSandboxName(directory);
	// A program without a sandbox, or with a looser one, may look up any name.
	const control = `${name}.none`;
	return list().filter((pid) => allowed(pid, name) && !allowed(pid, control));
}

/** Ends every process of this Attempt's sandbox and returns once none is left. */
export async function endAttemptProcesses(directory: string): Promise<void> {
	for (let round = 0; round < 200; round++) {
		const found = await members(directory);
		if (found.length === 0) return;
		for (const pid of found)
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// It ended by itself.
			}
		await sleep(round < 20 ? 5 : 25);
	}
	throw new Error(
		`Some programs of ${basename(directory)} could not be stopped`,
	);
}

/**
 * Proves on this Mac that a program in the sandbox is found and ended. Without
 * that proof no command runs, since nothing could end one it left behind.
 */
export async function verifyAttemptProcesses(
	directory: string,
	sandbox: { launcher: string; args: string[]; env: NodeJS.ProcessEnv },
): Promise<void> {
	const child = spawn(sandbox.launcher, [...sandbox.args, "/bin/cat"], {
		cwd: "/",
		env: sandbox.env,
		stdio: ["pipe", "pipe", "ignore"],
	});
	const ended = new Promise<void>((resolve) => {
		child.on("error", () => resolve());
		child.on("close", () => resolve());
	});
	try {
		child.stdin.on("error", () => {});
		child.stdin.write("ready\n");
		// Its answer shows the sandbox is applied and the program runs.
		await Promise.race([
			new Promise<void>((resolve) =>
				child.stdout.once("data", () => resolve()),
			),
			ended,
			sleep(10_000),
		]);
		const found = await members(directory);
		if (child.exitCode !== null || !found.includes(child.pid!))
			throw new Error(
				"This Mac cannot run commands in the checkout sandbox; ask for approval instead",
			);
		await endAttemptProcesses(directory);
	} finally {
		child.kill("SIGKILL");
		await ended;
	}
}
