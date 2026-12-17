/**
 * `tedix work rules <id>` — the organization's incident rules that apply to
 * one Work Item, for the maker to apply while verifying its own result.
 *
 * What the Work changed comes from the Git checkout (commits carrying its
 * `Work-Item:` trailer, commits not yet on origin/main, uncommitted edits) and
 * from `--path` (documents or files outside Git) and `--tool`. The API matches
 * them against every active rule in the organization and returns only the
 * ones that apply.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { cyan, dim, green } from "./format-colors";
import type { WorkContext } from "./work";
import { boardCall } from "./work-native";
import { resolveWorkItemId } from "./work-list-queries";
import { fail, ok } from "./work-render";

const MAX_CHANGES = 500;
const MAX_ADDED = 4000;
const TRAILER_SCAN = 500;

export interface WorkChange {
	path: string;
	added?: string;
}

function git(dir: string, args: string[]): string | undefined {
	const result = spawnSync("git", ["-C", dir, ...args], {
		encoding: "utf8",
		env: detachedGitEnv(),
		maxBuffer: 64 * 1024 * 1024,
		timeout: 20_000,
	});
	return !result.error && result.status === 0 ? result.stdout : undefined;
}

/** Added lines per file from `git show`/`git diff` output with `--unified=0`. */
export function addedLinesByPath(patch: string): Map<string, string> {
	const added = new Map<string, string>();
	let removedPath: string | undefined;
	let path: string | undefined;
	for (const line of patch.split("\n")) {
		if (line.startsWith("--- ")) {
			removedPath = line.startsWith("--- a/") ? line.slice(6) : undefined;
			path = undefined;
		} else if (line.startsWith("+++ ")) {
			path = line.startsWith("+++ b/") ? line.slice(6) : removedPath;
			if (path && !added.has(path)) added.set(path, "");
		} else if (path && line.startsWith("+")) {
			const text = added.get(path)!;
			if (text.length < MAX_ADDED)
				added.set(path, `${text}${line.slice(1)}\n`.slice(0, MAX_ADDED));
		}
	}
	return added;
}

/** What this Work changed in a Git checkout, or undefined outside one. */
export function gitWorkChanges(
	dir: string,
	workItemId: string,
): WorkChange[] | undefined {
	if (git(dir, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true")
		return undefined;
	const commits = new Set(
		[
			git(dir, [
				"log",
				`-${TRAILER_SCAN}`,
				"--format=%H",
				"--fixed-strings",
				`--grep=Work-Item: ${workItemId}`,
				"HEAD",
			]),
			git(dir, ["rev-list", "origin/main..HEAD"]),
		]
			.flatMap((out) => out?.split("\n") ?? [])
			.filter(Boolean),
	);
	const diffFlags = ["--unified=0", "--no-color", "--no-ext-diff"];
	const patches = [
		...[...commits].map((sha) =>
			git(dir, ["show", "--format=", ...diffFlags, sha]),
		),
		git(dir, ["diff", "HEAD", ...diffFlags]),
	];
	const changes = new Map<string, string>();
	for (const patch of patches)
		for (const [path, added] of addedLinesByPath(patch ?? ""))
			changes.set(
				path,
				`${changes.get(path) ?? ""}${added}`.slice(0, MAX_ADDED),
			);
	const root = git(dir, ["rev-parse", "--show-toplevel"])?.trim() ?? dir;
	for (const path of (
		git(dir, ["ls-files", "--others", "--exclude-standard"]) ?? ""
	)
		.split("\n")
		.filter(Boolean)) {
		if (changes.has(path)) continue;
		const file = join(root, path);
		let added = "";
		try {
			if (statSync(file).size <= 1024 * 1024)
				added = readFileSync(file, "utf8").slice(0, MAX_ADDED);
		} catch {
			// Unreadable or vanished: the path alone still counts.
		}
		changes.set(path, added);
	}
	return [...changes].map(([path, added]) => ({
		path,
		...(added ? { added } : {}),
	}));
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function renderRules(
	ctx: WorkContext,
	value: Record<string, unknown>,
	read: string,
) {
	const rules = Array.isArray(value.rules) ? value.rules.filter(isRecord) : [];
	const checked = typeof value.checked === "number" ? value.checked : 0;
	if (!rules.length) {
		console.log(
			`${green("No organization rule applies to this Work", ctx.color)} (${checked} active rules checked; ${read}).`,
		);
		return;
	}
	console.log(
		`${rules.length} of ${checked} organization rules apply to this Work (${read}). Apply each check before you hand it in and record the result on the Work:\n`,
	);
	rules.forEach((rule, index) => {
		const area = isRecord(rule.area) ? text(rule.area.name) : "";
		const reasons = Array.isArray(rule.reasons) ? rule.reasons.map(text) : [];
		const sources = (Array.isArray(rule.sources) ? rule.sources : [])
			.filter(isRecord)
			.map((source) =>
				[
					text(source.label),
					[text(source.ref), text(source.date)].filter(Boolean).join(", "),
				]
					.filter(Boolean)
					.join(" — "),
			);
		console.log(
			`${index + 1}. ${cyan(text(rule.appliesWhen), ctx.color)} ${dim(`[${area} · ${text(rule.id)}]`, ctx.color)}`,
		);
		console.log(`   Why: ${reasons.join("; ")}`);
		console.log(`   Check: ${text(rule.check)}`);
		if (sources.length) console.log(`   From: ${sources.join("; ")}`);
	});
}

export async function workRules(ctx: WorkContext, id: string): Promise<number> {
	if (!id) throw new Error("work rules requires a work item id");
	id = await resolveWorkItemId(ctx, id);
	const dir = resolve(ctx.work.changesFrom ?? process.cwd());
	if (ctx.work.changesFrom && !existsSync(dir))
		throw new Error(`--changes-from ${dir} does not exist`);
	const fromGit = gitWorkChanges(dir, id);
	if (ctx.work.changesFrom && !fromGit)
		throw new Error(`--changes-from ${dir} is not a Git checkout`);
	const changes = new Map(
		(fromGit ?? []).map((change) => [change.path, change]),
	);
	for (const path of ctx.work.paths ?? [])
		if (!changes.has(path)) changes.set(path, { path });
	const tools = ctx.work.tools ?? [];
	const call = await boardCall(ctx, "work.match_work_rules", {
		id,
		changes: [...changes.values()].slice(0, MAX_CHANGES),
		tools,
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not match organization rules for ${id}: ${call.error.message}`,
		);
	const read = [
		fromGit
			? `${fromGit.length} changed files in ${dir}`
			: "no Git checkout here",
		ctx.work.paths?.length ? `${ctx.work.paths.length} --path` : "",
		tools.length ? `${tools.length} --tool` : "",
		"and the Work text",
	]
		.filter(Boolean)
		.join(", ");
	const value = isRecord(call.value) ? call.value : {};
	return ok(ctx, { ...value, changesRead: changes.size }, () =>
		renderRules(ctx, value, read),
	);
}
