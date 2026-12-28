import { organizations } from "@tedix/db/schema-pg/tables/access";
import { chatDispatchIdempotency } from "@tedix/db/schema-pg/tables/kernel";
import { tediRuntimeEvents, tedis } from "@tedix/db/schema-pg/tables/tedis";
import { asc, inArray } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import { createApiPostgresFixture } from "./__tests__/api-postgres";
import {
	findOrphanRuns,
	getOrphanRunHealth,
	type OrphanSealedChild,
	sweepOrphanRuns,
} from "./cognitive-runtime/orphan-runs";

type RuntimeEvent = typeof tediRuntimeEvents.$inferInsert;
type DispatchMapping = typeof chatDispatchIdempotency.$inferInsert;

const NOW = new Date("2026-05-25T20:00:00.000Z");
const ago = (minutes: number) =>
	new Date(NOW.getTime() - minutes * 60_000).toISOString();
const OPTIONS = { now: NOW, orphanAgeMinutes: 15, activityWindowMinutes: 5 };
const ORG = "org-1";
const OTHER_ORG = "org-2";
const TEDI = "tedi-1";
const CONVERSATION = "agent:main:main";

function event(
	runId: string,
	kind: RuntimeEvent["kind"],
	minutesAgo: number,
	overrides: Partial<Pick<RuntimeEvent, "organizationId" | "payload">> = {},
): RuntimeEvent {
	const organizationId = overrides.organizationId ?? ORG;
	return {
		id: `${organizationId}:${runId}:${kind}`,
		organizationId,
		tediId: TEDI,
		conversationId: CONVERSATION,
		runId,
		kind,
		runtimeBackend: "cloudflare-agents",
		createdAt: ago(minutesAgo),
		payload: overrides.payload,
	};
}

function start(runId: string, minutesAgo = 16, organizationId = ORG) {
	return event(runId, "run.started", minutesAgo, { organizationId });
}

function mapping(
	idempotencyKey: string,
	runId: string,
	organizationId = ORG,
): DispatchMapping {
	return {
		tediId: TEDI,
		organizationId,
		conversationId: CONVERSATION,
		idempotencyKey,
		runId,
		createdAt: NOW.toISOString(),
	};
}

async function setup(
	initialEvents: RuntimeEvent[],
	dispatchMappings: DispatchMapping[] = [],
) {
	const fixture = await createApiPostgresFixture();
	await fixture.seed(
		organizations,
		[ORG, OTHER_ORG].map((id) => ({ id, name: id, slug: id })),
	);
	await fixture.seed(tedis, [
		{ id: TEDI, organizationId: ORG, name: TEDI, slug: TEDI },
	]);
	await fixture.seed(tediRuntimeEvents, initialEvents);
	await fixture.seed(chatDispatchIdempotency, dispatchMappings);
	return {
		db: fixture.db,
		recordEvent: (row: RuntimeEvent) => fixture.seed(tediRuntimeEvents, [row]),
		settlements: () =>
			fixture.read(tediRuntimeEvents, {
				where: inArray(tediRuntimeEvents.kind, ["run.completed", "run.failed"]),
				orderBy: [asc(tediRuntimeEvents.runId)],
			}),
	};
}

describe("orphan-run sweep", () => {
	it("settles only the oldest orphan within the tick limit and leaves the rest for the next tick", async () => {
		const { db, settlements } = await setup([
			start("newer"),
			start("oldest", 18),
		]);

		await sweepOrphanRuns(db, { ...OPTIONS, limit: 1 });
		expect(await settlements()).toMatchObject([
			{
				runId: "oldest",
				kind: "run.failed",
				payload: { reason: "runtime_dropped" },
				runtimeMetadata: { reason: "runtime_dropped" },
			},
		]);

		const next = await sweepOrphanRuns(db, OPTIONS);
		expect(next.sweptRunIds).toEqual(["newer"]);
	});

	it("calls onSealed once per settled child and continues after a parent write fails", async () => {
		const { db, settlements } = await setup([
			start("first-child", 17),
			start("second-child"),
		]);
		const onSealed = vi
			.fn<(input: OrphanSealedChild) => Promise<boolean>>()
			.mockRejectedValueOnce(new Error("parent write failed"))
			.mockResolvedValue(true);

		const result = await sweepOrphanRuns(db, { ...OPTIONS, onSealed });
		expect((await settlements()).map((event) => event.runId)).toEqual([
			"first-child",
			"second-child",
		]);
		await sweepOrphanRuns(db, { ...OPTIONS, onSealed });

		expect(onSealed.mock.calls.map(([input]) => input)).toMatchObject([
			{
				candidate: { runId: "first-child", organizationId: ORG, tediId: TEDI },
				terminalKind: "run.failed",
			},
			{
				candidate: { runId: "second-child", organizationId: ORG, tediId: TEDI },
				terminalKind: "run.failed",
			},
		]);
		expect(result).toMatchObject({
			propagatedRunIds: ["second-child"],
			errors: [expect.stringMatching(/first-child.*parent write failed/)],
		});
	});

	it("leaves runs with recent output, tool activity, heartbeats or retries alone", async () => {
		const { db } = await setup([
			start("streaming"),
			event("streaming", "message.delta", 2),
			start("using-tools"),
			event("using-tools", "tool.completed", 2),
			start("heartbeat"),
			event("heartbeat", "message.progress", 2),
			start("retrying"),
			event("retrying", "step.retry", 2),
		]);

		expect(await findOrphanRuns(db, OPTIONS)).toEqual([]);
	});

	it("does not select failed or canceled runs again", async () => {
		const { db } = await setup([
			start("failed"),
			event("failed", "run.failed", 10),
			start("canceled"),
			event("canceled", "run.canceled", 10),
		]);

		expect(await findOrphanRuns(db, OPTIONS)).toEqual([]);
	});

	it("leaves a run parked until its approval is resolved", async () => {
		const { db, recordEvent } = await setup([
			start("approval-run"),
			event("approval-run", "approval.requested", 10),
		]);

		expect(await findOrphanRuns(db, OPTIONS)).toEqual([]);
		await recordEvent(event("approval-run", "approval.resolved", 9));
		const result = await sweepOrphanRuns(db, OPTIONS);
		expect(result.sweptRunIds).toEqual(["approval-run"]);
	});

	it("only settles an enqueue receipt if its mapped run has no evidence of progress or completion", async () => {
		const { db } = await setup(
			[
				start("completed-dispatch"),
				event("completed-backend", "run.completed", 10),
				start("active-dispatch"),
				event("active-backend", "message.delta", 2),
				start("unproved-dispatch"),
			],
			[
				mapping("completed-dispatch", "completed-backend"),
				mapping("active-dispatch", "active-backend"),
				mapping("unproved-dispatch", "unproved-backend"),
			],
		);

		const result = await sweepOrphanRuns(db, OPTIONS);
		expect(result.sweptRunIds).toEqual(["unproved-dispatch"]);
	});

	it("recovers a successful reply but does not promote subprocess output or a failed reply", async () => {
		const { db, settlements } = await setup([
			start("finished-reply", 19),
			event("finished-reply", "message.completed", 10),
			start("finished-subprocess", 18),
			event("finished-subprocess", "artifact.created", 10, {
				payload: {
					artifact: {
						metadata: {
							eventType: "workstation.process.completed",
							exitCode: 0,
						},
					},
				},
			}),
			start("failed-reply", 17),
			event("failed-reply", "message.completed", 10, {
				payload: { status: "failed" },
			}),
			start("reply-with-error"),
			event("reply-with-error", "message.completed", 10, {
				payload: { error: { message: "failed" } },
			}),
		]);

		await sweepOrphanRuns(db, OPTIONS);
		const terminalEvents = await settlements();
		expect(terminalEvents).toMatchObject([
			{ runId: "failed-reply", kind: "run.failed" },
			{
				runId: "finished-reply",
				kind: "run.completed",
				runtimeMetadata: { recoveredFrom: "terminal_lost" },
			},
			{ runId: "finished-subprocess", kind: "run.failed" },
			{ runId: "reply-with-error", kind: "run.failed" },
		]);
		expect(terminalEvents[1]?.payload).not.toHaveProperty("reason");
	});
});

describe("orphan-run health", () => {
	it("reports exact counts without leaking foreign starts or using foreign events as evidence", async () => {
		const { db } = await setup([
			start("local-run"),
			start("foreign-run", 16, OTHER_ORG),
			event("local-run", "run.completed", 10, { organizationId: OTHER_ORG }),
			event("local-run", "message.progress", 2, { organizationId: OTHER_ORG }),
			event("local-run", "message.completed", 10, {
				organizationId: OTHER_ORG,
			}),
		]);

		expect(await getOrphanRunHealth(db, ORG, OPTIONS)).toMatchObject({
			candidateCount: 1,
			candidateCountRelation: "exact",
			succeededLostCount: 0,
			succeededLostCountRelation: "exact",
			truncated: false,
			samples: [{ runId: "local-run", succeededLost: false }],
		});
	});

	it("does not let a foreign approval resolution unpark a waiting run", async () => {
		const { db } = await setup([
			start("approval-run"),
			event("approval-run", "approval.requested", 10),
			event("approval-run", "approval.resolved", 9, {
				organizationId: OTHER_ORG,
			}),
		]);

		const health = await getOrphanRunHealth(db, ORG, OPTIONS);
		expect(health.candidateCount).toBe(0);
	});

	it("ignores foreign dispatch mappings and foreign evidence for local mappings", async () => {
		const { db } = await setup(
			[
				start("foreign-mapping", 17),
				event("local-backend", "run.completed", 10),
				start("foreign-evidence"),
				event("foreign-backend", "run.completed", 10, {
					organizationId: OTHER_ORG,
				}),
			],
			[
				mapping("foreign-mapping", "local-backend", OTHER_ORG),
				mapping("foreign-evidence", "foreign-backend"),
			],
		);

		const health = await getOrphanRunHealth(db, ORG, OPTIONS);
		expect(health.samples.map((sample) => sample.runId)).toEqual([
			"foreign-mapping",
			"foreign-evidence",
		]);
	});

	it("reports lower bounds when more candidates exist than fit in the sample", async () => {
		const { db } = await setup([
			start("oldest", 18),
			event("oldest", "message.completed", 10),
			start("second", 17),
			start("third"),
		]);

		expect(
			await getOrphanRunHealth(db, ORG, { ...OPTIONS, sampleLimit: 1 }),
		).toMatchObject({
			candidateCount: 2,
			candidateCountRelation: "at_least",
			succeededLostCount: 1,
			succeededLostCountRelation: "at_least",
			truncated: true,
			samples: [{ runId: "oldest", succeededLost: true }],
		});
	});
});
