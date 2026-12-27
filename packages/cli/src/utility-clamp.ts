import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

/**
 * On macOS a utility QoS clamp keeps a process and everything it starts below
 * system daemons. Many agents, checks and installs at full priority once
 * starved them until the watchdog panicked the Mac. A clamped runner in turn
 * stood still for a minute on a busy Mac, so the host agent starts runners at
 * their own priority and they clamp the heavy processes they start.
 */
const TASKPOLICY = "/usr/sbin/taskpolicy";
/** Set by the host agent on the runners it starts. */
export const CLAMP_CHILDREN_ENV = "TEDIX_CLAMP_CHILDREN";

/** `command` under the clamp. `taskpolicy` execs it, so the pid stays its own. */
export function utilityCommand(
	command: string,
	args: string[],
): [string, string[]] {
	if (process.platform !== "darwin" || !existsSync(TASKPOLICY))
		return [command, args];
	return [TASKPOLICY, ["-c", "utility", command, ...args]];
}

/**
 * The command for a harness, checkout command or Git write a runner starts.
 * A program that cannot be found is left as it is, so its spawn still fails
 * with `ENOENT`.
 */
export function heavyCommand(
	command: string,
	args: string[],
	{ cwd, env }: { cwd?: string | URL; env?: NodeJS.ProcessEnv } = {},
): [string, string[]] {
	if (process.env[CLAMP_CHILDREN_ENV] !== "1") return [command, args];
	const folder = typeof cwd === "string" ? cwd : process.cwd();
	const found = command.includes("/")
		? existsSync(resolve(folder, command))
		: (env ?? process.env).PATH?.split(delimiter).some((path) =>
				existsSync(join(resolve(folder, path), command)),
			);
	return found ? utilityCommand(command, args) : [command, args];
}
