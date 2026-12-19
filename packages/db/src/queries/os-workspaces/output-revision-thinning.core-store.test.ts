import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { kernelConversations } from "../../schema/kernel-conversations";
import { kernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import { osReviewBatches, osShareLinks } from "../../schema/os-shares";
import { osCollaborationProposals } from "../../schema/os-collaboration-proposals";
import { osGadgetExecutions } from "../../schema/os-gadget-executions";
import { osGadgets } from "../../schema/os-gadgets";
import { osWorkspaceResources, osWorkspaces } from "../../schema/os-workspaces";
import { commitmentWakeOutbox } from "../../schema/commitment-wake-outbox";
import { workEvidence } from "../../schema/work-evidence";
import { workItems } from "../../schema/work-items";
import {
	workspaceActivity,
	workspaceOutputIndex,
} from "../../schema/workspace-feed";
import { createD1Facade } from "../../test/d1-facade";
import { createPGliteFacade } from "../../test/pglite-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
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

const PG_MIGRATIONS_DIR = fileURLToPath(
	new URL("../../../drizzle-pg", import.meta.url),
);
const AUTOSAVE_NOTE = "Auto-saved";
const EXPORT_ORIGIN = "https://api.example.test";

async function insertIndexRow(
	db: DbQueryClient,
	row: {
		outputId: string;
		revision: number;
		revisionId: string;
		workspaceId?: string;
		organizationId?: string;
		isCurrent?: number;
		note?: string | null;
		revisionCreatedByKind?: "user" | "tedi" | "external_agent" | "service";
		revisionCreatedById?: string;
		skillRunId?: string | null;
		revisionCreatedAt: string;
		contentBytes?: number | null;
		bodyR2Key?: string | null;
	},
) {
	const table = coreTable(db, workspaceOutputIndex);
	await db.insert(table).values({
		id: `${row.outputId}:${row.revision}`,
		revisionId: row.revisionId,
		organizationId: row.organizationId ?? "org-1",
		workspaceId: row.workspaceId ?? "ws-1",
		outputId: row.outputId,
		revision: row.revision,
		isCurrent: row.isCurrent ?? 0,
		outputKind: "document",
		title: `Doc ${row.outputId}`,
		status: "active",
		searchText: "",
		note: row.note === undefined ? AUTOSAVE_NOTE : row.note,
		outputCreatedByKind: "user",
		outputCreatedById: "user-1",
		outputCreatedAt: "2026-10-01T00:00:00.000Z",
		revisionCreatedByKind: row.revisionCreatedByKind ?? "user",
		revisionCreatedById: row.revisionCreatedById ?? "user-1",
		skillRunId: row.skillRunId ?? null,
		revisionCreatedAt: row.revisionCreatedAt,
		updatedAt: row.revisionCreatedAt,
		contentBytes: row.contentBytes ?? 128,
		bodyR2Key: row.bodyR2Key ?? `r2/${row.revisionId}`,
	});
}

for (const store of ["d1", "postgres"] as const) {
	describe(`output-revision-thinning and workspace events: ${store}`, () => {
		let sqlite: DatabaseSync | undefined;
		let pglite: Awaited<ReturnType<typeof createPGliteFacade>> | undefined;
		let db: DbQueryClient;

		beforeAll(async () => {
			if (store === "d1") {
				sqlite = createMigratedSqlite();
				sqlite.exec(
					"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org 1','org-1')",
				);
				db = createDbQueryClient(createD1Facade(sqlite));
			} else {
				pglite = await createPGliteFacade();
				for (const migration of readMigrationFiles({
					migrationsFolder: PG_MIGRATIONS_DIR,
				})) {
					for (const statement of migration.sql) {
						await pglite.engine.exec(statement);
					}
				}
				await pglite.engine.exec(
					"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org 1','org-1')",
				);
				db = pglite.db;
			}
		}, 30000);

		afterAll(async () => {
			sqlite?.close();
			await pglite?.close();
		});

		it("selects bounded thinning candidates, respects all 6 reference guards, rechecks and deletes cleanly", async () => {
			expect(await getOutputIndexMaxRowid(db)).toBe(0);

			await db.insert(coreTable(db, osWorkspaces)).values([
				{
					id: "ws-1",
					organizationId: "org-1",
					name: "Main",
					status: "active",
					visibility: "org",
					ownerUserId: "user-1",
					createdByKind: "user",
					createdById: "user-1",
				},
				{
					id: "ws-2",
					organizationId: "org-1",
					name: "Second",
					status: "active",
					visibility: "org",
					ownerUserId: "user-1",
					createdByKind: "user",
					createdById: "user-1",
				},
			]);

			const rows = [
				{ revision: 1, revisionId: "rev-1", at: "2026-10-10T10:00:00.000Z" },
				{ revision: 2, revisionId: "rev-2", at: "2026-10-10T10:01:00.000Z" },
				{ revision: 3, revisionId: "rev-3", at: "2026-10-10T10:05:00.000Z" },
				{ revision: 4, revisionId: "rev-4", at: "2026-10-10T10:10:10.000Z" },
				{ revision: 5, revisionId: "rev-5", at: "2026-10-10T10:10:20.000Z" },
				{ revision: 6, revisionId: "rev-6", at: "2026-10-10T10:10:30.000Z" },
				{ revision: 7, revisionId: "rev-7", at: "2026-10-10T10:10:40.000Z" },
				{ revision: 8, revisionId: "rev-8", at: "2026-10-10T10:10:50.000Z" },
				{ revision: 9, revisionId: "rev-9", at: "2026-10-10T10:11:00.000Z" },
				{ revision: 10, revisionId: "rev-10", at: "2026-10-10T10:11:10.000Z" },
				{
					revision: 11,
					revisionId: "rev-11",
					at: "2026-10-10T10:12:00.000Z",
					isCurrent: 1,
				},
			];
			for (const r of rows) {
				await insertIndexRow(db, {
					outputId: "out-1",
					revision: r.revision,
					revisionId: r.revisionId,
					revisionCreatedAt: r.at,
					isCurrent: r.isCurrent ?? 0,
				});
			}

			// 1. workspace_activity reference protects rev-4
			await db.insert(coreTable(db, workspaceActivity)).values({
				id: "ws-1:1",
				organizationId: "org-1",
				workspaceId: "ws-1",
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

			// 2. os_share_links reference protects rev-5
			await db.insert(coreTable(db, osShareLinks)).values({
				id: "share-1",
				organizationId: "org-1",
				resourceType: "output",
				resourceId: "out-1",
				pinnedRevisionId: "rev-5",
				tokenHash: "hash-share-1",
				access: "anyone_with_link",
				role: "viewer",
				revisionMode: "pinned",
				createdByKind: "user",
				createdById: "user-1",
			});

			// 3. os_collaboration_proposals reference protects rev-6, also after
			// the file moved out of the workspace the proposal was made in.
			await db.insert(coreTable(db, osCollaborationProposals)).values({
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
				createdByKind: "user",
				createdById: "user-1",
			});

			// 4. kernel_runtime_runs reference protects rev-7
			await db.insert(coreTable(db, kernelConversations)).values({
				id: "conv-row-1",
				organizationId: "org-1",
				conversationId: "conv-1",
				workspaceId: "ws-1",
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

			// 5. os_review_batches reference protects rev-8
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

			// 6. work_evidence reference protects rev-9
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

			const maxRowid = await getOutputIndexMaxRowid(db);
			expect(maxRowid).toBeGreaterThanOrEqual(11);
			expect(typeof maxRowid).toBe("number");

			const page1 = await listObjectOutputThinningCandidates(db, {
				after: 0,
				through: maxRowid,
				limit: 1,
				olderThan: "2026-10-12T00:00:00.000Z",
				autosaveNote: AUTOSAVE_NOTE,
				exportOrigin: EXPORT_ORIGIN,
			});
			expect(page1.map((c) => c.revisionId)).toEqual(["rev-2"]);
			expect(typeof page1[0]!.rowid).toBe("number");
			expect(page1[0]!.bytes).toBe(128);

			const page2 = await listObjectOutputThinningCandidates(db, {
				after: page1[0]!.rowid,
				through: maxRowid,
				limit: 10,
				olderThan: "2026-10-12T00:00:00.000Z",
				autosaveNote: AUTOSAVE_NOTE,
				exportOrigin: EXPORT_ORIGIN,
			});
			expect(page2.map((c) => c.revisionId)).toEqual(["rev-10"]);

			const stillUnreferenced = await unreferencedObjectOutputRevisions(
				db,
				{ organizationId: "org-1", workspaceId: "ws-1", outputId: "out-1" },
				["rev-2", "rev-4", "rev-10", "rev-11"],
				EXPORT_ORIGIN,
			);
			expect(stillUnreferenced.sort()).toEqual(["rev-10", "rev-2"]);

			await deleteThinnedOutputIndex(db, ["rev-2", "rev-10", "rev-11"]);
			const remaining = await db
				.select({ revisionId: coreTable(db, workspaceOutputIndex).revisionId })
				.from(coreTable(db, workspaceOutputIndex));
			expect(remaining.map((r) => r.revisionId)).not.toContain("rev-2");
			expect(remaining.map((r) => r.revisionId)).not.toContain("rev-10");
			expect(remaining.map((r) => r.revisionId)).toContain("rev-11");

			const workspaces = await listOutputBodyReferenceWorkspaces(db, "org-1");
			expect(workspaces?.sort()).toEqual(["ws-1", "ws-2"]);
		});

		it("records and pages workspace events in sequence order", async () => {
			const scope = { organizationId: "org-1", workspaceId: "ws-events" };
			await db.insert(coreTable(db, osWorkspaces)).values({
				id: "ws-events",
				organizationId: "org-1",
				name: "Events",
				status: "active",
				visibility: "org",
				ownerUserId: "user-1",
				createdByKind: "user",
				createdById: "user-1",
			});
			expect(await getLatestOsWorkspaceEventCursor(db, scope)).toBe(0);
			const c1 = await recordOsWorkspaceEvent(db, {
				workspaceId: "ws-events",
				kind: "runs",
			});
			const c2 = await recordOsWorkspaceEvent(db, {
				workspaceId: "ws-events",
				kind: "proposals",
			});
			expect(c2).toBeGreaterThan(c1);
			expect(await getLatestOsWorkspaceEventCursor(db, scope)).toBe(c2);
			const afterC1 = await listOsWorkspaceEventsAfter(db, {
				...scope,
				after: c1,
				limit: 10,
			});
			expect(afterC1).toEqual([{ cursor: c2, kind: "proposals" }]);
			expect(
				await getLatestOsWorkspaceEventCursor(db, {
					...scope,
					organizationId: "org-2",
				}),
			).toBe(0);
			await announceOsWorkspaceChange(db, "ws-events", "access");
			expect(await getLatestOsWorkspaceEventCursor(db, scope)).toBeGreaterThan(
				c2,
			);
		});
	});
}

describe("lane 7 Postgres triggers and indexes", () => {
	let pglite: Awaited<ReturnType<typeof createPGliteFacade>>;

	beforeAll(async () => {
		pglite = await createPGliteFacade();
		for (const migration of readMigrationFiles({
			migrationsFolder: PG_MIGRATIONS_DIR,
		})) {
			for (const statement of migration.sql) {
				await pglite.engine.exec(statement);
			}
		}
		await pglite.engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org-idx','Org Idx','org-idx'),('org-trig','Org Trig','org-trig')",
		);
	}, 30000);

	afterAll(async () => {
		await pglite.close();
	});

	it("installs the four lane 7 indexes and enforces os_workspace_resources_provider_object_unique with NULLs", async () => {
		const indexRows = await pglite.engine.query<{ indexname: string }>(
			`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN (
				'os_workspace_resources_provider_object_unique',
				'os_workspace_resources_org_provider_object_status_idx',
				'idx_os_gadget_executions_inline_bodies',
				'idx_os_gadget_executions_org_workspace_environment_latest'
			) ORDER BY indexname`,
		);
		expect(indexRows.rows.map((r) => r.indexname)).toEqual([
			"idx_os_gadget_executions_inline_bodies",
			"idx_os_gadget_executions_org_workspace_environment_latest",
			"os_workspace_resources_org_provider_object_status_idx",
			"os_workspace_resources_provider_object_unique",
		]);

		const db = pglite.db;
		await db.insert(coreTable(db, osWorkspaces)).values({
			id: "ws-idx",
			organizationId: "org-idx",
			name: "Idx",
			status: "active",
			visibility: "org",
			ownerUserId: "user-1",
			createdByKind: "user",
			createdById: "user-1",
		});
		const resources = coreTable(db, osWorkspaceResources);
		await db.insert(resources).values({
			id: "res-1",
			organizationId: "org-idx",
			workspaceId: "ws-idx",
			slot: "slot-1",
			providerId: "github",
			connectionScope: "tenant",
			personalOwnerUserId: null,
			connectionInstanceId: null,
			resourceType: "repo",
			providerResourceId: "tedix/tedix",
			name: "tedix",
			status: "active",
			createdByKind: "user",
			createdById: "user-1",
		});
		await expect(
			db.insert(resources).values({
				id: "res-2",
				organizationId: "org-idx",
				workspaceId: "ws-idx",
				slot: "slot-2",
				providerId: "github",
				connectionScope: "tenant",
				personalOwnerUserId: null,
				connectionInstanceId: null,
				resourceType: "repo",
				providerResourceId: "tedix/tedix",
				name: "tedix duplicate",
				status: "active",
				createdByKind: "user",
				createdById: "user-1",
			}),
		).rejects.toThrow();
	});

	it("fires commitment_wake_outbox_gadget on terminal os_gadget_executions INSERT and UPDATE", async () => {
		const db = pglite.db;
		await db.insert(coreTable(db, osWorkspaces)).values({
			id: "ws-trig",
			organizationId: "org-trig",
			name: "Trig",
			status: "active",
			visibility: "org",
			ownerUserId: "user-1",
			createdByKind: "user",
			createdById: "user-1",
		});
		await db.insert(coreTable(db, osGadgets)).values({
			id: "gad-1",
			organizationId: "org-trig",
			workspaceId: "ws-trig",
			name: "Gadget",
			status: "active",
			createdByKind: "user",
			createdById: "user-1",
		});

		const executions = coreTable(db, osGadgetExecutions);
		const outbox = coreTable(db, commitmentWakeOutbox);

		await db.insert(executions).values({
			id: "exec-1",
			organizationId: "org-trig",
			workspaceId: "ws-trig",
			gadgetId: "gad-1",
			runtimeEnvironment: "live",
			status: "running",
			grantedCapabilities: "[]",
			policyDecision: '{"allowed":true}',
			createdByKind: "user",
			createdById: "user-1",
		});
		expect(
			await db.select().from(outbox).where(eq(outbox.sourceId, "exec-1")),
		).toHaveLength(0);

		await db
			.update(executions)
			.set({
				status: "completed",
				completedAt: "2026-10-15T12:00:00.000Z",
			})
			.where(eq(executions.id, "exec-1"));

		const rows1 = await db
			.select()
			.from(outbox)
			.where(eq(outbox.sourceId, "exec-1"));
		expect(rows1).toHaveLength(1);
		expect(rows1[0]).toMatchObject({
			id: "gadget:exec-1:2026-10-15T12:00:00.000Z:factory:exec-1:completed",
			kind: "commitment_wake",
			orgId: "org-trig",
			sourceKind: "gadget",
			sourceId: "exec-1",
			dueAt: "2026-10-15T12:00:00.000Z",
			nextSendAt: "2026-10-15T12:00:30.000Z",
			changeKey: "factory:exec-1:completed",
		});

		await db.insert(executions).values({
			id: "exec-2",
			organizationId: "org-trig",
			workspaceId: "ws-trig",
			gadgetId: "gad-1",
			runtimeEnvironment: "live",
			status: "failed",
			grantedCapabilities: "[]",
			policyDecision: '{"allowed":true}',
			completedAt: "2026-10-15T12:05:00.000Z",
			createdByKind: "user",
			createdById: "user-1",
		});
		const rows2 = await db
			.select()
			.from(outbox)
			.where(eq(outbox.sourceId, "exec-2"));
		expect(rows2).toHaveLength(1);
		expect(rows2[0]).toMatchObject({
			id: "gadget:exec-2:2026-10-15T12:05:00.000Z:factory:exec-2:failed",
			sourceKind: "gadget",
			sourceId: "exec-2",
			nextSendAt: "2026-10-15T12:05:30.000Z",
			changeKey: "factory:exec-2:failed",
		});
	});
});
