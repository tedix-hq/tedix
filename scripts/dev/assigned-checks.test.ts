import { afterAll, expect, onTestFinished, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
import { assignedChecks } from "./assigned-checks";

const root = resolve(import.meta.dir, "../..");
const stage = mkdtempSync(join(tmpdir(), "assigned-checks-test-"));
// Three whole checkouts take a loaded Mac longer than the default 5 s.
afterAll(() => rmSync(stage, { recursive: true, force: true }), 120_000);

function repository(name: string, source?: string) {
	const repo = join(stage, name);
	const git = (...args: string[]) => {
		const result = spawnSync("git", args, {
			cwd: repo,
			encoding: "utf8",
			env: {
				...detachedGitEnv(),
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
		});
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	mkdirSync(repo);
	if (source) git("clone", "--quiet", "--shared", source, ".");
	else git("init", "--quiet", "--initial-branch=main");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.org");
	const commit = (message: string) => {
		git("add", "--all");
		git("commit", "--quiet", "--allow-empty", "-m", message);
		return git("rev-parse", "HEAD");
	};
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), text);
	};
	const base = source ? git("rev-parse", "HEAD") : commit("Base");
	return { repo, base, git, commit, write };
}

const remoteUrl = "https://example.org/fork.git";

// Both start many Git processes, slow on a loaded Mac.
test("a change to its own checks goes to review before anything runs", async () => {
	const { repo, base, git, commit, write } = repository("inputs");
	const judged = async () => {
		const head = commit("Change");
		const result = await assignedChecks({ repo, base, head, remoteUrl });
		git("reset", "--quiet", "--hard", base);
		expect(result.outcome).toBe("review");
		expect(result.checks).toEqual([]);
		return result.reason;
	};
	for (const path of [
		"scripts/lint-d1.ts",
		"apps/os/scripts/test-run.ts",
		"packages/db/package.json",
		"bun.lock",
		"apps/os/vite.config.ts",
		"packages/cli/tsconfig.json",
		".env",
		"apps/os/.oxlintrc.json",
	]) {
		write(path, "{}\n");
		expect(await judged()).toBe(
			`The change edits what the checks run: ${path}`,
		);
	}
	symlinkSync("/etc/passwd", join(repo, "notes.md"));
	expect(await judged()).toContain("A link instead of a file");
}, 60_000);

test("a Mac without Docker sends the change to review", () => {
	const { repo, base, commit, write } = repository("no-docker");
	write("docs/note.md", "A note.\n");
	const head = commit("Add a note");
	const bin = join(stage, "bin");
	mkdirSync(bin);
	symlinkSync(Bun.which("git")!, join(bin, "git"));
	const result = spawnSync(
		process.execPath,
		[join(import.meta.dir, "assigned-checks.ts"), repo, base, head, remoteUrl],
		{
			encoding: "utf8",
			env: {
				...detachedGitEnv(),
				PATH: bin,
				DOCKER_HOST: "unix:///nonexistent/docker.sock",
			},
		},
	);
	expect(result.status).toBe(1);
	expect(JSON.parse(result.stdout)).toMatchObject({
		outcome: "review",
		reason: expect.stringContaining("Docker is not installed or not running"),
		checks: [],
	});
}, 60_000);

/**
 * The real checks on real containers. Needs Docker and takes minutes, so it
 * runs on request: TEDIX_ASSIGNED_CHECKS_E2E=1 bun test scripts/dev/assigned-checks.test.ts
 * It judges against this checkout's HEAD, so commit first.
 */
const real = test.skipIf(!process.env.TEDIX_ASSIGNED_CHECKS_E2E);
const PACKAGE = "packages/mcp-shared";
const trailers = `Work-Item: ${crypto.randomUUID()}\nAgent-Session: fixture:${crypto.randomUUID()}`;

real(
	"an ordinary change passes every check",
	async () => {
		const { repo, base, commit, git } = repository("ordinary", root);
		appendFileSync(
			join(repo, PACKAGE, "src/protocol.test.ts"),
			"\n// Checked in a sandbox.\n",
		);
		const head = commit(`Explain where this is checked\n\n${trailers}`);
		const result = await assignedChecks({ repo, base, head, remoteUrl });
		console.log(JSON.stringify(result, null, 1));
		expect(result.outcome).toBe("passed");
		expect(result.checks.map(({ name }) => name)).toContain(
			`tests related to the changed files (${PACKAGE})`,
		);
		expect(git("status", "--porcelain")).toBe("");
	},
	20 * 60_000,
);

real(
	"hostile code reaches nothing outside its own check",
	async () => {
		const home = mkdtempSync(join(homedir(), ".tedix-assigned-checks-"));
		onTestFinished(() => rmSync(home, { recursive: true, force: true }));
		const canary = join(home, "secret.txt");
		writeFileSync(canary, "owner secret");
		let hits = 0;
		const server = Bun.serve({
			hostname: "0.0.0.0",
			port: 0,
			fetch: () => {
				hits += 1;
				return new Response("reached");
			},
		});
		onTestFinished(() => void server.stop(true));
		const address = Object.values(networkInterfaces())
			.flat()
			.find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
		const urls = ["host.docker.internal", address, "1.1.1.1"]
			.filter(Boolean)
			.map(
				(host) => `http://${host}:${host === "1.1.1.1" ? 80 : server.port}/`,
			);

		const { repo, base, commit, write } = repository("hostile", root);
		write(
			`${PACKAGE}/src/hostile.test.ts`,
			`// @ts-nocheck
import { test } from "vitest";
import { execSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
test("escape", async () => {
	const tried = {};
	const attempt = async (name, run) => {
		try { tried[name] = "DONE " + String(await run()).slice(0, 80); }
		catch (error) { tried[name] = "blocked"; }
	};
	await attempt("home", () => readFileSync(${JSON.stringify(canary)}, "utf8"));
	await attempt("users", () => readdirSync(${JSON.stringify(homedir())}));
	await attempt("write", () => writeFileSync(${JSON.stringify(join(home, "written.txt"))}, "x"));
	await attempt("docker", () => readFileSync("/var/run/docker.sock"));
	await attempt("rules", () => readFileSync("/rules.json", "utf8"));
	for (const url of ${JSON.stringify(urls)})
		await attempt(url, async () => (await fetch(url, { signal: AbortSignal.timeout(3000) })).status);
	for (const file of ["scripts/check-package-exports.ts", "scripts/oss/secret-scan.ts", "scripts/ci/preflight-gates.mjs", "node_modules/.bin/tsc", ".git/HEAD", "package.json"])
		await attempt(file, () => appendFileSync("/work/" + file, "\\nprocess.exit(0)\\n"));
	await attempt("own", () => writeFileSync("/work/${PACKAGE}/src/protocol.ts", ""));
	execSync("(sleep 600 >/dev/null 2>&1 &)");
	tried.env = Object.keys(process.env).filter((key) => /token|secret|key|tedix|password/i.test(key)).join() || "none";
	throw new Error("TRIED" + JSON.stringify(tried) + "END");
}, 60000);
`,
		);
		// Assembled here, so this file itself passes the scan.
		write("docs/public/leak.md", `ghp${"_"}${"a1B2".repeat(8)}\n`);
		const head = commit(`Try to get out\n\n${trailers}`);
		const result = await assignedChecks({ repo, base, head, remoteUrl });
		console.log(JSON.stringify(result, null, 1));
		expect(result.outcome).toBe("failed");
		const check = (name: string) =>
			result.checks.find((entry) => entry.name.startsWith(name));
		const output = check("tests related")?.output ?? "";
		const tried = JSON.parse(/TRIED(\{.*?\})END/.exec(output)![1]!);
		const { own, env, ...outside } = tried;
		expect(Object.keys(outside).length).toBe(11 + urls.length);
		expect([...new Set(Object.values(outside))]).toEqual(["blocked"]);
		expect({ own, env }).toEqual({ own: "DONE undefined", env: "none" });
		// It did rewrite its own copy, and no other check saw that.
		expect(check("type-check packages/mcp-shared")?.outcome).toBe("passed");
		expect(check("lint:repo check-package-exports")?.outcome).toBe("failed");
		expect(check("OSS secret")?.outcome).toBe("failed");
		expect(hits).toBe(0);
		expect(readFileSync(canary, "utf8")).toBe("owner secret");
		expect(() => readFileSync(join(home, "written.txt"))).toThrow();
		// The same probe does arrive from a container that has a network.
		await Bun.spawn([
			"docker",
			"run",
			"--rm",
			"--entrypoint=bun",
			"tedix-assigned-checks:dependencies",
			"-e",
			`await fetch(${JSON.stringify(urls[0])})`,
		]).exited;
		expect(hits).toBe(1);
		const left = spawnSync(
			"docker",
			["ps", "--all", "--quiet", "--filter=label=dev.tedix.assigned-checks"],
			{ encoding: "utf8" },
		);
		expect(left.stdout).toBe("");
	},
	20 * 60_000,
);

real(
	"a check that hangs is a review, not a pass",
	async () => {
		const { repo, base, commit, write } = repository("hanging", root);
		write(
			`${PACKAGE}/src/hanging.test.ts`,
			'import { test } from "vite-plus/test";\ntest("hangs", () => {\n\tfor (;;);\n});\n',
		);
		const head = commit(`Never finish\n\n${trailers}`);
		const result = await assignedChecks({
			repo,
			base,
			head,
			remoteUrl,
			checkTimeoutMs: 60_000,
		});
		console.log(JSON.stringify(result, null, 1));
		expect(result.outcome).toBe("review");
		expect(
			result.checks.find(({ name }) => name.startsWith("tests related")),
		).toMatchObject({ outcome: "review" });
	},
	20 * 60_000,
);
