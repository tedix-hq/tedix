import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	appendFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
import { EDITOR_BUILDS } from "./push-rebase";

const SHAS = EDITOR_BUILDS[0]!;
const SHARED = "packages/document-model/src/shared.ts";
/** The real record and version code; only the bundling is faked. */
const REAL = [
	"apps/os/dev/office-editor-build.ts",
	"packages/api-contract/src/assets/office-editor-versions.ts",
];
const BUILD = `
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { assertOfficeEditorVersion, recordOfficeEditorVersion } from "../dev/office-editor-build";
const [name, check] = process.argv.slice(2);
const [editor, generated] = {
	doc: ["document", "../../${EDITOR_BUILDS[1]}"],
	sheet: ["sheet", "../../${EDITOR_BUILDS[2]}"],
	slides: ["presentation", "../../${EDITOR_BUILDS[3]}"],
}[name];
const source = (await readFile("src/" + name + ".ts", "utf8")) +
	await readFile("../../${SHARED}", "utf8");
if (source.includes("broken")) throw new Error("invalid editor source");
const sha256 = createHash("sha256").update(source).digest("hex");
const bundle = JSON.stringify({ sha256, source }) + "\\n";
if (check) {
	assertOfficeEditorVersion(editor, sha256);
	if ((await readFile(generated, "utf8")) !== bundle) throw new Error("stale");
} else {
	await recordOfficeEditorVersion(editor, sha256);
	await writeFile(generated, bundle);
}
`;

test("push refreshes editor builds and refuses source conflicts or broken builds", () => {
	const root = mkdtempSync(join(tmpdir(), "push-editors-"));
	const cwd = join(root, "work");
	const remote = join(root, "origin.git");
	const env = detachedGitEnv({ ...process.env, TEDIX_DEVIN_HEADLESS: "1" });
	env.TEDIX_PUSH_QUEUE_SNAPSHOT = "test";
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			env,
			encoding: "utf8",
			stdio: "pipe",
		}).trim();
	const write = (file: string, data: string) => {
		const path = join(cwd, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, data);
	};
	const generate = (editor: string, ...args: string[]) =>
		spawnSync(
			process.execPath,
			["run", "--cwd", "apps/os", `${editor}:${args[0] ?? "generate"}`],
			{ cwd, env, encoding: "utf8" },
		);
	const source = (first: string, last: string) =>
		`${first}\n${"same\n".repeat(20)}${last}\n`;
	/** A session's commit on the shared base: its edit plus its own build. */
	const lane = (base: string, editor: string, first: string, last: string) => {
		git("switch", "--quiet", "--detach", base);
		write(`apps/os/src/${editor}.ts`, source(first, last));
		expect(generate(editor).status).toBe(0);
		git("add", ".");
		git("commit", "-m", `Change ${editor} to ${first} ${last}`);
		return git("rev-parse", "HEAD");
	};
	const published: Record<string, Record<string, string>>[] = [];
	const shas = () =>
		JSON.parse(git("--git-dir", remote, "show", `main:${SHAS}`));
	const push = (head: string) => {
		git("switch", "--quiet", "--detach", head);
		return spawnSync(
			process.execPath,
			[join(import.meta.dir, "push-queue.ts")],
			{ cwd, env, encoding: "utf8" },
		);
	};
	try {
		mkdirSync(cwd);
		git("init", "--bare", remote);
		git("init", "-b", "main");
		appendFileSync(
			join(cwd, ".git", "config"),
			`[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\thooksPath = .git/hooks\n[remote "origin"]\n\turl = "${remote}"\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
		);
		for (const file of REAL) {
			mkdirSync(dirname(join(cwd, file)), { recursive: true });
			cpSync(resolve(import.meta.dir, "../..", file), join(cwd, file));
		}
		write("apps/os/scripts/build.ts", BUILD);
		write(
			"apps/os/package.json",
			JSON.stringify({
				scripts: Object.fromEntries(
					["doc", "sheet", "slides"].flatMap((editor) => [
						[`${editor}:generate`, `bun scripts/build.ts ${editor}`],
						[`${editor}:check`, `bun scripts/build.ts ${editor} --check`],
					]),
				),
			}),
		);
		write(
			SHAS,
			JSON.stringify({
				document: { 1: "0" },
				sheet: { 1: "0" },
				presentation: { 1: "0" },
			}),
		);
		write(SHARED, "shared source\n");
		for (const [index, editor] of ["doc", "sheet", "slides"].entries()) {
			write(EDITOR_BUILDS[index + 1]!, "");
			write(`apps/os/src/${editor}.ts`, source("first", "last"));
			expect(generate(editor).status).toBe(0);
		}
		git("add", ".");
		git("commit", "-m", "Base");
		git("push", remote, "HEAD:main");
		git("fetch", "--quiet", "origin");
		const base = git("rev-parse", "HEAD");
		published.push(shas());

		const doc = lane(base, "doc", "FIRST", "last");
		const sheet = lane(base, "sheet", "FIRST", "last");
		const docElsewhere = lane(base, "doc", "first", "LAST");
		const docSameLine = lane(base, "doc", "OTHER", "last");

		for (const head of [doc, sheet, docElsewhere]) {
			const result = push(head);
			expect(result.status, result.stdout + result.stderr).toBe(0);
			published.push(shas());
			// Main's records match main's sources after every landing.
			for (const editor of ["doc", "sheet", "slides"])
				expect(generate(editor, "check").status).toBe(0);
			expect(git("status", "--porcelain")).toBe("");
		}
		const main = git("--git-dir", remote, "rev-parse", "main");
		expect(git("show", `${main}:apps/os/src/doc.ts`)).toBe(
			source("FIRST", "LAST").trim(),
		);
		expect(git("log", "-1", "--format=%s", main)).toBe(
			"Change doc to first LAST",
		);
		expect(Object.keys(shas().document)).toEqual(["1", "2", "3", "4"]);
		expect(Object.keys(shas().sheet)).toEqual(["1", "2", "3"]);
		// Every build that was ever on main is still recorded under its version.
		for (const earlier of published)
			for (const [editor, builds] of Object.entries(earlier))
				expect(shas()[editor]).toMatchObject(builds);

		const refused = push(docSameLine);
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain("conflict");
		expect(git("--git-dir", remote, "rev-parse", "main")).toBe(main);
		expect(git("rev-parse", "HEAD")).toBe(docSameLine);
		expect(git("status", "--porcelain")).toBe("");
		expect(readFileSync(join(cwd, "apps/os/src/doc.ts"), "utf8")).toBe(
			source("OTHER", "last"),
		);

		// All three builds are stale without any generated-file conflict.
		git("switch", "--quiet", "--detach", main);
		write(SHARED, "edited shared source\n");
		git("add", SHARED);
		git(
			"commit",
			"-m",
			"Edit shared source\n\nWork-Item: example\nAgent-Session: example",
		);
		const sharedEdit = git("rev-parse", "HEAD");
		for (const editor of ["doc", "sheet", "slides"])
			expect(generate(editor, "check").status).not.toBe(0);
		writeFileSync(
			join(cwd, ".git/hooks/pre-push"),
			`#!/bin/sh\nfor editor in doc sheet slides; do bun run --cwd apps/os "$editor:check" || exit 1; done\n`,
			{ mode: 0o755 },
		);
		const repaired = push(sharedEdit);
		expect(repaired.status, repaired.stdout + repaired.stderr).toBe(0);
		const repairedHead = git("--git-dir", remote, "rev-parse", "main");
		expect(git("rev-parse", `${repairedHead}^`)).toBe(main);
		expect(git("log", "-1", "--format=%B", repairedHead)).toBe(
			git("log", "-1", "--format=%B", sharedEdit),
		);
		expect(
			git("diff", "--name-only", sharedEdit, repairedHead).split("\n"),
		).toEqual([...EDITOR_BUILDS].sort());
		expect(git("status", "--porcelain")).toBe("");

		// Doc rebuilds before Slides fails. Neither the commit nor the checkout
		// should keep that partial rebuild.
		write(SHARED, "another shared source\n");
		write("apps/os/src/slides.ts", "broken\n");
		git("commit", "-am", "Break the Slides build");
		const broken = git("rev-parse", "HEAD");
		const failedBuild = push(broken);
		expect(failedBuild.status).toBe(1);
		expect(failedBuild.stderr).toContain(
			"the slides editor could not be rebuilt",
		);
		expect(git("rev-parse", "HEAD")).toBe(broken);
		expect(git("--git-dir", remote, "rev-parse", "main")).toBe(repairedHead);
		expect(git("status", "--porcelain")).toBe("");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 60_000);
