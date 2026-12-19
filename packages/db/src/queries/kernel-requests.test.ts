import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { kernelRequests } from "../schema/kernel-requests";
import { workAttempts } from "../schema/work-attempts";
import { workItems } from "../schema/work-items";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	getKernelRequest,
	listKernelRequestEvents,
	receiveKernelRequest,
} from "./kernel-requests/requests";
import {
	listDueKernelRequestsWithHomeRuns,
	listDueKernelRequestOrganizations,
} from "./kernel-requests/scheduling";
import {
	transitionKernelRequest,
	transitionKernelRequests,
} from "./kernel-requests/transitions";

const now = "2026-10-17T10:00:00.000Z";
const later = "2026-10-18T10:00:00.000Z";
function fixture(onPrepare?: (query: string) => void) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	return {
		sqlite,
		db: createDbQueryClient(createD1Facade(sqlite, { onPrepare })),
	};
}
const scope = {
	organizationId: "org-example",
	ownerUserId: "user-ada",
	id: "request-one",
};
const snapshot = {
	state: "received" as const,
	workItemId: null,
	attemptId: null,
	briefRevision: 0,
	checks: [],
	acceptanceKey: null,
	observations: [],
	outcome: null,
	delivery: null,
	learning: null,
};
const intake = {
	...scope,
	sourceKind: "home" as const,
	sourceId: "run-one",
	conversationId: "conversation-one",
	snapshot,
	nextOwner: "kernel",
	nextAction: "file",
	nextDueAt: now,
	lastEventId: "received-one",
	createdAt: now,
	updatedAt: now,
};
const transition = {
	...scope,
	expectedVersion: 1,
	eventId: "filed-one",
	snapshot: { ...snapshot, state: "filed" as const, workItemId: "work-one" },
	nextOwner: "kernel",
	nextAction: "brief",
	nextDueAt: now,
	now,
};

describe("kernel request persistence", () => {
	it("uses an indexed due-time range for tenant discovery on D1", async () => {
		let query = "";
		const { db, sqlite } = fixture((sql) => {
			query = sql;
		});
		await listDueKernelRequestOrganizations(db, now);
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(now, 5)
			.map((row) => String(row.detail))
			.join(" | ");
		expect(plan).toMatch(
			/SEARCH kernel_requests USING (?:COVERING )?INDEX \S+ \(next_due_at<\?\)/,
		);
	});
	it("skips stale writers without dropping a valid transition in the same D1 batch", async () => {
		const { db } = fixture();
		await receiveKernelRequest(db, intake);
		await transitionKernelRequest(db, transition);
		expect(
			await transitionKernelRequest(db, { ...transition, eventId: "loser" }),
		).toBeUndefined();
		const second = {
			...intake,
			id: "request-two",
			sourceId: "run-two",
			lastEventId: "received-two",
		};
		await receiveKernelRequest(db, second);
		await transitionKernelRequests(db, [
			{ ...transition, eventId: "stale-batch-writer" },
			{ ...transition, id: second.id, eventId: "filed-two" },
		]);
		expect((await listKernelRequestEvents(db, scope)).map((e) => e.id)).toEqual(
			["received-one", "filed-one"],
		);
		expect(
			(await listKernelRequestEvents(db, second)).map((e) => e.id),
		).toEqual(["received-two", "filed-two"]);
	});
	it("keeps the due page scoped and joins only eligible Home runs and Attempts", async () => {
		const { db, sqlite } = fixture();
		await db
			.insert(kernelRequests)
			.values([
				intake,
				{ ...intake, id: "matching", sourceId: "matching-run" },
				{
					...intake,
					id: "local",
					sourceKind: "agent_session_request",
					sourceId: "matching-run",
				},
				{ ...intake, id: "future", sourceId: "future-run", nextDueAt: later },
				{ ...intake, id: "closed", sourceId: "closed-run", nextDueAt: null },
				{ ...intake, id: "foreign", organizationId: "org-other" },
			]);
		const homeRun = {
			id: "matching-run",
			organizationId: scope.organizationId,
			conversationId: "conversation-one",
			status: "running" as const,
			metadata: { workItemId: "work-one" },
			createdAt: now,
			updatedAt: now,
		};
		await db
			.insert(kernelRuntimeRuns)
			.values([
				homeRun,
				{ ...homeRun, id: intake.sourceId, organizationId: "org-other" },
			]);
		await db.insert(workItems).values({
			id: "work-one",
			orgId: scope.organizationId,
			title: "Example work",
			admissionSpecRevision: "test",
			createdAt: now,
		});
		// Seed settled Attempts directly; admission is outside this suite.
		sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
		for (const [id, orgId, startedAt] of [
			["attempt-a", scope.organizationId, now],
			["attempt-z", scope.organizationId, now],
			["attempt-other", "org-other", later],
		] as const)
			await db.insert(workAttempts).values({
				id,
				orgId,
				workItemId: "work-one",
				executorType: "tedi",
				executorId: "example",
				attemptNumber: id === "attempt-a" ? 1 : 2,
				startedAt,
				heartbeatAt: startedAt,
				finishedAt: startedAt,
				runtimeState: "finished",
				outcome: "succeeded",
			});
		const params = { organizationId: scope.organizationId, now };
		const absent = { homeRun: null, work: null, attempt: null };
		expect(
			await listDueKernelRequestsWithHomeRuns(db, { ...params, limit: 50 }),
		).toMatchObject([
			{ request: { id: "local" }, ...absent },
			{
				request: { id: "matching" },
				homeRun: { id: "matching-run" },
				work: { id: "work-one" },
				attempt: { id: "attempt-z", outcome: "succeeded" },
			},
			{ request: { id: scope.id }, ...absent },
		]);
		const page = await listDueKernelRequestsWithHomeRuns(db, {
			...params,
			limit: 2,
		});
		expect(page.map(({ request }) => request.id)).toEqual([
			"local",
			"matching",
		]);
	});
	it("rejects nonterminal intake without an owner, action, or valid due time", async () => {
		const { db } = fixture();
		for (const patch of [
			{ nextOwner: "" },
			{ nextAction: "" },
			{ nextDueAt: null },
			{ nextDueAt: "invalid" },
		])
			await expect(
				receiveKernelRequest(db, { ...intake, ...patch }),
			).rejects.toThrow();
	});
	it("rolls back the state when appending the event fails", async () => {
		const { db, sqlite } = fixture();
		await receiveKernelRequest(db, intake);
		sqlite.exec(
			"CREATE TRIGGER reject_event BEFORE INSERT ON kernel_request_events BEGIN SELECT RAISE(ABORT,'simulated crash'); END",
		);
		await expect(transitionKernelRequest(db, transition)).rejects.toThrow();
		expect(await getKernelRequest(db, scope)).toMatchObject({
			version: 1,
			snapshot: { state: "received" },
		});
	});
});
