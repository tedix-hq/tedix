import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CliReadError } from "./hooks/cli-json-read";
import {
	cleanupRunnerFixtures,
	fixture,
	readReceipt,
	saveReceipt,
} from "./runner-serve.test-support";

afterEach(cleanupRunnerFixtures);

const attemptId = "fictional-attempt";
const stopId = "fictional-stop";
const session = "codex:33333333-3333-4333-8333-000000000001";
const ownerUpdateRefused = new CliReadError(
	"NOT_READY: acknowledge its owner-update Interactions before closeout",
	"CONFLICT",
	409,
);

/** A run paused for urgent Work, as the server and this runner each hold it. */
function paused() {
	const f = fixture();
	const work = f.items[0]!;
	work.workKind = "coding";
	// The receipt keeps the version the run started on.
	const claimed = { ...work };
	const repo = join(f.dir, "checkout");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const attempt = {
		id: attemptId,
		externalSessionKey: session,
		metadata: { dispatchVersion: work.version },
		expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
		outcome: null as string | null,
	};
	f.control.history.data = [attempt];
	// Its live Attempt holds the Work, so nothing admits it again.
	f.control.projectionReadiness.set(work.id, {
		ready: false,
		reasons: [{ detail: "An active attempt already owns this Work Item" }],
	});
	saveReceipt(
		f.dir,
		{
			phase: "paused",
			attemptId,
			session,
			executorKey: "local-acme",
			admissionState: "admitted",
			repo,
			baseCommit: "a".repeat(40),
			pausable: true,
			paused: { at: Date.now(), reason: "urgent", urgentItemId: "urgent" },
		},
		claimed,
	);
	const server = {
		stop: false,
		stopSender: "user",
		applied: false,
		versionChanged: false,
		freeSlot: false,
		/** Runs inside resume, before the server decides. */
		beforeResume: () => {},
		readError: undefined as Error | undefined,
		resumes: 0,
	};
	f.deps.machineAdmission!.canResume = () => server.freeSlot;
	f.deps.createAttemptControl = () => ({
		pause: async () => ({}),
		resume: async () => {
			server.resumes++;
			server.beforeResume();
			if (server.stop || server.versionChanged)
				throw new CliReadError(
					"CONFLICT: WORK_VERSION_CHANGED",
					"CONFLICT",
					409,
				);
			return { attempt };
		},
	});
	// The server hands a Stop to the Attempt's holder until it is marked applied.
	f.deps.createStepSender = () => async (receipt, steps, applied) => {
		expect(receipt).toMatchObject({
			attemptId,
			session,
			executorKey: "local-acme",
		});
		expect(steps).toEqual([]);
		if (server.readError) throw server.readError;
		if (applied.includes(stopId)) server.applied = true;
		return {
			accepted: 0,
			pending:
				server.stop && !server.applied
					? [{ id: stopId, kind: "stop", senderType: server.stopSender }]
					: [],
		};
	};
	f.deps.inspectPush = async () => undefined;
	// Reading landed commits takes long enough for a lease renewal to be due.
	f.deps.workCommits = async () => {
		for (let turn = 0; turn < 3; turn++) {
			for (const wait of f.control.renewalWaits.splice(0)) wait.release();
			await new Promise((done) => setTimeout(done, 2));
		}
		return [];
	};
	const runner = f.restart();
	return {
		f,
		server,
		attempt,
		async pass() {
			await runner.tick();
			await runner.drain();
		},
		receipt: () => readReceipt(f.dir, claimed),
		save: (row: Record<string, unknown>) => saveReceipt(f.dir, row, claimed),
		settles: () => f.events.filter((event) => event.verb === "settle"),
		heartbeats: () => f.events.filter((event) => event.verb === "heartbeat"),
		comments: () =>
			f.events.filter(
				({ verb, args }) =>
					verb === "comment" && args.join(" ").includes("owner update"),
			),
		acknowledgments: () =>
			f.events.filter(
				({ args }) =>
					args.includes("interaction-list") ||
					args.includes("interaction-respond"),
			),
		starts: () =>
			f.events.filter(
				({ verb, args }) => verb === "start" && args[4] === "work",
			),
		/** Makes the held settlement due again, as 15 minutes passing would. */
		async retry() {
			saveReceipt(
				f.dir,
				{ ...readReceipt(f.dir, claimed), recheckAt: 0 },
				claimed,
			);
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
		},
	};
}

describe("a Stop on a paused run", () => {
	it("settles once under the holder, with no slot, resume or heartbeat", async () => {
		const p = paused();
		p.server.stop = true;
		p.f.control.unpushedCommits = ["b".repeat(40)];
		await p.pass();
		await p.pass();

		const [settle, ...rest] = p.settles();
		expect(rest).toEqual([]);
		expect(settle!.args[settle!.args.indexOf("--outcome") + 1]).toBe(
			"cancelled",
		);
		expect(settle!.env.TEDIX_AGENT_SESSION).toBe(session);
		expect(settle!.env.TEDIX_EXTERNAL_AGENT).toBe("local-acme");
		expect(settle!.input!.metadata).not.toHaveProperty("agentTurnStarted");
		expect(p.server.resumes).toBe(0);
		expect(p.server.applied).toBe(true);
		expect(p.heartbeats()).toEqual([]);
		expect(
			p.f.events.some(
				({ verb, args }) =>
					verb === "comment" && args.join(" ").includes("b".repeat(40)),
			),
		).toBe(true);
		expect(p.receipt()).toMatchObject({
			phase: "settled",
			outcome: "cancelled",
			held: true,
			attemptId,
		});
	});

	it("settles when the Stop lands between the read and the resume", async () => {
		const p = paused();
		p.server.freeSlot = true;
		p.server.beforeResume = () => {
			p.server.stop = true;
		};
		await p.pass();

		expect(p.server.resumes).toBe(1);
		expect(p.settles()).toHaveLength(1);
		expect(p.receipt()).toMatchObject({ outcome: "cancelled" });
	});

	it("keeps the receipt while the Stop cannot be read, then settles it", async () => {
		const p = paused();
		p.server.freeSlot = true;
		p.server.stop = true;
		p.server.readError = new CliReadError("fetch failed");
		await p.pass();
		expect(p.receipt()).toMatchObject({ phase: "paused" });

		p.server.readError = undefined;
		await p.pass();
		expect(p.settles()).toHaveLength(1);
		expect(p.receipt()).toMatchObject({ outcome: "cancelled" });
	});

	it.each([
		["a passing fault", new CliReadError("fetch failed")],
		// A server older than this runner refuses even a person's Stop.
		["an unacknowledged owner update", ownerUpdateRefused],
	])(
		"retries a settlement refused for %s without a heartbeat",
		async (_, e) => {
			const p = paused();
			p.server.stop = true;
			p.f.control.settlementError = e;
			await p.pass();
			expect(p.receipt()).toMatchObject({
				phase: "settling",
				outcome: "cancelled",
			});

			p.f.control.settlementError = undefined;
			p.save({ ...p.receipt(), recheckAt: 0 });
			const restarted = p.f.restart();
			await restarted.tick();
			await restarted.drain();

			expect(p.heartbeats()).toEqual([]);
			// Nobody answers an update for an agent that never read it.
			expect(
				p.f.events.filter(
					({ args }) =>
						args.includes("interaction-list") ||
						args.includes("interaction-respond"),
				),
			).toEqual([]);
			// A refusal never turns the Stop into a failed run.
			for (const { args } of p.settles())
				expect(args[args.indexOf("--outcome") + 1]).toBe("cancelled");
			expect(p.receipt()).toMatchObject({
				phase: "settled",
				outcome: "cancelled",
			});
		},
	);

	it("writes nothing more once another holder owns the Attempt", async () => {
		const p = paused();
		p.server.stop = true;
		p.f.control.settlementError = new CliReadError(
			"STALE_ATTEMPT: no longer current",
			"CONFLICT",
			409,
		);
		await p.pass();
		const refused = p.settles().length;
		p.attempt.externalSessionKey = "codex:another-holder";
		p.attempt.outcome = "expired";
		p.save({ ...p.receipt(), recheckAt: 0 });
		await p.pass();

		expect(p.settles()).toHaveLength(refused);
		expect(p.receipt()).toMatchObject({ phase: "deferred" });
	});
});

describe("a paused run Tedix will not settle over an unread owner update", () => {
	async function held() {
		const p = paused();
		// A tedi's Stop: Tedix still requires the update to be acknowledged.
		p.server.stop = true;
		p.server.stopSender = "tedi";
		p.f.control.settlementError = ownerUpdateRefused;
		await p.pass();
		return p;
	}

	it("holds it, says why once, and does not retry at once", async () => {
		const p = await held();
		await p.pass();
		const restarted = p.f.restart();
		await restarted.tick();
		await restarted.drain();

		expect(p.settles()).toHaveLength(1);
		expect(p.receipt()).toMatchObject({
			phase: "settling",
			outcome: "cancelled",
			held: true,
			note: "Stopped by a tedi",
		});
		expect(p.receipt().recheckAt).toBeGreaterThan(Date.now() + 14 * 60_000);

		await p.retry();
		expect(p.settles()).toHaveLength(2);
		const [comment, ...more] = p.comments();
		expect(more).toEqual([]);
		expect(comment!.args.join(" ")).toContain(
			"Acknowledge the owner update before closeout",
		);
		expect(p.acknowledgments()).toEqual([]);
		expect(p.heartbeats()).toEqual([]);
		expect(p.server.resumes).toBe(0);
	});

	it("settles it once the owner cancels the request", async () => {
		const p = await held();
		p.f.control.settlementError = undefined;
		await p.retry();

		expect(p.receipt()).toMatchObject({
			phase: "settled",
			outcome: "cancelled",
		});
		expect(p.acknowledgments()).toEqual([]);
		expect(p.starts()).toEqual([]);
	});

	it("neither settles nor restarts it after Tedix expires the Attempt", async () => {
		const p = await held();
		p.attempt.outcome = "expired";
		p.attempt.expiresAt = new Date(Date.now() - 1000).toISOString();
		await p.retry();
		await p.pass();

		expect(p.settles()).toHaveLength(1);
		expect(p.receipt()).toMatchObject({
			phase: "deferred",
			outcome: "expired",
			held: true,
		});
		expect(p.starts()).toEqual([]);
		expect(p.server.resumes).toBe(0);
	});

	// The control: a run that finished did read its Work, so the runner answers.
	it("still answers a late update for a run that was not paused", async () => {
		const p = paused();
		const { paused: _, ...row } = p.receipt();
		p.save({ ...row, phase: "settling", outcome: "succeeded" });
		Object.defineProperty(p.f.control, "settlementError", {
			get: () => (p.settles().length === 1 ? ownerUpdateRefused : undefined),
		});
		await p.pass();

		expect(
			p.f.events.some(({ args }) => args.includes("interaction-list")),
		).toBe(true);
		expect(p.settles()).toHaveLength(2);
		expect(p.receipt()).toMatchObject({
			phase: "settled",
			outcome: "succeeded",
		});
	});
});

describe("a paused run nobody stopped", () => {
	it("resumes its Attempt once a slot is free", async () => {
		const p = paused();
		await p.pass();
		expect(p.server.resumes).toBe(0);

		p.server.freeSlot = true;
		p.f.control.releaseTurnsImmediately = true;
		await p.pass();
		expect(p.server.resumes).toBe(1);
		expect(
			p.f.events.some(
				({ verb, args }) => verb === "start" && args[4] === "work",
			),
		).toBe(false);
	});

	it("releases locally, unsettled, when only the Work version changed", async () => {
		const p = paused();
		p.server.freeSlot = true;
		p.server.versionChanged = true;
		await p.pass();

		expect(p.settles()).toEqual([]);
		expect(p.receipt()).toMatchObject({
			phase: "deferred",
			outcome: "expired",
		});
	});
});
