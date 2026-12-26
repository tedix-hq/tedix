import { must, stops } from "./setup-runtime";
import { run } from "./shell";

/** Signs an agent in to its own account; the sign-in finishes in the browser. */
export async function signInAgentAccount(
	args: string[],
	command: string,
	key: string,
	onLine: (line: string) => void,
): Promise<void> {
	// Claude Code wants a terminal for its sign-in; `script` gives it one.
	const [file, allArgs] =
		process.platform === "darwin"
			? ["/usr/bin/script", ["-q", "/dev/null", command, ...args]]
			: [command, args];
	await must(
		run(file, allArgs, {
			onLine,
			onStart: (stop) => {
				stops[key] = stop;
			},
			timeoutMs: 15 * 60_000,
		}),
	);
}
