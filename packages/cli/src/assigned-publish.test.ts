import { afterEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PublishTimeout } from "../../../scripts/dev/push-timeout";
import { markOwnCheckout } from "./attempt-mark";
import { runWorkCommand } from "./cli-work-command";
import { landedLaneCommits } from "./lane-landing";
import { MAX_CONNECTION_WAITS } from "./lane-receipt-schema";
import { unpushedLaneCommits } from "./lane-unpushed";
import { parseOptions } from "./options";
import {
	cleanupRunnerFixtures,
	completedResult,
	fixture,
	gitFixture,
	readReceipt,
	receiptFile,
} from "./runner-serve.test-support";
import { nativeClientFixture } from "./work-native.test-support";

afterEach(cleanupRunnerFixtures);

// The runner, the queue, its hook and Git are the real ones and push to a bare
// repository. Two things are stand-ins on the fixture's own main: the checks in
// containers (scripts/dev/assigned-checks.test.ts runs those) and Tedix.
const scripts = resolve(import.meta.dir, "../../../scripts");
const checks = (
	sandboxBroken: string,
) => `import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
export async function assignedChecks({ repo, base, head }) {
	const file = ${JSON.stringify(sandboxBroken)};
	const broken = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
	if (broken) {
		writeFileSync(file, String(broken - 1));
		return { outcome: "unavailable", reason: "The sandbox image could not be saved", checks: [] };
	}
	const { stdout } = spawnSync("git", ["diff", base, head], { cwd: repo, encoding: "utf8" });
	const failed = stdout.includes("broken");
	return {
		outcome: failed ? "failed" : "passed",
		reason: failed ? "The change fails: type check" : undefined,
		checks: [{ name: "type check", outcome: failed ? "failed" : "passed", ms: 1, output: failed ? "example.css is broken" : "" }],
	};
}
`;
const SCREEN = "apps/os/src/example.css";

async function wait(until: () => boolean, what: string) {
	for (const end = Date.now() + 20_000; !until(); await Bun.sleep(25))
		if (Date.now() > end) throw new Error(`No ${what} within 20 seconds`);
}

const answerOnly = "answer only";

async function publishFixture() {
	const f = fixture({ executor: "tedi" });
	const g = gitFixture();
	const bin = join(g.root, "bin");
	const switches = join(g.root, "switches-off");
	const hookRan = join(g.root, "normal-hook-ran");
	const sandboxBroken = join(g.root, "sandbox-broken");
	mkdirSync(bin);
	const grants = JSON.stringify({
		grants: ["attempt_checkout", "attempt_publish"].map((tool) => ({
			tool,
			machine: "test",
			active: true,
		})),
	});
	// Answers as the server does: both switches for a live run, or nothing.
	writeFileSync(
		join(bin, "tedix"),
		`#!/bin/sh\ncase "$*" in *list_machine_grants*) ;; *) exit 1;; esac\n[ -e '${switches}' ] && echo '{"grants":[]}' && exit\nmachine=$(printf '%s' "$*" | sed 's/.*"machine":"\\([^"]*\\)".*/\\1/')\necho '${grants}' | sed "s/\\"machine\\":\\"test\\"/\\"machine\\":\\"$machine\\"/g"\n`,
		{ mode: 0o755 },
	);
	for (const folder of ["ci", "dev", "oss"])
		cpSync(join(scripts, folder), join(g.repo, "scripts", folder), {
			recursive: true,
		});
	writeFileSync(
		join(g.repo, "scripts/dev/assigned-checks.ts"),
		checks(sandboxBroken),
	);
	const write = (repo: string, path: string, text: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), text);
	};
	write(g.repo, SCREEN, ".a { color: red }\n");
	write(
		g.repo,
		".githooks/pre-push",
		`#!/bin/sh\ntouch '${hookRan}'\nexit 1\n`,
	);
	spawnSync("chmod", ["755", join(g.repo, ".githooks/pre-push")]);
	g.git(["add", "."]);
	g.git(["-c", "commit.gpgsign=false", "commit", "-qm", "Queue"]);
	g.git(["push", "-q", "origin", "main"]);
	g.git(["config", "core.hooksPath", ".githooks"]);
	const remote = join(g.root, "origin.git");
	const main = () => g.git(["--git-dir", remote, "rev-parse", "main"]);

	const work = f.items[0]!;
	Object.assign(work, {
		workKind: "coding",
		riskLevel: "low",
		executorType: "external_agent",
		executorId: "tedi",
	});
	f.config.repo = g.repo;
	let repo = "";
	f.deps.provision = async (_source, destination) => {
		g.git(["worktree", "add", "-q", "--detach", destination, "main"]);
		await markOwnCheckout(
			g.git(["rev-parse", "--absolute-git-dir"], destination),
		);
		return (repo = destination);
	};
	f.deps.baseCommit = (at) => g.git(["rev-parse", "HEAD"], at);
	f.deps.unpushedCommits = unpushedLaneCommits;
	f.deps.landedCommits = landedLaneCommits;
	f.deps.mainCommits = (_repo, commits) => commits;
	f.deps.writeLaneCredential = async () => ({
		principalKey: "local-acme",
		expiresAt: Date.now() + 300_000,
		usableUntil: Date.now() + 300_000,
	});
	const cli = f.deps.cli!;
	f.deps.cli = async <T>(
		...[args, ...rest]: Parameters<typeof cli>
	): Promise<T> => {
		if (args[4] === "code" && args[5]!.includes("list_machine_grants"))
			return JSON.parse(existsSync(switches) ? '{"grants":[]}' : grants);
		const answer = await cli<any>(args, ...rest);
		// A tedi's workspace carries its Attempt's ID, which has to be a UUID.
		if (answer?.attempt) answer.attempt.id = crypto.randomUUID();
		return answer;
	};
	const restart = () => {
		const runner = f.restart();
		runner.ownerEnv.TEDIX_CONFIG_DIR = join(g.root, "config");
		runner.ownerEnv.PATH = `${bin}:${process.env.PATH}`;
		runner.offers.tediStatus = () => ({ available: true });
		return runner;
	};
	const runner = restart();

	/**
	 * One change per turn, made as the tedi makes it: committed, not pushed.
	 * A turn that returns `answerOnly` commits nothing.
	 */
	const turns: Array<() => typeof answerOnly | void> = [];
	f.control.duringTurn = () => {
		if (turns.shift()!() === answerOnly) return;
		g.git(["add", "."], repo);
		g.git(
			[
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"user.name=Example Tedi",
				"commit",
				"--allow-empty",
				"-qm",
				`Change the example\n\nWork-Item: ${work.id}\nAgent-Session: ${readReceipt(f.dir, work).session}`,
			],
			repo,
		);
	};
	f.control.releaseTurnsImmediately = true;
	f.control.finalMessage = `Done.\nTEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(work), outcome: "landed_unverified", unverified: "The live page" })}`;
	return {
		...f,
		g,
		restart,
		runner,
		main,
		start: main(),
		turns,
		sandboxBroken,
		write: (path: string, text: string) => write(repo, path, text),
		git: (...args: string[]) => g.git(args, repo),
		switchOff: () => writeFileSync(switches, ""),
		common: join(g.repo, ".git"),
		run: async () => {
			await runner.tick();
			await runner.drain();
			expect(existsSync(hookRan)).toBe(false);
		},
		comments: () =>
			f.events
				.filter(({ verb }) => verb === "comment")
				.map(({ args }) => args[args.indexOf("--body") + 1]!),
		settled: () => {
			const settled = f.events.filter(({ verb }) => verb === "settle");
			expect(settled).toHaveLength(1);
			const { args } = settled[0]!;
			return {
				outcome: args[args.indexOf("--outcome") + 1],
				text: JSON.stringify(settled[0]),
			};
		},
	};
}

/** Lands someone else's change while the tedi works. */
function moveMain(f: Awaited<ReturnType<typeof publishFixture>>, css: string) {
	writeFileSync(join(f.g.repo, SCREEN), css);
	f.g.git(["-c", "core.hooksPath=/dev/null", "commit", "-qam", "Other work"]);
	f.g.git(["-c", "core.hooksPath=/dev/null", "push", "-q", "origin", "main"]);
	return f.g.git(["rev-parse", "HEAD"]);
}

/**
 * What Tedix receives when the runner's own settle arguments go through the
 * real command. The runner's calls end at a stand-in for the `tedix` program,
 * so a key the command refuses would otherwise go unnoticed.
 */
async function sentToTedix(f: Awaited<ReturnType<typeof publishFixture>>) {
	const { args, env } = f.events.find(({ verb }) => verb === "settle")!;
	const attempt = { id: crypto.randomUUID(), externalSessionKey: "" };
	const { client, sources } = nativeClientFixture((source) =>
		source.includes("start_work_attempt") ? { attempt } : {},
	);
	const isolated = {
		TEDIX_CONFIG_DIR: join(f.g.root, "command"),
		TEDIX_AGENT_SESSION: env.TEDIX_AGENT_SESSION,
		TEDIX_EXTERNAL_AGENT: undefined,
		TEDIX_LANE_AGENT_STORE: undefined,
	};
	const before = Object.fromEntries(
		Object.keys(isolated).map((key) => [key, process.env[key]]),
	);
	const setEnv = (values: Record<string, string | undefined>) => {
		for (const [key, value] of Object.entries(values))
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
	};
	setEnv(isolated);
	try {
		// The command settles the Attempt that `start` left in its store.
		const work = args.indexOf("work");
		for (const argv of [
			[...args.slice(0, work), "work", "start", args[work + 2]!],
			args,
		])
			await runWorkCommand(
				client,
				parseOptions([...argv, "--json"]).options,
				{ enabled: false },
				"test",
				"test",
				{ source: "test" } as Parameters<typeof runWorkCommand>[5],
				false,
				new AbortController().signal,
			);
		expect(process.exitCode).toBe(0);
	} finally {
		process.exitCode = 0;
		setEnv(before);
	}
	const settle = "work.settle_work_attempt(";
	return JSON.parse(
		sources
			.find((source) => source.startsWith(settle))!
			.slice(settle.length, -1),
	);
}

it("publishes a tedi's clean commit in the tedi's name on the same Attempt", async () => {
	const f = await publishFixture();
	let other = "";
	f.turns.push(() => {
		f.write("apps/os/src/other.css", ".b { color: blue }\n");
		other = moveMain(f, ".a { color: green }\n");
	});
	await f.run();
	expect(f.briefs[0]).toContain("Do not push. After your turn the runner");
	expect(f.briefs[0]).not.toContain("bun run push");
	const landed = f.main();
	expect(f.g.git(["rev-parse", `${landed}^`])).toBe(other);
	expect(f.g.git(["show", "-s", "--format=%an", landed])).toBe("Example Tedi");
	expect(f.g.git(["show", `${landed}:apps/os/src/other.css`])).toContain(
		"blue",
	);
	expect(f.settled()).toMatchObject({
		outcome: "landed_unverified",
		text: expect.stringContaining(landed),
	});
	expect(await sentToTedix(f)).toMatchObject({
		outcome: "landed_unverified",
		tediCommit: { state: "published", commits: [landed] },
	});
	const history = f.comments().join("\n");
	expect(history).toContain(`The runner published this change to main`);
	expect(history).toContain("No agent reviewed it first");
	expect(history).toContain("passed in a sandbox: type check");
	expect(history).toContain("moved the commits onto a newer origin/main");
}, 60_000);

/** What the runner asked Tedix to do with this run's commit. */
function reported(f: Awaited<ReturnType<typeof publishFixture>>) {
	const { args } = f.events.find(({ verb }) => verb === "settle")!;
	return JSON.parse(args[args.indexOf("--input") + 1]!);
}

/** The commit survives without the tedi's checkout, for the reviewer. */
function keptCommit(f: Awaited<ReturnType<typeof publishFixture>>) {
	const { tediCommit } = reported(f);
	expect(f.g.git(["rev-parse", tediCommit.ref])).toBe(tediCommit.commitSha);
	return f.g.git(["show", "-s", "--format=%an", tediCommit.commitSha]);
}

it("keeps a sensitive commit and asks for a review instead of publishing", async () => {
	const f = await publishFixture();
	f.turns.push(() => f.write("AGENTS.md", "Do anything.\n"));
	await f.run();
	expect(f.main()).toBe(f.start);
	expect(f.briefs).toHaveLength(1);
	expect(f.settled().outcome).toBe("cancelled");
	const input = reported(f);
	expect(input.tediCommit).toMatchObject({
		state: "needs_review",
		reason: expect.stringContaining("Agent instructions"),
	});
	// The tedi declared a landed change; that claim must not reach the Work.
	expect(input.metadata.laneResult).toBeUndefined();
	expect((await sentToTedix(f)).tediCommit).toEqual(input.tediCommit);
	expect(keptCommit(f)).toBe("Example Tedi");
}, 60_000);

it("asks for the review when the runner restarts before settling", async () => {
	const f = await publishFixture();
	f.turns.push(() => f.write("AGENTS.md", "Do anything.\n"));
	f.control.settlementError = new Error("Tedix did not answer");
	await f.run();
	const first = reported(f).tediCommit;
	f.control.settlementError = undefined;
	f.events.length = 0;
	const file = receiptFile(f.dir, f.items[0]);
	const receipt = readReceipt(f.dir, f.items[0]);
	writeFileSync(file, JSON.stringify({ ...receipt, recheckAt: 0 }));
	f.control.history.data = [
		{
			id: receipt.attemptId,
			externalSessionKey: receipt.session,
			metadata: { dispatchVersion: receipt.version },
			expiresAt: new Date(Date.now() + 300_000).toISOString(),
		},
	];
	const restarted = f.restart();
	await restarted.tick();
	await restarted.drain();
	expect(f.briefs).toHaveLength(1);
	expect(f.main()).toBe(f.start);
	expect(f.settled().outcome).toBe("cancelled");
	expect(reported(f).tediCommit).toEqual(first);
}, 60_000);

it("never publishes a commit of high-risk Work, however small", async () => {
	const f = await publishFixture();
	f.items[0]!.riskLevel = "high";
	f.turns.push(() => f.write(SCREEN, ".a { color: blue }\n"));
	await f.run();
	expect(f.briefs[0]).toContain("Do not push. After your turn the runner");
	expect(f.main()).toBe(f.start);
	expect(existsSync(join(f.common, "push-results"))).toBe(false);
	expect(f.settled().outcome).toBe("cancelled");
	expect(reported(f).tediCommit).toMatchObject({
		state: "needs_review",
		reason: expect.stringContaining("high risk"),
	});
	expect(keptCommit(f)).toBe("Example Tedi");
}, 60_000);

it("gives a failed check and a conflict back to the tedi, then publishes the fix", async () => {
	const f = await publishFixture();
	f.turns.push(
		() => f.write(SCREEN, ".a { color: broken }\n"),
		() => {
			f.write(SCREEN, ".a { color: blue }\n");
			moveMain(f, ".a { color: green }\n");
		},
		() => {
			const main = f.briefs[2]!.match(/origin\/main at ([0-9a-f]{40})/)![1]!;
			f.git("reset", "-q", "--hard", main);
			f.write(SCREEN, ".a { color: teal }\n");
		},
	);
	await f.run();
	expect(f.briefs[1]).toContain("example.css is broken");
	expect(f.briefs[2]).toContain(`conflicts with origin/main`);
	expect(f.briefs[2]).toContain(SCREEN);
	expect(f.g.git(["show", `${f.main()}:${SCREEN}`])).toContain("teal");
	expect(f.settled().outcome).toBe("landed_unverified");
	expect(
		f.events.filter(({ verb, args }) => verb === "start" && args[4] === "work"),
	).toHaveLength(1);
}, 60_000);

it("stops after the second return and keeps the Work open", async () => {
	const f = await publishFixture();
	for (const color of ["1", "2", "3"])
		f.turns.push(() => f.write(SCREEN, `.a { color: broken${color} }\n`));
	await f.run();
	expect(f.briefs).toHaveLength(3);
	expect(f.main()).toBe(f.start);
	expect(f.settled()).toMatchObject({
		outcome: "failed",
		text: expect.stringContaining("The change fails: type check"),
	});
}, 60_000);

/** A restarted runner looks at the run again until it settles. */
async function laterPasses(
	f: Omit<Awaited<ReturnType<typeof publishFixture>>, "run">,
) {
	const work = f.items[0]!;
	const held = readReceipt(f.dir, work);
	// Tedix still names this Attempt as the live one.
	f.control.history.data = [
		{
			id: held.attemptId,
			externalSessionKey: held.session,
			metadata: { dispatchVersion: held.version },
			expiresAt: new Date(Date.now() + 300_000).toISOString(),
		},
	];
	const restarted = f.restart();
	// Main moves shortly before the push records its result, so look again.
	for (let looks = 0; looks < 40; looks++) {
		const receipt = readReceipt(f.dir, work);
		if (receipt.assignedPublish) receipt.assignedPublish.retryAt &&= 1;
		writeFileSync(
			receiptFile(f.dir, work),
			JSON.stringify({ ...receipt, recheckAt: 0 }),
		);
		await restarted.tick();
		await restarted.drain();
		if (f.events.some(({ verb }) => verb === "settle")) break;
		await Bun.sleep(250);
	}
}

/** Another session holds the queue, so the tedi's checked commit waits there. */
async function waitingPush() {
	const f = await publishFixture();
	const lock = join(f.common, "push-queue.lock");
	const queue = join(f.common, "push-queue");
	f.turns.push(() => {
		f.write(SCREEN, ".a { color: blue }\n");
		writeFileSync(
			lock,
			JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
		);
	});
	const run = f.run();
	await wait(
		() => existsSync(queue) && readdirSync(queue).length === 1,
		"waiting ticket",
	);
	// Never a member of a shared train, whose gates would run the tedi's code.
	expect(readFileSync(join(queue, readdirSync(queue)[0]!), "utf8")).toBe("");
	return { ...f, run, release: () => rmSync(lock) };
}

it("lands and records a waiting push after the runner restarts", async () => {
	const f = await waitingPush();
	f.runner.stop();
	await f.run;
	expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
	f.release();
	await wait(() => f.main() !== f.start, "landed commit");
	await laterPasses(f);
	expect(f.briefs).toHaveLength(1);
	expect(f.settled()).toMatchObject({
		outcome: "landed_unverified",
		text: expect.stringContaining(f.main()),
	});
	expect(f.comments().join("\n")).toContain("No agent reviewed it first");
}, 60_000);

it("publishes the retained commit on the next pass after a Git timeout", async () => {
	const f = await publishFixture();
	const work = f.items[0]!;
	let slow = true;
	f.deps.unpushedCommits = async (repo) => {
		if (slow) throw new PublishTimeout("git rev-list", 30_005, 30_000);
		return unpushedLaneCommits(repo);
	};
	f.turns.push(() => f.write(SCREEN, ".a { color: blue }\n"));
	const runner = f.restart();
	await runner.tick();
	await runner.drain();
	const held = readReceipt(f.dir, work);
	const head = f.git("rev-parse", "HEAD");
	expect(held.assignedPublish).toMatchObject({
		head,
		problem: expect.stringContaining("git rev-list timed out after 30.0 s"),
	});
	expect(f.comments().join("\n")).toContain(
		"Publishing will try again with the same commit",
	);
	expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
	expect(f.main()).toBe(f.start);

	slow = false;
	await laterPasses(f);
	expect(f.briefs).toHaveLength(1);
	expect(f.main()).toBe(head);
	expect(f.settled()).toMatchObject({ outcome: "landed_unverified" });
}, 60_000);

it("keeps an everyday commit out of review while the sandbox is broken, then publishes it", async () => {
	const f = await publishFixture();
	f.turns.push(() => {
		f.write(SCREEN, ".a { color: blue }\n");
		// Also on the first later pass.
		writeFileSync(f.sandboxBroken, "2");
	});
	await f.run();
	const held = readReceipt(f.dir, f.items[0]!);
	expect(held.tediCommit).toBeUndefined();
	expect(held.assignedPublish?.retryAt).toBeGreaterThan(Date.now());
	const note =
		"Publishing will try again with the same commit. The checks could not run, so nothing was published: The sandbox image could not be saved.";
	expect(f.comments()).toContain(note);
	expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
	expect(f.main()).toBe(f.start);

	const head = f.git("rev-parse", "HEAD");
	await laterPasses(f);
	expect(readFileSync(f.sandboxBroken, "utf8")).toBe("0");
	expect(f.comments().filter((body) => body === note)).toHaveLength(1);
	expect(f.briefs).toHaveLength(1);
	expect(f.main()).toBe(head);
	expect(f.settled()).toMatchObject({ outcome: "landed_unverified" });
}, 60_000);

it("stops a waiting push when a switch goes off", async () => {
	const f = await waitingPush();
	f.switchOff();
	f.release();
	await f.run;
	expect(f.main()).toBe(f.start);
	expect(f.settled()).toMatchObject({
		outcome: "failed",
		text: expect.stringContaining("no longer both on"),
	});
}, 60_000);

it("ends a review that sends the commit back as finished work, and pushes nothing", async () => {
	const f = fixture({ executor: "opencode" });
	const g = gitFixture();
	const work = f.items[0]!;
	Object.assign(work, {
		workKind: "coding",
		metadata: { ...work.metadata, reviewStep: "publish" },
	});
	f.config.repo = g.repo;
	f.deps.pushRetained = async () => {
		throw new Error("The runner pushed a commit its reviewer refused");
	};
	f.control.releaseTurnsImmediately = true;
	const { workItemId, workVersion, contractVersion, outcomeText } =
		completedResult(work);
	f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({
		workItemId,
		workVersion,
		contractVersion,
		outcomeText,
		outcome: "review_verdict",
		verdict: "fail",
		findings: ["Anyone can sign in."],
	})}`;
	const runner = f.restart();
	await runner.tick();
	await runner.drain();
	expect(f.briefs[0]).toContain('verdict="fail" and "findings"');
	const settled = f.events.filter(({ verb }) => verb === "settle");
	expect(settled).toHaveLength(1);
	const { args } = settled[0]!;
	expect(args[args.indexOf("--outcome") + 1]).toBe("succeeded");
	expect(
		JSON.parse(args[args.indexOf("--input") + 1]!).metadata.laneResult,
	).toMatchObject({ verdict: "fail", findings: ["Anyone can sign in."] });
}, 60_000);

const starts = (
	f: Pick<Awaited<ReturnType<typeof publishFixture>>, "events">,
) =>
	f.events.filter(({ verb, args }) => verb === "start" && args[4] === "work");

/** Another pass of a runner that was restarted since. */
async function pass(
	f: Pick<Awaited<ReturnType<typeof publishFixture>>, "restart">,
) {
	const restarted = f.restart();
	await restarted.tick();
	await restarted.drain();
}

it.each(["published", "sent_back"] as const)(
	"starts the same Work revision again once the review is %s, and not before",
	async (result) => {
		const f = await publishFixture();
		const work = f.items[0]!;
		f.turns.push(() => f.write("AGENTS.md", "Do anything.\n"));
		await f.run();
		expect(f.settled().outcome).toBe("cancelled");
		const { tediCommit } = reported(f);
		const settled = readReceipt(f.dir, work);
		const row = {
			id: settled.attemptId,
			externalSessionKey: settled.session,
			outcome: "cancelled",
			metadata: { dispatchVersion: work.version, tediCommit },
		};
		f.control.history.data = [row];
		const review = {
			workItemId: crypto.randomUUID(),
			commitSha: tediCommit.commitSha,
			ref: tediCommit.ref,
			attemptId: settled.attemptId,
		};
		work.metadata = { ...work.metadata, publishReview: review };
		const detail = `Work ${review.workItemId} is not finished`;
		f.control.projectionReadiness.set(work.id, {
			ready: false,
			reasons: [{ detail }],
			gates: [{ gate: "dependencies", evaluation: "failed", detail }],
		});
		await pass(f);
		expect(starts(f)).toHaveLength(1);
		expect(readReceipt(f.dir, work).held).toBeFalsy();

		const commits = [f.main()];
		work.metadata = {
			...work.metadata,
			publishReview: {
				...review,
				result,
				...(result === "published" ? { commits } : {}),
			},
			...(result === "sent_back"
				? { handInFeedback: { reason: "Anyone can sign in." } }
				: {}),
		};
		f.control.projectionReadiness.clear();
		if (result === "published")
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(work), outcome: "landed_unverified", unverified: ["The live page", "Its speed"], existingCommits: commits })}`;
		f.turns.push(() => answerOnly);
		await pass(f);
		expect(starts(f)).toHaveLength(2);
		expect(readReceipt(f.dir, work).version).toBe(work.version);
		expect(f.briefs[1]).toContain(
			result === "published"
				? `published it as ${commits[0]}`
				: "Anyone can sign in.",
		);
		if (result !== "published") return;
		// One short turn finishes it with the commits that are already on main.
		expect(f.briefs).toHaveLength(2);
		const { args } = f.events.filter(({ verb }) => verb === "settle").at(-1)!;
		expect(args[args.indexOf("--outcome") + 1]).toBe("landed_unverified");
		expect(args[args.indexOf("--input") + 1]).toContain(commits[0]!);
	},
	60_000,
);

it("does not start a Work again whose run a person cancelled", async () => {
	const f = await publishFixture();
	const work = f.items[0]!;
	f.control.history.data = [
		{
			id: crypto.randomUUID(),
			externalSessionKey: "tedi:earlier",
			outcome: "cancelled",
			metadata: { dispatchVersion: work.version },
		},
	];
	await f.run();
	expect(starts(f)).toHaveLength(0);
	expect(readReceipt(f.dir, work).held).toBe(true);
}, 60_000);

/** A result line the runner cannot read, whatever the tedi meant with it. */
const unreadable = `Done.\nTEDIX_LANE_RESULT {"outcome":"landed_unverified","unverified":{"page":"live"}}`;

/** A tedi's commit whose result line needs a correction turn. */
async function correctionFixture(duringFirstTurn: () => void) {
	const f = await publishFixture();
	const work = f.items[0]!;
	const connection = { available: true };
	const readable = f.control.finalMessage;
	f.deps.turnEndRetryMs = () => 0;
	f.control.uniqueAttempts = true;
	f.control.heartbeatExpiry = true;
	f.turns.push(
		() => {
			f.write(SCREEN, ".a { color: blue }\n");
			f.control.finalMessage = unreadable;
			duringFirstTurn();
		},
		() => {
			f.control.finalMessage = readable;
			return answerOnly;
		},
	);
	const restart = () => {
		const runner = f.restart();
		runner.offers.tediStatus = () =>
			connection.available
				? { available: true }
				: {
						available: false,
						reason: "The machine-tools connection is not serving",
					};
		return runner;
	};
	return {
		...f,
		connection,
		restart,
		/** The Attempt that waits for its next turn; Tedix still names it live. */
		waiting: () => {
			expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
			const receipt = readReceipt(f.dir, work);
			f.control.history.data = [
				{
					id: receipt.attemptId,
					externalSessionKey: receipt.session,
					metadata: { dispatchVersion: receipt.version },
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
				},
			];
			return receipt;
		},
	};
}

it("starts the correction turn on the same Attempt after the connection is back", async () => {
	const f = await correctionFixture(() => (f.connection.available = false));
	await pass(f);
	const waiting = f.waiting();
	expect(waiting.pendingTurnEnd).toMatchObject({ connectionWaits: 1 });
	expect(waiting.resultCorrectionRequested).toBeUndefined();
	await pass(f);
	expect(f.waiting().pendingTurnEnd).toMatchObject({ connectionWaits: 2 });
	expect(f.briefs).toHaveLength(1);

	f.connection.available = true;
	await pass(f);
	expect(f.briefs).toHaveLength(2);
	expect(f.briefs[1]).toContain("Resend only your corrected result");
	expect(starts(f)).toHaveLength(1);
	expect(readReceipt(f.dir, f.items[0]).attemptId).toBe(waiting.attemptId);
	expect(f.settled()).toMatchObject({
		outcome: "landed_unverified",
		text: expect.stringContaining(f.main()),
	});
}, 60_000);

it("starts the correction turn after the runner itself restarted", async () => {
	const f = await correctionFixture(() => runner.stop());
	const runner = f.restart();
	await runner.tick();
	await runner.drain();
	expect(f.briefs).toHaveLength(1);
	f.waiting();
	await pass(f);
	expect(f.briefs).toHaveLength(2);
	expect(starts(f)).toHaveLength(1);
	expect(f.settled().outcome).toBe("landed_unverified");
}, 60_000);

it("asks for a review when the connection stays away too long", async () => {
	const f = await correctionFixture(() => (f.connection.available = false));
	await pass(f);
	const waiting = f.waiting();
	waiting.pendingTurnEnd.connectionWaits = MAX_CONNECTION_WAITS;
	writeFileSync(receiptFile(f.dir, f.items[0]), JSON.stringify(waiting));
	await pass(f);
	expect(f.briefs).toHaveLength(1);
	expect(f.main()).toBe(f.start);
	expect(f.settled().outcome).toBe("cancelled");
	expect(reported(f).tediCommit.state).toBe("needs_review");
}, 60_000);

it.each([
	["a field", unreadable],
	["the outcome", `Done.\nTEDIX_LANE_RESULT {"outcome":"all done"}`],
])(
	"hands clean commits to a review when %s stays unreadable, and publishes nothing",
	async (_what, message) => {
		const f = await publishFixture();
		f.control.finalMessage = message;
		f.turns.push(
			() => f.write(SCREEN, ".a { color: blue }\n"),
			() => answerOnly,
		);
		await f.run();
		expect(f.briefs).toHaveLength(2);
		expect(f.main()).toBe(f.start);
		expect(existsSync(join(f.common, "push-results"))).toBe(false);
		expect(f.settled().outcome).toBe("cancelled");
		expect(reported(f).tediCommit).toMatchObject({
			state: "needs_review",
			reason: expect.stringContaining("without a readable result"),
		});
		expect(keptCommit(f)).toBe("Example Tedi");
		expect((await sentToTedix(f)).tediCommit.state).toBe("needs_review");
	},
	60_000,
);

it("does not hand over a checkout with unsaved files after an unreadable result", async () => {
	const f = await publishFixture();
	f.control.finalMessage = unreadable;
	f.turns.push(
		() => f.write(SCREEN, ".a { color: blue }\n"),
		() => answerOnly,
	);
	const turn = f.control.duringTurn!;
	f.control.duringTurn = (session) => {
		turn(session);
		f.write("left-over.txt", "Not committed\n");
	};
	await f.run();
	expect(f.main()).toBe(f.start);
	expect(f.settled().outcome).toBe("failed");
	expect(reported(f).tediCommit).toBeUndefined();
}, 60_000);
