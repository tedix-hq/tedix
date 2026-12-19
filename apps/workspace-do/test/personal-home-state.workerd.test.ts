import { env, runInDurableObject } from "cloudflare:test";
import { createDbClient } from "@tedix/db/client";
import type { PersonalHomeRows } from "@tedix/db/queries/durable-sqlite/personal-home-rpc";
import {
	acknowledgeKernelWake,
	listPendingKernelWakes,
} from "@tedix/db/queries/kernel-do-storage";
import { findPersonalHomeOwner } from "@tedix/db/queries/kernel-home-pilot";
import { kernelConversations } from "@tedix/db/schema/kernel-conversations";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import { kernelWakeQueue } from "@tedix/db/schema/kernel-child-run-coordination";
import { kernelRequests } from "@tedix/db/schema/kernel-requests";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { expect, test } from "vite-plus/test";
import { personChatsName } from "../src/person-chats";

const owner = { organizationId: "interaction-pilot", userId: "owner" };
const now = "2026-12-01T12:00:00.000Z";

test("the personal owner replaces canonical artifact pages without inheriting the old cap", async () => {
	const stub = env.WORKSPACE.getByName(personChatsName(owner));
	const other = { ...owner, userId: "outsider" };
	const artifacts: PersonalHomeRows["artifacts"] = Array.from(
		{ length: 201 },
		(_, index) => ({
			id: `artifact-${index}`,
			tediId: "tedi",
			kind: "file",
			name: "Result",
			mimeType: null,
			sizeBytes: null,
			accessClassification: null,
			createdAt: now,
		}),
	);
	await runInDurableObject(stub, (instance) => {
		expect(() =>
			instance.refreshPersonalHomePage(
				other,
				"artifacts",
				"child-run",
				artifacts,
			),
		).toThrow("owner does not match");
	});
	expect(
		await stub.refreshPersonalHomePage(
			owner,
			"artifacts",
			"child-run",
			artifacts,
		),
	).toEqual(artifacts);
	const [last] = artifacts.slice(-1);
	expect(
		await stub.refreshPersonalHomePage(owner, "artifacts", "child-run", [
			last!,
		]),
	).toEqual([last]);
	expect(
		await stub.refreshPersonalHomePage(owner, "artifacts", "child-run", []),
	).toEqual([]);
	await runInDurableObject(stub, (_instance, { storage }) => {
		expect(
			storage.sql.exec("SELECT * FROM personal_home_pages").toArray(),
		).toEqual([]);
	});
});

test("only live, personal no-workspace Home conversations select the user object", async () => {
	for (const table of [
		kernelConversations,
		kernelRuntimeRuns,
		kernelRequests,
	]) {
		for (const ddl of tableDdl(table, { foreignKeys: false }))
			await env.DB.prepare(ddl).run();
	}
	const db = createDbClient(env.DB);
	const scope = {
		organizationId: owner.organizationId,
		conversationId: "chat",
	};
	await db.insert(kernelConversations).values({
		...scope,
		id: "chat-index",
		lastMessageAt: now,
	});
	const request = {
		...scope,
		ownerUserId: owner.userId,
		sourceKind: "home",
		sourceId: "run",
		id: "home:run",
		snapshot: {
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
		},
		nextOwner: "kernel",
		nextAction: "probe",
		lastEventId: "event",
		createdAt: now,
		updatedAt: now,
	} satisfies typeof kernelRequests.$inferInsert;
	await db.insert(kernelRequests).values(request);
	await db.insert(kernelRuntimeRuns).values({ ...scope, id: "run" });
	expect(await findPersonalHomeOwner(db, scope)).toEqual(owner);
	expect(
		await findPersonalHomeOwner(db, { ...scope, organizationId: "other-org" }),
	).toBeUndefined();
	await db.insert(kernelRequests).values({
		...request,
		id: "home:second-run",
		sourceId: "second-run",
		ownerUserId: "other-user",
	});
	await db.insert(kernelRuntimeRuns).values({ ...scope, id: "second-run" });
	expect(await findPersonalHomeOwner(db, scope)).toBeUndefined();
	await db.delete(kernelRequests);
	await db.insert(kernelRequests).values(request);
	await db.update(kernelConversations).set({ workspaceId: "workspace" });
	expect(await findPersonalHomeOwner(db, scope)).toBeUndefined();
	await db
		.update(kernelConversations)
		.set({ workspaceId: null, deletedAt: now });
	expect(await findPersonalHomeOwner(db, scope)).toBeUndefined();
});

test("wake pages continue past acknowledged rows and an exact retry keeps the first receipt", async () => {
	for (const ddl of tableDdl(kernelWakeQueue, { foreignKeys: false }))
		await env.DB.prepare(ddl).run();
	const db = createDbClient(env.DB);
	const organizationId = owner.organizationId;
	const conversationId = "parent";
	const wakes = Array.from({ length: 51 }, (_, index) => ({
		id: `wake-${String(index).padStart(2, "0")}`,
		organizationId,
		parentConversationId: conversationId,
		childRunId: `task-${index}`,
		childStatus: "completed",
		queuedAt: now,
	}));
	for (const wake of wakes) await db.insert(kernelWakeQueue).values(wake);
	const page = { organizationId, limit: 50 };
	const pending = await listPendingKernelWakes(db, page);
	expect(pending.map((row) => row.id)).toEqual(
		wakes.slice(0, 50).map((row) => row.id),
	);
	const ack = {
		organizationId,
		conversationId,
		ids: pending.map((row) => row.id),
	};
	await acknowledgeKernelWake(db, {
		...ack,
		conversationId: "other",
		ackedAt: now,
	});
	expect(await listPendingKernelWakes(db, page)).toEqual(pending);
	await acknowledgeKernelWake(db, { ...ack, ackedAt: now });
	await acknowledgeKernelWake(db, {
		...ack,
		ackedAt: "2026-12-02T12:00:00.000Z",
	});
	expect(await listPendingKernelWakes(db, page)).toMatchObject([wakes[50]]);
	expect(
		(await db.select().from(kernelWakeQueue)).filter(
			(row) => row.ackedAt === now,
		),
	).toHaveLength(50);
});
