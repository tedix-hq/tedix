import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { detachedGitEnv } from "../oss/git-env.ts";

const stableTag = /^cli-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Directories whose changes alter the published CLI: the CLI itself plus every
 * workspace package it bundles, directly or through other workspace packages.
 */
export function cliBundledPaths(cwd: string): string[] {
	const packagesDir = join(cwd, "packages");
	const dirByName = new Map<string, string>();
	const depsByDir = new Map<string, string[]>();
	if (existsSync(packagesDir)) {
		for (const dir of readdirSync(packagesDir)) {
			const file = join(packagesDir, dir, "package.json");
			if (!existsSync(file)) continue;
			const pkg = JSON.parse(readFileSync(file, "utf8")) as {
				name?: string;
				dependencies?: Record<string, string>;
				optionalDependencies?: Record<string, string>;
				peerDependencies?: Record<string, string>;
			};
			if (pkg.name) dirByName.set(pkg.name, dir);
			const all = {
				...pkg.peerDependencies,
				...pkg.optionalDependencies,
				...pkg.dependencies,
			};
			depsByDir.set(
				dir,
				Object.entries(all)
					.filter(([, range]) => range.startsWith("workspace:"))
					.map(([name]) => name),
			);
		}
	}
	const seen = new Set<string>(["cli"]);
	const queue = ["cli"];
	while (queue.length) {
		for (const name of depsByDir.get(queue.shift()!) ?? []) {
			const dir = dirByName.get(name);
			if (dir && !seen.has(dir)) {
				seen.add(dir);
				queue.push(dir);
			}
		}
	}
	return [...seen].sort().map((dir) => `packages/${dir}/`);
}

/**
 * Plan a stable release from the exact SHA independently certified by CI.
 * The caller fetches canonical main and tags and serializes tag allocation.
 * This command does not create or move any refs.
 */
export function planCliRelease(
	cwd: string,
	sourceSha: string,
	/** A tag being pushed now; it must not count as the previous release. */
	ignoreTag?: string,
) {
	if (!/^[a-f0-9]{40}$/.test(sourceSha)) {
		throw new Error("Expected the full certified main commit SHA");
	}
	const env = detachedGitEnv();
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
	const isAncestor = (ancestor: string, descendant: string) => {
		const result = spawnSync(
			"git",
			["merge-base", "--is-ancestor", ancestor, descendant],
			{ cwd, encoding: "utf8", env },
		);
		if (result.status === 0) return true;
		if (result.status === 1) return false;
		throw result.error ?? new Error(result.stderr.trim());
	};
	if (!isAncestor(sourceSha, "refs/remotes/origin/main")) {
		throw new Error("Certified source is not on origin/main");
	}
	const tags = git("tag", "--list", "--sort=-version:refname", "cli-v*");
	const previousTag = tags
		.split("\n")
		.find((tag) => tag !== ignoreTag && stableTag.test(tag));
	if (!previousTag)
		throw new Error("No stable CLI tag found; fetch release tags");
	const previousSha = git("rev-parse", `refs/tags/${previousTag}^{commit}`);
	if (isAncestor(sourceSha, previousSha)) return null;
	if (!isAncestor(previousSha, sourceSha)) {
		throw new Error(`${previousTag} is outside the certified main history`);
	}
	if (
		!git(
			"diff",
			"--name-only",
			previousSha,
			sourceSha,
			"--",
			...cliBundledPaths(cwd),
			":(glob).changeset/*.md",
			":(exclude).changeset/README.md",
		)
	) {
		return null;
	}
	const [, major, minor, patch] = stableTag.exec(previousTag)!;
	const version = `${major}.${minor}.${BigInt(patch!) + 1n}`;
	return { sourceSha, previousTag, tag: `cli-v${version}`, version };
}

if (import.meta.main) {
	const root = resolve(import.meta.dir, "../..");
	console.log(JSON.stringify(planCliRelease(root, process.argv[2] ?? "")));
}
