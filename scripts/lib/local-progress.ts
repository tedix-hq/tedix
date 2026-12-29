import { spawn } from "node:child_process";

const SAY_AFTER_MS = 20_000;

/** Prints a step, and says every 20 seconds that it is still going. */
export async function step<T>(
	label: string,
	work: () => Promise<T>,
): Promise<T> {
	console.log(`→ ${label}`);
	const started = Date.now();
	const seconds = () => Math.round((Date.now() - started) / 1000);
	const timer = setInterval(
		() => console.log(`  still working, ${seconds()} seconds so far`),
		SAY_AFTER_MS,
	);
	try {
		return await work();
	} finally {
		clearInterval(timer);
	}
}

/** Runs a command quietly; its last output is in the error when it fails. */
export function run(
	command: string,
	arguments_: string[],
	inheritOutput = false,
	environment: Record<string, string> = {},
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, arguments_, {
			stdio: inheritOutput ? "inherit" : ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...environment },
		});
		let output = "";
		const capture = (chunk: Buffer) => {
			output = `${output}${chunk.toString()}`.slice(-64_000);
		};
		child.stdout?.on("data", capture);
		child.stderr?.on("data", capture);
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) resolve();
			else
				reject(
					new Error(
						`${command} exited with ${code ?? signal ?? "unknown"}${output ? `\n${output.trim()}` : ""}`,
					),
				);
		});
	});
}

/** A failed start ends with a sentence for a person, not a code trace. */
export async function orExit(work: () => Promise<void>): Promise<void> {
	try {
		await work();
	} catch (error) {
		console.error(
			`\n${error instanceof Error ? error.message : String(error)}\n`,
		);
		// Not process.exit: servers may still be stopping.
		process.exitCode = 1;
	}
}
