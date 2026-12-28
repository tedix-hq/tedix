import { spawnSync } from "node:child_process";
import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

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
 * Where a path leads once its links are followed, found by reading the links
 * and never by opening a folder macOS protects: asking for such a folder can
 * stop the whole process on a permission question nobody sees. The walk ends
 * at the protected folder and keeps the rest of the path as written, so
 * `~/Developer/app`, with `~/Developer` a link to `~/Documents/GitHub`,
 * gives `~/Documents/GitHub/app`.
 */
export function pathOutsideProtection(
	path: string,
	home: string,
	platform: NodeJS.Platform = process.platform,
	link: (path: string) => string | undefined = (at) =>
		lstatSync(at).isSymbolicLink() ? readlinkSync(at) : undefined,
): string {
	let done: string = sep;
	let rest = resolve(path).split(sep).filter(Boolean);
	for (let links = 0; rest.length > 0;) {
		const next = join(done, rest.shift() as string);
		if (privacyProtected(next, home, platform)) return join(next, ...rest);
		let target: string | undefined;
		try {
			target = link(next);
		} catch {
			return join(next, ...rest);
		}
		if (target === undefined) {
			done = next;
			continue;
		}
		if (++links > 40) return join(next, ...rest);
		rest = [...resolve(done, target).split(sep).filter(Boolean), ...rest];
		done = sep;
	}
	return done;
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
