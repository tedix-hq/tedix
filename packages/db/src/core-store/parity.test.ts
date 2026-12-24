import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { eq, sql } from "drizzle-orm";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable, createCoreStore } from "./client";
import { coreDb, coreQueryDb } from "./scope";
import {
	anyIds,
	jsonWrite,
	jsonRead,
	containsText,
	likeText,
	unixTime,
	coreStore,
} from "./dialect";
import { workItems, workItemComments } from "../schema/work-items";
import { workCases, workCaseItems } from "../schema/work-cases";
import { workDue } from "../schema/work-due";
import { claimWorkDue, WORK_DUE_CLAIM_LIMIT } from "../queries/work-due";
import {
	listOpenWorkDeployBlockCommits,
	releaseWorkDeployBlocks,
} from "../queries/work-items/deploy-blocks";
import { getWorkRunBlockWait } from "../queries/work-items/run-block-waits";
import { memoryFacts } from "../schema/memory-facts";
import { organizationMembers } from "../schema/organization-members";
import { hasProjectWorkItemReference } from "../queries/work-items/project-access";
import { readWorkProgress } from "../queries/work-items/progress";
import {
	listPersonalCardStyleRules,
	reviewPersonalCardStyleRule,
	getPersonalCardStyleRule,
	resolveCardStyleOwner,
	getPersonalCardStyleProposal,
} from "../queries/work-items/card-style-rules";
import {
	claimAgentReviewRetry,
	listAgentReviewsForTriage,
	recordAgentReviewTriageNotice,
} from "../queries/work-items/agent-review-triage";

const at = "2026-10-20T12:00:00.000Z";
for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let db: DbQueryClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			const seed = `
INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other');
INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','org','TEST','Test','${at}');
`;
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				sqlite.exec(seed);
				db = createDbQueryClient(
					createD1Facade(sqlite, { maxBoundParams: 100 }),
				);
				close = () => sqlite.close();
			} else {
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				close = fixture.close;
				await fixture.engine.exec(seed);
			}
			await db.insert(coreTable(db, workItems)).values([
				{
					id: "review",
					orgId: "org",
					projectId: "project",
					title: "Review",
					workKind: "coding",
					admissionSpecRevision: "test",
					metadata: { agentReview: true },
					createdAt: at,
					updatedAt: at,
				},
				{
					id: "foreign",
					orgId: "other",
					projectId: "project",
					title: "Other",
					workKind: "coding",
					admissionSpecRevision: "test",
					metadata: { agentReview: true },
					createdAt: at,
					updatedAt: at,
				},
			]);
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("supports canonical tables outside the runtime index and scopes composite-target upserts", async () => {
			const due = coreTable(db, workDue);
			await db.insert(due).values([
				{
					orgId: "org",
					kind: "approval-expiry",
					objectId: "request",
					dueAt: at,
				},
				{
					orgId: "other",
					kind: "approval-expiry",
					objectId: "request",
					dueAt: at,
				},
			]);
			const later = "2026-10-21T12:00:00.000Z";
			const [updated] = await db
				.insert(due)
				.values({
					orgId: "org",
					kind: "approval-expiry",
					objectId: "request",
					dueAt: later,
				})
				.onConflictDoUpdate({
					target: [due.orgId, due.kind, due.objectId],
					set: { dueAt: later },
				})
				.returning();
			expect(updated).toMatchObject({ orgId: "org", dueAt: later });
			const [other] = await db.select().from(due).where(eq(due.orgId, "other"));
			expect(other?.dueAt).toBe(at);
		});
		if (store === "postgres") {
			it("reads the scoped epic and its Work progress on Postgres", async () => {
				const epicId = "progress-epic";
				await db.insert(coreTable(db, workCases)).values({
					id: epicId,
					orgId: "org",
					projectId: "project",
					title: "Test epic",
					kind: "delivery",
					accountableOwnerType: "system",
					accountableOwnerId: "tedix",
					openedAt: at,
					createdAt: at,
					updatedAt: at,
				});
				await db.insert(coreTable(db, workCaseItems)).values({
					id: "progress-membership",
					orgId: "org",
					caseId: epicId,
					workItemId: "review",
					discoveredAt: at,
				});

				await expect(
					readWorkProgress(db, { orgId: "org", projectId: "project", epicId }),
				).resolves.toMatchObject({
					epic: { id: epicId, title: "Test epic" },
					totals: [{ disposition: "proposed", count: 1 }],
				});
			});
		}
		it.runIf(store === "postgres")(
			"binds a large candidate set once and preserves organization/project scope",
			async () => {
				const ids = Array.from(
					{ length: 300 },
					(_, index) => `absent-${index}`,
				);
				expect(
					await hasProjectWorkItemReference(db, {
						orgId: "org",
						projectId: "project",
						ids: [...ids, "foreign"],
					}),
				).toBe(false);
				expect(
					await hasProjectWorkItemReference(db, {
						orgId: "org",
						projectId: "project",
						ids: [...ids, "review"],
					}),
				).toBe(true);
				expect(
					await hasProjectWorkItemReference(db, {
						orgId: "org",
						projectId: "wrong",
						ids: ["review"],
					}),
				).toBe(false);
				expect(
					await hasProjectWorkItemReference(db, {
						orgId: "org",
						projectId: "project",
						ids: [],
					}),
				).toBe(false);
			},
		);
		it.runIf(store === "postgres")(
			"filters and reviews private JSON style rules without crossing owners",
			async () => {
				const facts = coreTable(db, memoryFacts);
				for (const [id, org, owner] of [
					["mine", "org", "owner"],
					["theirs", "org", "someone"],
					["other", "other", "owner"],
				])
					await db.insert(facts).values({
						id: id!,
						organizationId: org!,
						content: "Style",
						factType: "preference",
						visibility: "private",
						reviewStatus: "confirmed",
						usePolicy: "can_use_as_instruction",
						metadata: {
							cardStyle: { version: 1 },
							learningFeed: { ownerUserId: owner! },
						},
						updatedAt: at,
					});
				expect(
					(await listPersonalCardStyleRules(db, "org", "owner")).map(
						(row) => row.id,
					),
				).toEqual(["mine"]);
				expect(
					await getPersonalCardStyleRule(db, "org", "someone", "mine"),
				).toBeNull();
				expect(
					await reviewPersonalCardStyleRule(
						db,
						"org",
						"owner",
						"theirs",
						false,
					),
				).toBeNull();
				expect(
					(await reviewPersonalCardStyleRule(db, "org", "owner", "mine", false))
						?.reviewStatus,
				).toBe("rejected");
				expect(await listPersonalCardStyleRules(db, "org", "owner")).toEqual(
					[],
				);
				await db.insert(coreTable(db, organizationMembers)).values({
					id: "member",
					organizationId: "org",
					descopeUserId: "subject",
					userId: "person",
					email: "person@example.test",
				});
				expect(await resolveCardStyleOwner(db, "org", "person")).toBe(
					"subject",
				);
				expect(
					await getPersonalCardStyleProposal(db, "org", "owner", "missing"),
				).toBeNull();
			},
		);
		it.runIf(store === "postgres")(
			"runs ordered dependent writes once, reads JSON retries and rolls back a later failure",
			async () => {
				const claim = {
					orgId: "org",
					workItemId: "review",
					retry: 1,
					at,
					tickSlotId: "tick",
				};
				expect(await claimAgentReviewRetry(db, claim)).toBe(true);
				expect(await claimAgentReviewRetry(db, claim)).toBe(false);
				const rows = await listAgentReviewsForTriage(db, {
					orgId: "org",
					projectId: "project",
					leadTediId: "lead",
					maxRetries: 1,
					retryBefore: at,
					recentAfter: "2026-10-01",
					limit: 5,
				});
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					id: "review",
					createdAt: at,
					retries: 1,
					lastRetry: at,
				});
				await recordAgentReviewTriageNotice(db, {
					orgId: "org",
					workItemId: "review",
					state: "digest",
					projectId: "project",
					at,
				});
				const comments = coreTable(db, workItemComments);
				await expect(
					db.batch([
						db.insert(comments).values({
							id: "rollback",
							orgId: "org",
							workItemId: "review",
							authorType: "system",
							body: "Must roll back",
							createdAt: at,
						}),
						db.insert(comments).values({
							id: "tick",
							orgId: "org",
							workItemId: "review",
							authorType: "system",
							body: "Duplicate",
							createdAt: at,
						}),
					]),
				).rejects.toThrow();
				expect(
					await db.select().from(comments).where(eq(comments.id, "rollback")),
				).toEqual([]);
			},
		);
		it("composes lazy raw statements and builders with ordered results and atomic rollback", async () => {
			const table = coreTable(db, workDue);
			const id = "raw'\\; -- $1 雪";
			const insert = (objectId: string) => sql`INSERT INTO ${table}
				(org_id, kind, object_id, due_at)
				VALUES (${"org"}, ${"approval-expiry"}, ${objectId}, ${at})`;
			const first = db.run(sql`${insert(id)} RETURNING object_id`);
			const all = db.all<{ object_id: string }>(
				sql`${insert("raw-all")} RETURNING object_id`,
			);
			const get = db.get<{ due_at: string }>(
				sql`UPDATE ${table} SET due_at = ${"later"} WHERE object_id = ${id} RETURNING due_at`,
			);
			const values = db.values<[string, string]>(
				sql`${insert("raw-values")} RETURNING object_id, due_at`,
			);
			// Give an accidentally eager implementation time to submit its writes.
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(
				await db.all(
					sql`SELECT object_id FROM ${table} WHERE object_id IN (${id}, ${"raw-all"}, ${"raw-values"})`,
				),
			).toEqual([]);
			const results = await db.batch([
				first,
				db
					.update(table)
					.set({ dueAt: "builder" })
					.where(eq(table.objectId, id))
					.returning({ dueAt: table.dueAt }),
				all,
				get,
				values,
			]);
			expect(results[0]).toMatchObject({
				success: true,
				results: [{ object_id: id }],
			});
			// The D1 facade omits write metadata for statements with RETURNING.
			if (store === "postgres") expect(results[0].meta.changes).toBe(1);
			expect(results.slice(1)).toEqual([
				[{ dueAt: "builder" }],
				[{ object_id: "raw-all" }],
				{ due_at: "later" },
				[["raw-values", at]],
			]);
			for (const rawFailure of [false, true]) {
				await expect(
					db.batch([
						rawFailure
							? db.insert(table).values({
									orgId: "org",
									kind: "approval-expiry",
									objectId: "raw-rollback",
									dueAt: at,
								})
							: db.run(insert("raw-rollback")),
						rawFailure
							? db.run(insert(id))
							: db.insert(table).values({
									orgId: "org",
									kind: "approval-expiry",
									objectId: id,
									dueAt: at,
								}),
						db.run(insert("raw-skipped")),
					]),
				).rejects.toThrow();
				expect(
					await db.all(
						sql`SELECT object_id FROM ${table} WHERE object_id IN (${"raw-rollback"}, ${"raw-skipped"})`,
					),
				).toEqual([]);
			}
			expect(
				await db.get(
					sql`SELECT object_id FROM ${table} WHERE object_id = ${"missing"}`,
				),
			).toBeUndefined();
			expect(
				await db.all<[string, string]>(
					sql`SELECT object_id, due_at FROM ${table} WHERE object_id = ${id}`,
					"arrays",
				),
			).toEqual([[id, "later"]]);
			expect(
				await db.get<[string]>(
					sql`SELECT object_id FROM ${table} WHERE object_id = ${id}`,
					"arrays",
				),
			).toEqual([id]);
			// D1 batch rows pass through objects; Pg must retain native column order.
			if (store === "postgres")
				expect(
					await db.batch([
						db.values<[string, string]>(
							sql`SELECT object_id AS "2", due_at AS "1" FROM ${table} WHERE object_id = ${id}`,
						),
					]),
				).toEqual([[[id, "later"]]]);
		});
		it("round trips bound text, JSON updates and array punctuation without executing parameter text", async () => {
			const comments = coreTable(db, workItemComments);
			const value = "quote'\\; -- $1 /* nested */ 雪";
			const [written] = await db.batch([
				db
					.insert(comments)
					.values({
						id: value,
						orgId: "org",
						workItemId: "review",
						authorType: "system",
						body: value,
						metadata: { value },
						createdAt: at,
					})
					.returning(),
			]);
			expect(written[0]?.metadata).toEqual({ value });
			expect(
				(
					await db.all<{ id: string }>(
						sql`SELECT id FROM ${comments} WHERE id = ${value}`,
					)
				)[0]?.id,
			).toBe(value);
			const [row] = await db
				.select()
				.from(comments)
				.where(anyIds(db, comments.id, [value, 'comma,{}"\\']));
			expect(row?.body).toBe(value);
			await db
				.update(comments)
				.set({
					metadata: jsonWrite(
						db,
						comments.metadata,
						["changed", "nested"],
						true,
					),
				})
				.where(eq(comments.id, value));
			const projected = await db
				.select({
					value: jsonRead(
						db,
						comments.metadata,
						["changed", "nested"],
						"boolean",
					),
				})
				.from(comments)
				.where(eq(comments.id, value));
			expect(Boolean(projected[0]?.value)).toBe(true);
			const [time] = await db
				.select({ epoch: unixTime(db, sql`${"2026-10-20T12:00:00.900Z"}`) })
				.from(comments)
				.limit(1);
			expect(Number(time?.epoch)).toBe(1792497600);
			await db
				.update(comments)
				.set({ metadata: { cardStyle: { version: "invalid" } } })
				.where(eq(comments.id, value));
			const [wrongType] = await db
				.select({
					number: jsonRead(
						db,
						comments.metadata,
						["cardStyle", "version"],
						"number",
					),
				})
				.from(comments)
				.where(eq(comments.id, value));
			expect(
				wrongType?.number === null || wrongType?.number === "invalid",
			).toBe(true);
			expect(
				await db
					.select({ id: comments.id })
					.from(comments)
					.where(containsText(db, comments.body, value)),
			).toHaveLength(1);
			expect(
				await db
					.select({ id: comments.id })
					.from(comments)
					.where(likeText(db, comments.body, "QUOTE%")),
			).toHaveLength(1);
		});
		it.runIf(store === "postgres")(
			"keeps a Worker's Check parked until its serving revision is confirmed",
			async () => {
				// The stored shape of a Check that returned cannot_judge for one Worker.
				const commitSha = "6".repeat(40);
				await db.insert(coreTable(db, workItems)).values({
					id: "deploy-check",
					orgId: "org",
					projectId: "project",
					title: "Check",
					workKind: "research",
					admissionSpecRevision: "test",
					disposition: "accepted",
					version: 2,
					metadata: {
						runBlock: {
							kind: "deploy",
							commitSha,
							surface: "api",
							detail: "Waiting for Ship",
							version: 2,
							startedAt: at,
							settledAt: at,
						},
					},
					createdAt: at,
					updatedAt: at,
				});
				const release = { orgId: "org", liveCommits: [commitSha], now: at };
				await releaseWorkDeployBlocks(db, { ...release, surface: "all" });
				await releaseWorkDeployBlocks(db, { ...release, surface: "api" });
				expect(await getWorkRunBlockWait(db, "org", "deploy-check", at)).toBe(
					"Waiting for Ship",
				);
				expect(
					await listOpenWorkDeployBlockCommits(db, "org", "api", true),
				).toEqual([commitSha]);
				await releaseWorkDeployBlocks(db, {
					...release,
					surface: "api",
					servingRevision: true,
				});
				expect(
					await getWorkRunBlockWait(db, "org", "deploy-check", at),
				).toBeNull();
				expect(
					await listOpenWorkDeployBlockCommits(db, "org", "api", true),
				).toEqual([]);
			},
		);
		it("lets due timer kinds take turns so one kind's backlog cannot starve another", async () => {
			const due = coreTable(db, workDue);
			await db.delete(due);
			for (let index = 0; index < WORK_DUE_CLAIM_LIMIT + 10; index++)
				await db.insert(due).values({
					orgId: "org",
					kind: "interaction-review-dispatch",
					objectId: `review-${index}`,
					dueAt: "2026-12-09T18:00:00.000Z",
				});
			await db.insert(due).values({
				orgId: "org",
				kind: "delegated-run-deadline-sweep",
				objectId: "home-run",
				dueAt: "2026-12-09T18:30:18.000Z",
			});
			const claimed = await claimWorkDue(
				db,
				"2026-12-09T18:32:11.000Z",
				"2026-12-09T18:37:11.000Z",
			);
			expect(
				claimed.filter((row) => row.kind === "delegated-run-deadline-sweep"),
			).toHaveLength(1);
			expect(
				claimed.filter((row) => row.kind === "interaction-review-dispatch"),
			).toHaveLength(WORK_DUE_CLAIM_LIMIT - 1);
		});
	});

it("defers missing D1 bindings until a query uses them", async () => {
	const store = await createCoreStore({});
	try {
		for (const db of [store.db, coreDb({}), coreQueryDb({})])
			await expect((async () => db.all(sql`SELECT 1`))()).rejects.toThrow();
	} finally {
		await store.close();
	}
});

it("defaults to D1 and refuses a Postgres selection without its binding", async () => {
	const sqlite = new DatabaseSync(":memory:");
	const env = { DB: createD1Facade(sqlite) };
	const store = await createCoreStore(env);
	try {
		expect(coreStore(store.db)).toBe("d1");
		expect(await store.db.all(sql`SELECT 1 AS value`)).toEqual([{ value: 1 }]);
		await expect(
			createCoreStore({ ...env, CORE_STORE: "postgres" }),
		).rejects.toThrow("requires CORE_HYPERDRIVE");
	} finally {
		await store.close();
		sqlite.close();
	}
});
