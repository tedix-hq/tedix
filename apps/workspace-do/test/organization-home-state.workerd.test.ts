import { env } from "cloudflare:test";
import type { KernelRequestSnapshot } from "@tedix/api-contract/schemas/kernel-request";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	kernelConversationGrants,
	kernelWakeQueue,
	tediArtifacts,
} from "@tedix/db/schema/cognitive-runtime";
import {
	kernelRequestEvents,
	kernelRequests,
} from "@tedix/db/schema/kernel-requests";
import { readHomePilotSource } from "@tedix/db/queries/kernel-home-pilot";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { beforeEach, expect, test } from "vite-plus/test";
import type { OrganizationInteractionStore } from "../src/organization-interaction-store";

const orgId = "interaction-pilot";
const now = "2026-12-01T12:00:00.000Z";
const snapshot: KernelRequestSnapshot = {
	state: "received",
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

type Stub = Pick<
	OrganizationInteractionStore,
	"pilotHomeRead" | "pilotHomeAckWake" | "pilotHomeArtifact"
>;
type Remote = {
	[Method in keyof Stub]: (
		...args: Parameters<Stub[Method]>
	) => Promise<Awaited<ReturnType<Stub[Method]>>>;
};

function store() {
	const { ORGANIZATION_INTERACTIONS } = env as unknown as {
		ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	};
	return durableObjectStubByName(
		ORGANIZATION_INTERACTIONS,
		env,
		`org:${orgId}`,
	) as unknown as Remote;
}

beforeEach(async () => {
	for (const table of [
		kernelRequests,
		kernelRequestEvents,
		kernelConversationGrants,
		kernelWakeQueue,
		tediArtifacts,
	]) {
		for (const ddl of tableDdl(table, { foreignKeys: false }))
			await env.DB.prepare(ddl).run();
		await env.DB.prepare(`DELETE FROM ${tableName(ddl(table))}`).run();
	}
});

function ddl(table: Parameters<typeof tableDdl>[0]) {
	return tableDdl(table, { foreignKeys: false })[0]!;
}
function tableName(statement: string) {
	return /CREATE TABLE (?:IF NOT EXISTS )?[`"]?(\w+)/.exec(statement)![1];
}

async function seed() {
	const db = createDbQueryClient(env.DB);
	await db.insert(kernelRequests).values({
		id: "request",
		organizationId: orgId,
		ownerUserId: "owner",
		sourceKind: "home",
		sourceId: "chat",
		conversationId: "chat",
		version: 1,
		snapshot,
		nextOwner: "kernel",
		nextAction: "probe",
		nextDueAt: now,
		lastEventId: "event-1",
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(kernelRequestEvents).values({
		id: "event-1",
		organizationId: orgId,
		ownerUserId: "owner",
		requestId: "request",
		version: 1,
		snapshot,
		createdAt: now,
	});
	await db.insert(kernelConversationGrants).values({
		id: "grant",
		organizationId: orgId,
		conversationId: "chat",
		granteeDescopeUserId: "guest",
		access: "read",
	});
	await db.insert(kernelWakeQueue).values([
		{
			id: "wake-b",
			organizationId: orgId,
			parentConversationId: "chat",
			childRunId: "run-b",
			childStatus: "completed",
			queuedAt: "2026-12-01T12:00:02.000Z",
		},
		{
			id: "wake-a",
			organizationId: orgId,
			parentConversationId: "chat",
			childRunId: "run-a",
			childStatus: "completed",
			queuedAt: "2026-12-01T12:00:01.000Z",
		},
	]);
	await db.insert(tediArtifacts).values([
		{
			id: "ready",
			organizationId: orgId,
			tediId: "tedi",
			conversationId: "chat",
			kind: "file",
			name: "report.md",
			publicationState: "ready",
			accessEnvelope: "secret-envelope",
			createdAt: now,
		},
		{
			id: "pending",
			organizationId: orgId,
			tediId: "tedi",
			conversationId: "chat",
			kind: "file",
			name: "unverified.md",
			publicationState: "pending",
			createdAt: now,
		},
	]);
	return db;
}

const request = { orgId, requestId: "request" };

test("history, wake replay and artifacts match the shared store, and outsiders are refused", async () => {
	const db = await seed();
	const shared = (await readHomePilotSource(db, {
		organizationId: orgId,
		id: "request",
	}))!;
	const owner = store();

	const read = await owner.pilotHomeRead({ ...request, actorUserId: "owner" });
	if ("error" in read) throw new Error(read.error.message);
	expect(read.ok.request).toEqual(shared.request);
	expect(read.ok.events).toEqual(shared.events);
	expect(read.ok.pendingWakes.map((wake) => wake.id)).toEqual([
		"wake-a",
		"wake-b",
	]);
	// A body whose storage is unverified is not offered, and no envelope leaks.
	expect(read.ok.artifacts.map((artifact) => artifact.id)).toEqual(["ready"]);
	expect(JSON.stringify(read)).not.toContain("secret-envelope");

	// A granted person reads the same view; anyone else is refused.
	expect(
		await owner.pilotHomeRead({ ...request, actorUserId: "guest" }),
	).toEqual(read);
	expect(
		await owner.pilotHomeRead({ ...request, actorUserId: "outsider" }),
	).toMatchObject({ error: { code: "FORBIDDEN" } });
	expect(
		await owner.pilotHomeArtifact({
			...request,
			actorUserId: "outsider",
			artifactId: "ready",
		}),
	).toMatchObject({ error: { code: "FORBIDDEN" } });
	expect(
		await owner.pilotHomeAckWake({
			...request,
			actorUserId: "outsider",
			wakeId: "wake-a",
			ackedAt: now,
		}),
	).toMatchObject({ error: { code: "FORBIDDEN" } });
	expect(
		await owner.pilotHomeArtifact({
			...request,
			actorUserId: "owner",
			artifactId: "pending",
		}),
	).toMatchObject({ error: { code: "NOT_FOUND" } });
	expect(
		await owner.pilotHomeArtifact({
			...request,
			actorUserId: "guest",
			artifactId: "ready",
		}),
	).toMatchObject({ ok: { id: "ready", name: "report.md" } });

	// The first acknowledgement wins; a retry replays it and writes nothing.
	const ack = { ...request, actorUserId: "owner", wakeId: "wake-a" };
	const first = await owner.pilotHomeAckWake({ ...ack, ackedAt: now });
	expect(first).toMatchObject({
		ok: { replayed: false, wake: { id: "wake-a", ackedAt: now } },
	});
	const retry = await owner.pilotHomeAckWake({
		...ack,
		ackedAt: "2026-12-01T13:00:00.000Z",
	});
	expect(retry).toMatchObject({
		ok: { replayed: true, wake: { ackedAt: now } },
	});
	const after = await owner.pilotHomeRead({ ...request, actorUserId: "owner" });
	if ("error" in after) throw new Error(after.error.message);
	expect(after.ok.pendingWakes.map((wake) => wake.id)).toEqual(["wake-b"]);
	const sharedAfter = (await readHomePilotSource(db, {
		organizationId: orgId,
		id: "request",
	}))!;
	expect(sharedAfter.wakes.find((wake) => wake.id === "wake-a")?.ackedAt).toBe(
		now,
	);
});

test("a revoked grant stops access on the next read", async () => {
	const db = await seed();
	const owner = store();
	expect(
		await owner.pilotHomeRead({ ...request, actorUserId: "guest" }),
	).toHaveProperty("ok");
	await db.delete(kernelConversationGrants);
	expect(
		await owner.pilotHomeRead({ ...request, actorUserId: "guest" }),
	).toMatchObject({ error: { code: "FORBIDDEN" } });
});
