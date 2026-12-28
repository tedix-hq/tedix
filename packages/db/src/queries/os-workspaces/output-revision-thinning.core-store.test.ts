import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { type DbQueryClient } from "../../query-client";

import { createMigratedPostgres } from "../../test/test-postgres";
import {
	announceOsWorkspaceChange,
	getLatestOsWorkspaceEventCursor,
	listOsWorkspaceEventsAfter,
	recordOsWorkspaceEvent,
} from "../os-workspace-events";
import {
	deleteThinnedOutputIndex,
	getOutputIndexMaxRowid,
	listObjectOutputThinningCandidates,
	listOutputBodyReferenceWorkspaces,
	unreferencedObjectOutputRevisions,
} from "./output-revision-thinning";
import { organizations } from "../../schema-pg/tables/access";
import {
	kernelConversations,
	kernelRuntimeRuns,
} from "../../schema-pg/tables/kernel";
import { osGadgetExecutions, osGadgets } from "../../schema-pg/tables/os-apps";
import { workEvidence, workItems } from "../../schema-pg/tables/work";
import { commitmentWakeOutbox } from "../../schema-pg/tables/work-interactions";
import {
	osCollaborationProposals,
	osReviewBatches,
	osShareLinks,
	osWorkspaceResources,
	osWorkspaces,
	workspaceActivity,
	workspaceOutputIndex,
} from "../../schema-pg/tables/workspaces";

const AUTOSAVE_NOTE = "Auto-saved";
const EXPORT_ORIGIN = "https://api.example.test";
const owner = { createdByKind: "user", createdById: "user-1" } as const;
const scope = { organizationId: "org-1", workspaceId: "ws-1" };

describe(`workspace core store`, () => {
	let postgres: Awaited<ReturnType<typeof createMigratedPostgres>> | undefined;
	let db: DbQueryClient;

	beforeAll(async () => {
		postgres = await createMigratedPostgres();
		db = postgres.db;

		await db.insert(organizations).values({
			id: scope.organizationId,
			name: "Org 1",
			slug: "org-1",
		});
		await db.insert(osWorkspaces).values(
			["ws-1", "ws-2"].map((id): typeof osWorkspaces.$inferInsert => ({
				...owner,
				id,
				organizationId: scope.organizationId,
				name: id,
				status: "active",
				visibility: "org",
				ownerUserId: "user-1",
			})),
		);
	}, 30000);

	afterAll(async () => {
		await postgres?.close();
	});

	it("pages eligible auto-saves, rechecks late references, and keeps the current index row", async () => {
		const index = workspaceOutputIndex;
		const times = [
			"10:00:00",
			"10:01:00",
			"10:05:00",
			"10:10:10",
			"10:10:20",
			"10:10:30",
			"10:10:40",
			"10:10:50",
			"10:11:00",
			"10:11:10",
			"10:12:00",
		];
		const revisions = times.map((time, offset) => {
			const revision = offset + 1;
			const revisionCreatedAt = `2026-10-10T${time}.000Z`;
			return {
				...scope,
				id: `out-1:${revision}`,
				revisionId: `rev-${revision}`,
				outputId: "out-1",
				revision,
				isCurrent: Number(revision === 11),
				outputKind: "document" as const,
				title: "Doc out-1",
				status: "active" as const,
				searchText: "",
				note: AUTOSAVE_NOTE,
				outputCreatedByKind: owner.createdByKind,
				outputCreatedById: owner.createdById,
				outputCreatedAt: "2026-10-01T00:00:00.000Z",
				revisionCreatedByKind: owner.createdByKind,
				revisionCreatedById: owner.createdById,
				revisionCreatedAt,
				updatedAt: revisionCreatedAt,
				contentBytes: 128,
				bodyR2Key: `r2/rev-${revision}`,
			};
		});
		for (const revision of revisions) await db.insert(index).values(revision);

		await db.insert(workspaceActivity).values({
			...scope,
			id: "ws-1:1",
			seq: 1,
			kind: "output",
			entityId: "out-1",
			revision: 4,
			actorKind: "user",
			actorId: "user-1",
			changeRecordId: "rev-4",
			title: "Doc out-1",
			occurredAt: "2026-10-10T10:10:10.000Z",
			appliedAt: "2026-10-10T10:10:10.000Z",
			summary: "{}",
		});

		const shares = osShareLinks;
		await db.insert(shares).values({
			...owner,
			id: "share-1",
			organizationId: "org-1",
			resourceType: "output",
			resourceId: "out-1",
			pinnedRevisionId: "rev-5",
			tokenHash: "hash-share-1",
			access: "anyone_with_link",
			role: "viewer",
			revisionMode: "pinned",
		});

		// The proposal still protects the revision after the file moves.
		await db.insert(osCollaborationProposals).values({
			...owner,
			id: "prop-1",
			organizationId: "org-1",
			workspaceId: "ws-2",
			documentType: "output",
			documentId: "out-1",
			baseRevisionId: "rev-6",
			baseRevision: 6,
			status: "open",
			sourceKind: "user",
			sourceId: "user-1",
			content: "{}",
		});

		await db.insert(kernelConversations).values({
			...scope,
			id: "conv-row-1",
			conversationId: "conv-1",
			lastMessageAt: "2026-10-10T10:10:40.000Z",
			messageCount: 1,
		});
		await db.insert(kernelRuntimeRuns).values({
			id: "run-1",
			conversationId: "conv-1",
			organizationId: "org-1",
			status: "completed",
			outputRevisionId: "rev-7",
			startedAt: "2026-10-10T10:10:40.000Z",
			updatedAt: "2026-10-10T10:10:40.000Z",
		});

		await db.insert(osReviewBatches).values({
			id: "batch-1",
			organizationId: "org-1",
			shareLinkId: "share-1",
			sourceOutputId: "out-1",
			sourceRevisionId: "rev-8",
			title: "Review",
			cards: "[]",
			accessEnvelope: "{}",
			createdById: "user-1",
			createdAt: "2026-10-10T10:10:50.000Z",
		});

		await db.insert(workItems).values({
			id: "wi-1",
			orgId: "org-1",
			title: "Evidence item",
			admissionSpecRevision: "test",
			createdAt: "2026-10-10T10:11:00.000Z",
			updatedAt: "2026-10-10T10:11:00.000Z",
		});
		await db.insert(workEvidence).values({
			id: "ev-1",
			orgId: "org-1",
			workItemId: "wi-1",
			kind: "artifact",
			claimKey: "claim-1",
			uri: `${EXPORT_ORIGIN}/os-exports/out-1/rev-9.pdf`,
			submittedByType: "user",
			submittedById: "user-1",
			submittedAt: "2026-10-10T10:11:00.000Z",
		});

		const scan = {
			through: await getOutputIndexMaxRowid(db),
			olderThan: "2026-10-12T00:00:00.000Z",
			autosaveNote: AUTOSAVE_NOTE,
			exportOrigin: EXPORT_ORIGIN,
		};
		const firstPage = await listObjectOutputThinningCandidates(db, {
			...scan,
			after: 0,
			limit: 1,
		});
		expect(firstPage).toMatchObject([
			{ revisionId: "rev-2", bytes: 128, bodyR2Key: "r2/rev-2" },
		]);
		const nextPage = await listObjectOutputThinningCandidates(db, {
			...scan,
			after: firstPage[0]!.rowid,
			limit: 10,
		});
		expect(nextPage.map((candidate) => candidate.revisionId)).toEqual([
			"rev-10",
		]);

		await db
			.update(shares)
			.set({ pinnedRevisionId: "rev-10" })
			.where(eq(shares.id, "share-1"));
		const stillUnreferenced = await unreferencedObjectOutputRevisions(
			db,
			{ ...scope, outputId: "out-1" },
			["rev-2", "rev-10", "rev-11"],
			EXPORT_ORIGIN,
		);
		expect(stillUnreferenced).toEqual(["rev-2"]);

		await deleteThinnedOutputIndex(db, [...stillUnreferenced, "rev-11"]);
		const remaining = await db
			.select({ revision: index.revision })
			.from(index)
			.orderBy(index.revision);
		expect(remaining.map((row) => row.revision)).toEqual([
			1, 3, 4, 5, 6, 7, 8, 9, 10, 11,
		]);

		expect(
			(
				await listOutputBodyReferenceWorkspaces(db, scope.organizationId)
			)?.sort(),
		).toEqual(["ws-1", "ws-2"]);
	});

	it("pages recorded workspace events using the owning organization's cursor", async () => {
		const first = await recordOsWorkspaceEvent(db, {
			...scope,
			kind: "runs",
		});
		await announceOsWorkspaceChange(db, scope.workspaceId, "access");
		const latest = await getLatestOsWorkspaceEventCursor(db, scope);
		expect(
			await listOsWorkspaceEventsAfter(db, {
				...scope,
				after: first,
				limit: 10,
			}),
		).toEqual([{ cursor: latest, kind: "access" }]);
		expect(
			await getLatestOsWorkspaceEventCursor(db, {
				...scope,
				organizationId: "org-2",
			}),
		).toBe(0);
	});

	it("rejects a duplicate provider resource when optional connection fields are NULL", async () => {
		const resources = osWorkspaceResources;
		const resource = {
			...scope,
			...owner,
			providerId: "github",
			connectionScope: "tenant",
			personalOwnerUserId: null,
			connectionInstanceId: null,
			resourceType: "repo",
			providerResourceId: "example/repo",
			name: "Example",
			status: "active",
		} satisfies Omit<typeof osWorkspaceResources.$inferInsert, "id" | "slot">;
		await db
			.insert(resources)
			.values({ ...resource, id: "res-1", slot: "slot-1" });
		await expect(
			db.insert(resources).values({ ...resource, id: "res-2", slot: "slot-2" }),
		).rejects.toMatchObject({ cause: { code: "23505" } });
	});

	it("enqueues delayed wakes for terminal gadget inserts and transitions", async () => {
		await db.insert(osGadgets).values({
			...scope,
			...owner,
			id: "gad-1",
			name: "Gadget",
			status: "active",
		});
		const execution = {
			...scope,
			...owner,
			gadgetId: "gad-1",
			runtimeEnvironment: "live",
			grantedCapabilities: "[]",
			policyDecision: '{"allowed":true}',
		} as const;
		const executions = osGadgetExecutions;
		const outbox = commitmentWakeOutbox;
		const wakes = () =>
			db
				.select()
				.from(outbox)
				.where(inArray(outbox.sourceId, ["exec-1", "exec-2"]))
				.orderBy(outbox.sourceId);

		await db
			.insert(executions)
			.values({ ...execution, id: "exec-1", status: "running" });
		expect(await wakes()).toEqual([]);
		await db
			.update(executions)
			.set({ status: "completed", completedAt: "2026-10-15T12:00:00.000Z" })
			.where(eq(executions.id, "exec-1"));
		await db.insert(executions).values({
			...execution,
			id: "exec-2",
			status: "failed",
			completedAt: "2026-10-15T12:05:00.000Z",
		});
		expect(await wakes()).toMatchObject([
			{
				sourceId: "exec-1",
				sourceKind: "gadget",
				orgId: scope.organizationId,
				changeKey: "factory:exec-1:completed",
				nextSendAt: "2026-10-15T12:00:30.000Z",
			},
			{
				sourceId: "exec-2",
				sourceKind: "gadget",
				orgId: scope.organizationId,
				changeKey: "factory:exec-2:failed",
				nextSendAt: "2026-10-15T12:05:30.000Z",
			},
		]);
	});
});
