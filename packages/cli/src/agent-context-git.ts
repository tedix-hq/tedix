import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import type { AgentContextOptions } from "./agent-context";
import {
	readStore,
	WORKSPACE,
	type AgentContextStore as Store,
} from "./agent-context-store";
import {
	contextTarget,
	type OrganizationTarget,
} from "./agent-context-targets";

export interface Repo {
	root: string;
	commonDir: string;
	origin: string;
	branch: string;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: detachedGitEnv(),
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 2000,
	}).trim();
}
function gitOrigin(cwd: string): string {
	try {
		return git(cwd, ["remote", "get-url", "origin"]);
	} catch {
		/* Missing origin is checked against any binding. */
		return "";
	}
}
/**
 * `remote get-url origin` without a subprocess: the repository config value
 * when no include, URL rewrite, injected or outer-scope remote config can
 * change Git's answer; otherwise the Git command itself.
 */
function remoteOrigin(cwd: string, commonDir: string): string {
	const paths = [join(commonDir, "config")];
	const noSystem = process.env.GIT_CONFIG_NOSYSTEM;
	if (!noSystem || /^(?:0|false|no|off)$/i.test(noSystem))
		paths.push(process.env.GIT_CONFIG_SYSTEM ?? "/etc/gitconfig");
	const home = process.env.HOME;
	if (process.env.GIT_CONFIG_GLOBAL) paths.push(process.env.GIT_CONFIG_GLOBAL);
	else if (home) paths.push(join(home, ".gitconfig"));
	if (process.env.XDG_CONFIG_HOME)
		paths.push(join(process.env.XDG_CONFIG_HOME, "git", "config"));
	else if (home) paths.push(join(home, ".config", "git", "config"));
	const texts = paths.map((path) => {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return "";
		}
	});
	if (
		process.env.GIT_CONFIG_COUNT ||
		process.env.GIT_CONFIG_PARAMETERS ||
		process.env.GIT_CONFIG ||
		texts.some(
			(text, index) =>
				/include|insteadof/i.test(text) ||
				(index === 0 && /worktreeconfig/i.test(text)) ||
				(index > 0 && /^\s*\[\s*remote(?:\.|\s|")/im.test(text)),
		)
	)
		return gitOrigin(cwd);
	let found = false;
	const urls: string[] = [];
	for (const match of texts[0]!.matchAll(/^\s*\[([^\]]+)\]([^[]*)/gm)) {
		const header = (match[1] ?? "").trim();
		const modern = /^[rR][eE][mM][oO][tT][eE]\s+"([^"]+)"$/.exec(header);
		const isOrigin = modern
			? modern[1] === "origin"
			: /^remote\.origin$/i.test(header);
		if (!isOrigin) continue;
		found = true;
		for (const url of (match[2] ?? "").matchAll(/^\s*url\s*=(.*)$/gim))
			urls.push((url[1] ?? "").trim());
	}
	if (!found) return "";
	if (!urls.length || urls.some((value) => !value || /["\\#;]/.test(value)))
		return gitOrigin(cwd);
	return urls.at(-1)!;
}
/**
 * Git decides repository membership, but outside any repository `rev-parse`
 * always exits 128: every resolve in a plain folder paid a fork+exec just to
 * fail. `detachedGitEnv` strips the variables that could point elsewhere, so
 * when no ancestor directory holds a `.git` entry the miss is certain and the
 * spawn is skipped. Any marker at all — worktree gitfile, submodule, bare
 * candidate — still runs the real check.
 */
export function repoAt(options?: AgentContextOptions): Repo {
	const cwd = resolve(options?.cwd ?? process.cwd());
	let inside = cwd;
	try {
		inside = realpathSync(cwd);
	} catch {
		/* The spawn below reports the unreadable directory. */
	}
	for (let directory = inside; ; directory = dirname(directory)) {
		if (existsSync(join(directory, ".git"))) break;
		if (dirname(directory) === directory)
			throw new Error("Not inside a Git repository");
	}
	const [rootValue, commonDirValue, gitDirValue] = git(cwd, [
		"rev-parse",
		"--show-toplevel",
		"--git-common-dir",
		"--git-dir",
	]).split("\n");
	if (!rootValue || !commonDirValue || !gitDirValue)
		throw new Error("Git returned incomplete repository metadata");
	const root = realpathSync(rootValue);
	const head = readFileSync(resolve(cwd, gitDirValue, "HEAD"), "utf8").trim();
	const branch = head.startsWith("ref: refs/heads/")
		? head.slice("ref: refs/heads/".length)
		: "";
	return {
		root,
		commonDir: realpathSync(resolve(cwd, commonDirValue)),
		origin: remoteOrigin(cwd, resolve(cwd, commonDirValue)),
		branch,
	};
}

/** `git@host:a/b.git`, `https://host/a/b/` → `host/a/b` (lowercase). */
export function normalizeGitOrigin(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/^[a-z+]+:\/\//, "")
		.replace(/^[^@/]+@([^:/]+):/, "$1/")
		.replace(/^[^@/]+@/, "")
		.replace(/\.git$/, "")
		.replace(/\/+$/, "");
}

/**
 * The organization each bound repository works in, keyed by normalized Git
 * origin. A binding whose profile no longer serves it is left out, and an
 * origin bound to two different targets is left out: never a guess.
 */
export function repositoryTargetsByOrigin(
	options?: AgentContextOptions,
): Map<string, OrganizationTarget> {
	const targets = new Map<string, OrganizationTarget>();
	const ambiguous = new Set<string>();
	let store: Store;
	try {
		store = readStore(options);
	} catch {
		return targets;
	}
	for (const binding of store.repositories) {
		if (!binding.origin || !WORKSPACE.test(binding.workspace)) continue;
		let target: OrganizationTarget;
		try {
			const resolved = contextTarget(
				binding.workspace,
				binding.organization,
				options,
			);
			if (resolved.org !== binding.org || resolved.mcpUrl !== binding.mcpUrl)
				continue;
			target = { workspace: binding.workspace, ...resolved };
		} catch {
			continue;
		}
		const origin = normalizeGitOrigin(binding.origin);
		const existing = targets.get(origin);
		if (
			existing &&
			(existing.workspace !== target.workspace || existing.org !== target.org)
		)
			ambiguous.add(origin);
		targets.set(origin, target);
	}
	for (const origin of ambiguous) targets.delete(origin);
	return targets;
}
