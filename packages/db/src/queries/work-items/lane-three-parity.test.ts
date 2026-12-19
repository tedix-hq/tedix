import { settleWorkItemAttempt } from "./attempt-settlement";
import { deriveWorkItemReadiness } from "./readiness";
import { inheritedChildAuthority } from "./child-delegation-authority";
import { workDelegationAncestors } from "./child-delegation-tree";
import { createChildWorkItem } from "./create-child-work-item";
import { taskContractRefusal } from "./task-contract";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { listWorkActivity } from "./activity";
import { workAgentSessions } from "../../schema/work-agent-sessions";
import {
	countWorkCaseItems,
	detachWorkItemFromCase,
	linkWorkItemToCase,
	listWorkCaseItems,
	listWorkItemEpicMemberships,
	summarizeWorkCaseRunCost,
} from "./case-items";
import {
	createWorkCase,
	reopenWorkCase,
	updateWorkCase,
} from "./case-lifecycle";
import { listWorkCases } from "./case-reads";
import { listEpicWorkWaves } from "./progress";
import { listActiveWorkItemBlockers } from "./relations";
import {
	readStallRecoveryPage,
	getStallRecoveryCheckpoint,
	advanceStallRecoveryCheckpoint,
	type StallRecoveryCursor,
} from "./stall-recovery-checkpoints";
import { listStallReceipts } from "./stall-receipts";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import { organizations } from "../../schema/organizations";
import { projects } from "../../schema/projects";
import { tedis } from "../../schema/tedis";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import {
	workItems,
	workItemComments,
	workItemRelations,
} from "../../schema/work-items";
import {
	workAdmissions,
	workResourcePools,
	workResourceRequirements,
} from "../../schema/work-factory";
import { workCases, workCaseItems } from "../../schema/work-cases";
import {
	createWorkItem,
	WorkItemSourceIntentConflictError,
} from "./work-item-create";
import { acceptWorkItem } from "./work-item-accept";
import { completeWorkItem } from "./work-item-complete";
import { cancelWorkItem } from "./work-item-cancel";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import {
	getWorkItemById,
	getWorkItemsByIds,
} from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemTitlesByShortIds } from "@tedix/db/queries/work-items/work-item-short-ids";
import {
	listWorkItemsPage,
	listOpenWorkItemsAcrossProjects,
} from "@tedix/db/queries/work-items/work-item-lists";
import { listOrgWorkAttempts, listOrgWorkRecovery } from "./projections";
import { readWorkVerificationOutcomes } from "./verification-outcome-reads";
import { summarizeWorkVerificationOutcomes } from "./verification-outcome-summary";

const at = "2026-11-25T12:00:00.000Z";
const expires = "2099-01-01T00:00:00.000Z";
const executor = { type: "tedi", id: "gardener" } as const;
const system = { type: "system", id: "tedix" } as const;
const orgId = "orchard";
const owner = {
	accountableOwnerType: system.type,
	accountableOwnerId: system.id,
};
const caseSeed = (id: string) => ({
	id,
	orgId,
	title: id,
	kind: "delivery",
	...owner,
	openedAt: at,
	createdAt: at,
});
const workSeed = (id: string) => ({
	id,
	orgId,
	title: id,
	admissionSpecRevision: id,
	createdAt: at,
});
const acceptedWork = (id: string) => ({
	...workSeed(id),
	disposition: "accepted" as const,
});
const maintenanceWork = (id: string) => ({
	...acceptedWork(id),
	projectId: "trees",
	workClass: "maintenance" as const,
	purposeExceptionExpiresAt: expires,
});
type Run = { n?: number; version?: number; spec?: string; startedAt?: string };
for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let db: DbQueryClient;
		let close: () => void | Promise<void>;
		const newCase = (id: string) =>
			createWorkCase(db, { ...caseSeed(id), now: at });
		const caseLink = (caseId: string, workItemId: string) => ({
			id: `${caseId}-${workItemId}`,
			orgId,
			caseId,
			workItemId,
			discoveredAt: at,
		});
		const attach = (caseId: string, workItemId: string) =>
			linkWorkItemToCase(db, caseLink(caseId, workItemId));
		const readiness = (workItemId: string, derivedAt = at) =>
			deriveWorkItemReadiness(db, { orgId, workItemId, derivedAt });
		const dispatch = async (idPrefix: string, executor?: string) =>
			(
				await listWorkItemsPage(db, {
					orgId,
					idPrefix,
					executor,
					dispatchReadyOnly: true,
				})
			).data.map(({ id }) => id);
		/** Admits Attempt `n` (default: the Work version) for the gardener tedi. */
		const admit = (workItemId: string, run: Run = {}) => {
			const { version = 1, n = version, startedAt = at } = run;
			return db.insert(coreTable(db, workAdmissions)).values({
				id: `${workItemId}-admission-${n}`,
				orgId,
				workItemId,
				workItemVersion: version,
				admissionSpecRevision: run.spec ?? workItemId,
				executorType: executor.type,
				executorId: executor.id,
				decision: "admitted",
				decidedAt: startedAt,
				expiresAt: expires,
				createdAt: startedAt,
			});
		};
		const start = async (
			workItemId: string,
			run: Run = {},
			attempt: Partial<typeof workAttempts.$inferInsert> = {},
		) => {
			await admit(workItemId, run);
			const { version = 1, n = version, startedAt = at } = run;
			const id = `${workItemId}-attempt-${n}`;
			await db.insert(coreTable(db, workAttempts)).values({
				id,
				admissionId: `${workItemId}-admission-${n}`,
				orgId,
				workItemId,
				executorType: executor.type,
				executorId: executor.id,
				attemptNumber: n,
				runtimeState: "running",
				startedAt,
				heartbeatAt: startedAt,
				expiresAt: expires,
				...attempt,
			});
			return id;
		};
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
			// Postgres seeds these rows before the maintain_work_item_org_counts
			// migration runs, so only columns present at that point are named.
			const json = (value: unknown) =>
				store === "postgres"
					? sql`${JSON.stringify(value)}::jsonb`
					: sql`${JSON.stringify(value)}`;
			await db.run(
				sql`INSERT INTO work_items (id, org_id, project_id, title, disposition, dispatch_state, admission_spec_revision, created_at, metadata)
					VALUES ('task', ${orgId}, 'trees', 'Harvest', 'accepted', NULL, 'spec-task', ${at}, ${json({ nested: { value: "retained" } })}),
					       ('held', ${orgId}, NULL, 'Held', 'accepted', 'held', 'spec-held', ${at}, ${json({ laneDispatch: { reason: "Review dependencies" }, needsProject: true })})`,
			);
			await db.run(
				sql`INSERT INTO "work_items" ("id", "org_id", "title", "admission_spec_revision", "created_at")
					VALUES ('foreign', 'river', 'Foreign', 'spec-foreign', ${at})`,
			);
			await install?.();
			const task = await getWorkItemById(db, "task", orgId);
			await start(
				"task",
				{ version: task!.version, spec: "spec-task" },
				{ metadata: { nested: { value: "attempt" } } },
			);
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("reads exact totals, native JSON, large ID sets, Attempts and held recovery without losing tenant filters", async () => {
			const total = async (organization = orgId) =>
				(await listWorkItemsPage(db, { orgId: organization })).total;
			expect(await total()).toBe(2);
			expect(await getWorkItemById(db, "task", "river")).toBeNull();
			const absent = Array.from({ length: 300 }, (_, i) => `absent-${i}`);
			expect(
				await getWorkItemsByIds(db, {
					orgId,
					ids: [...absent, "foreign", "task"],
				}),
			).toMatchObject([
				{ id: "task", metadata: { nested: { value: "retained" } } },
			]);
			expect(
				await listWorkItemsPage(db, { orgId, needsProject: true }),
			).toMatchObject({ data: [{ id: "held" }], total: 1 });
			expect(
				await listOpenWorkItemsAcrossProjects(db, {
					orgId,
					projectIds: ["trees"],
				}),
			).toMatchObject({ counts: [{ projectId: "trees", open: 1 }] });
			const items = coreTable(db, workItems);
			await db.update(items).set({ orgId }).where(eq(items.id, "foreign"));
			expect(await total()).toBe(3);
			expect(await total("river")).toBe(0);
			await db.delete(items).where(eq(items.id, "foreign"));
			expect(await total()).toBe(2);
			const attempts = await listOrgWorkAttempts(db, {
				orgId,
				runtimeStates: ["running"],
			});
			expect(attempts.data).toMatchObject([
				{
					attempt: { metadata: { nested: { value: "attempt" } } },
					workItem: { id: "task" },
				},
			]);
			expect((await listOrgWorkAttempts(db, { orgId: "river" })).data).toEqual(
				[],
			);
			const recovery = await listOrgWorkRecovery(db, {
				orgId,
				observedAt: at,
				signal: "dispatch_held",
			});
			expect(recovery.data).toMatchObject([
				{ id: "held", dispatchHoldReason: "Review dependencies" },
			]);
		});

		it("counts all work groups matching the first project page's filters", async () => {
			const projectId = "trees";
			await db.insert(coreTable(db, workCases)).values([
				...["count-open-1", "count-open-2", "count-closed"].map((id) => ({
					...caseSeed(id),
					projectId,
				})),
				caseSeed("count-unfiled"),
			]);
			await updateWorkCase(db, {
				orgId,
				caseId: "count-closed",
				expectedVersion: 1,
				stage: "closed",
				now: at,
			});
			const input = {
				orgId,
				projectId,
				stages: ["investigating" as const],
				limit: 1,
			};
			const first = await listWorkCases(db, input);
			expect(first).toMatchObject({
				data: [{ id: "count-open-2" }],
				total: 2,
				nextCursor: { id: "count-open-2" },
			});
			const last = await listWorkCases(db, {
				...input,
				cursor: first.nextCursor!,
			});
			expect(last).toMatchObject({
				data: [{ id: "count-open-1" }],
				nextCursor: null,
			});
		});

		it("keeps case closure and retained Work links", async () => {
			const cases = coreTable(db, workCases),
				links = coreTable(db, workCaseItems),
				items = coreTable(db, workItems);
			await newCase("first");
			await newCase("second");
			await expect(
				db.insert(cases).values({
					...caseSeed("invalid-owner"),
					accountableOwnerId: "unrecognized",
				}),
			).rejects.toThrow();
			const link = caseLink("first", "held");
			const waves = () => listEpicWorkWaves(db, orgId, link.caseId);
			await attach(link.caseId, link.workItemId);
			const firstStart = "2026-11-25T10:00:00.000Z";
			const { version } = (await getWorkItemById(db, "held", "orchard"))!;
			const starts = [firstStart, "2026-11-25T11:00:00.000Z"];
			for (const [i, startedAt] of starts.entries())
				await start(
					"held",
					{ n: i + 1, version, spec: "spec-held", startedAt },
					{ runtimeState: "failed", outcome: "failed", finishedAt: startedAt },
				);
			expect(await listEpicWorkWaves(db, "river", link.caseId)).toEqual([]);
			await detachWorkItemFromCase(db, { ...link, actor: system, now: at });
			expect(await waves()).toEqual([]);
			await linkWorkItemToCase(db, link);
			await db.insert(items).values({
				...workSeed("cancelled-epic-item"),
				disposition: "cancelled",
				cancelledAt: at,
			});
			await attach(link.caseId, "cancelled-epic-item");
			const counts = async () =>
				Object.fromEntries(
					await countWorkCaseItems(db, { orgId, caseIds: ["first", "second"] }),
				);
			expect(await counts()).toEqual({
				first: {
					openItemCount: 1,
					finishedItemCount: 0,
					cancelledItemCount: 1,
				},
			});
			// A case with open Work cannot close.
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
			expect(await counts()).toEqual({
				first: {
					openItemCount: 0,
					finishedItemCount: 1,
					cancelledItemCount: 1,
				},
			});
			expect(await waves()).toMatchObject([
				{ id: "cancelled-epic-item", startedAt: null, endedAt: at },
				{ id: "held", startedAt: firstStart, endedAt: at },
			]);
			const caseScope = { orgId, caseId: link.caseId };
			await updateWorkCase(db, {
				...caseScope,
				stage: "closed",
				expectedVersion: 1,
				now: at,
			});
			// A closed case keeps its links and accepts no new ones.
			await expect(
				db.delete(links).where(eq(links.id, link.id)),
			).rejects.toThrow();
			await expect(
				db.insert(links).values(caseLink(link.caseId, "task")),
			).rejects.toThrow();
			const edit = {
				...caseScope,
				now: "2026-11-26T12:00:00.000Z",
			};
			await updateWorkCase(db, {
				...edit,
				expectedVersion: 2,
				proofRef: "Signed handover",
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
			const session = (id: string, organizationId: string, last: string) => ({
				id,
				organizationId,
				userId: "person",
				harness: "codex" as const,
				sessionKey: id,
				projectId: "bulk",
				state: "working" as const,
				stateSince: at,
				lastEventAt: last,
			});
			// ISO and SQL timestamp formats compare as instants; another org's
			// later session does not count.
			await db
				.insert(coreTable(db, workAgentSessions))
				.values([
					session("iso", "orchard", "2026-11-25T13:00:00.000Z"),
					session("sql", "orchard", "2026-11-25 14:00:00"),
					session("foreign", "river", expires),
				]);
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
				recovered.filter((scope) => scope.key.startsWith("project:bulk")),
			).toMatchObject([
				{
					key: "project:bulk",
					pendingCount: 205,
					hasOwner: 1,
					lastActivityAt: latest,
				},
				{ key: "project:bulk-two", pendingCount: 205 },
			]);
			await advanceStallRecoveryCheckpoint(db, "production", null, "first");
			await advanceStallRecoveryCheckpoint(db, "production", "stale", "wrong");
			expect(await getStallRecoveryCheckpoint(db, "production")).toBe("first");
			expect(
				await listStallReceipts(
					db,
					"orchard",
					Array.from({ length: 150 }, (_, i) => `project:absent-${i}`),
					"production",
				),
			).toEqual([]);
		});
		it("records versioned lifecycle events and only completes once", async () => {
			const workItemId = "write-task";
			const scope = { orgId, workItemId };
			const action = { ...scope, actor: system };
			await createWorkItem(db, {
				...workSeed(workItemId),
				...owner,
				projectId: "trees",
				title: "Pick apples",
				createdBy: system,
				metadata: { nested: { retained: true } },
			});
			await acceptWorkItem(db, {
				...action,
				acceptedAt: at,
				acceptanceContract: { version: 1, doneLooksLike: "Apples picked" },
			});
			const edit = {
				...action,
				expectedWorkItemVersion: 2,
				updatedAt: at,
			};
			await updateWorkItemSpecification(db, { ...edit, title: "Pick pears" });
			await expect(
				updateWorkItemSpecification(db, { ...edit, title: "Stale edit" }),
			).rejects.toThrow();
			const complete = { ...action, completedAt: at };
			await completeWorkItem(db, {
				...complete,
				expectedWorkItemVersion: 3,
				closingComment: { id: "close-write", body: "Pears picked" },
			});
			await completeWorkItem(db, complete);
			expect(await getWorkItemById(db, workItemId, orgId)).toMatchObject({
				title: "Pick pears",
				disposition: "completed",
				version: 4,
				metadata: {
					nested: { retained: true },
					completionCommentId: "close-write",
				},
			});
			const { events } = await listWorkActivity(db, {
				...scope,
				afterSequence: 0,
			});
			expect(events.map(({ eventType }) => eventType)).toEqual([
				"work.created",
				"work.accepted",
				"work.specification_updated",
				"work.completed",
			]);
			expect(
				await summarizeWorkVerificationOutcomes(db, {
					orgId,
					projectId: "trees",
					since: at,
					until: expires,
					observedAt: at,
				}),
			).toMatchObject([
				{ reviewPolicy: "none", verificationMethod: "none", completed: 1 },
			]);
		});

		it("refuses a reused source intent without a failed query or a stray event", async () => {
			const create = (id: string) =>
				createWorkItem(db, {
					...workSeed(id),
					...owner,
					sourceIntentId: "intake:apples",
					createdBy: system,
				});
			await create("intent-first");
			await expect(create("intent-second")).rejects.toBeInstanceOf(
				WorkItemSourceIntentConflictError,
			);
			const { events } = await listWorkActivity(db, {
				orgId,
				workItemId: "intent-second",
				afterSequence: 0,
			});
			expect(events).toEqual([]);
		});

		it("allows quiet cancellation with a legacy SQL timestamp", async () => {
			const workItemId = "cancel-task";
			await createWorkItem(db, workSeed(workItemId));
			await db.insert(coreTable(db, workItemComments)).values({
				id: "quiet-comment",
				orgId,
				workItemId,
				authorType: "user",
				authorId: "person",
				body: "Older comment",
				createdAt: "2026-11-23 10:00:00",
			});
			expect(
				await cancelWorkItem(db, {
					orgId,
					workItemId,
					actor: system,
					cancelledAt: at,
					reason: "No longer needed",
					hygiene: { humanQuietHours: 48, noAttempts: true },
				}),
			).toMatchObject({ disposition: "cancelled", version: 2 });
		});
		it("reports the scoped delivery verdict and later outcomes for one Work Item", async () => {
			const workItemId = "verified-delivery";
			const checkId = "delivery-check";
			const nextDay = "2026-11-26T12:00:00.000Z";
			const scope = { orgId, workItemId, observedAt: nextDay };
			const items = coreTable(db, workItems);
			await db.insert(items).values(workSeed(workItemId));
			await db.insert(items).values({
				...workSeed(checkId),
				reviewOfWorkItemId: workItemId,
				metadata: { reviewStep: "check", reviewVerdict: { verdict: "pass" } },
			});
			const event = (id: string, eventType: string, occurredAt: string) => ({
				id,
				orgId,
				workItemId,
				eventType,
				actorType: system.type,
				actorId: system.id,
				occurredAt,
			});
			const events = coreTable(db, workEvents);
			await db.insert(events).values({
				...event("delivery-completed", "work.completed", at),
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
					...event("delivery-observed", "work.check_observed", nextDay),
					payload: { verdict: "fail", wouldBlock: true },
				},
				event("delivery-reopened", "work.reopened", nextDay),
			]);
			expect(await readWorkVerificationOutcomes(db, scope)).toMatchObject({
				checkVerdict: "fail",
				observedChecks: 1,
				reopened: true,
			});
			expect(
				await readWorkVerificationOutcomes(db, { ...scope, orgId: "river" }),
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
				requirements = coreTable(db, workResourceRequirements);
			await db
				.update(coreTable(db, organizations))
				.set({ metadata: { workDelegation: { approvalMode: "auto" } } })
				.where(eq(coreTable(db, organizations).id, "orchard"));
			await db.insert(items).values({
				...acceptedWork("parent"),
				acceptanceContract: {
					version: 1,
					doneLooksLike: terms.goal,
					taskContract: terms,
				},
			});
			await db.insert(events).values({
				id: "parent-admission-1",
				orgId: "orchard",
				workItemId: "parent",
				eventType: "admission.task_contract",
				actorType: "tedi",
				actorId: "gardener",
				payload: { taskContract: terms },
				occurredAt: at,
			});
			await start("parent");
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
			const caseIds = ["child-case-a", "child-case-b"];
			for (const caseId of caseIds) {
				await newCase(caseId);
				await attach(caseId, "parent");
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
			const create = () =>
				createChildWorkItem(db, { input, parent, actor: executor, now: at });
			const child = (await create())!;
			expect(await inheritedChildAuthority(db, child, executor)).toBe(true);
			// A self-parented or cross-org chain is refused.
			await expect(
				workDelegationAncestors(db, { ...child, parentWorkItemId: child.id }),
			).rejects.toThrow("Invalid Work delegation ancestry");
			await expect(
				workDelegationAncestors(db, { ...child, orgId: "river" }),
			).rejects.toThrow("Invalid Work delegation ancestry");
			expect(child).toMatchObject({
				disposition: "accepted",
				parentWorkItemId: parent.id,
			});
			expect(await taskContractRefusal(db, child, at)).toBeUndefined();
			expect(
				await db
					.select()
					.from(requirements)
					.where(eq(requirements.workItemId, child.id)),
			).toMatchObject([{ resourceKey: "basket", quantity: 2 }]);
			expect(
				(await listWorkItemEpicMemberships(db, "orchard", [child.id]))
					.map((row) => row.id)
					.sort(),
			).toEqual(caseIds);
			// Duplicate blockers collapse to one edge each.
			expect(
				await db
					.select()
					.from(coreTable(db, workItemRelations))
					.where(eq(coreTable(db, workItemRelations).toWorkItemId, child.id)),
			).toHaveLength(2);
			// A second child would overspend the parent budget: no partial rows.
			await expect(create()).rejects.toThrow();
			expect(
				await db
					.select()
					.from(items)
					.where(eq(items.parentWorkItemId, parent.id)),
			).toMatchObject([{ id: child.id }]);
		});
		it("releases a landed dependency, preserves verification-only edges, and records a refutation", async () => {
			const workItemId = "inventory-landing";
			const following = "persist-inventory-results";
			const destructive = "retire-inventory-source";
			const notStarted = "read-inventory-results";
			const items = coreTable(db, workItems);
			const nextAt = "2026-11-25T12:02:00.000Z";
			await db
				.insert(items)
				.values(
					[workItemId, following, destructive, notStarted].map(maintenanceWork),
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
			const state = async (id: string) => (await readiness(id, nextAt)).state;
			const attemptId = await start(workItemId);
			expect(await state(following)).toBe("dependencies_blocked");
			await expect(admit(following)).rejects.toThrow();

			await settleWorkItemAttempt(db, {
				orgId,
				workItemId,
				attemptId,
				executor,
				outcome: "landed_unverified",
				settledAt: "2026-11-25T12:01:00.000Z",
				metadata: {
					settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
				},
			});
			expect(await state(workItemId)).toBe("landed_verifying");
			expect(await state(following)).toBe("ready");
			expect(
				await listActiveWorkItemBlockers(db, orgId, [following, destructive]),
			).toEqual([
				{ workItemId: destructive, id: workItemId, title: workItemId },
			]);
			await expect(admit(destructive, { startedAt: nextAt })).rejects.toThrow();
			await start(following, { startedAt: nextAt });

			// The lane handed the landed item in, so its open check is the verify
			// step; no same-item Attempt can start while it runs.
			await expect(
				admit(workItemId, { version: 2, startedAt: nextAt }),
			).rejects.toThrow();
			const reviewSteps = () =>
				db.select().from(items).where(eq(items.reviewOfWorkItemId, workItemId));
			const steps = await reviewSteps();
			expect(steps).toMatchObject([
				{
					disposition: "accepted",
					metadata: { reviewStep: "check" },
				},
			]);
			const [check] = steps;
			const checkAttemptId = await start(check!.id, {
				spec: check!.admissionSpecRevision!,
				startedAt: nextAt,
			});
			await settleWorkItemAttempt(db, {
				orgId,
				workItemId: check!.id,
				attemptId: checkAttemptId,
				executor,
				outcome: "succeeded",
				settledAt: "2026-11-25T12:03:00.000Z",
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
			const fix = (await reviewSteps()).find(
				(step) => step.metadata?.reviewStep === "fix",
			);
			expect(fix).toMatchObject({ disposition: "accepted" });
			expect(await getWorkItemById(db, workItemId, orgId)).toMatchObject({
				disposition: "accepted",
				reviewWorkItemId: fix?.id,
			});
			const [notice] = await db
				.select()
				.from(coreTable(db, workItemComments))
				.where(eq(coreTable(db, workItemComments).workItemId, following));
			expect(notice?.body).toContain(workItemId);
			expect(notice?.body).toContain(fix!.id);
			// The fix tracks the repair rather than re-blocking ordinary
			// dependents; the verification-marked edge keeps waiting.
			await admit(notStarted);
			expect(await state(destructive)).toBe("dependencies_blocked");
		});
		it("holds lane Work after a landing until its owner asks for another run", async () => {
			const workItemId = "prune-landed-lane";
			const lane = { type: "external_agent", id: "t3" } as const;
			// A landing on version 1 that is no longer handed in for a Check, as
			// older landings are; owner edits since then moved the Work to version 3.
			await db
				.insert(coreTable(db, workItems))
				.values(maintenanceWork(workItemId));
			await settleWorkItemAttempt(db, {
				orgId,
				workItemId,
				attemptId: await start(workItemId),
				executor,
				outcome: "landed_unverified",
				settledAt: at,
				metadata: { settlement: { mode: "existing_commits" } },
			});
			await db
				.update(coreTable(db, workItems))
				.set({
					executorType: lane.type,
					executorId: lane.id,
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
			const listed = () => dispatch(workItemId, lane.id);
			const status = () => readiness(workItemId, "2026-11-25T13:00:00.000Z");
			const event = (
				minute: number,
				eventType = "work.specification_updated",
				payload: Record<string, JsonValue> = {},
			) =>
				db.insert(coreTable(db, workEvents)).values({
					id: `${workItemId}-${minute}`,
					orgId,
					workItemId,
					eventType,
					actorType: "user",
					actorId: "owner",
					payload,
					occurredAt: `2026-11-25T12:${minute}:00.000Z`,
				});
			const planning = {
				planningApproval: { admissionSpecRevision: `${workItemId}-3` },
			};
			// An owner revision while the Check ran, the passed Check leaving the
			// Work for its owner to complete, then a priority change: still held.
			await event(10);
			await event(20, "work.completion_required");
			await event(30, undefined, { ownerStarted: false, ...planning });
			expect(await listed()).toEqual([]);
			expect(await status()).toMatchObject({
				state: "evaluation_required",
				reasons: [
					{ detail: expect.stringContaining(`${workItemId}-attempt-1`) },
				],
			});

			// The owner dispatching it again releases the landing for both reads.
			await event(40, undefined, { ownerStarted: true, ...planning });
			expect(await listed()).toEqual([workItemId]);
			expect((await status()).ready).toBe(true);
		});
		it("keeps legacy capability handoffs out of dispatch and names the blocker in readiness", async () => {
			const workItemId = "legacy-capability-handoff";
			const detail = "Waiting for an executor with orchard inventory access";
			const items = coreTable(db, workItems);
			await db.insert(items).values({
				...maintenanceWork(workItemId),
				projectId: null,
				executorType: "external_agent",
				executorId: "any-local",
				dispatchState: "ready",
				version: 3,
				metadata: {
					runBlock: {
						kind: "capability",
						version: 3,
						reroute: true,
						handoff: detail,
						detail,
					},
				},
			});
			expect(await readiness(workItemId)).toMatchObject({
				ready: false,
				reasons: [{ detail }],
			});
			expect(await dispatch(workItemId)).toEqual([]);
			// A newer Work version clears the old block.
			await db
				.update(items)
				.set({ version: 4 })
				.where(eq(items.id, workItemId));
			expect((await readiness(workItemId)).ready).toBe(true);
			expect(await dispatch(workItemId)).toEqual([workItemId]);
		});
		it("reroutes a control gap once, then holds a repeat on the same revision", async () => {
			const workItemId = "browser-missing";
			await db.insert(coreTable(db, workItems)).values({
				...maintenanceWork(workItemId),
				executorType: "external_agent",
				executorId: "t3",
				dispatchState: "ready",
				acceptanceContract: { version: 1 },
			});
			for (const n of [1, 2]) {
				const { workItem } = await settleWorkItemAttempt(db, {
					orgId,
					workItemId,
					executor,
					attemptId: await start(
						workItemId,
						{ n },
						{ metadata: { lane: true } },
					),
					outcome: "cancelled",
					settledAt: `2026-11-25T12:0${n}:00.000Z`,
					metadata: {
						laneResult: {
							outcome: "blocked",
							workItemId,
							workVersion: 1,
							contractVersion: 1,
							outcomeText: workItemId,
							blocked: { kind: "capability", capability: "browser" },
						},
					},
				});
				expect(workItem.metadata?.runBlock).toMatchObject({
					reroute: n === 1,
					excludedExecutors: ["t3"],
				});
				expect(await dispatch(workItemId)).toEqual(n === 1 ? [workItemId] : []);
			}
		});
		it("settles a capability blocker on a title-only contract and stores the same safe note on the Work and Attempt", async () => {
			const workItemId = "capability-blocker";
			// A title-only contract: runner results echo the title as outcomeText.
			const outcomeText = "Capability blocker";
			await db.insert(coreTable(db, workItems)).values({
				...acceptedWork(workItemId),
				title: outcomeText,
				acceptanceContract: { version: 1 },
			});
			const blocked = {
				kind: "capability",
				capability: "Production access",
				note: "Production access — 🔒",
			};
			// Postgres JSON rejects NUL and lone surrogates; both are stripped.
			const { attempt, workItem } = await settleWorkItemAttempt(db, {
				orgId: "orchard",
				workItemId,
				attemptId: await start(workItemId, {}, { metadata: { lane: true } }),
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

		it("normalizes epic attachment page limits and totals all linked run costs", async () => {
			const epic = { orgId, caseId: "cost-epic" };
			await newCase(epic.caseId);
			const summarize = () => summarizeWorkCaseRunCost(db, epic);
			const seedWork = async (
				workItemId: string,
				metadata: Record<string, JsonValue>[],
			) => {
				await db
					.insert(coreTable(db, workItems))
					.values(acceptedWork(workItemId));
				for (const [index, entry] of metadata.entries())
					await start(
						workItemId,
						{ n: index + 1 },
						{
							runtimeState: "finished",
							outcome: "succeeded",
							finishedAt: at,
							metadata: entry,
						},
					);
			};

			await seedWork("cost-work-a", [
				{ runnerMetrics: { estimatedCostUsd: 0, costBasis: "unknown" } },
				{ estimatedCostUsd: "4" },
			]);
			await attach(epic.caseId, "cost-work-a");
			expect(await summarize()).toEqual({
				totalUsd: null,
				runs: 2,
				unreported: 2,
			});

			await seedWork("cost-work-b", [
				{ runnerMetrics: { estimatedCostUsd: 1.25 }, estimatedCostUsd: 8 },
				{ runnerTelemetry: { estimatedCostUsd: 0.5 } },
				{ runnerMetrics: { estimatedCostUsd: -2 }, estimatedCostUsd: 0.25 },
				{ runnerMetrics: { estimatedCostUsd: 0, costBasis: "metered_rate" } },
			]);
			await seedWork("cost-unlinked", [{ estimatedCostUsd: 4 }]);
			await seedWork("cost-work-c", []);
			await attach(epic.caseId, "cost-work-b");
			await attach(epic.caseId, "cost-work-c");
			expect(await listWorkCaseItems(db, { ...epic, limit: 0 })).toMatchObject({
				data: [{ workItemId: "cost-work-a" }],
				nextCursor: "cost-epic-cost-work-a",
			});
			expect(
				await listWorkCaseItems(db, { ...epic, limit: 2.5 }),
			).toMatchObject({
				data: [{ workItemId: "cost-work-a" }, { workItemId: "cost-work-b" }],
				nextCursor: "cost-epic-cost-work-b",
			});
			expect(await summarize()).toEqual({
				totalUsd: 2,
				runs: 6,
				unreported: 2,
			});
			expect(
				await summarizeWorkCaseRunCost(db, { ...epic, orgId: "river" }),
			).toEqual({ totalUsd: null, runs: 0, unreported: 0 });
		});

		it("finds a Work ID prefix ending in 9 under locale collation", async () => {
			// PGlite's default byte ordering would hide the production failure.
			if (store === "postgres") {
				await db.run(
					sql`ALTER TABLE work_items ALTER COLUMN id TYPE text COLLATE "und-x-icu"`,
				);
			}
			const shortId = "abc12349";
			const id = `${shortId}-0000-4000-8000-000000000001`;
			const title = "Prefix lookup fixture";
			await db.insert(coreTable(db, workItems)).values([
				{ id, orgId, title, createdAt: at, admissionSpecRevision: id },
				{
					id: `${shortId}-0000-4000-8000-000000000002`,
					orgId: "river",
					title: "Same prefix in another organization",
					createdAt: at,
					admissionSpecRevision: "other",
				},
			]);
			expect(
				await listWorkItemsPage(db, { orgId, idPrefix: shortId }),
			).toMatchObject({
				total: 1,
				data: [{ id }],
			});
			expect(
				await listWorkItemTitlesByShortIds(db, { orgId, shortIds: [shortId] }),
			).toEqual([{ shortId, title }]);
		});
	});
