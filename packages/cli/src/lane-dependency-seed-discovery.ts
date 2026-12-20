import { createHash } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SPARE_NAME } from "./lane-dependency-retention";

const LOCKFILES = ["bun.lock", "bun.lockb"];
const SKIP = new Set([".git", "node_modules", ".compact-trash", ".worktrees"]);

export function sparesOf(seeds: string, key: string): string[] {
	try {
		return readdirSync(seeds).filter(
			(name) => SPARE_NAME.test(name) && name.startsWith(`${key}.spare-`),
		);
	} catch {
		return [];
	}
}

interface InstallRoot {
	/** Folder holding the lockfile, relative to the checkout ("" for root). */
	rel: string;
	key: string;
	/** `node_modules` folders this lockfile installs, relative to `rel`. */
	folders: string[];
}

export function dependencySeedKey(
	relativeRoot: string,
	lockfile: string,
): string {
	return createHash("sha256")
		.update(`${process.platform}-${process.arch}\0${relativeRoot}\0`)
		.update(readFileSync(lockfile))
		.digest("hex")
		.slice(0, 32);
}

/**
 * Every folder with a Bun lockfile and the `node_modules` folders it owns:
 * those below it that are neither inside another `node_modules` nor below a
 * nested lockfile.
 */
export function installRoots(repo: string): InstallRoot[] {
	const roots: InstallRoot[] = [];
	const visit = (rel: string) => {
		const dir = rel ? join(repo, rel) : repo;
		const lock = LOCKFILES.find((name) => existsSync(join(dir, name)));
		if (!lock) return;
		let key: string;
		try {
			key = dependencySeedKey(rel, join(dir, lock));
		} catch {
			return;
		}
		const root: InstallRoot = { rel, key, folders: [] };
		roots.push(root);
		const stack = [""];
		while (stack.length) {
			const sub = stack.pop()!;
			let entries: Dirent[];
			try {
				entries = readdirSync(sub ? join(dir, sub) : dir, {
					withFileTypes: true,
				});
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				const child = sub ? `${sub}/${entry.name}` : entry.name;
				if (existsSync(join(dir, child, ".git"))) continue;
				if (entry.name === "node_modules") root.folders.push(child);
				else if (SKIP.has(entry.name)) continue;
				else if (LOCKFILES.some((name) => existsSync(join(dir, child, name))))
					visit(rel ? `${rel}/${child}` : child);
				else stack.push(child);
			}
		}
		root.folders.sort();
	};
	visit("");
	return roots;
}

/** `node_modules` folders saved in one seed, relative to it. */
export function seedFolders(seed: string): string[] {
	const found: string[] = [];
	const stack = [""];
	while (stack.length) {
		const rel = stack.pop()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(rel ? join(seed, rel) : seed, {
				withFileTypes: true,
			});
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const child = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.name === "node_modules") found.push(child);
			else stack.push(child);
		}
	}
	return found.sort();
}
