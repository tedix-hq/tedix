import type { DatabaseSync } from "node:sqlite";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { commitmentWakeOutbox } from "../../schema/commitment-wake-outbox";
import { kernelConversations } from "../../schema/kernel-conversations";
import { kernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import { organizations } from "../../schema/organizations";
import { osCollaborationProposals } from "../../schema/os-collaboration-proposals";
import { osGadgetExecutions } from "../../schema/os-gadget-executions";
import { osGadgets } from "../../schema/os-gadgets";
import { osReviewBatches, osShareLinks } from "../../schema/os-shares";
import { osWorkspaceResources, osWorkspaces } from "../../schema/os-workspaces";
import { workEvidence } from "../../schema/work-evidence";
import { workItems } from "../../schema/work-items";
import {
	workspaceActivity,
	workspaceOutputIndex,
} from "../../schema/workspace-feed";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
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

const AUTOSAVE_NOTE = "Auto-saved";
const EXPORT_ORIGIN = "https://api.example.test";
const owner = { createdByKind: "user", createdById: "user-1" } as const;
const scope = { organizationId: "org-1", workspaceId: "ws-1" };

for (const store of ["d1", "postgres"] as const) {
	describe(`workspace core store: ${store}`, () => {
		let sqlite: DatabaseSync | undefined;
		let postgres:
			| Awaited<ReturnType<typeof createMigratedPostgres>>
			| undefined;
		let db: DbQueryClient;

		beforeAll(async () => {
			if (store === "d1") {
				sqlite = createMigratedSqlite();
				db = createDbQueryClient(createD1Facade(sqlite));
			} else {
				postgres = await createMigratedPostgres();
				db = postgres.db;
			}
			await db.insert(coreTable(db, organizations)).values({
				id: scope.organizationId,
				name: "Org 1",
				slug: "org-1",
			});
			await db.insert(coreTable(db, osWorkspaces)).values(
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
			sqlite?.close();
			await postgres?.close();
		});

		it("pages eligible auto-saves, rechecks late references, and keeps the current index row", async () => {
			const index = coreTable(db, workspaceOutputIndex);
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

			await db.insert(coreTable(db, workspaceActivity)).values({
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

			const shares = coreTable(db, osShareLinks);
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
			await db.insert(coreTable(db, osCollaborationProposals)).values({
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

			await db.insert(coreTable(db, kernelConversations)).values({
				...scope,
				id: "conv-row-1",
				conversationId: "conv-1",
				lastMessageAt: "2026-10-10T10:10:40.000Z",
				messageCount: 1,
			});
			await db.insert(coreTable(db, kernelRuntimeRuns)).values({
				id: "run-1",
				conversationId: "conv-1",
				organizationId: "org-1",
				status: "completed",
				outputRevisionId: "rev-7",
				startedAt: "2026-10-10T10:10:40.000Z",
				updatedAt: "2026-10-10T10:10:40.000Z",
			});

			await db.insert(coreTable(db, osReviewBatches)).values({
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

			await db.insert(coreTable(db, workItems)).values({
				id: "wi-1",
				orgId: "org-1",
				title: "Evidence item",
				admissionSpecRevision: "test",
				createdAt: "2026-10-10T10:11:00.000Z",
				updatedAt: "2026-10-10T10:11:00.000Z",
			});
			await db.insert(coreTable(db, workEvidence)).values({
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

		if (store !== "postgres") return;

		it("rejects a duplicate provider resource when optional connection fields are NULL", async () => {
			const resources = coreTable(db, osWorkspaceResources);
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
				db
					.insert(resources)
					.values({ ...resource, id: "res-2", slot: "slot-2" }),
			).rejects.toMatchObject({ cause: { code: "23505" } });
		});

		it("enqueues delayed wakes for terminal gadget inserts and transitions", async () => {
			await db.insert(coreTable(db, osGadgets)).values({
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
			const executions = coreTable(db, osGadgetExecutions);
			const outbox = coreTable(db, commitmentWakeOutbox);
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
}
