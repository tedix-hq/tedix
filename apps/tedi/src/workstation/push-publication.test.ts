import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
} from "vite-plus/test";
import {
	commandMayPush,
	pushPublicationProof,
	scopedArtifactsPublicationRemote,
	workstationCommandWithPushPublication,
} from "./push-publication";
const quote = (value: string) => `'${value.replace(/'/g, "'\"'\"'")}'`;
const fixtureDirectories: string[] = [];
let seed: { directory: string; repo: string; remote: string } | undefined;
beforeAll(() => {
	seed = fixture();
	// The seed outlives the per-test copies.
	fixtureDirectories.pop();
});
afterAll(() => {
	if (seed) rmSync(seed.directory, { recursive: true, force: true });
});
afterEach(() => {
	for (const directory of fixtureDirectories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});
function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "tedix-publication-test-"));
	fixtureDirectories.push(directory);
	const repo = join(directory, "repo"),
		remote = join(directory, "remote.git");
	const env = {
		...(Object.fromEntries(
			Object.entries(process.env).filter(
				([key]) =>
					!key.startsWith("GIT_") &&
					!key.startsWith("TEDIX_COMMIT_") &&
					!key.startsWith("TEDIX_PUSH_"),
			),
		) as NodeJS.ProcessEnv),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Publication Fixture",
		GIT_AUTHOR_EMAIL: "publication-fixture@tedix.tech",
		GIT_COMMITTER_NAME: "Publication Fixture",
		GIT_COMMITTER_EMAIL: "publication-fixture@tedix.tech",
	};
	mkdirSync(repo);
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: repo,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	const head = () => git("rev-parse", "HEAD");
	if (seed) {
		cpSync(seed.repo, repo, { recursive: true });
		cpSync(seed.remote, remote, { recursive: true });
		git("remote", "set-url", "origin", remote);
	} else {
		git("init", "-b", "main");
		git("init", "--bare", remote);
		writeFileSync(join(repo, "initial"), "initial\n");
		git("add", ".");
		git("commit", "-m", "initial");
		git("remote", "add", "origin", remote);
		git("push", "-u", "origin", "main");
		git("config", "tedix.preparedStartSha", head());
	}
	const commit = (file = "change", content = "changed\n") => {
		writeFileSync(join(repo, file), content);
		git("add", file);
		git("commit", "-m", file);
		return head();
	};
	const run = async (
		command: string,
		options?: Parameters<typeof workstationCommandWithPushPublication>[1],
	) => {
		const script = await workstationCommandWithPushPublication(
			command,
			options,
		);
		const result = spawnSync("bash", ["-c", script], {
			cwd: repo,
			env,
			encoding: "utf8",
			timeout: 30000,
		});
		return { ...result, proof: pushPublicationProof(result.stdout) };
	};
	const installHook = (body: string) => {
		mkdirSync(join(repo, ".githooks"));
		writeFileSync(join(repo, ".githooks/pre-push"), `#!/bin/sh\n${body}\n`, {
			mode: 0o755,
		});
		git("config", "tedix.workstationCheckout", "true");
		git("config", "core.hooksPath", ".githooks");
	};
	return { directory, repo, remote, git, head, commit, run, installHook };
}
describe("actual Git publication observation", () => {
	it("derives an exempt remote only from admitted shell scope and an exact Artifacts path", () => {
		const input = {
			preparation: "shell" as const,
			workItemId: "work-1",
			attemptId: "attempt-1",
			repository: {
				host: `${"a".repeat(32)}.artifacts.cloudflare.net`,
				path: "/git/tedix-prod/cms-theme-tedix-landing.git",
			},
		};
		expect(scopedArtifactsPublicationRemote(input)).toBe(
			`https://${input.repository.host}${input.repository.path}`,
		);
		expect(
			scopedArtifactsPublicationRemote({ ...input, preparation: "repository" }),
		).toBeNull();
		expect(
			scopedArtifactsPublicationRemote({ ...input, attemptId: null }),
		).toBeNull();
		expect(
			scopedArtifactsPublicationRemote({
				...input,
				repository: {
					...input.repository,
					path: "/git/tedix-prod/../repo.git",
				},
			}),
		).toBeNull();
	});
	it("stages and commits before pushing, then writes the receipt after user output", async () => {
		const f = fixture();
		f.installHook("exit 0");
		writeFileSync(join(f.repo, "change"), "new contribution\n");
		const result = await f.run(
			"test -s change && git add change && git diff --cached --check && git commit -m 'combined contribution' && git push origin HEAD:refs/heads/combined && printf 'after push\\n'",
		);
		const sha = f.head();
		expect(result.status, result.stderr).toBe(0);
		expect(result.proof).toMatchObject({
			status: "pushed",
			observations: [
				{
					remote: f.remote,
					sourceSha: sha,
					observedSha: sha,
					ref: "refs/heads/combined",
				},
			],
		});
		expect(result.stdout).toContain("after push\n\nTEDIX_PUBLICATION_BEGIN\n");
		expect(result.stdout.endsWith("TEDIX_PUBLICATION_END\n")).toBe(true);
	});
	it("uses non-HEAD source and multiple refs with repository global options", async () => {
		const f = fixture(),
			sha = f.commit();
		f.git("branch", "source");
		f.commit("later");
		const r = await f.run(
			`git -C ${quote(f.repo)} --git-dir .git --work-tree=. push origin source:refs/heads/one source:refs/heads/two`,
		);
		expect(r.proof.status, r.stdout + r.stderr).toBe("pushed");
		expect(
			r.proof.observations.map((x) => [x.ref, x.sourceSha, x.observedSha]),
		).toEqual([
			["refs/heads/one", sha, sha],
			["refs/heads/two", sha, sha],
		]);
	});
	it("observes actual push URL independently from fetch URL", async () => {
		const f = fixture(),
			other = join(f.directory, "other.git");
		f.git("init", "--bare", other);
		f.git("remote", "set-url", "--push", "origin", other);
		f.commit();
		const r = await f.run("git push origin HEAD:refs/heads/feature");
		expect(r.proof.status).toBe("pushed");
		expect(r.proof.observations[0]?.remote).toBe(other);
	});
	it("records empty-content commits without treating diff files as hooks", async () => {
		const f = fixture();
		f.git("commit", "--allow-empty", "-m", "empty change");
		const result = await f.run("git push origin HEAD:refs/heads/empty");
		expect(result.proof.status, result.stderr).toBe("pushed");
	});
	it("preserves partial per-ref results", async () => {
		const f = fixture();
		f.commit();
		writeFileSync(
			join(f.remote, "hooks/update"),
			'#!/bin/sh\n[ "$1" != refs/heads/rejected ]\n',
			{ mode: 0o755 },
		);
		const r = await f.run(
			"git push origin HEAD:refs/heads/accepted HEAD:refs/heads/rejected; true",
		);
		expect(r.proof.status).toBe("partial");
		expect(r.proof.observations.map((x) => [x.ref, x.status])).toEqual([
			["refs/heads/accepted", "observed"],
			["refs/heads/rejected", "different"],
		]);
	});
	it("observes an unchanged push", async () => {
		const f = fixture();
		expect((await f.run("git push origin main")).proof.status).toBe(
			"unchanged",
		);
	});
	it.each([
		"git push --dry-run origin HEAD:refs/heads/dry",
		"git push -qn origin HEAD:refs/heads/dry",
	])("observes a dry-run without publishing: %s", async (command) => {
		const f = fixture();
		f.commit();
		expect((await f.run(command)).proof.status).toBe("dry_run");
		expect(f.git("ls-remote", "origin", "refs/heads/dry")).toBe("");
	});
	it.each([
		"bash <<'SCRIPT'\ngit push origin HEAD:refs/heads/feature\nSCRIPT",
		"exec git push origin HEAD:refs/heads/feature",
	])("observes nested or wrapped command: %s", async (command) => {
		const f = fixture();
		f.commit();
		const r = await f.run(command);
		expect(r.status, r.stderr).toBe(0);
		expect(r.proof.status, r.stdout).toBe("pushed");
	});
	it("keeps the canonical hook under an audited bypass and cleans up a masked failure", async () => {
		const f = fixture();
		const sha = f.commit("package.json", "{}\n");
		const wrapperPath = join(f.directory, "wrapper-path");
		f.installHook(
			`cat > hook-input\ngit config --get core.hooksPath > hook-config\ngit config --get sample.value > user-config\nexit 23`,
		);
		const r = await f.run(
			`command -v git > ${quote(wrapperPath)}; git -c sample.value=preserved push origin HEAD:refs/heads/feature; true`,
			{ bypassReason: "independent operator approval" },
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(
			"TEDIX_PUSH_GUARD_BYPASS=independent operator approval",
		);
		expect(readFileSync(join(f.repo, "hook-input"), "utf8")).toBe(
			`HEAD ${sha} refs/heads/feature ${"0".repeat(40)}\n`,
		);
		expect(r.proof.status).toBe("failed");
		expect(readFileSync(join(f.repo, "hook-config"), "utf8")).toBe(
			".githooks\n",
		);
		expect(readFileSync(join(f.repo, "user-config"), "utf8")).toBe(
			"preserved\n",
		);
		expect(f.git("ls-remote", "origin", "refs/heads/feature")).toBe("");
		expect(existsSync(readFileSync(wrapperPath, "utf8").trim())).toBe(false);
	});
	it("refuses conflicting hook configuration before any push", async () => {
		const f = fixture();
		f.commit();
		f.installHook("exit 0");
		const result = await f.run(
			"git -c core.hooksPath=/dev/null push origin HEAD:refs/heads/feature",
		);
		expect(result.status).not.toBe(0);
		expect(result.stdout).toContain(
			"TEDIX_PUSH_GUARD=conflicting_hook_override",
		);
		expect(f.git("ls-remote", "origin", "refs/heads/feature")).toBe("");
	});
	it("admits over50 changed paths", async () => {
		const f = fixture();
		for (let i = 0; i < 60; i++)
			writeFileSync(join(f.repo, `file-${i}`), "data\n");
		f.git("add", ".");
		f.git("commit", "-m", "many files");
		expect(
			(await f.run("git push origin HEAD:refs/heads/feature")).proof.status,
		).toBe("pushed");
	});
	it("checks Git-quoted protected paths in the actual source instead of HEAD", async () => {
		const f = fixture();
		mkdirSync(join(f.repo, "café"));
		f.commit("café/package.json", "{}\n");
		f.git("branch", "protected");
		f.git("switch", "-c", "safe", "origin/main");
		f.commit("safe");
		const r = await f.run("git push origin protected:refs/heads/feature");
		expect(r.stdout).toContain("TEDIX_PUSH_GUARD=protected_path");
		expect(r.proof.status).toBe("failed");
	});
	it("exempts protected theme files only for the exact trusted Artifacts remote", async () => {
		const f = fixture();
		const sha = f.commit("package.json", "{}\n");
		const push = "git push origin HEAD:refs/heads/theme";
		const denied = await f.run(push, {
			protectedPathExemptRemote: `${f.remote}-other`,
		});
		expect(denied.stdout).toContain("TEDIX_PUSH_GUARD=protected_path");
		expect(f.git("ls-remote", "origin", "refs/heads/theme")).toBe("");
		const allowed = await f.run(push, { protectedPathExemptRemote: f.remote });
		expect(allowed.proof).toMatchObject({
			status: "pushed",
			observations: [{ sourceSha: sha, observedSha: sha }],
		});
	});
});
describe("receipt parsing", () => {
	it("rejects retired or incomplete markers", () => {
		for (const x of [
			undefined,
			`TEDIX_PUSHED_COMMIT=${"a".repeat(40)}\n`,
			"\nTEDIX_PUBLICATION_BEGIN\n",
			"TEDIX_PUBLICATION_END\n",
		])
			expect(pushPublicationProof(x).status).toBe("unknown");
	});
	it("classifies submitted push text without parsing the shell program", () => {
		expect(commandMayPush("bun run push; printf done")).toBe(true);
		expect(commandMayPush("bun run push:preview")).toBe(false);
		expect(commandMayPush("g'it' p\"ush\" origin feature")).toBe(true);
	});
	it("observes publication through the declared Bun push script", async () => {
		const f = fixture(),
			sha = f.commit();
		writeFileSync(
			join(f.repo, "package.json"),
			JSON.stringify({
				scripts: { push: "git push origin HEAD:refs/heads/bun-script" },
			}),
		);
		const result = await f.run("bun run push");
		expect(result.proof).toMatchObject({
			status: "pushed",
			observations: [{ observedSha: sha, ref: "refs/heads/bun-script" }],
		});
	});
	it("keeps forbidden push options guarded inside a Bun script", async () => {
		const f = fixture();
		f.commit();
		writeFileSync(
			join(f.repo, "package.json"),
			JSON.stringify({
				scripts: {
					push: "git push --force origin HEAD:refs/heads/bun-forbidden",
				},
			}),
		);
		const result = await f.run("bun run push");
		expect(result.status).not.toBe(0);
		expect(result.stdout).toContain("TEDIX_PUSH_GUARD=forbidden_");
		expect(f.git("ls-remote", "origin", "refs/heads/bun-forbidden")).toBe("");
	});
	it("reports visible push text that executes no push as not applicable", async () => {
		const f = fixture();
		const result = await f.run("printf 'git push origin main\\n'");
		expect(result.status, result.stderr).toBe(0);
		expect(result.proof).toEqual({
			status: "not_applicable",
			observations: [],
		});
	});
	it.each([
		"git push --force origin main",
		"git push --force-with-l=refs/heads/main origin main",
		"git push --delete origin main",
		"git push --no-verify origin main",
		"git push -- origin +HEAD:refs/heads/feature",
		"git push origin :refs/heads/main",
	])(
		"rejects dangerous push arguments at execution time: %s",
		async (command) => {
			const f = fixture();
			const originalRefs = f.git("ls-remote", "--heads", "origin");
			f.commit();
			const result = await f.run(command);
			expect(result.status).toBe(64);
			expect(result.stdout).toContain("TEDIX_PUSH_GUARD=forbidden_");
			expect(f.git("ls-remote", "--heads", "origin")).toBe(originalRefs);
		},
	);
	it("guards a push preceded by an unrecognized Git global option", async () => {
		const f = fixture();
		const result = await f.run("git --unknown-global-option push origin main");
		expect(result.status).toBe(64);
		expect(result.stdout).toContain("TEDIX_PUSH_GUARD=unknown_global_option");
	});
	it("fails closed when runtime expansion hides a push", async () => {
		const f = fixture();
		const result = await f.run("action=push; git $action origin main", {
			allowPush: false,
		});
		expect(result.status).toBe(64);
		expect(result.stdout).toContain("TEDIX_PUSH_GUARD=undeclared_push");
		expect(result.stdout).toContain(
			"The push must be visible in the command submitted to the computer.",
		);
	});
});
