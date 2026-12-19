import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** How long an untouched checkout is kept before age-based eviction. */
const STALE_CHECKOUT_MS = 60 * 60_000;

/** Only this orphan name is assigned after the checkout's work is saved. */
export const INTERRUPTED_REMOVAL = /^repo\.orphan-removed-\d+$/;

export function staleFolder(path: string): boolean {
	try {
		return Date.now() - statSync(path).mtimeMs > STALE_CHECKOUT_MS;
	} catch {
		return false;
	}
}

/** A checkout whose `.git` is missing or points at a removed registration. */
export function lostGitDir(destination: string): boolean {
	try {
		const pointer = readFileSync(join(destination, ".git"), "utf8");
		const gitDir = pointer.match(/^gitdir: (.+)$/m)?.[1];
		return !gitDir || !existsSync(gitDir);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}
