import { settleWorkItemAttempt } from "./attempts";
import { deriveWorkItemReadiness, hasLaneResultHold } from "./readiness";
import {
	createChildWorkItem,
	inheritedChildAuthority,
	workDelegationAncestors,
} from "./child-delegation";
import { taskContractRefusal } from "./task-contract";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-items";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { listWorkActivity } from "./activity";
import { workAgentSessions } from "../../schema/work-agent-sessions";
import {
	countWorkCaseItems,
	createWorkCase,
	listWorkCases,
	linkWorkItemToCase,
	detachWorkItemFromCase,
	listWorkItemEpicMemberships,
	reopenWorkCase,
	updateWorkCase,
} from "./cases";
import { listEpicWorkWaves } from "./progress";
import { listActiveWorkItemBlockers } from "./relations";
import {
	listContinuityScopes,
	readStallRecoveryPage,
	getStallRecoveryCheckpoint,
	advanceStallRecoveryCheckpoint,
	listStallReceipts,
	type StallRecoveryCursor,
} from "./stall-recovery";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import { organizations } from "../../schema/organizations";
import { projects } from "../../schema/projects";
import { tedis } from "../../schema/tedis";
import {
	workItems,
	workAttempts,
	workItemComments,
	workEvents,
	workItemRelations,
} from "../../schema/work-items";
import {
	workAdmissions,
	workResourcePools,
	workResourceRequirements,
	workCases,
	workCaseItems,
} from "../../schema/work-factory";
import {
	createWorkItem,
	acceptWorkItem,
	completeWorkItem,
	cancelWorkItem,
	updateWorkItemSpecification,
	getWorkItemById,
	getWorkItemsByIds,
	getWorkItemBySourceIntentId,
	listWorkItems,
	listWorkItemsPage,
	getGoalLoopWorkItemSnapshot,
	listOpenWorkItemsAcrossProjects,
} from "./crud";
import { listOrgWorkAttempts, listOrgWorkRecovery } from "./projections";
import {
	readWorkVerificationOutcomes,
	summarizeWorkVerificationOutcomes,
} from "./verification-outcomes";

const at = "2026-11-25T12:00:00.000Z";
const expires = "2099-01-01T00:00:00.000Z";
for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let db: DbQueryClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			let install: (() => Promise<void>) | undefined;
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbQueryClient(
					createD1Facade(sqlite, { maxBoundParams: 100 }),
				);
				close = () => {
					if (sqlite.isOpen) sqlite.close();
				};
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				const migrations = readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../../drizzle-pg", import.meta.url),
					),
				});
				const installation = migrations.findIndex((migration) =>
					migration.sql.some((ddl) =>
						ddl.includes("CREATE FUNCTION maintain_work_item_org_counts()"),
					),
				);
				if (installation < 0)
					throw new Error("Missing Work count/case migration");
				for (const migration of migrations.slice(0, installation))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
				install = async () => {
					for (const migration of migrations.slice(installation))
						for (const ddl of migration.sql) await fixture.engine.exec(ddl);
				};
			}
			await db.insert(coreTable(db, organizations)).values([
				{ id: "orchard", name: "Orchard", slug: "orchard" },
				{ id: "river", name: "River", slug: "river" },
			]);
			await db.insert(coreTable(db, tedis)).values({
				id: "gardener",
				organizationId: "orchard",
				name: "Gardener",
				slug: "gardener",
				status: "active",
			});
			await db.insert(coreTable(db, projects)).values({
				id: "trees",
				orgId: "orchard",
				key: "TREES",
				name: "Trees",
				createdAt: at,
			});
			if (store === "postgres") {
				// Seed rows before the maintain_work_item_org_counts migration runs,
				// using only columns present at that migration point (priority_level
				// is added by a later migration in `install()`).
				await db.run(
					sql`INSERT INTO "work_items" ("id", "org_id", "project_id", "title", "disposition", "source_intent_id", "admission_spec_revision", "created_at", "metadata")
						VALUES ('task', 'orchard', 'trees', 'Harvest 100%_', 'accepted', 'harvest', 'spec-task', ${at}, ${JSON.stringify({ nested: { value: "retained" } })}::jsonb)`,
				);
				await db.run(
					sql`INSERT INTO "work_items" ("id", "org_id", "title", "disposition", "dispatch_state", "admission_spec_revision", "created_at", "metadata")
						VALUES ('held', 'orchard', 'Held', 'accepted', 'held', 'spec-held', ${at}, ${JSON.stringify({ laneDispatch: { reason: "Review dependencies" }, needsProject: true })}::jsonb)`,
				);
				await db.run(
					sql`INSERT INTO "work_items" ("id", "org_id", "title", "admission_spec_revision", "created_at")
						VALUES ('foreign', 'river', 'Foreign', 'spec-foreign', ${at})`,
				);
			} else {
				await db.insert(coreTable(db, workItems)).values([
					{
						id: "task",
						orgId: "orchard",
						projectId: "trees",
						title: "Harvest 100%_",
						disposition: "accepted",
						sourceIntentId: "harvest",
						admissionSpecRevision: "spec-task",
						createdAt: at,
						metadata: { nested: { value: "retained" } },
					},
					{
						id: "held",
						orgId: "orchard",
						title: "Held",
						disposition: "accepted",
						dispatchState: "held",
						admissionSpecRevision: "spec-held",
						createdAt: at,
						metadata: {
							laneDispatch: { reason: "Review dependencies" },
							needsProject: true,
						},
					},
					{
						id: "foreign",
						orgId: "river",
						title: "Foreign",
						admissionSpecRevision: "spec-foreign",
						createdAt: at,
					},
				]);
			}
			await install?.();
			const task = await getWorkItemById(db, "task", "orchard");
			await db.insert(coreTable(db, workAdmissions)).values({
				id: "admission",
				orgId: "orchard",
				workItemId: "task",
				workItemVersion: task!.version,
				admissionSpecRevision: task!.admissionSpecRevision!,
				executorType: "tedi",
				executorId: "gardener",
				decision: "admitted",
				decidedAt: at,
				expiresAt: expires,
				createdAt: at,
			});
			await db.insert(coreTable(db, workAttempts)).values({
				id: "attempt",
				orgId: "orchard",
				workItemId: "task",
				admissionId: "admission",
				executorType: "tedi",
				executorId: "gardener",
				attemptNumber: 1,
				runtimeState: "running",
				startedAt: at,
				heartbeatAt: at,
				expiresAt: expires,
				metadata: { nested: { value: "attempt" } },
			});
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("reads exact totals, native JSON and large ID sets without losing tenant filters", async () => {
			expect((await listWorkItemsPage(db, { orgId: "orchard" })).total).toBe(2);
			expect((await getWorkItemById(db, "task", "orchard"))?.metadata).toEqual({
				nested: { value: "retained" },
			});
			expect(await getWorkItemById(db, "task", "river")).toBeNull();
			expect(
				(
					await getWorkItemBySourceIntentId(db, {
						orgId: "orchard",
						sourceIntentId: "harvest",
					})
				)?.id,
			).toBe("task");
			expect(
				(await listWorkItems(db, { orgId: "orchard", projectId: "trees" })).map(
					(row) => row.id,
				),
			).toEqual(["task"]);
			expect(
				(
					await getWorkItemsByIds(db, {
						orgId: "orchard",
						ids: [
							...Array.from({ length: 300 }, (_, i) => `absent-${i}`),
							"foreign",
							"task",
						],
					})
				).map((row) => row.id),
			).toEqual(["task"]);
			expect(
				(
					await listWorkItemsPage(db, {
						orgId: "orchard",
						titleContains: "100%_",
					})
				).data.map((row) => row.id),
			).toEqual(["task"]);
			// Wildcards and the escape character stay literal: as patterns these
			// would match "Harvest 100%_".
			for (const titleContains of ["1%0", "h_r", "100%_\\"])
				expect(
					(await listWorkItemsPage(db, { orgId: "orchard", titleContains }))
						.total,
				).toBe(0);
			expect(
				(
					await listWorkItemsPage(db, { orgId: "orchard", needsProject: true })
				).data.map((row) => row.id),
			).toEqual(["held"]);
			expect(
				(
					await listOpenWorkItemsAcrossProjects(db, {
						orgId: "orchard",
						projectIds: ["trees"],
					})
				).counts,
			).toEqual([{ projectId: "trees", open: 1 }]);
			expect(
				(
					await getGoalLoopWorkItemSnapshot(db, {
						orgId: "river",
						objectiveId: "missing",
					})
				).total,
			).toBe(0);
			const items = coreTable(db, workItems);
			await db
				.update(items)
				.set({ orgId: "orchard" })
				.where(eq(items.id, "foreign"));
			expect((await listWorkItemsPage(db, { orgId: "orchard" })).total).toBe(3);
			expect((await listWorkItemsPage(db, { orgId: "river" })).total).toBe(0);
			await db.delete(items).where(eq(items.id, "foreign"));
			expect((await listWorkItemsPage(db, { orgId: "orchard" })).total).toBe(2);
		});

		it("projects held recovery and native Attempt rows with the same access boundaries", async () => {
			const attempts = await listOrgWorkAttempts(db, {
				orgId: "orchard",
				runtimeStates: ["running"],
			});
			expect(attempts.data).toMatchObject([
				{
					attempt: {
						id: "attempt",
						metadata: { nested: { value: "attempt" } },
					},
					workItem: { id: "task" },
				},
			]);
			expect((await listOrgWorkAttempts(db, { orgId: "river" })).data).toEqual(
				[],
			);
			const recovery = await listOrgWorkRecovery(db, {
				orgId: "orchard",
				observedAt: at,
				signal: "dispatch_held",
			});
			expect(recovery.data).toMatchObject([
				{
					id: "held",
					dispatchHoldReason: "Review dependencies",
					signals: ["dispatch_held"],
				},
			]);
		});

		it("keeps case closure and retained Work links", async () => {
			const cases = coreTable(db, workCases),
				links = coreTable(db, workCaseItems),
				items = coreTable(db, workItems);
			const row = (id: string) => ({
				id,
				orgId: "orchard",
				title: id,
				kind: "delivery",
				accountableOwnerType: "system" as const,
				accountableOwnerId: "tedix",
				openedAt: at,
				createdAt: at,
			});
			await createWorkCase(db, { ...row("first"), now: at });
			await createWorkCase(db, { ...row("second"), now: at });
			expect((await listWorkCases(db, { orgId: "orchard" })).data).toHaveLength(
				2,
			);
			await expect(
				db.insert(cases).values({
					...row("invalid-owner"),
					accountableOwnerId: "unrecognized",
				}),
			).rejects.toThrow();
			const link = {
				id: "link",
				orgId: "orchard",
				caseId: "first",
				workItemId: "held",
				discoveredAt: at,
			};
			await linkWorkItemToCase(db, link);
			const firstStart = "2026-11-25T10:00:00.000Z";
			const starts = [firstStart, "2026-11-25T11:00:00.000Z"];
			const held = await getWorkItemById(db, "held", "orchard");
			await db.insert(coreTable(db, workAdmissions)).values(
				starts.map((startedAt, index) => ({
					id: `held-admission-${index}`,
					orgId: "orchard",
					workItemId: "held",
					workItemVersion: held!.version,
					admissionSpecRevision: held!.admissionSpecRevision!,
					executorType: "tedi" as const,
					executorId: "gardener",
					decision: "admitted" as const,
					decidedAt: startedAt,
					expiresAt: expires,
					createdAt: startedAt,
				})),
			);
			await db.insert(coreTable(db, workAttempts)).values(
				starts.map((startedAt, index) => ({
					id: `held-attempt-${index}`,
					admissionId: `held-admission-${index}`,
					orgId: "orchard",
					workItemId: "held",
					executorType: "tedi" as const,
					executorId: "gardener",
					attemptNumber: index + 1,
					runtimeState: "failed" as const,
					outcome: "failed" as const,
					startedAt,
					heartbeatAt: startedAt,
					expiresAt: expires,
					finishedAt: startedAt,
				})),
			);
			expect(await listEpicWorkWaves(db, "orchard", "first")).toEqual([
				{
					id: "held",
					title: "Held",
					disposition: "accepted",
					startedAt: firstStart,
					endedAt: null,
				},
			]);
			expect(await listEpicWorkWaves(db, "river", "first")).toEqual([]);
			expect(
				await detachWorkItemFromCase(db, {
					...link,
					actor: { type: "system", id: "tedix" },
					now: at,
				}),
			).toMatchObject(link);
			expect(await listEpicWorkWaves(db, "orchard", "first")).toEqual([]);
			await linkWorkItemToCase(db, link);
			await db.insert(items).values({
				id: "cancelled-epic-item",
				orgId: "orchard",
				title: "Cancelled item",
				disposition: "cancelled",
				cancelledAt: at,
				admissionSpecRevision: "spec-cancelled-epic-item",
				createdAt: at,
			});
			await linkWorkItemToCase(db, {
				...link,
				id: "cancelled-link",
				workItemId: "cancelled-epic-item",
			});
			const epicPage = { orgId: "orchard", caseIds: ["first", "second"] };
			expect(await countWorkCaseItems(db, epicPage)).toEqual(
				new Map([["first", { openItemCount: 1, finishedItemCount: 0 }]]),
			);
			await expect(
				db
					.update(cases)
					.set({ stage: "closed", closedAt: at, version: 2 })
					.where(eq(cases.id, "first")),
			).rejects.toThrow();
			await db
				.update(items)
				.set({ disposition: "completed", completedAt: at, version: 2 })
				.where(eq(items.id, "held"));
			expect(await countWorkCaseItems(db, epicPage)).toEqual(
				new Map([["first", { openItemCount: 0, finishedItemCount: 1 }]]),
			);
			expect(await listEpicWorkWaves(db, "orchard", "first")).toMatchObject([
				{ id: "cancelled-epic-item", startedAt: null, endedAt: at },
				{ id: "held", startedAt: firstStart, endedAt: at },
			]);
			expect(
				await updateWorkCase(db, {
					orgId: "orchard",
					caseId: "first",
					stage: "closed",
					expectedVersion: 1,
					now: at,
				}),
			).toMatchObject({ stage: "closed", version: 2 });
			await expect(
				db.delete(links).where(eq(links.id, "link")),
			).rejects.toThrow();
			await expect(
				db.insert(links).values({
					id: "late-link",
					orgId: "orchard",
					caseId: "first",
					workItemId: "task",
					discoveredAt: at,
				}),
			).rejects.toThrow();
			const edit = {
				orgId: "orchard",
				caseId: "first",
				now: "2026-11-26T12:00:00.000Z",
			};
			expect(
				await updateWorkCase(db, {
					...edit,
					expectedVersion: 2,
					proofRef: "Signed handover",
				}),
			).toMatchObject({
				stage: "closed",
				closedAt: at,
				proofRef: "Signed handover",
				version: 3,
			});
			expect(
				await reopenWorkCase(db, {
					...edit,
					expectedVersion: 3,
					stage: "executing",
				}),
			).toMatchObject({
				stage: "executing",
				closedAt: null,
				proofRef: "Signed handover",
				version: 4,
			});
		});
		it("continues bounded recovery pages without losing scopes or reusing a stale checkpoint", async () => {
			await db.insert(coreTable(db, projects)).values(
				["bulk", "bulk-two"].map((id) => ({
					id,
					orgId: "orchard",
					key: id.toUpperCase(),
					name: id,
					leadTediId: "gardener",
					createdAt: at,
				})),
			);
			for (const projectId of ["bulk", "bulk-two"]) {
				const ids = JSON.stringify(
					Array.from(
						{ length: 205 },
						(_, i) => `${projectId}-${i.toString().padStart(4, "0")}`,
					),
				);
				await db.run(sql`INSERT INTO work_items (id,org_id,project_id,title,admission_spec_revision,created_at)
   SELECT value,'orchard',${projectId},'Bulk work','spec-bulk',${at} FROM ${store === "d1" ? sql`json_each(${ids})` : sql`jsonb_array_elements_text(${ids}::jsonb)`}`);
			}
			if (store === "postgres")
				await db.run(sql`SET TIME ZONE 'America/New_York'`);
			const latest = "2026-11-25T14:00:00.000Z";
			await db.insert(coreTable(db, workAgentSessions)).values([
				{
					id: "iso-session",
					organizationId: "orchard",
					userId: "person",
					harness: "codex",
					sessionKey: "iso",
					projectId: "bulk",
					state: "working",
					stateSince: at,
					lastEventAt: "2026-11-25T13:00:00.000Z",
				},
				{
					id: "sql-session",
					organizationId: "orchard",
					userId: "person",
					harness: "codex",
					sessionKey: "sql",
					projectId: "bulk",
					state: "working",
					stateSince: at,
					lastEventAt: "2026-11-25 14:00:00",
				},
				{
					id: "foreign-session",
					organizationId: "river",
					userId: "person",
					harness: "codex",
					sessionKey: "foreign",
					projectId: "bulk",
					state: "working",
					stateSince: at,
					lastEventAt: expires,
				},
			]);
			const inventory = await listContinuityScopes(
				db,
				"",
				"orchard",
				"production",
			);
			expect(
				inventory.find((scope) => scope.key === "project:bulk"),
			).toMatchObject({
				pendingCount: 205,
				hasOwner: 1,
				lastActivityAt: latest,
			});
			expect(
				inventory.find((scope) => scope.key === "project:bulk-two"),
			).toMatchObject({ pendingCount: 205 });
			let cursor: StallRecoveryCursor = { after: "" };
			const recovered = [];
			let ticks = 0;
			do {
				const { scopes, ...next } = await readStallRecoveryPage(
					db,
					cursor,
					"production",
				);
				recovered.push(...scopes);
				cursor = next;
				if (++ticks > 10)
					throw new Error("Recovery cursor did not finish its bounded page");
			} while (cursor.after || cursor.pending?.length);
			expect(
				recovered.filter((scope) => scope.key === "project:bulk"),
			).toMatchObject([{ pendingCount: 205, lastActivityAt: latest }]);
			expect(await getStallRecoveryCheckpoint(db, "production")).toBeNull();
			await advanceStallRecoveryCheckpoint(db, "production", null, "first");
			await advanceStallRecoveryCheckpoint(db, "production", "stale", "wrong");
			expect(await getStallRecoveryCheckpoint(db, "production")).toBe("first");
			await advanceStallRecoveryCheckpoint(db, "production", "first", "second");
			expect(await getStallRecoveryCheckpoint(db, "production")).toBe("second");
			expect(
				await listStallReceipts(
					db,
					"orchard",
					Array.from({ length: 150 }, (_, i) => `project:absent-${i}`),
					"production",
				),
			).toEqual([]);
		});
		it("keeps creation, acceptance and specification events with their versioned mutations", async () => {
			const actor = { type: "system" as const, id: "tedix" };
			const created = await createWorkItem(db, {
				id: "write-task",
				orgId: "orchard",
				projectId: "trees",
				title: "Pick apples",
				accountableOwnerType: "system",
				accountableOwnerId: "tedix",
				createdBy: actor,
				createdAt: at,
				metadata: { nested: { retained: true } },
			});
			expect(created).toMatchObject({
				disposition: "proposed",
				version: 1,
				metadata: { nested: { retained: true } },
			});
			const accepted = await acceptWorkItem(db, {
				orgId: "orchard",
				workItemId: created.id,
				actor,
				acceptedAt: at,
				acceptanceContract: { version: 1, doneLooksLike: "Apples picked" },
			});
			expect(accepted).toMatchObject({ disposition: "accepted", version: 2 });
			const updated = await updateWorkItemSpecification(db, {
				orgId: "orchard",
				workItemId: created.id,
				actor,
				title: "Pick pears",
				expectedWorkItemVersion: 2,
				updatedAt: at,
			});
			expect(updated).toMatchObject({
				title: "Pick pears",
				version: 3,
				metadata: { nested: { retained: true } },
			});
			await expect(
				updateWorkItemSpecification(db, {
					orgId: "orchard",
					workItemId: created.id,
					actor,
					title: "Stale edit",
					expectedWorkItemVersion: 2,
					updatedAt: at,
				}),
			).rejects.toThrow();
			const completed = await completeWorkItem(db, {
				orgId: "orchard",
				workItemId: created.id,
				actor,
				completedAt: at,
				expectedWorkItemVersion: 3,
				closingComment: {
					id: "close-write",
					body: "Pears picked",
					metadata: { harvest: true },
				},
			});
			expect(completed).toMatchObject({
				disposition: "completed",
				version: 4,
				metadata: { completionCommentId: "close-write" },
			});
			expect(
				(
					await completeWorkItem(db, {
						orgId: "orchard",
						workItemId: created.id,
						actor,
						completedAt: at,
					})
				).version,
			).toBe(4);
			await createWorkItem(db, {
				id: "cancel-task",
				orgId: "orchard",
				title: "Cancel proposal",
				createdAt: at,
			});
			await db.insert(coreTable(db, workItemComments)).values({
				id: "quiet-comment",
				orgId: "orchard",
				workItemId: "cancel-task",
				authorType: "user",
				authorId: "person",
				body: "Older comment",
				createdAt: "2026-11-23 10:00:00",
			});
			expect(
				await cancelWorkItem(db, {
					orgId: "orchard",
					workItemId: "cancel-task",
					actor,
					cancelledAt: at,
					reason: "No longer needed",
					hygiene: { humanQuietHours: 48, noAttempts: true },
				}),
			).toMatchObject({ disposition: "cancelled", version: 2 });

			expect(
				(
					await listWorkActivity(db, {
						orgId: "orchard",
						workItemId: created.id,
						afterSequence: 0,
					})
				).events.map((event) => event.eventType),
			).toEqual([
				"work.created",
				"work.accepted",
				"work.specification_updated",
				"work.completed",
			]);
			const events = await db.all<{ event_type: string; payload: unknown }>(
				sql`SELECT event_type,payload FROM work_events WHERE org_id='orchard' AND work_item_id='write-task' ORDER BY sequence`,
			);
			expect(
				events.map((event) => [
					event.event_type,
					typeof event.payload === "string"
						? JSON.parse(event.payload)
						: event.payload,
				]),
			).toEqual([
				[
					"work.created",
					{ priority: { from: null, to: "normal" }, workItemVersion: 1 },
				],
				["work.accepted", { workItemVersion: 2 }],
				[
					"work.specification_updated",
					{ workItemVersion: 3, ownerStarted: false },
				],
				[
					"work.completed",
					{
						workItemVersion: 4,
						projectId: "trees",
						reviewPolicy: "none",
						verification: { method: "none", evidenceRefs: [] },
					},
				],
			]);
			expect(
				await summarizeWorkVerificationOutcomes(db, {
					orgId: "orchard",
					projectId: "trees",
					since: at,
					until: expires,
					observedAt: at,
				}),
			).toEqual([
				{
					projectId: "trees",
					reviewPolicy: "none",
					verificationMethod: "none",
					completed: 1,
					reopened: 0,
					fixes: 0,
					incidents: 0,
					observedChecks: 0,
					observedChecksWithIncident: 0,
					wouldBlock: 0,
					wouldBlockWithIncident: 0,
					itemsWaitingOnPerson: 0,
					personWaitSeconds: 0,
				},
			]);
		});
		it("reports the scoped delivery verdict and later outcomes for one Work Item", async () => {
			const workItemId = "verified-delivery";
			const checkId = "delivery-check";
			const nextDay = "2026-11-26T12:00:00.000Z";
			const scope = { orgId: "orchard", workItemId, observedAt: nextDay };
			await createWorkItem(db, {
				id: workItemId,
				orgId: scope.orgId,
				title: "Deliver picked fruit",
				createdAt: at,
			});
			const items = coreTable(db, workItems);
			await createWorkItem(db, {
				id: checkId,
				orgId: scope.orgId,
				title: "Check picked fruit",
				createdAt: at,
			});
			await db
				.update(items)
				.set({
					reviewOfWorkItemId: workItemId,
					metadata: { reviewStep: "check", reviewVerdict: { verdict: "pass" } },
				})
				.where(eq(items.id, checkId));
			const events = coreTable(db, workEvents);
			const event = {
				orgId: scope.orgId,
				workItemId,
				actorType: "system" as const,
				actorId: "test",
			};
			await db.insert(events).values({
				...event,
				id: "delivery-completed",
				eventType: "work.completed",
				occurredAt: at,
				payload: {
					reviewPolicy: "check",
					verification: { method: "check", reviewWorkItemId: checkId },
				},
			});
			expect(await readWorkVerificationOutcomes(db, scope)).toMatchObject({
				completedAt: at,
				checkVerdict: "pass",
				observedChecks: 0,
				reopened: false,
			});
			await db.insert(events).values([
				{
					...event,
					id: "delivery-observed",
					eventType: "work.check_observed",
					occurredAt: nextDay,
					payload: { verdict: "fail", wouldBlock: true },
				},
				{
					...event,
					id: "delivery-reopened",
					eventType: "work.reopened",
					occurredAt: nextDay,
				},
			]);
			expect(await readWorkVerificationOutcomes(db, scope)).toMatchObject({
				checkVerdict: "fail",
				observedChecks: 1,
				reopened: true,
			});
			expect(
				await readWorkVerificationOutcomes(db, {
					...scope,
					orgId: "different-org",
				}),
			).toBeNull();
		});
		it("creates admitted children with inherited resources and cases, and atomically refuses budget overflow", async () => {
			const terms = {
				version: 2 as const,
				goal: "Pick fruit",
				successCriterion: [{ path: ["ok"], equals: true }],
				budget: { maxTokens: 10, maxCostUsd: 1 },
				remainingDepth: 1,
				errorAllowance: 0,
				returnFormat: {
					type: "object" as const,
					properties: { ok: { type: "boolean" as const } },
					required: ["ok"],
					additionalProperties: false as const,
				},
				deadline: expires,
			};
			const items = coreTable(db, workItems),
				events = coreTable(db, workEvents),
				requirements = coreTable(db, workResourceRequirements),
				links = coreTable(db, workCaseItems);
			await db
				.update(coreTable(db, organizations))
				.set({ metadata: { workDelegation: { approvalMode: "auto" } } })
				.where(eq(coreTable(db, organizations).id, "orchard"));
			await db.insert(items).values({
				id: "parent",
				orgId: "orchard",
				title: "Parent",
				disposition: "accepted",
				admissionSpecRevision: "parent-spec",
				acceptanceContract: {
					version: 1,
					doneLooksLike: terms.goal,
					taskContract: terms,
				},
				createdAt: at,
			});
			await db.insert(coreTable(db, workAdmissions)).values({
				id: "parent-admission",
				orgId: "orchard",
				workItemId: "parent",
				workItemVersion: 1,
				admissionSpecRevision: "parent-spec",
				executorType: "tedi",
				executorId: "gardener",
				decision: "admitted",
				decidedAt: at,
				expiresAt: expires,
				createdAt: at,
			});
			await db.insert(events).values({
				id: "parent-admission",
				orgId: "orchard",
				workItemId: "parent",
				eventType: "admission.task_contract",
				actorType: "tedi",
				actorId: "gardener",
				payload: { taskContract: terms },
				occurredAt: at,
			});
			await db.insert(coreTable(db, workAttempts)).values({
				id: "parent-attempt",
				orgId: "orchard",
				workItemId: "parent",
				admissionId: "parent-admission",
				executorType: "tedi",
				executorId: "gardener",
				attemptNumber: 1,
				runtimeState: "running",
				startedAt: at,
				heartbeatAt: at,
				expiresAt: expires,
			});
			await db.insert(coreTable(db, workResourcePools)).values({
				id: "basket",
				orgId: "orchard",
				resourceKey: "basket",
				allocationMode: "capacity",
				capacity: 10,
				createdAt: at,
			});
			await db.insert(requirements).values({
				orgId: "orchard",
				workItemId: "parent",
				resourceKey: "basket",
				quantity: 2,
				createdAt: at,
				updatedAt: at,
			});
			for (const caseId of ["child-case-a", "child-case-b"]) {
				await createWorkCase(db, {
					id: caseId,
					orgId: "orchard",
					title: caseId,
					kind: "delivery",
					accountableOwnerType: "system",
					accountableOwnerId: "tedix",
					openedAt: at,
					now: at,
				});
				await linkWorkItemToCase(db, {
					id: caseId,
					orgId: "orchard",
					caseId,
					workItemId: "parent",
					discoveredAt: at,
				});
			}
			const parent = (await getWorkItemById(db, "parent", "orchard"))!;
			const input = CreateWorkItemInputSchema.parse({
				title: "Child",
				taskContract: {
					...terms,
					remainingDepth: 0,
					budget: { maxTokens: 6, maxCostUsd: 0.6 },
				},
				blockedByWorkItemIds: [],
			});
			input.blockedByWorkItemIds = ["task", "held", "task"];
			const batches = vi.spyOn(db, "batch");
			const child = (await createChildWorkItem(db, {
				input,
				parent,
				actor: { type: "tedi", id: "gardener" },
				now: at,
			}))!;
			expect(batches).toHaveBeenCalledTimes(1);
			batches.mockRestore();
			expect(
				await inheritedChildAuthority(db, child, {
					type: "tedi",
					id: "gardener",
				}),
			).toBe(true);
			await expect(
				workDelegationAncestors(db, { ...child, parentWorkItemId: child.id }),
			).rejects.toThrow("Invalid Work delegation ancestry");
			await expect(
				workDelegationAncestors(db, { ...child, orgId: "river" }),
			).rejects.toThrow("Invalid Work delegation ancestry");
			expect(child).toMatchObject({
				disposition: "accepted",
				parentWorkItemId: parent.id,
				acceptanceContract: { taskContract: input.taskContract },
			});
			expect(child.admissionSpecRevision).toBeTruthy();
			expect(await taskContractRefusal(db, child, at)).toBeUndefined();
			expect(
				await db
					.select()
					.from(requirements)
					.where(eq(requirements.workItemId, child.id)),
			).toMatchObject([{ resourceKey: "basket", quantity: 2 }]);
			const inherited = await db
				.select()
				.from(links)
				.where(eq(links.workItemId, child.id));
			expect(inherited.map((row) => row.caseId).sort()).toEqual([
				"child-case-a",
				"child-case-b",
			]);
			expect(new Set(inherited.map((row) => row.id)).size).toBe(2);
			expect(
				await listWorkItemEpicMemberships(db, "orchard", [child.id]),
			).toEqual(
				expect.arrayContaining(
					["child-case-a", "child-case-b"].map((id) => ({
						workItemId: child.id,
						id,
						title: id,
					})),
				),
			);
			expect(
				await db
					.select()
					.from(coreTable(db, workItemRelations))
					.where(eq(coreTable(db, workItemRelations).toWorkItemId, child.id)),
			).toHaveLength(2);
			await expect(
				createChildWorkItem(db, {
					input,
					parent,
					actor: { type: "tedi", id: "gardener" },
					now: at,
				}),
			).rejects.toThrow();
			expect(
				await db
					.select()
					.from(items)
					.where(eq(items.parentWorkItemId, parent.id)),
			).toHaveLength(1);
			expect(
				await db.select().from(events).where(eq(events.workItemId, child.id)),
			).toHaveLength(1);
		});
		it("releases a landed dependency, preserves verification-only edges, and records a refutation", async () => {
			const orgId = "orchard";
			const workItemId = "inventory-landing";
			const following = "persist-inventory-results";
			const destructive = "retire-inventory-source";
			const notStarted = "read-inventory-results";
			const items = coreTable(db, workItems);
			const attempts = coreTable(db, workAttempts);
			const admissions = coreTable(db, workAdmissions);
			const comments = coreTable(db, workItemComments);
			const landedAt = "2026-11-25T12:01:00.000Z";
			const nextAt = "2026-11-25T12:02:00.000Z";
			const verifiedAt = "2026-11-25T12:03:00.000Z";
			await db.insert(items).values(
				[workItemId, following, destructive, notStarted].map((id) => ({
					id,
					orgId,
					title: id,
					disposition: "accepted" as const,
					projectId: "trees",
					workClass: "maintenance" as const,
					purposeExceptionExpiresAt: "2026-11-26T00:00:00.000Z",
					admissionSpecRevision: id,
					createdAt: at,
				})),
			);
			await db.insert(coreTable(db, workItemRelations)).values(
				[following, destructive, notStarted].map((toWorkItemId) => ({
					id: `inventory-${toWorkItemId}`,
					orgId,
					fromWorkItemId: workItemId,
					toWorkItemId,
					relationType: "blocks" as const,
					createdAt: at,
					metadata: { requiresVerification: toWorkItemId === destructive },
				})),
			);
			const executor = { type: "tedi", id: "gardener" } as const;
			const admit = async (id: string, startedAt: string, version = 1) => {
				await db.insert(admissions).values({
					id: `${id}-${version}`,
					orgId,
					workItemId: id,
					workItemVersion: version,
					admissionSpecRevision: id,
					executorType: executor.type,
					executorId: executor.id,
					decision: "admitted",
					decidedAt: startedAt,
					expiresAt: expires,
					createdAt: startedAt,
				});
			};
			const start = (id: string, startedAt: string, version = 1) =>
				db.insert(attempts).values({
					id: `${id}-attempt-${version}`,
					admissionId: `${id}-${version}`,
					orgId,
					workItemId: id,
					executorType: executor.type,
					executorId: executor.id,
					runtimeState: "running",
					attemptNumber: version,
					startedAt,
					heartbeatAt: startedAt,
					expiresAt: expires,
				});
			const readiness = (id: string) =>
				deriveWorkItemReadiness(db, {
					orgId,
					workItemId: id,
					derivedAt: nextAt,
				});
			await admit(workItemId, at);
			await start(workItemId, at);
			expect((await readiness(following)).state).toBe("dependencies_blocked");
			await expect(admit(following, at)).rejects.toThrow();

			const proof = { mode: "commit", commitShas: ["a".repeat(40)] };
			await settleWorkItemAttempt(db, {
				orgId,
				workItemId,
				attemptId: `${workItemId}-attempt-1`,
				executor,
				outcome: "landed_unverified",
				settledAt: landedAt,
				metadata: { settlement: proof },
			});
			expect(await readiness(workItemId)).toMatchObject({
				state: "landed_verifying",
				ready: false,
			});
			expect((await readiness(following)).state).toBe("ready");
			expect((await readiness(destructive)).state).toBe("dependencies_blocked");
			expect(
				await listActiveWorkItemBlockers(db, orgId, [following, destructive]),
			).toEqual([
				{ workItemId: destructive, id: workItemId, title: workItemId },
			]);
			await expect(admit(destructive, nextAt)).rejects.toThrow();
			await admit(following, nextAt);
			await start(following, nextAt);

			// The lane handed the landed item in, so its open check is the verify
			// step; no same-item Attempt can start while it runs.
			await expect(admit(workItemId, nextAt, 2)).rejects.toThrow();
			const check = await db
				.select()
				.from(items)
				.where(eq(items.reviewOfWorkItemId, workItemId));
			expect(check).toHaveLength(1);
			expect(check[0]).toMatchObject({
				disposition: "accepted",
				reviewOfWorkItemId: workItemId,
			});
			expect(check[0]?.metadata).toMatchObject({ reviewStep: "check" });
			await db.insert(admissions).values({
				id: `${check[0]!.id}-1`,
				orgId,
				workItemId: check[0]!.id,
				workItemVersion: 1,
				admissionSpecRevision: check[0]!.admissionSpecRevision!,
				executorType: executor.type,
				executorId: executor.id,
				decision: "admitted",
				decidedAt: nextAt,
				expiresAt: expires,
				createdAt: nextAt,
			});
			await db.insert(attempts).values({
				id: `${check[0]!.id}-attempt-1`,
				admissionId: `${check[0]!.id}-1`,
				orgId,
				workItemId: check[0]!.id,
				executorType: executor.type,
				executorId: executor.id,
				runtimeState: "running",
				attemptNumber: 1,
				startedAt: nextAt,
				heartbeatAt: nextAt,
				expiresAt: expires,
			});
			expect((await readiness(workItemId)).reasons[0]?.detail).toContain(
				"Held by gardener",
			);
			await settleWorkItemAttempt(db, {
				orgId,
				workItemId: check[0]!.id,
				attemptId: `${check[0]!.id}-attempt-1`,
				executor,
				outcome: "succeeded",
				settledAt: verifiedAt,
				metadata: {
					laneResult: {
						outcome: "review_verdict",
						verdict: "fail",
						findings: ["The inventory endpoint still returns 404."],
						evidence: "https://example.test/inventory",
					},
				},
			});
			// A failed check files a fix item and posts on the dependents that
			// started; the landed item stays open behind the fix.
			const steps = await db
				.select()
				.from(items)
				.where(eq(items.reviewOfWorkItemId, workItemId));
			const fix = steps.find((step) => step.metadata?.reviewStep === "fix");
			expect(fix).toMatchObject({ disposition: "accepted" });
			expect(await getWorkItemById(db, workItemId, orgId)).toMatchObject({
				disposition: "accepted",
				reviewWorkItemId: fix?.id,
			});
			const notices = await db
				.select()
				.from(comments)
				.where(eq(comments.workItemId, following));
			expect(notices[0]?.body).toContain(
				`The independent check of dependency ${workItemId} failed.`,
			);
			expect(notices[0]?.body).toContain(fix!.id);
			// The fix tracks the repair rather than re-blocking ordinary
			// dependents; the verification-marked edge keeps waiting.
			expect((await readiness(notStarted)).state).toBe("ready");
			await admit(notStarted, verifiedAt);
			expect((await readiness(destructive)).state).toBe("dependencies_blocked");
		});
		it("holds lane Work after a landing until its owner asks for another run", async () => {
			const orgId = "orchard";
			const workItemId = "prune-landed-lane";
			const attemptId = `${workItemId}-attempt-1`;
			const executor = { type: "external_agent", id: "t3" } as const;
			const runner = { type: "tedi", id: "gardener" } as const;
			// A landing on version 1 that is no longer handed in for a Check, as
			// older landings are; owner edits since then moved the Work to version 3.
			await db.insert(coreTable(db, workItems)).values({
				id: workItemId,
				orgId,
				title: workItemId,
				disposition: "accepted",
				projectId: "trees",
				workClass: "maintenance",
				purposeExceptionExpiresAt: "2099-01-01T00:00:00.000Z",
				admissionSpecRevision: `${workItemId}-1`,
				createdAt: at,
			});
			await db.insert(coreTable(db, workAdmissions)).values({
				id: `${workItemId}-1`,
				orgId,
				workItemId,
				workItemVersion: 1,
				admissionSpecRevision: `${workItemId}-1`,
				executorType: runner.type,
				executorId: runner.id,
				decision: "admitted",
				decidedAt: at,
				expiresAt: expires,
				createdAt: at,
			});
			await db.insert(coreTable(db, workAttempts)).values({
				id: attemptId,
				admissionId: `${workItemId}-1`,
				orgId,
				workItemId,
				executorType: runner.type,
				executorId: runner.id,
				runtimeState: "running",
				attemptNumber: 1,
				startedAt: at,
				heartbeatAt: at,
				expiresAt: expires,
			});
			await settleWorkItemAttempt(db, {
				orgId,
				workItemId,
				attemptId,
				executor: runner,
				outcome: "landed_unverified",
				settledAt: at,
				metadata: { settlement: { mode: "existing_commits" } },
			});
			await db
				.update(coreTable(db, workItems))
				.set({
					executorType: executor.type,
					executorId: executor.id,
					dispatchState: "ready",
					disposition: "accepted",
					completedAt: null,
					handedInAt: null,
					handedInAttemptId: null,
					reviewWorkItemId: null,
					version: 3,
					admissionSpecRevision: `${workItemId}-3`,
				})
				.where(eq(coreTable(db, workItems).id, workItemId));
			const listed = async () =>
				(
					await listWorkItemsPage(db, {
						orgId,
						executor: executor.id,
						dispatchReadyOnly: true,
						idPrefix: workItemId,
					})
				).data.map((item) => item.id);
			const readiness = () =>
				deriveWorkItemReadiness(db, {
					orgId,
					workItemId,
					derivedAt: "2026-11-25T13:00:00.000Z",
				});
			expect(await listed()).toEqual([]);
			const event = (
				id: string,
				eventType: string,
				occurredAt: string,
				payload: Record<string, JsonValue> = {},
			) =>
				db.insert(coreTable(db, workEvents)).values({
					id: `${workItemId}-${id}`,
					orgId,
					workItemId,
					eventType,
					actorType: "user",
					actorId: "owner",
					payload,
					occurredAt,
				});
			const planning = {
				planningApproval: { admissionSpecRevision: `${workItemId}-3` },
			};
			// An owner revision while the Check ran, the passed Check leaving the
			// Work for its owner to complete, then a priority change: still held.
			await event(
				"revised",
				"work.specification_updated",
				"2026-11-25T12:10:00.000Z",
			);
			await event(
				"closeout",
				"work.completion_required",
				"2026-11-25T12:20:00.000Z",
			);
			await event(
				"priority",
				"work.specification_updated",
				"2026-11-25T12:30:00.000Z",
				{
					ownerStarted: false,
					...planning,
				},
			);
			expect(await listed()).toEqual([]);
			const held = await readiness();
			expect(held).toMatchObject({
				state: "evaluation_required",
				ready: false,
			});
			expect(held.reasons[0]?.detail).toContain(`Attempt ${attemptId} landed`);
			expect(hasLaneResultHold(held)).toBe(true);

			// The owner dispatching it again releases the landing for both reads.
			await event(
				"redispatch",
				"work.specification_updated",
				"2026-11-25T12:40:00.000Z",
				{
					ownerStarted: true,
					...planning,
				},
			);
			expect(await listed()).toEqual([workItemId]);
			expect(await readiness()).toMatchObject({ state: "ready", ready: true });
		});
		it("keeps legacy capability handoffs out of dispatch and names the blocker in readiness", async () => {
			const orgId = "orchard";
			const workItemId = "legacy-capability-handoff";
			const detail = "Waiting for an executor with orchard inventory access";
			const items = coreTable(db, workItems);
			await db.insert(items).values({
				id: workItemId,
				orgId,
				title: workItemId,
				disposition: "accepted",
				workClass: "maintenance",
				purposeExceptionExpiresAt: expires,
				executorType: "external_agent",
				executorId: "any-local",
				dispatchState: "ready",
				version: 3,
				admissionSpecRevision: workItemId,
				metadata: {
					runBlock: {
						kind: "capability",
						version: 3,
						reroute: true,
						handoff: detail,
						detail,
					},
				},
				createdAt: at,
			});
			const readiness = () =>
				deriveWorkItemReadiness(db, { orgId, workItemId, derivedAt: at });
			const dispatch = () =>
				listWorkItemsPage(db, {
					orgId,
					idPrefix: workItemId,
					dispatchReadyOnly: true,
				});
			expect(await readiness()).toMatchObject({
				ready: false,
				reasons: [{ detail }],
			});
			expect((await dispatch()).data).toHaveLength(0);
			await db
				.update(items)
				.set({ version: 4 })
				.where(eq(items.id, workItemId));
			expect((await readiness()).ready).toBe(true);
			expect((await dispatch()).data).toHaveLength(1);
		});
		it("settles a capability blocker on a title-only contract and stores the same safe note on the Work and Attempt", async () => {
			const items = coreTable(db, workItems);
			const attempts = coreTable(db, workAttempts);
			const orgId = "orchard";
			const workItemId = "capability-blocker";
			const attemptId = "capability-blocker-attempt";
			const admissionId = "capability-blocker-admission";
			const executor = { type: "tedi" as const, id: "gardener" };
			// A title-only contract: runner results echo the title as outcomeText.
			const outcomeText = "Capability blocker";
			await db.insert(items).values({
				id: workItemId,
				orgId,
				title: outcomeText,
				disposition: "accepted",
				version: 1,
				admissionSpecRevision: workItemId,
				acceptanceContract: { version: 1 },
				createdAt: at,
			});
			await db.insert(coreTable(db, workAdmissions)).values({
				id: admissionId,
				orgId,
				workItemId,
				workItemVersion: 1,
				admissionSpecRevision: workItemId,
				executorType: executor.type,
				executorId: executor.id,
				decision: "admitted",
				decidedAt: at,
				expiresAt: expires,
				createdAt: at,
			});
			await db.insert(attempts).values({
				id: attemptId,
				admissionId,
				orgId,
				workItemId,
				executorType: executor.type,
				executorId: executor.id,
				runtimeState: "running",
				attemptNumber: 1,
				startedAt: at,
				heartbeatAt: at,
				expiresAt: expires,
				metadata: { lane: true },
			});
			const blocked = {
				kind: "capability",
				capability: "Production access",
				note: "Production access — 🔒",
			};
			const { attempt, workItem } = await settleWorkItemAttempt(db, {
				orgId,
				workItemId,
				attemptId,
				executor,
				outcome: "cancelled",
				settledAt: "2026-11-25T12:02:00.000Z",
				metadata: {
					laneResult: {
						outcome: "blocked",
						workItemId,
						workVersion: 1,
						contractVersion: 1,
						outcomeText,
						blocked: { ...blocked, note: `\0${blocked.note}\uD83D` },
					},
				},
			});
			expect(attempt).toMatchObject({
				runtimeState: "cancelled",
				metadata: { laneResult: { outcome: "blocked", blocked } },
			});
			expect(workItem.metadata?.runBlock).toMatchObject({
				...blocked,
				detail: expect.stringContaining(blocked.note),
			});
		});
	});
