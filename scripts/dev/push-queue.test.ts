import { describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
import { pushRejection } from "./push-gate-failure";
import { sharesHistoryWithMain, tryAcquire } from "./push-queue";
import {
	chargeRejection,
	readHistory,
	readRetryHistory,
	recordTrain,
	resumeTrain,
	selectTrain,
} from "./push-queue-history";
import {
	GATE_TIMEOUT_MS,
	pushLoadBudget,
	retryTimeout,
	TIMED_OUT,
} from "./push-timeout";

const tmp = () => mkdtempSync(join(tmpdir(), "push-queue-"));

test.each([
	{ scenario: "amends and pushes when only MCP lists changed", extra: false },
	{ scenario: "stops when another file also changed", extra: true },
])("after rebasing, $scenario", ({ extra }) => {
	const root = tmp();
	const cwd = join(root, "work");
	const remote = join(root, "origin.git");
	const env = detachedGitEnv({ ...process.env, TEDIX_DEVIN_HEADLESS: "1" });
	env.TEDIX_PUSH_QUEUE_SNAPSHOT = "test";
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
	const write = (file: string, data: string) => {
		const path = join(cwd, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, data);
	};
	try {
		mkdirSync(cwd);
		git("init", "--bare", remote);
		git("init", "-b", "main");
		appendFileSync(
			join(cwd, ".git", "config"),
			`[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\thooksPath = .git/hooks\n[remote "origin"]\n\turl = "${remote}"\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
		);
		const contract = "packages/api-contract/src/contracts/example.ts";
		const upstream = "packages/api-contract/src/contracts/upstream.ts";
		const routes = "packages/api-contract/src/generated/contract-mcp-routes.ts";
		write(contract, 'export const description = "before";\n');
		write(routes, "before\n");
		write("packages/api-contract/src/generated/curated-mcp-tool-names.ts", "");
		write("apps/mcp/src/mcp/aggregate-tedi-catalog.generated.json", "{}\n");
		write(
			"generate.ts",
			`await Bun.write(${JSON.stringify(routes)}, (await Bun.file(${JSON.stringify(contract)}).text()) + (await Bun.file(${JSON.stringify(upstream)}).text()));\n${extra ? 'await Bun.write("notes.txt", "changed\\n");\n' : ""}`,
		);
		write("notes.txt", "base\n");
		write(
			"package.json",
			JSON.stringify({ scripts: { "mcp:generate": "bun generate.ts" } }),
		);
		write(
			"apps/os/package.json",
			JSON.stringify({
				scripts: {
					"doc:check": "true",
					"sheet:check": "true",
					"slides:check": "true",
				},
			}),
		);
		git("add", ".");
		git("commit", "-m", "Base");
		const main = git("rev-parse", "HEAD");
		write(upstream, 'export const upstream = "new on main";\n');
		git("add", upstream);
		git("commit", "-m", "Add another contract procedure");
		// Seed the bare fixture directly and leave the checkout's tracking ref
		// on the old base, as it would be before fetching the new main.
		const newMain = git("rev-parse", "HEAD");
		git("push", remote, "HEAD:main");
		git("update-ref", "refs/remotes/origin/main", main);
		git("switch", "--detach", main);
		write(contract, 'export const description = "after";\n');
		git(
			"commit",
			"-am",
			"Change a contract description\n\nWork-Item: example",
			"--author=Author <author@example.com>",
		);
		const commit = () => git("log", "-1", "--format=%an <%ae> %ad%n%B");
		const original = commit();
		write("scratch.txt", "leave this alone\n");
		const checked = join(root, "checked");
		writeFileSync(
			join(cwd, ".git", "hooks", "pre-push"),
			`#!/bin/sh\ncat > '${checked}'\n`,
			{ mode: 0o755 },
		);

		const result = spawnSync(
			process.execPath,
			[join(import.meta.dir, "push-queue.ts")],
			{ cwd, env, encoding: "utf8" },
		);
		expect(git("status", "--short", "--", "scratch.txt")).toBe(
			"?? scratch.txt",
		);
		expect(git("rev-parse", "HEAD^")).toBe(newMain);
		if (extra) {
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr.trim().split("\n").at(-1)).toContain(
				"other files are staged or changed (notes.txt)",
			);
			expect(git("diff", "--cached", "--name-only")).toBe(routes);
			expect(existsSync(checked)).toBe(false);
			expect(git("--git-dir", remote, "rev-parse", "main")).toBe(newMain);
			return;
		}
		expect(result.status, result.stderr).toBe(0);
		const landed = git("rev-parse", "HEAD");
		expect(git("--git-dir", remote, "rev-parse", "main")).toBe(landed);
		expect(readFileSync(checked, "utf8")).toContain(landed);
		expect(commit()).toBe(original);
		expect(git("show", `HEAD:${routes}`)).toContain('upstream = "new on main"');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.each([
	[12, 90_000],
	[45, 225_000],
	[80, 360_000],
	[500, 360_000],
])(
	"sets the push gate budget at load %d on 18 cores to %d ms",
	(load, timeoutMs) => {
		expect(pushLoadBudget(GATE_TIMEOUT_MS, load, 18)).toBe(timeoutMs);
	},
);

test("startup retries stop at the shared deadline", () => {
	const attempts: number[] = [];
	expect(() =>
		retryTimeout(
			"git fetch",
			Date.now() + 200,
			[20, 1000, 1000],
			(ms) => {
				attempts.push(ms);
				// The second attempt takes the rest of the startup budget.
				Bun.sleepSync(ms + 1);
				return { status: TIMED_OUT };
			},
			true,
		),
	).toThrow("run bun run push again to retry");
	expect(attempts).toEqual([20, expect.any(Number)]);
	expect(attempts[1]).toBeLessThan(200);
});

test.each([
	{
		scenario: "a killed foreground caller leaves a readable ticket result",
		outcome: "landed",
		slowFetches: 0,
	},
	{
		scenario: "an explicitly detached push leaves a readable refusal",
		outcome: "refused",
		slowFetches: 0,
	},
	...([1, 2] as const).map((slowFetches) => ({
		scenario: `a push returns a waiting ticket after ${slowFetches} slow startup fetches`,
		outcome: "refused",
		slowFetches,
	})),
	{
		scenario: "a refused startup fetch stops on its first attempt",
		outcome: "fetch-refused",
		slowFetches: 0,
	},
	{
		scenario: "a failed startup fetch stops immediately after a timeout",
		outcome: "fetch-failed",
		slowFetches: 1,
	},
	{
		scenario: "a detached worker forwards its final startup Git timeout",
		outcome: "timeout",
		slowFetches: 0,
	},
])(
	"$scenario",
	async ({ outcome, slowFetches }) => {
		const refused = outcome === "refused";
		const root = tmp();
		const remote = join(root, "origin.git");
		const cwd = join(root, "work");
		const env = detachedGitEnv({ ...process.env, TEDIX_DEVIN_HEADLESS: "1" });
		delete env.TEDIX_PUSH_QUEUE_SNAPSHOT;
		delete env.TEDIX_PUSH_DEADLINE_MS;
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd,
				env,
				encoding: "utf8",
				stdio: "pipe",
			}).trim();
		const status = (id?: string) =>
			spawnSync(
				process.execPath,
				["run", "push", "--status", ...(id ? [id] : [])],
				{
					cwd,
					env,
					encoding: "utf8",
				},
			);
		const lock = join(cwd, ".git", "push-queue.lock");
		const log = join(cwd, ".git", "tedix-push.log");
		const pointer = join(cwd, ".git", "tedix-push-ticket");
		const waitForLog = async (message: string) => {
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline) {
				if (existsSync(log) && readFileSync(log, "utf8").includes(message))
					return;
				await Bun.sleep(50);
			}
			throw new Error(
				existsSync(log) ? readFileSync(log, "utf8") : "Push log missing",
			);
		};
		try {
			mkdirSync(cwd);
			git("init", "--bare", remote);
			git("init", "-b", "main");
			git("config", "user.name", "Test");
			git("config", "user.email", "test@example.com");
			git("config", "core.hooksPath", ".git/hooks");
			for (const file of [
				"dev/push-authorization.ts",
				"dev/push-bootstrap.ts",
				"dev/push-fetch.ts",
				"dev/push-gate-detectors.ts",
				"dev/push-gate-failure.ts",
				"dev/push-gate-timing.ts",
				"dev/push-queue-history.ts",
				"dev/push-queue.ts",
				"dev/push-rebase.ts",
				"dev/push-ticket.ts",
				"dev/push-timeout.py",
				"dev/push-timeout.ts",
				"dev/type_check_wait.py",
				"dev/push-train-git.ts",
				"dev/push-train-types.ts",
				"dev/push-train.ts",
				"ci/push-range-selection.mjs",
				"oss/git-env.ts",
			]) {
				const target = join(cwd, "scripts", file);
				mkdirSync(dirname(target), { recursive: true });
				copyFileSync(join(import.meta.dir, "..", file), target);
			}
			writeFileSync(
				join(cwd, "package.json"),
				JSON.stringify({
					scripts: { push: "bun scripts/dev/push-queue.ts" },
				}),
			);
			git("add", ".");
			git("commit", "-m", "Queue base");
			git("remote", "add", "origin", remote);
			git("push", "origin", "main");
			if (outcome === "timeout") {
				writeFileSync(
					join(root, "git"),
					`#!/bin/sh
if [ -n "$TEDIX_PUSH_QUEUE_SNAPSHOT" ] && [ "$*" = "rev-parse --git-common-dir" ]; then
	exit ${TIMED_OUT}
fi
exec "$TEST_REAL_GIT" "$@"
`,
					{ mode: 0o755 },
				);
				const result = spawnSync(
					process.execPath,
					[
						"scripts/dev/push-queue.ts",
						"--detach",
						"--assigned",
						"unused.json",
					],
					{
						cwd,
						env: {
							...env,
							PATH: `${root}:${env.PATH}`,
							TEST_REAL_GIT: Bun.which("git")!,
						},
						encoding: "utf8",
						timeout: 5000,
					},
				);
				expect(result.status).toBe(TIMED_OUT);
				expect(result.stdout).not.toContain("queued ticket");
				const workerLog = readFileSync(log, "utf8");
				expect(workerLog).toMatch(
					/git rev-parse --git-common-dir timed out after [\d.]+ s \(limit 5\.0 s\); trying this read again/,
				);
				const finalDiagnostic = workerLog.trimEnd().split("\n").at(-1);
				expect(finalDiagnostic).toMatch(
					/^git rev-parse --git-common-dir timed out after [\d.]+ s \(limit 15\.0 s\): run bun run push again to retry$/,
				);
				expect(result.stderr.trim()).toBe(finalDiagnostic!);
				return;
			}
			const fetchFailure = outcome.startsWith("fetch-");
			const startup = { ...env };
			const fetchLimits = join(root, "fetch-limits");
			if (slowFetches || fetchFailure) {
				Object.assign(startup, {
					PATH: `${root}:${env.PATH}`,
					TEST_REAL_GIT: Bun.which("git")!,
					TEST_REAL_PYTHON: Bun.which("python3")!,
					TEST_FETCH_LIMITS: fetchLimits,
					TEST_SLOW_FETCHES: String(slowFetches),
					TEST_FETCH_FAILURE: fetchFailure ? outcome : "",
				});
				// Shorten only the fixture's slow fetches. Keep the actual timeout
				// wrapper and record each budget the launcher passed to it.
				writeFileSync(
					join(root, "python3"),
					`#!/bin/sh
case "$*" in
	*" git "*" fetch --quiet origin main")
		if [ -z "$TEDIX_PUSH_QUEUE_SNAPSHOT" ]; then
			printf '%s\\n' "$2" >> "$TEST_FETCH_LIMITS"
			if [ "$(wc -l < "$TEST_FETCH_LIMITS")" -le "$TEST_SLOW_FETCHES" ]; then
				script=$1
				shift 2
				exec "$TEST_REAL_PYTHON" "$script" 200 "$@"
			fi
		fi
		;;
esac
exec "$TEST_REAL_PYTHON" "$@"
`,
					{ mode: 0o755 },
				);
				writeFileSync(
					join(root, "git"),
					`#!/bin/sh
case "$*" in
	*"fetch --quiet origin main")
		if [ -z "$TEDIX_PUSH_QUEUE_SNAPSHOT" ]; then
			if [ "$(wc -l < "$TEST_FETCH_LIMITS")" -le "$TEST_SLOW_FETCHES" ]; then
				exec sleep 30
			fi
			case "$TEST_FETCH_FAILURE" in
				fetch-refused) echo "fatal: access denied" >&2; exit 128;;
				fetch-failed) echo "fatal: could not read from remote repository" >&2; exit 2;;
			esac
		fi
		;;
esac
exec "$TEST_REAL_GIT" "$@"
`,
					{ mode: 0o755 },
				);
			}
			const detach = () =>
				spawnSync(process.execPath, ["run", "push", "--detach"], {
					cwd,
					env: startup,
					encoding: "utf8",
					timeout: 5000,
				});
			const checkFetchLimits = () =>
				expect(
					readFileSync(fetchLimits, "utf8")
						.trim()
						.split("\n")
						.map((ms) => Math.round(Number(ms) / 1000)),
				).toEqual([30, 60, 90].slice(0, slowFetches + 1));
			if (fetchFailure) {
				const result = detach();
				expect(result.status).toBe(1);
				expect(result.stderr).toContain(
					outcome === "fetch-refused"
						? "access denied"
						: "could not read from remote repository",
				);
				expect(existsSync(pointer)).toBe(false);
				checkFetchLimits();
				return;
			}
			const nextMain = git(
				"commit-tree",
				"HEAD^{tree}",
				"-p",
				"HEAD",
				"-m",
				"Main advanced",
			);
			git("push", "origin", `${nextMain}:main`);
			writeFileSync(join(cwd, "change.txt"), "queued change\n");
			git("add", "change.txt");
			git("commit", "-m", "Queued change");
			const original = git("rev-parse", "HEAD");
			writeFileSync(
				join(cwd, ".git", "hooks", "pre-push"),
				`#!/bin/sh\nprintf '%s\\n' 'pre-push-timing: {"name":"fixture gate","outcome":"checked","ms":1}' >&2\nexit ${refused ? 1 : 0}\n`,
				{ mode: 0o755 },
			);

			writeFileSync(
				lock,
				JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
			);
			if (refused) {
				const detached = detach();
				expect(detached.status).toBe(0);
				expect(detached.stdout).toContain(
					`--status ${readFileSync(pointer, "utf8")}`,
				);
				if (slowFetches) checkFetchLimits();
			} else {
				const caller = spawn(process.execPath, ["run", "push"], {
					cwd,
					env,
					detached: true,
					stdio: "ignore",
				});
				const exited = new Promise((done) => caller.once("exit", done));
				await waitForLog("waiting ahead of you");
				expect(status().stdout).toContain(`${original} is not on origin/main`);
				process.kill(-caller.pid!, "SIGTERM");
				await exited;
			}
			const id = readFileSync(pointer, "utf8");
			const waiting = status(id);
			expect(waiting.status).toBe(2);
			expect(waiting.stdout).toContain("waiting for landing");
			expect(git("--git-dir", remote, "rev-parse", "main")).toBe(nextMain);
			// The slow-fetch cases have proved ticket creation. Withdraw them
			// while they still wait so they do not depend on a second fetch.
			if (slowFetches) process.kill(Number(id.split("-")[1]), "SIGUSR2");
			else rmSync(lock);
			const deadline = Date.now() + 5000;
			let result = status(id);
			while (result.status === 2 && Date.now() < deadline) {
				await Bun.sleep(50);
				result = status(id);
			}
			if (slowFetches) {
				expect(result.status).toBe(1);
				expect(existsSync(join(cwd, ".git", "push-queue", id))).toBe(false);
				return;
			}
			expect(
				readHistory(join(cwd, ".git", "push-queue-history.jsonl"))[0]
					?.candidates?.[0]?.gates,
			).toEqual([{ name: "fixture gate", outcome: "checked", ms: 1 }]);
			rmSync(log);
			if (refused) {
				const refusal = status(id);
				expect(refusal.status).toBe(1);
				expect(refusal.stderr).toContain("Push refused:");
				expect(git("--git-dir", remote, "rev-parse", "main")).toBe(nextMain);
				return;
			}

			const landed = git("rev-parse", "HEAD");
			expect(landed).not.toBe(original);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain(`pushed to main at ${landed}`);
			expect(git("--git-dir", remote, "rev-parse", "main")).toBe(landed);
			expect(git("--git-dir", remote, "show", "main:change.txt")).toBe(
				"queued change",
			);
			const confirmed = status();
			expect(confirmed.status).toBe(0);
			expect(confirmed.stdout).toContain(`${landed} is on origin/main`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	15000,
);

test("a contender preserves a live holder and takes over after it dies", () => {
	const root = tmp();
	try {
		const file = join(root, "lock");
		const holderPid = process.pid + 1;
		const originalHolder = JSON.stringify({ pid: holderPid, startedAt: 1000 });
		writeFileSync(file, originalHolder);

		expect(tryAcquire(file, 2000, (pid) => pid === holderPid)).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(originalHolder);

		expect(tryAcquire(file, 3000, () => false)).toBe(true);
		expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a Work authorization refusal keeps the hook's reason in the result and retry record", () => {
	const file = join(tmp(), "retries.jsonl");
	const expired = `pre-push: authorization failed for ${"c".repeat(40)}: Error: Tedix work get unavailable after 5 tries (last: {"error":"[tedix] This lane's Tedix credential expired."}); push refused`;
	const refusal = chargeRejection(file, "lane|work", pushRejection(expired)!);
	expect(refusal).toContain("credential expired");
	expect(refusal).toContain("keep the turn open");
	expect(readRetryHistory(file)[0]).toMatchObject({
		gate: "Work authorization",
		detail: expect.stringContaining("credential expired"),
	});
	// Outside a train the hook prints the reason without a commit.
	expect(
		pushRejection(
			"pre-push: Work authorization refused: abc: expected exactly one Agent-Session trailer",
		),
	).toMatchObject({
		gate: "Work authorization",
		detail: "abc: expected exactly one Agent-Session trailer",
	});
});

test("only lanes with the same known agent session share a train", () => {
	const lane = (n: number, agentSession?: string) => ({
		lane: {
			version: 1 as const,
			cwd: `/lane-${n}`,
			head: "a".repeat(40),
			base: "b".repeat(40),
			branch: "refs/heads/main",
			dryRun: false,
			agentSession,
		},
	});
	const cwds = (waiting: ReturnType<typeof lane>[]) =>
		selectTrain(waiting, false, () => true).map((entry) => entry.lane.cwd);
	expect(cwds([lane(1), lane(2), lane(3, "codex:x")])).toEqual(["/lane-1"]);
	expect(cwds([lane(1, "codex:x"), lane(2), lane(3, "codex:x")])).toEqual([
		"/lane-1",
		"/lane-3",
	]);
});

test("an expired hold resumes the three-lane split before forming another full train", () => {
	const root = tmp();
	try {
		const history = join(root, "history.jsonl");
		const tickets = Array.from(
			{ length: 13 },
			(_, index) => `1-${index + 100}`,
		);
		const waiting = [...tickets];
		const nextTrain = () => resumeTrain(waiting, readHistory(history));

		// The hold expires after the gate rejects candidates of 12, 6, and 3 lanes.
		// The next holder reads the splits from disk, including the unfinished siblings.
		recordTrain(history, {
			startedAt: 0,
			finishedAt: 540_000,
			lanes: 12,
			retryGroups: [
				tickets.slice(0, 6),
				tickets.slice(6, 12),
				tickets.slice(0, 3),
				tickets.slice(3, 6),
				...tickets.slice(0, 3).map((ticket) => [ticket]),
			],
		});
		for (const ticket of tickets.slice(0, 3)) {
			expect(nextTrain()).toEqual([ticket]);
			// The first two pass alone, and the third fails alone and is removed.
			waiting.shift();
		}
		expect(nextTrain()).toEqual(tickets.slice(3, 6));
		waiting.splice(0, 3);
		expect(nextTrain()).toEqual(tickets.slice(6, 12));
		waiting.splice(0, 6);
		expect(nextTrain()).toEqual(tickets.slice(12));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("a checkout from before main's history was replaced", () => {
	test("shares no history with main, so the push stops before any rebase", () => {
		const cwd = mkdtempSync(join(tmpdir(), "push-replaced-"));
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
				{ cwd, encoding: "utf8" },
			).trim();
		git("init", "--quiet");
		writeFileSync(join(cwd, "file.txt"), "old\n");
		git("add", "file.txt");
		git("commit", "--quiet", "-m", "old history");
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		expect(sharesHistoryWithMain(cwd)).toBe(true);
		// The same tree as a new root commit: what a history rewrite leaves.
		const rewritten = git("commit-tree", "HEAD^{tree}", "-m", "new history");
		git("update-ref", "refs/remotes/origin/main", rewritten);
		expect(sharesHistoryWithMain(cwd)).toBe(false);
	});
});
