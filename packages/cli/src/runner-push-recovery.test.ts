import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { localRouteBackoffs, recordRouteResult } from "./lane-route-health";
import {
	cleanupRunnerFixtures,
	completedResult,
	fixture,
	readReceipt,
	runTurn,
	saveReceipt,
	until,
} from "./runner-serve.test-support";

afterEach(cleanupRunnerFixtures);

const conflict =
	"Push refused: this change conflicts with origin/main or with a change published just before it; rebase onto origin/main, resolve the conflict, then run bun run push again.";
const stoppedPush = 'error: script "push" was terminated by signal SIGTERM';
const landedSha = "c".repeat(40);

function settlement(f: ReturnType<typeof fixture>, outcome: string) {
	const settlements = f.events.filter((event) => event.verb === "settle");
	expect(settlements).toHaveLength(1);
	const result = settlements[0]!;
	expect(result.args[result.args.indexOf("--outcome") + 1]).toBe(outcome);
	return result;
}

function pushFixture() {
	const f = fixture();
	const work = f.items[0]!;
	work.workKind = "coding";
	f.deps.provision = (_source, destination) => {
		mkdirSync(destination, { recursive: true });
		return destination;
	};
	f.control.declareCompleted = false;
	f.control.duringTurn = () => {
		const start = f.events.find(
			({ verb, args }) => verb === "start" && args[4] === "work",
		)!;
		f.control.history.data = [
			{
				id: "fictional-attempt",
				externalSessionKey: start.env.TEDIX_AGENT_SESSION,
				metadata: { dispatchVersion: work.version },
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			},
		];
	};
	return Object.assign(f, {
		incomplete(remaining: string) {
			f.control.codexResultFile = JSON.stringify({
				...completedResult(work),
				outcome: "incomplete",
				remaining,
			});
		},
		async recheck() {
			saveReceipt(f.dir, { ...readReceipt(f.dir, work), recheckAt: 0 }, work);
			const runner = f.restart();
			await runner.tick();
			await runner.drain();
		},
	});
}

it.each(["coding", "research"] as const)(
	"only checkpoints costly coding turns (%s)",
	async (kind) => {
		const f = pushFixture();
		f.items[0]!.workKind = kind;
		const launch = f.deps.launch!;
		const request = {
			model: "test-model",
			input: 80_000,
			cached: 40_000,
			cacheWrite: 40_000,
			output: 10,
			reasoning: 0,
			modelContextWindow: 100_000,
		};
		f.deps.launch = async (args, deps) => {
			const turn = launch(args, deps);
			const sample = {
				model: request.model,
				usage: { input: 240_000, output: 30, cached: 120_000, reasoning: 0 },
			};
			deps?.onRunnerSample?.(sample);
			const aggregate = {
				...request,
				granularity: "aggregate" as const,
				input: 240_000,
				cacheWrite: 120_000,
			};
			for (const usageSamples of [
				[aggregate, request],
				[request],
				[request],
				[request, request],
				[request, request],
			]) {
				deps?.onRunnerSample?.({ ...sample, usageSamples });
			}
			return turn;
		};
		f.control.unpushedCommits = [landedSha];
		f.incomplete("Needs more work");
		await runTurn(f, () => {
			expect(readReceipt(f.dir).unpushedCommits ?? []).toEqual(
				kind === "coding" ? [landedSha] : [],
			);
			expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
		});
		const warnings = f.control.stepCalls
			.flatMap((call) => call.steps.map((step) => step.text))
			.filter((text) => text.includes("Save progress"));
		expect(f.briefs).toHaveLength(1);
		if (kind !== "coding") {
			expect(warnings).toHaveLength(0);
			return;
		}
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain("80000 input tokens");
		expect(warnings[1]).toContain(
			"80000 tokens across two consecutive requests",
		);
	},
);

it("settles session expiry without leaking private diagnostics to Work", async () => {
	const f = fixture();
	f.control.duringTurn = () => {
		throw new Error("Session credential has expired: private diagnostics");
	};
	const runner = f.dispatcher;
	await runner.tick();
	await runner.drain();
	expect(settlement(f, "expired").input?.metadata).toMatchObject({
		failureCategory: "credential_expired",
	});
	const comments = JSON.stringify(
		f.events.filter(({ verb }) => verb === "comment").map(({ args }) => args),
	);
	expect(comments).toContain("Blocked on an expired credential");
	expect(comments).not.toContain("private diagnostics");
});

describe("push conflict recovery", () => {
	it.each([
		{
			name: "recovers with a rebased commit",
			refusal: conflict,
			turns: 2,
			outcome: "landed_unverified",
		},
		{
			name: "stops retrying a persistent conflict",
			refusal: conflict,
			turns: 3,
			outcome: "rejected",
			category: "push_conflict",
		},
		{
			name: "does not rebase unrelated history",
			refusal:
				"Push refused: this checkout shares no history with origin/main, whose history was replaced; never rebase or merge it.",
			turns: 1,
			outcome: "rejected",
			category: "agent_gave_up",
		},
	])("$name", async ({ refusal, turns, outcome, category }) => {
		const f = pushFixture();
		f.incomplete(refusal);
		const sessions: string[] = [];
		f.control.duringTurn = (session) => {
			sessions.push(session);
		};
		const runner = f.dispatcher;
		await runner.tick();
		for (let turn = 0; turn < turns; turn++) {
			await until(() => f.releases.length === turn + 1);
			if (turn === 1) {
				expect(f.briefs[turn]).toMatch(
					/rebase your existing commits.*bun run push again/,
				);
				expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
			}
			if (outcome === "landed_unverified" && turn === 1) {
				f.control.commits = [landedSha];
				f.control.codexResultFile = JSON.stringify({
					...completedResult(f.items[0]!),
					outcome,
					unverified: "Awaiting live verification",
				});
			}
			f.releases[turn]!();
		}
		await runner.drain();
		expect(
			f.events.filter(
				({ verb, args }) => verb === "start" && args[4] === "work",
			),
		).toHaveLength(1);
		expect(sessions).toEqual(Array(turns).fill(sessions[0]));
		const result = settlement(f, outcome);
		if (category)
			expect(result.input?.metadata).toMatchObject({
				failureCategory: category,
			});
	});
});

describe("push recovery after an agent turn ends", () => {
	it("keeps the checkout and renews the lane credential until a replacement ticket lands", async () => {
		const f = pushFixture();
		f.incomplete(stoppedPush);
		f.control.cleanupRemoves = true;
		const work = f.items[0]!;
		let ticket = { id: "original", state: "pending" };
		f.deps.inspectPush = async () => ({ ...ticket, refusal: undefined });
		await runTurn(f);

		expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
		const waiting = readReceipt(f.dir, work);
		expect(existsSync(waiting.repo)).toBe(true);
		const store = join(
			f.dir,
			"runs",
			`${work.id}-${work.version}`,
			`${waiting.attemptId}-agent`,
		);
		mkdirSync(store, { recursive: true });
		const renewals: string[] = [];
		f.deps.writeLaneCredential = async ({ sessionKey, storeDir }) => {
			renewals.push(`${sessionKey}:${storeDir}`);
			return { principalKey: "fictional", expiresAt: 0, usableUntil: 0 };
		};
		await f.recheck();
		expect(renewals).toContain(`${waiting.session}:${store}`);
		// No settlement pass runs while a slow queue holds the ticket.
		renewals.length = 0;
		await f.renewOnce();
		await until(() => renewals.includes(`${waiting.session}:${store}`));

		f.control.recoveryPush = async (_repo, env) => {
			expect(env).toMatchObject({
				TEDIX_AGENT_SESSION: waiting.session,
				TEDIX_EXTERNAL_AGENT: waiting.executorKey,
				TEDIX_LANE_AGENT_STORE: store,
			});
			ticket = { id: "replacement", state: "pending" };
		};
		ticket = { ...ticket, state: "interrupted" };
		await f.recheck();
		expect(readReceipt(f.dir, work).waitingForLanding).toBe("replacement");

		ticket = { ...ticket, state: "passed" };
		f.control.commits = [landedSha];
		await f.recheck();
		expect(settlement(f, "landed_unverified").input?.settlement).toEqual({
			mode: "commit",
			commitShas: [landedSha],
		});
		expect(existsSync(waiting.repo)).toBe(false);
	});

	it("reports the queue's refusal instead of the stopped push follower", async () => {
		const f = pushFixture();
		f.incomplete(stoppedPush);
		let failed = false;
		f.deps.inspectPush = async () =>
			failed
				? { id: "original", state: "failed", refusal: conflict }
				: { id: "original", state: "pending", refusal: undefined };
		await runTurn(f);
		failed = true;
		await f.recheck();
		const result = settlement(f, "failed");
		const note = result.args[result.args.indexOf("--note") + 1];
		expect(note).toContain(conflict);
		expect(note).not.toContain(stoppedPush);
	});

	it.each(["unfinished result", "disconnected turn"])(
		"lands retained commits after %s",
		async (reason) => {
			const f = pushFixture();
			f.control.unpushedCommits = ["b".repeat(40)];
			if (reason === "unfinished result") {
				f.incomplete("The committed change still needs to land.");
			} else {
				f.control.finalMessage = "Error: Codex app-server closed";
				f.control.telemetryOutcome = "failed";
				f.control.exitCode = 1;
			}
			let pushes = 0;
			let passed = false;
			f.control.recoveryPush = async () => {
				pushes++;
			};
			f.deps.inspectPush = async () =>
				pushes
					? {
							id: "runner-ticket",
							state: passed ? "passed" : "pending",
							refusal: undefined,
						}
					: undefined;
			await runTurn(f);
			expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);

			passed = true;
			f.control.commits = [landedSha];
			f.control.unpushedCommits = [];
			await f.recheck();
			expect(pushes).toBe(1);
			expect(settlement(f, "landed_unverified").input?.settlement).toEqual({
				mode: "commit",
				commitShas: [landedSha],
			});
		},
	);
});

it("retries a lapsed-credential refusal once, then records a blocker", async () => {
	const f = pushFixture();
	const refusal =
		"Push refused: this lane's run has ended, so its credential can no longer authorize the push and it left the queue before joining a train.";
	f.incomplete(refusal);
	f.control.unpushedCommits = ["b".repeat(40)];
	let pushes = 0;
	let pending = false;
	f.deps.inspectPush = async () =>
		pending
			? { id: `ticket-${pushes}`, state: "pending", refusal: undefined }
			: { id: `ticket-${pushes}`, state: "failed", refusal };
	f.control.recoveryPush = async () => {
		pushes++;
		pending = true;
	};
	await runTurn(f);
	pending = false;
	await f.recheck();
	expect(pushes).toBe(1);
	expect(settlement(f, "expired").input?.metadata).toMatchObject({
		failureCategory: "credential_expired",
		failureStep: "push",
	});
	const blockers = f.events.filter(
		({ verb, args }) =>
			verb === "comment" &&
			args.some((arg) => arg.includes("Blocked on an expired lane credential")),
	);
	expect(blockers).toHaveLength(1);
});

it.each([
	{
		name: "a check refused the change",
		refusal:
			'Push refused: the pre-push gate "lint:repo" failed on this change; fix what it reports, then run bun run push again.',
		paused: false,
	},
	{
		name: "Git timed out",
		refusal:
			"Push refused: integration worktree setup failed (Git exit status 124: Git timed out).",
		paused: false,
	},
	{
		name: "the agent lost its connection before the push",
		refusal: conflict,
		disconnected: true,
		paused: true,
	},
])(
	"counts only route faults toward a pause when $name",
	async ({ refusal, disconnected, paused }) => {
		const f = pushFixture();
		if (disconnected) {
			f.control.finalMessage = "stream disconnected before completion";
			f.control.telemetryOutcome = "failed";
			f.control.exitCode = 1;
		} else f.incomplete(refusal);
		f.deps.inspectPush = async () => ({
			id: "ticket",
			state: "failed",
			refusal,
		});
		await runTurn(f);

		const settled = readReceipt(f.dir);
		expect(settled.failure).toMatchObject({ step: "push" });
		// One earlier route failure: a second one within 30 minutes pauses it.
		recordRouteResult(
			f.dir,
			{
				...settled,
				attemptId: "earlier-route-failure",
				routeHealthAt: Date.now() - 60_000,
				failure: {
					category: "runner_error",
					step: "execution",
					source: "runner",
				},
			},
			Date.now(),
		);
		const backoffs = localRouteBackoffs(f.dir, Date.now());
		expect([...backoffs.values()].some(({ size }) => size > 0)).toBe(paused);
	},
);
