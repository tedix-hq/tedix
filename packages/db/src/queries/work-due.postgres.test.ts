import { eq } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { organizations } from "../schema-pg/tables/access";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../schema-pg/tables/external-agents";
import { tedis, tediApprovalRequests } from "../schema-pg/tables/tedis";
import {
	workAdmissions,
	workApprovalProposals,
	workAttempts,
	workEvents,
	workItems,
} from "../schema-pg/tables/work";
import { createMigratedPostgres } from "../test/test-postgres";
import { claimWorkDue, releaseWorkDue } from "./work-due";
import { heartbeatWorkItemAttempt } from "./work-items/attempt-heartbeat";

const orgId = "orchard";
const at = (minutes: number) =>
	new Date(Date.UTC(2026, 0, 1) + minutes * 60_000).toISOString();

async function fixture() {
	const { db, pg, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await pg
		.insert(organizations)
		.values({ id: orgId, name: "Orchard", slug: orgId });
	const item = (
		id: string,
		extra: Partial<typeof workItems.$inferInsert> = {},
	) =>
		pg.insert(workItems).values({
			id,
			orgId,
			title: id,
			createdAt: at(0),
			disposition: "accepted",
			admissionSpecRevision: "spec",
			...extra,
		});
	const timers = async (id: string) =>
		(
			await engine.query(
				"SELECT kind, due_at, lease_until FROM work_due WHERE org_id=$1 AND object_id=$2 ORDER BY kind",
				[orgId, id],
			)
		).rows;
	return { db, pg, item, timers };
}

async function attemptFixture() {
	const f = await fixture();
	const { pg } = f;
	const identity = {
		orgId,
		executorType: "external_agent" as const,
		executorId: "agent",
		executorSessionId: "session",
		externalSessionKey: "codex:lane",
	};
	await pg.insert(externalAgentPrincipals).values({
		id: "agent",
		organizationId: orgId,
		key: "agent",
		displayName: "Agent",
		credentialBindingType: "api_key",
		credentialBindingId: "fixture",
		createdByType: "platform",
		createdById: "fixture",
	});
	await pg.insert(externalAgentSessions).values({
		id: "session",
		organizationId: orgId,
		principalId: "agent",
		externalSessionKey: identity.externalSessionKey,
		harness: "codex",
		harnessVersion: "1",
		modelProvider: "fixture",
		modelId: "fixture",
		modelVersion: "1",
		identitySource: "explicit",
		startedAt: at(0),
		lastSeenAt: at(0),
	});
	const start = async (workItemId: string, number: number, minute: number) => {
		const id = `${workItemId}-${number}`;
		const admissionId = `${id}-admission`;
		const expiresAt = at(minute + 10);
		await pg.insert(workAdmissions).values({
			...identity,
			id: admissionId,
			workItemId,
			workItemVersion: 1,
			admissionSpecRevision: "spec",
			decision: "admitted",
			decidedAt: at(minute),
			createdAt: at(minute),
			expiresAt,
		});
		await pg.insert(workAttempts).values({
			...identity,
			workItemId,
			id,
			admissionId,
			attemptNumber: number,
			runtimeState: "running",
			startedAt: at(minute),
			heartbeatAt: at(minute),
			expiresAt,
			metadata: { lane: true },
		});
		return id;
	};
	return { ...f, start };
}

const pending = (kind: string, dueAt: string) => ({
	kind,
	due_at: dueAt,
	lease_until: "",
});

it("moves both timers on heartbeat and fences releaseWorkDue against the old claim", async () => {
	const { db, item, timers, start } = await attemptFixture();
	await item("lane");
	const attemptId = await start("lane", 1, 0);
	expect(await timers(attemptId)).toEqual([
		pending("lane-stale", at(5)),
		pending("work-attempt-lease-sweep", at(10)),
	]);
	const claimed = await claimWorkDue(db, at(5), at(20));
	expect(claimed.map((r) => r.kind)).toEqual(["lane-stale"]);
	await heartbeatWorkItemAttempt(db, {
		orgId,
		workItemId: "lane",
		attemptId,
		executor: { type: "external_agent", id: "agent" },
		sessionId: "session",
		externalSessionKey: "codex:lane",
		heartbeatAt: at(5),
		leaseTtlMs: 600_000,
	});
	await releaseWorkDue(db, claimed, at(7), true);
	expect(await timers(attemptId)).toEqual([
		pending("lane-stale", at(10)),
		pending("work-attempt-lease-sweep", at(15)),
	]);
});

it("reschedules a failed delegation on edit and clears the timer on retry", async () => {
	const { pg, item, timers, start } = await attemptFixture();
	await item("delegation", {
		provenance: { source: "kernelRuntime.directDelegation" },
	});
	const id = await start("delegation", 1, 0);
	await pg
		.update(workAttempts)
		.set({
			runtimeState: "failed",
			outcome: "failed",
			finishedAt: at(1),
			version: 2,
		})
		.where(eq(workAttempts.id, id));
	expect(await timers("delegation")).toEqual([
		pending("stale-delegation", at(7 * 1440 + 1)),
	]);
	await pg
		.update(workItems)
		.set({ updatedAt: at(2) })
		.where(eq(workItems.id, "delegation"));
	expect(await timers("delegation")).toEqual([
		pending("stale-delegation", at(7 * 1440 + 2)),
	]);
	await start("delegation", 2, 3);
	expect(await timers("delegation")).toEqual([]);
});

it("clears the uncontracted-child timer when the allocation event arrives", async () => {
	const { pg, item, timers } = await fixture();
	await item("child", { metadata: { childDelegation: { rootId: "parent" } } });
	expect(await timers("child")).toEqual([
		pending("uncontracted-child", expect.any(String)),
	]);
	await pg.insert(workEvents).values({
		id: "child",
		orgId,
		workItemId: "child",
		eventType: "work.created",
		actorType: "system",
		actorId: "fixture",
		occurredAt: at(1),
		payload: { taskContract: {} },
	});
	expect(await timers("child")).toEqual([]);
});

it("schedules repository observations, moves the ship retry, and cancels both kinds", async () => {
	const { pg, item, timers } = await fixture();
	const ship = { repositoryObserver: 1, event: { kind: "ship_red" } };
	await item("ship", { metadata: ship, deadline: at(10) });
	await item("push", {
		metadata: { repositoryObserver: 1, event: { kind: "push" } },
	});
	expect(await timers("ship")).toEqual([
		pending("repository-observer", at(10)),
	]);
	expect(await timers("push")).toEqual([
		pending("repository-observer", at(1440)),
	]);
	await pg
		.update(workItems)
		.set({ metadata: { ...ship, observerRetryAt: at(20) } })
		.where(eq(workItems.id, "ship"));
	expect(await timers("ship")).toEqual([
		pending("repository-observer", at(20)),
	]);
	await pg
		.update(workItems)
		.set({ disposition: "cancelled" })
		.where(eq(workItems.orgId, orgId));
	expect(await timers("ship")).toEqual([]);
	expect(await timers("push")).toEqual([]);
});

it("removes the approval expiry timer when the request expires", async () => {
	const { pg, timers } = await fixture();
	await pg.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "reviewer",
		organizationId: orgId,
		name: "Reviewer",
		slug: "reviewer",
	});
	await pg.insert(tediApprovalRequests).values({
		id: "request",
		orgId,
		tediId: "reviewer",
		actionType: "review",
		description: "Review",
		payload: {},
		createdAt: at(0),
		expiresAt: at(10),
	});
	expect(await timers("request")).toEqual([pending("approval-expiry", at(10))]);
	await pg
		.update(tediApprovalRequests)
		.set({ status: "expired" })
		.where(eq(tediApprovalRequests.id, "request"));
	expect(await timers("request")).toEqual([]);
});

it("reclaims a pending approval redrive at lease expiry and removes it on resolution", async () => {
	const { pg, db, item, timers } = await fixture();
	await item("approval");
	await pg.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "reviewer",
		organizationId: orgId,
		name: "Reviewer",
		slug: "reviewer",
	});
	const expiresAt = "2099-01-01T00:00:00.000Z";
	await pg.insert(workApprovalProposals).values({
		id: "proposal",
		orgId,
		workItemId: "approval",
		workItemVersion: 1,
		authorityKey: "review",
		action: "admission",
		proposal: {},
		requesterType: "system",
		requesterId: "tedix",
		approverType: "tedi",
		approverId: "reviewer",
		rationale: "Review",
		createdAt: at(0),
		expiresAt,
	});
	expect(await timers("proposal")).toEqual([
		pending("work-approval-redrive", at(0)),
	]);
	const first = await claimWorkDue(db, at(0), at(10));
	expect(first.map((r) => r.objectId)).toEqual(["proposal"]);
	expect(await claimWorkDue(db, at(9), at(20))).toEqual([]);
	const second = await claimWorkDue(db, at(10), at(20));
	expect(second).toEqual([{ ...first[0], leaseUntil: at(20) }]);
	await releaseWorkDue(db, second, at(30));
	expect(await timers("proposal")).toEqual([
		pending("work-approval-redrive", at(30)),
	]);
	await pg
		.update(workApprovalProposals)
		.set({
			status: "expired",
			resolvedAt: expiresAt,
			resolutionFence: "fixture",
			version: 2,
		})
		.where(eq(workApprovalProposals.id, "proposal"));
	expect(await timers("proposal")).toEqual([]);
});
