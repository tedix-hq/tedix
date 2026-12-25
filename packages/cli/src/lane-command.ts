import { execFile, type ExecFileOptions } from "node:child_process";

const COMMAND_DRAIN_MS = 5_000;

/** Keep process deadlines off the event loop that renews Work leases. */
export function laneCommand(
	command: string,
	args: string[],
	options: ExecFileOptions = {},
	input?: string,
) {
	const { timeout = 0, ...execOptions } = options;
	return new Promise<{
		status: number | null;
		signal: NodeJS.Signals | null;
		error?: NodeJS.ErrnoException;
		stdout: string;
		stderr: string;
	}>((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const child = execFile(
			command,
			args,
			{ ...execOptions, encoding: "utf8" },
			(error, stdout, stderr) => {
				clearTimeout(timer);
				const failure = error as
					| (NodeJS.ErrnoException & {
							killed?: boolean;
							signal?: NodeJS.Signals;
					  })
					| null;
				resolve({
					status: error
						? typeof error.code === "number"
							? error.code
							: null
						: 0,
					signal: failure?.signal ?? null,
					error:
						failure && (typeof failure.code === "string" || failure.killed)
							? Object.assign(
									failure,
									failure.killed && failure.code == null
										? { code: "ETIMEDOUT" }
										: {},
								)
							: undefined,
					stdout: String(stdout),
					stderr: String(stderr),
				});
			},
		);
		if (timeout > 0) {
			// Signal first so a command finishing at the deadline can still
			// deliver its output. Bound the wait for descendants holding pipes.
			timer = setTimeout(() => {
				child.kill(execOptions.killSignal);
				timer = setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
				}, COMMAND_DRAIN_MS);
			}, timeout);
		}
		if (input !== undefined) child.stdin?.on("error", () => {});
		child.stdin?.end(input);
	});
}
