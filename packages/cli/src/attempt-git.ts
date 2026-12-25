import { spawn } from "node:child_process";
import {
	copyFile,
	mkdir,
	readFile,
	realpath,
	symlink,
	writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	attemptGitDirectory,
	attemptPrograms,
	attemptTemp,
	gitObjectFolders,
} from "./attempt-sandbox";
import { laneCommand } from "./lane-command";

/**
 * Git for a tedi that works under the "own checkout" switch.
 *
 * The checkout's real Git data belongs to the runner's repository, which other
 * tasks share, so the sandbox can never write it. The tedi commits into a
 * private Git folder in its temporary folder instead. After each command the
 * runner takes the new commit from there as a pack, checks it and moves the
 * checkout's own HEAD to it.
 */

const REAL_GIT = "/Library/Developer/CommandLineTools/usr/bin/git";
const MAX_PACK_BYTES = 200 * 1024 * 1024;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Git picks the private folder only for the checkout itself, so a test that makes its own repository keeps working. */
const gitProgram = (checkout: string, privateGit: string) => `#!/bin/bash
real=${REAL_GIT}
checkout=${quoted(checkout)}
[ -n "$GIT_DIR" ] && exec "$real" "$@"
at=$(pwd -P)
before=
for word in "$@"; do
	if [ "$before" = -C ]; then
		at=$(cd "$at" 2>/dev/null && cd "$word" 2>/dev/null && pwd -P) || exec "$real" "$@"
		before=
		continue
	fi
	case "$word" in
		--git-dir|--git-dir=*) exec "$real" "$@" ;;
		-C|-c) before=$word ;;
		-*) before= ;;
		*) [ "$before" = -c ] && { before=; continue; }; break ;;
	esac
done
[ "$word" = init ] || [ "$word" = clone ] && exec "$real" "$@"
while [ -n "$at" ] && [ ! -e "$at/.git" ]; do at=\${at%/*}; done
[ "$at" = "$checkout" ] || exec "$real" "$@"
export GIT_DIR=${quoted(privateGit)} GIT_WORK_TREE="$checkout"
exec "$real" "$@"
`;

export type SandboxedRun = (
	args: string[],
	input?: string,
) => Promise<{ status: number | null; stdout: Buffer; stderr: string }>;

/** Runs a program to its end with a limit on what it may answer. */
export function collectProgram(
	program: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
	input: string | Buffer = "",
): ReturnType<SandboxedRun> {
	return new Promise((done, fail) => {
		const child = spawn(program, args, {
			cwd: options.cwd,
			env: options.env,
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const chunks: Buffer[] = [];
		let size = 0;
		let stderr = "";
		const kill = () => {
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {
				// Already ended.
			}
		};
		const deadline = setTimeout(kill, options.timeoutMs ?? 60_000);
		child.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_PACK_BYTES) kill();
			else chunks.push(chunk);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-4_000);
		});
		child.on("error", (error) => {
			clearTimeout(deadline);
			fail(error);
		});
		child.on("close", (status) => {
			clearTimeout(deadline);
			done({
				status: size > MAX_PACK_BYTES ? null : status,
				stdout: Buffer.concat(chunks),
				stderr: size > MAX_PACK_BYTES ? "too much data" : stderr,
			});
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

/** Runs the runner's own Git on the checkout without any program the checkout names. */
export async function runnerGit(checkout: string, args: string[]) {
	const ran = await laneCommand(
		REAL_GIT,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			"-C",
			checkout,
			...args,
		],
		{ timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: runnerGitEnv() },
	);
	if (ran.status !== 0)
		throw new Error(
			`Git could not read the checkout: ${(ran.stderr || ran.error?.message || "unknown error").trim().slice(0, 500)}`,
		);
	return ran.stdout.trim();
}

function runnerGitEnv(): NodeJS.ProcessEnv {
	return {
		HOME: process.env.HOME,
		PATH: "/usr/bin:/bin",
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
	};
}

/** What the sandbox needs to know about the checkout's Git data. */
export async function readCheckoutGit(checkout: string) {
	const [gitFolder, common, hooksPath] = await Promise.all([
		runnerGit(checkout, ["rev-parse", "--absolute-git-dir"]),
		runnerGit(checkout, [
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
		]),
		laneCommand(
			REAL_GIT,
			["-C", checkout, "config", "--get", "core.hooksPath"],
			{ timeout: 20_000, env: runnerGitEnv() },
		).then(({ stdout }) => stdout.trim()),
	]);
	const hooks = hooksPath && resolve(checkout, hooksPath);
	const inside = hooks && relative(checkout, hooks);
	if (hooks && (await realpath(hooks).catch(() => hooks)) !== hooks)
		throw new Error(
			"The checkout's hook folder is a link, so it cannot be protected",
		);
	return {
		gitFolder,
		common,
		objects: await gitObjectFolders(join(common, "objects")),
		/** The checkout's hook folder: the runner's Git runs those files. */
		hooks:
			inside && !inside.startsWith("..") && !isAbsolute(inside)
				? hooks
				: undefined,
	};
}

/**
 * Makes the private Git folder and the programs the sandbox starts. Runs once,
 * before the first command, while nothing of the tedi's can be running yet.
 */
export async function prepareAttemptGit(
	directory: string,
	checkout: string,
	git: Awaited<ReturnType<typeof readCheckoutGit>>,
	bun?: string,
) {
	const bin = attemptPrograms(directory);
	const temp = attemptTemp(directory);
	const privateGit = attemptGitDirectory(directory);
	await mkdir(bin, { mode: 0o700 });
	await mkdir(temp, { mode: 0o700 });
	await writeFile(join(bin, "git"), gitProgram(checkout, privateGit), {
		mode: 0o500,
	});
	if (bun)
		for (const name of ["bun", "bunx", "node"])
			await symlink(bun, join(bin, name));
	for (const folder of ["objects/info", "objects/pack", "refs/heads", "info"])
		await mkdir(join(privateGit, folder), { recursive: true });
	const head = await runnerGit(checkout, ["rev-parse", "HEAD"]);
	const settings = await Promise.all(
		[
			"user.name",
			"user.email",
			"core.ignorecase",
			"core.precomposeunicode",
		].map(async (name) => {
			const { stdout } = await laneCommand(
				REAL_GIT,
				["-C", checkout, "config", "--get", name],
				{ timeout: 20_000, env: runnerGitEnv() },
			);
			return [name, stdout.trim()] as const;
		}),
	);
	const config = [
		"[core]",
		"\trepositoryformatversion = 0",
		"\tbare = false",
		...(git.hooks
			? [`\thooksPath = ${JSON.stringify(relative(checkout, git.hooks))}`]
			: []),
		...settings
			.filter(([, value]) => value)
			.map(([name, value]) => {
				const [section, key] = name.split(".");
				return `[${section}]\n\t${key} = ${JSON.stringify(value)}`;
			}),
		"[gc]\n\tauto = 0",
		"[maintenance]\n\tauto = false",
	].join("\n");
	await writeFile(join(privateGit, "config"), `${config}\n`);
	await writeFile(
		join(privateGit, "objects/info/alternates"),
		`${git.objects.join("\n")}\n`,
	);
	await writeFile(join(privateGit, "HEAD"), `${head}\n`);
	const main = await runnerGit(checkout, [
		"for-each-ref",
		"--format=%(objectname) %(refname)",
		"refs/remotes/origin/main",
	]);
	if (main) await writeFile(join(privateGit, "packed-refs"), `${main}\n`);
	for (const [from, to] of [
		[join(git.gitFolder, "index"), "index"],
		[join(git.common, "info", "exclude"), "info/exclude"],
	] as const)
		await copyFile(from, join(privateGit, to)).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			},
		);
	await writeFile(join(directory, "git-head"), head);
}

/** Brings a commit the runner or an approved command made into the private folder. */
export async function refreshAttemptGit(
	directory: string,
	checkout: string,
	run: SandboxedRun,
) {
	const head = await runnerGit(checkout, ["rev-parse", "HEAD"]);
	const known = await readFile(join(directory, "git-head"), "utf8");
	if (head === known) return;
	for (const args of [
		["update-ref", "--no-deref", "HEAD", head],
		["read-tree", head],
	]) {
		const ran = await run(["git", ...args]);
		if (ran.status !== 0)
			throw new Error(
				`The checkout moved to ${head.slice(0, 9)} and the tedi's Git copy could not follow: ${ran.stderr.trim()}`,
			);
	}
	await writeFile(join(directory, "git-head"), head);
}

/** True for a path that is, holds or leads to a folder only the runner may change. */
export function protectedCheckoutPath(path: string, hookFolder?: string) {
	const name = path.toLowerCase();
	const hooks = hookFolder?.toLowerCase();
	return (
		name
			.split("/")
			.some((part) => part === "node_modules" || part === ".git") ||
		(hooks !== undefined &&
			(name === hooks ||
				name.startsWith(`${hooks}/`) ||
				hooks.startsWith(`${name}/`)))
	);
}

/**
 * A commit can hold a file its checkout never had. The runner's own Git would
 * write a hook from it and then start that hook, so such a commit stays out.
 */
async function refuseProtectedChanges(
	checkout: string,
	head: string,
	known: string,
	hooks?: string,
) {
	const main = await runnerGit(checkout, [
		"for-each-ref",
		"--format=%(objectname)",
		"refs/remotes/origin/main",
	]);
	// A merge shows only what differs from every parent; main is trusted.
	const changed = await runnerGit(checkout, [
		"log",
		"-c",
		"-z",
		"--format=",
		"--name-only",
		"--no-renames",
		"--root",
		head,
		`^${known}`,
		...(main ? [`^${main}`] : []),
	]);
	const found = changed
		.split(/[\0\n]/)
		.find(
			(path) =>
				path && protectedCheckoutPath(path, hooks && relative(checkout, hooks)),
		);
	if (found)
		throw new Error(
			`The commit was not taken over: it changes ${found}, which belongs to the runner`,
		);
}

/**
 * Moves the checkout's HEAD to the commit the last command left in the
 * private folder. The pack is made inside the sandbox and checked outside.
 */
export async function takeAttemptCommit(
	directory: string,
	checkout: string,
	run: SandboxedRun,
	hooks?: string,
): Promise<string | undefined> {
	const known = await readFile(join(directory, "git-head"), "utf8");
	const found = await run(["git", "rev-parse", "--verify", "HEAD^{commit}"]);
	const head = found.stdout.toString("latin1").trim();
	if (found.status !== 0 || !COMMIT.test(head))
		throw new Error(
			"The commit was not taken over: the tedi's Git copy has no readable HEAD",
		);
	if (head === known) return;
	const packed = await run(
		["git", "pack-objects", "--revs", "--stdout", "--thin", "-q"],
		`${head}\n^${known}\n`,
	);
	if (packed.status !== 0)
		throw new Error(
			`The commit was not taken over: ${packed.stderr.trim() || "packing failed"}`,
		);
	const indexed = await collectProgram(
		REAL_GIT,
		["-C", checkout, "index-pack", "--stdin", "--fix-thin", "--strict"],
		{ cwd: checkout, env: runnerGitEnv() },
		packed.stdout,
	);
	if (indexed.status !== 0)
		throw new Error(
			`The commit was not taken over: ${indexed.stderr.trim() || "the pack is not valid"}`,
		);
	// Every object the commit needs must be here before HEAD names it.
	await runnerGit(checkout, [
		"rev-list",
		"--objects",
		"--quiet",
		head,
		`^${known}`,
	]);
	await refuseProtectedChanges(checkout, head, known, hooks);
	await runnerGit(checkout, [
		"update-ref",
		"--no-deref",
		"-m",
		"commit: made by a tedi in its own checkout",
		"HEAD",
		head,
		known,
	]);
	await runnerGit(checkout, ["read-tree", head]);
	await writeFile(join(directory, "git-head"), head);
	return head;
}
