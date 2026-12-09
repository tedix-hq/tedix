import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { authorizePush } from "./push-authorization";
import { detachedGitEnv } from "../oss/git-env";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const workId = "11111111-1111-4111-8111-111111111111";
const principal = "22222222-2222-4222-8222-222222222222";
const org = "33333333-3333-4333-8333-333333333333";
const session = "codex:fixture-session";

function fixture(release = false, marker = release) {
	const root = mkdtempSync(join(tmpdir(), "push-authorization-"));
	roots.push(root);
	const repo = join(root, "repo");
	const remote = join(root, "remote.git");
	mkdirSync(repo);
	const env: NodeJS.ProcessEnv = {
		...detachedGitEnv(),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_COUNT: "0",
	};
	delete env.GIT_CONFIG_PARAMETERS;
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: repo,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.test");
	mkdirSync(join(repo, "packages/cli"), { recursive: true });
	writeFileSync(join(repo, "packages/cli/package.json"), '{"version":"1.0.0"}');
	git("add", ".");
	git("commit", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	git("init", "--bare", "-q", remote);
	git("remote", "add", "origin", remote);
	git("push", "-q", "origin", "HEAD:main");
	if (release)
		writeFileSync(
			join(repo, "packages/cli/package.json"),
			'{"version":"1.0.1"}',
		);
	else writeFileSync(join(repo, "source.txt"), "changed");
	git("add", ".");
	git(
		"commit",
		"-qm",
		`${release ? "chore(cli): release 1.0.1" : "fix behavior"}\n\nWork-Item: ${workId}\nAgent-Session: ${session}${marker ? `\nRelease-Work-Item: ${workId}` : ""}`,
	);
	const head = git("rev-parse", "HEAD");
	const auth = {
		wouldUse: "external-agent:fixture",
		storedLogin: { loginId: "fixture-user" },
		externalAgent: {
			configured: true,
			key: "fixture",
			principalId: principal,
			organizationId: org,
			currentSession: { externalSessionKey: session },
		},
	};
	const work = {
		id: workId,
		orgId: org,
		disposition: "accepted",
		workKind: release ? "operations" : "coding",
	};
	const attempt = {
		id: "44444444-4444-4444-8444-444444444444",
		runtimeState: "running",
		outcome: null as string | null,
		finishedAt: null as string | null,
		executorType: "external_agent",
		executorId: principal,
		externalSessionKey: session,
		expiresAt: new Date(Date.now() + 300_000).toISOString(),
	};
	const read = (args: string[]) =>
		args[0] === "auth"
			? auth
			: args[1] === "context"
				? work
				: { data: [attempt] };
	return {
		root,
		repo,
		remote,
		env,
		git,
		base,
		head,
		auth,
		work,
		attempt,
		read,
	};
}

describe.each(["ordinary", "stored-login", "release-main"])(
	"actual pre-push guard on disposable refs: %s",
	(path) => {
		const f = fixture(path.startsWith("release-"));
		if (path === "stored-login") f.auth.wouldUse = "stored-login";
		const { root, repo, git, env } = f;
		for (const file of [
			".githooks/pre-push",
			".githooks/pre-push-checks",
			"scripts/dev/push-gate-lock.py",
			"scripts/dev/push-authorization.ts",
			"scripts/oss/git-env.ts",
			"scripts/release/plan-cli-release.ts",
		]) {
			mkdirSync(dirname(join(repo, file)), { recursive: true });
			copyFileSync(new URL(`../../${file}`, import.meta.url), join(repo, file));
		}
		mkdirSync(join(repo, "scripts/ci"), { recursive: true });
		writeFileSync(
			join(repo, "scripts/ci/preflight-gates.mjs"),
			`import { copyFileSync } from 'node:fs';
if (process.env.EXPIRE_DURING_CHECK) {
  const dir = process.env.AUTH_FIXTURE;
  copyFileSync(dir + '/expired.json', dir + '/attempts.json');
}`,
		);
		const hook = join(repo, ".git/hooks/pre-push");
		writeFileSync(
			hook,
			"#!/bin/sh\nexec bash .githooks/pre-push origin https://github.com/tedix-hq/tedix.git\n",
		);
		chmodSync(hook, 0o755);
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "tedix"),
			String.raw`#!/bin/sh
printf '%s\t%s\n' "$1 $2 $3 $4" "$PWD" >> "$AUTH_CALLS"
case "$5 $6" in
  'auth status') reply=auth ;;
  'work context')
    if [ "$WORK_SCHEMA_ERROR" = 1 ]; then
      printf '%s\n' '{"message":"Reference not found: #/$defs/__schema0"}'
      exit 2
    fi
    reply=work
    ;;
  code\ *) reply=work ;;
  'work attempts') reply=attempts ;;
  *) exit 1 ;;
esac
IFS= read -r body < "$AUTH_FIXTURE/$reply.json"
printf '%s\n' "$body"
`,
		);
		chmodSync(join(bin, "tedix"), 0o755);
		const data = join(root, "responses");
		mkdirSync(data);
		const writeResponse = (name: string, body: unknown) =>
			writeFileSync(join(data, `${name}.json`), `${JSON.stringify(body)}\n`);
		writeResponse("auth", f.auth);
		writeResponse("work", f.work);
		const expired = { ...f.attempt, expiresAt: "2000-01-01T00:00:00Z" };
		writeResponse("expired", { data: [expired] });
		const calls = join(root, "calls");
		const runEnv = {
			...env,
			PATH: `${bin}:${process.env.PATH}`,
			AUTH_FIXTURE: data,
			AUTH_CALLS: calls,
			WORK_SCHEMA_ERROR: path === "ordinary" ? "1" : "0",
			TEDIX_PUSH_ORGANIZATION: "fixture-org",
			TEDIX_PUSH_WORKSPACE: "fixture-workspace",
		};
		const ref = "refs/heads/main";
		const remoteRef = () =>
			git(
				"--git-dir",
				f.remote,
				"for-each-ref",
				"--format=%(objectname)",
				ref,
			) || "absent";
		const before = remoteRef();
		test.each(["settled", "expired", "live"] as const)(
			"%s Attempt",
			(state) => {
				const attempt = {
					...f.attempt,
					...(state === "settled"
						? {
								runtimeState: "finished",
								outcome: "succeeded",
								finishedAt: new Date().toISOString(),
							}
						: state === "expired"
							? expired
							: {}),
				};
				writeResponse("attempts", { data: [attempt] });
				writeFileSync(calls, "");
				const result = spawnSync(
					"git",
					["push", "origin", `${f.head}:${ref}`],
					{
						cwd: repo,
						env: runEnv,
						encoding: "utf8",
					},
				);
				const after = remoteRef();
				if (after !== before) {
					const reset = before === "absent" ? ["-d", ref] : [ref, before];
					git("--git-dir", f.remote, "update-ref", ...reset);
				}
				expect(result.status, result.stderr).toBe(state === "live" ? 0 : 1);
				expect(after).toBe(state === "live" ? f.head : before);
				expect(result.stderr).toContain(
					state === "live" ? "authorized" : "live matching Work Attempt",
				);
				for (const line of readFileSync(calls, "utf8").trim().split("\n")) {
					const [selectors, cwd] = line.split("\t");
					expect(selectors).toBe(
						"--organization fixture-org --workspace fixture-workspace",
					);
					expect(cwd).toBeTruthy();
					expect(cwd).not.toBe(repo);
				}
			},
		);
		if (path === "release-main") return;
		test("refuses the push when the lease expires during checks", () => {
			writeResponse("attempts", { data: [f.attempt] });
			const result = spawnSync("git", ["push", "origin", "HEAD:main"], {
				cwd: repo,
				env: { ...runEnv, EXPIRE_DURING_CHECK: "1" },
				encoding: "utf8",
			});
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain("authorized");
			expect(result.stderr).toContain("live matching Work Attempt");
			expect(remoteRef()).toBe(before);
		});
	},
);

test("wrong Work, organization, holder or session cannot authorize a commit", () => {
	const f = fixture();
	const update = [{ ref: "refs/heads/main", before: f.base, after: f.head }];
	for (const [target, key, value] of [
		[f.work, "id", principal],
		[f.work, "orgId", principal],
		[f.work, "disposition", "completed"],
		[f.attempt, "externalSessionKey", "codex:other"],
		[f.auth.externalAgent.currentSession, "externalSessionKey", "codex:other"],
		[f.attempt, "executorId", org],
		[f.attempt, "outcome", "succeeded"],
		[f.attempt, "expiresAt", "invalid"],
	] as const) {
		const object = target as Record<string, unknown>;
		const old = object[key];
		object[key] = value;
		expect(() => authorizePush(f.repo, update, f.read)).toThrow(
			"live matching",
		);
		object[key] = old;
	}
	expect(() =>
		authorizePush(f.repo, update, () => {
			throw new Error("unavailable");
		}),
	).toThrow("unavailable");
	expect(() =>
		authorizePush(f.repo, update, (args) =>
			args[1] === "attempts" ? { data: [] } : f.read(args),
		),
	).toThrow("no current Attempt");
	f.auth.wouldUse = "stored-login:fixture";
	expect(() => authorizePush(f.repo, update, f.read)).toThrow(
		"external-agent credentials",
	);
});

test("CLI release commits need Work and marker; tags need a live release Attempt", () => {
	const f = fixture(true, false);
	expect(() =>
		authorizePush(
			f.repo,
			[{ ref: "refs/heads/main", before: f.base, after: f.head }],
			f.read,
		),
	).toThrow("Release-Work-Item");
	const marked = fixture(true);
	marked.work.workKind = "coding";
	expect(() =>
		authorizePush(
			marked.repo,
			[{ ref: "refs/heads/main", before: marked.base, after: marked.head }],
			marked.read,
		),
	).toThrow("dedicated operations Work");
	expect(() =>
		authorizePush(
			marked.repo,
			[{ ref: "refs/heads/main", before: marked.head, after: "0".repeat(40) }],
			marked.read,
		),
	).toThrow("deleting published refs");
});

test("stored-login fixes require attributable live Work and a known login", () => {
	const f = fixture();
	f.auth.wouldUse = "stored-login";
	const updates = [{ ref: "refs/heads/main", before: f.base, after: f.head }];
	expect(authorizePush(f.repo, updates, f.read)[0]).toContain(
		"authorized push",
	);
	f.attempt.externalSessionKey = "codex:other";
	expect(() => authorizePush(f.repo, updates, f.read)).toThrow(
		"live matching Work Attempt",
	);
	f.git(
		"commit",
		"--amend",
		"-qm",
		`fix behavior

Work-Item: ${workId}
Agent-Session: human:${workId}`,
	);
	updates[0]!.after = f.git("rev-parse", "HEAD");
	f.attempt.executorType = "human";
	f.attempt.executorId = f.auth.storedLogin.loginId;
	expect(authorizePush(f.repo, updates, f.read)[0]).toContain(
		"authorized push",
	);
	f.auth.storedLogin.loginId = "another-user";
	expect(() => authorizePush(f.repo, updates, f.read)).toThrow(
		"live matching Work Attempt",
	);
	f.auth.storedLogin.loginId = "";
	expect(() => authorizePush(f.repo, updates, f.read)).toThrow(
		"authenticated stored login",
	);
});

test("a cli-v tag on a certified commit without trailers needs the pusher's release Attempt", () => {
	const f = fixture();
	f.git("tag", "cli-v1.0.0", f.base);
	f.git("push", "-q", "origin", `${f.head}:main`);
	f.git("fetch", "-q", "origin");
	writeFileSync(join(f.repo, "packages/cli/x.ts"), "x");
	f.git("add", ".");
	f.git("commit", "-qm", "cli change\n\nWork-Item: " + workId);
	f.git("push", "-q", "origin", "HEAD:main");
	f.git("fetch", "-q", "origin");
	const after = f.git("rev-parse", "HEAD");
	const tag = (name: string, before = "0".repeat(40)) => [
		{ ref: `refs/tags/${name}`, before, after },
	];
	f.work.workKind = "operations";
	expect(
		authorizePush(f.repo, tag("cli-v1.0.1"), f.read, Date.now, workId)[0],
	).toContain("authorized CLI release");
	expect(() => authorizePush(f.repo, tag("cli-v1.0.1"), f.read)).toThrow(
		"TEDIX_RELEASE_WORK_ITEM",
	);
	expect(() =>
		authorizePush(f.repo, tag("cli-v1.0.5"), f.read, Date.now, workId),
	).toThrow("planned CLI release");
	expect(() =>
		authorizePush(f.repo, tag("cli-v1.0.1", f.base), f.read, Date.now, workId),
	).toThrow("rewriting release tags");
	f.work.workKind = "coding";
	expect(() =>
		authorizePush(f.repo, tag("cli-v1.0.1"), f.read, Date.now, workId),
	).toThrow("live release Attempt");
	f.work.workKind = "operations";
	f.attempt.externalSessionKey = "codex:other";
	expect(() =>
		authorizePush(f.repo, tag("cli-v1.0.1"), f.read, Date.now, workId),
	).toThrow("live release Attempt");
});
