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
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { authorizePush, checkQueuedLane } from "./push-authorization";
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

function fixture() {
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
	writeFileSync(join(repo, "source.txt"), "changed");
	git("add", ".");
	git(
		"commit",
		"-qm",
		`fix behavior\n\nWork-Item: ${workId}\nAgent-Session: ${session}`,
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
		workKind: "coding",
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
		args[0] === "auth" ? auth : { work, attempts: [attempt] };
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

describe.each(["ordinary", "stored-login"])(
	"actual pre-push guard on disposable refs: %s",
	(path) => {
		const f = fixture();
		if (path === "stored-login") f.auth.wouldUse = "stored-login";
		const { root, repo, git, env } = f;
		for (const file of [
			".githooks/pre-push",
			".githooks/pre-push-checks",
			"scripts/dev/push-gate-lock.py",
			"scripts/dev/push-authorization.ts",
			"scripts/dev/push-timeout.py",
			"scripts/dev/push-timeout.ts",
			"scripts/oss/git-env.ts",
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
printf '%s\t%s\t%s\n' "$1 $2 $3 $4" "$PWD" "$5" >> "$AUTH_CALLS"
case "$5 $6" in
  'auth status') reply=auth ;;
  code\ *)
    if [ "$WORK_READ_RESET" = 1 ]; then
      echo 'ECONNRESET: The socket connection was closed unexpectedly' >&2
      exit 1
    fi
    reply=attempts
    ;;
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
		const expired = { ...f.attempt, expiresAt: "2000-01-01T00:00:00Z" };
		writeResponse("expired", { work: f.work, attempts: [expired] });
		const calls = join(root, "calls");
		const runEnv = {
			...env,
			PATH: `${bin}:${process.env.PATH}`,
			AUTH_FIXTURE: data,
			AUTH_CALLS: calls,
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
		test.each(["settled", "expired", "live", "unavailable"] as const)(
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
				writeResponse("attempts", { work: f.work, attempts: [attempt] });
				writeFileSync(calls, "");
				const result = spawnSync(
					"git",
					["push", "origin", `${f.head}:${ref}`],
					{
						cwd: repo,
						env: {
							...runEnv,
							WORK_READ_RESET: state === "unavailable" ? "1" : "0",
						},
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
				if (state === "unavailable") {
					expect(result.stderr).toContain(
						'pre-push-verdict: {"kind":"infrastructure","gate":"Work authorization","timedOut":true}',
					);
					expect(result.stderr).not.toContain("Work authorization refused");
				} else {
					expect(result.stderr).toContain(
						state === "live" ? "authorized" : "live matching Work Attempt",
					);
				}
				const callsMade = readFileSync(calls, "utf8").trim().split("\n");
				expect(
					callsMade.filter((line) => line.endsWith("\tcode")),
				).toHaveLength(state === "live" ? 2 : 1);
				for (const line of callsMade) {
					const [selectors, cwd] = line.split("\t");
					expect(selectors).toBe(
						"--organization fixture-org --workspace fixture-workspace",
					);
					expect(cwd).toBeTruthy();
					expect(cwd).not.toBe(repo);
				}
			},
		);
		test("refuses the push when the lease expires during checks", () => {
			writeResponse("attempts", { work: f.work, attempts: [f.attempt] });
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

test("a dropped peer socket identifies the deferred commit without a train-wide timeout", async () => {
	const { root, repo, git, head, base, env } = fixture();
	git("config", "tedix.pushOrganization", "fixture-org");
	git("config", "tedix.pushWorkspace", "fixture-workspace");
	const candidate = join(repo, ".worktrees", "push-train-fixture");
	git("worktree", "add", "--detach", candidate, head);
	const common = join(repo, ".git");
	const peer = `2-${process.pid}`;
	const authSocket = join(root, `auth-${process.pid}.sock`);
	mkdirSync(join(common, "push-queue"));
	writeFileSync(
		join(common, "push-queue", peer),
		JSON.stringify({ head, branch: null, agentSession: session, authSocket }),
	);
	writeFileSync(
		join(common, "push-queue.lock"),
		JSON.stringify({ train: true, lanes: ["1-1", peer], pid: process.pid }),
	);
	const server = createServer((socket) => {
		socket.once("data", () => socket.destroy());
	});
	try {
		await new Promise<void>((ready, reject) => {
			server.once("error", reject);
			server.listen(authSocket, ready);
		});
		expect(
			await checkQueuedLane(repo, peer, { head, base, authSocket }, 3000),
		).toEqual({ late: true });
		const hook = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "push-authorization.ts"),
				"refs/heads/main",
				base,
				head,
			],
			{
				cwd: candidate,
				env: {
					...env,
					TEDIX_PUSH_TRAIN_PEERS: JSON.stringify({ [head]: peer }),
				},
				stderr: "pipe",
				timeout: 15_000,
			},
		);
		const [status, error] = await Promise.all([
			hook.exited,
			new Response(hook.stderr).text(),
		]);
		expect(status, error).toBe(124);
		expect(error).toContain(
			`authorization unavailable for ${head}: Lane authorization socket unavailable`,
		);
	} finally {
		server.close();
	}
}, 30_000);

test("wrong Work, organization, holder or session cannot authorize a commit", async () => {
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
		await expect(authorizePush(f.repo, update, f.read)).rejects.toThrow(
			"live matching",
		);
		object[key] = old;
	}
	await expect(
		authorizePush(f.repo, update, () => {
			throw new Error("unavailable");
		}),
	).rejects.toThrow("unavailable");
	await expect(
		authorizePush(f.repo, update, (args) =>
			args[0] === "code" ? { work: f.work, attempts: [] } : f.read(args),
		),
	).rejects.toThrow("no current Attempt");
	f.auth.wouldUse = "stored-login:fixture";
	await expect(authorizePush(f.repo, update, f.read)).rejects.toThrow(
		"external-agent credentials",
	);
});

test("published refs cannot be deleted", async () => {
	const f = fixture();
	await expect(
		authorizePush(
			f.repo,
			[{ ref: "refs/heads/main", before: f.head, after: "0".repeat(40) }],
			f.read,
		),
	).rejects.toThrow("deleting published refs");
});

test("stored-login fixes require attributable live Work and a known login", async () => {
	const f = fixture();
	f.auth.wouldUse = "stored-login";
	const updates = [{ ref: "refs/heads/main", before: f.base, after: f.head }];
	expect((await authorizePush(f.repo, updates, f.read))[0]).toContain(
		"authorized push",
	);
	f.attempt.externalSessionKey = "codex:other";
	await expect(authorizePush(f.repo, updates, f.read)).rejects.toThrow(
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
	expect((await authorizePush(f.repo, updates, f.read))[0]).toContain(
		"authorized push",
	);
	f.auth.storedLogin.loginId = "another-user";
	await expect(authorizePush(f.repo, updates, f.read)).rejects.toThrow(
		"live matching Work Attempt",
	);
	f.auth.storedLogin.loginId = "";
	await expect(authorizePush(f.repo, updates, f.read)).rejects.toThrow(
		"authenticated stored login",
	);
});

test("cli-v tags come from certified main, never from a push", async () => {
	const f = fixture();
	await expect(
		authorizePush(
			f.repo,
			[{ ref: "refs/tags/cli-v1.0.1", before: "0".repeat(40), after: f.head }],
			f.read,
		),
	).rejects.toThrow("created automatically from certified main");
});
