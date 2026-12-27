import { heavyCommand } from "./utility-clamp";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { laneTurnOutput } from "./lane-output";
import type { SessionRunDeps } from "./session-run-options";

export function createSessionChild({
	command,
	configured,
	deps,
	env,
	detached,
	outputDirectory,
	pipeStdout,
	briefPath,
	receiveStdout,
	receiveStderr,
}: {
	command: string[];
	configured: boolean;
	deps: SessionRunDeps;
	env: NodeJS.ProcessEnv;
	detached: boolean;
	outputDirectory: string | undefined;
	pipeStdout: boolean;
	briefPath: string | undefined;
	receiveStdout: (chunk: Buffer) => void;
	receiveStderr: (chunk: Buffer) => void;
}) {
	const output =
		outputDirectory === undefined
			? undefined
			: laneTurnOutput(outputDirectory, receiveStdout, receiveStderr);
	let child: ReturnType<typeof spawn> | undefined;

	return {
		get child() {
			return child;
		},
		launch(onLaunch: () => void) {
			return new Promise<[number, NodeJS.Signals | null]>((resolve, reject) => {
				// Keep the session in the process group's argv for orphan recovery.
				const argv = configured
					? ["/bin/sh", "-c", '"$@"; exit "$?"', deps.sessionKey!, ...command]
					: command;
				const worker = (child = spawn(
					...heavyCommand(argv[0]!, argv.slice(1), { cwd: deps.cwd, env }),
					{
						env,
						cwd: deps.cwd,
						detached,
						stdio: [
							"pipe",
							output?.stdout.fd ?? (pipeStdout ? "pipe" : "inherit"),
							output?.stderr.fd ?? "pipe",
						],
					},
				));
				onLaunch();
				worker.once("error", reject);
				worker.once("close", (code, sig) => resolve([code ?? 1, sig]));
				if (worker.pid) deps.onSpawn?.(worker.pid);
				worker.stderr?.on("data", receiveStderr);
				worker.stdout?.on("data", receiveStdout);
				if (configured) worker.stdin?.on("error", () => {});
				worker.stdin?.end(
					briefPath === undefined ? undefined : readFileSync(briefPath),
				);
			});
		},
		output,
	};
}
