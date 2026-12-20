import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join, sep } from "node:path";

/**
 * True for a path in a folder macOS privacy protection (TCC) guards.
 * Whether the supervisor can read it depends on the user's access grant.
 */
export function privacyProtected(
	path: string,
	home: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (platform !== "darwin") return false;
	return [
		"Desktop",
		"Documents",
		"Downloads",
		join("Library", "Mobile Documents"),
	]
		.map((folder) => join(home, folder))
		.some((folder) => path === folder || path.startsWith(folder + sep));
}

/**
 * Probe access in a bounded child process: Bun can retry denied filesystem
 * reads indefinitely on macOS. Never reject a checkout solely by its folder.
 */
export function protectedResumeReason(
	cwd: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (!privacyProtected(cwd, env.HOME || homedir(), platform)) return undefined;
	const access = spawnSync("/bin/ls", ["-A", cwd], {
		stdio: "ignore",
		timeout: 2000,
		killSignal: "SIGKILL",
	});
	if (access.status === 0) return undefined;
	return `not resumed headless: could not read ${cwd}; keep checkouts outside Documents, Desktop and Downloads`;
}
