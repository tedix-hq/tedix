import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPostgres } from "../test/test-postgres";
import { createCoreStore } from "./client";
import { coreDb, coreQueryDb } from "./scope";
import { coreStore } from "./client-kind";
import {
	anyIds,
	jsonWrite,
	jsonRead,
	containsText,
	likeText,
	unixTime,
} from "./pg-sql";
import {
	memoryFacts,
	organizationMembers,
	workCaseItems,
	workCases,
	workDue,
	workItemComments,
	workItems,
} from "../schema-pg/core";
import { claimWorkDue, WORK_DUE_CLAIM_LIMIT } from "../queries/work-due";
import {
	listOpenWorkDeployBlockCommits,
	releaseWorkDeployBlocks,
} from "../queries/work-items/deploy-blocks";
import { getWorkRunBlockWait } from "../queries/work-items/run-block-waits";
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
describe("Postgres core client", () => {
	let db: DbQueryClient;
	let close: () => Promise<void>;
	beforeAll(async () => {
		const seed = `
INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other');
INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','org','TEST','Test','${at}');
`;
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await fixture.engine.exec(seed);
		await db.insert(workItems).values([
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

	it("scopes composite-target upserts to one organization", async () => {
		await db.insert(workDue).values([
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
			.insert(workDue)
			.values({
				orgId: "org",
				kind: "approval-expiry",
				objectId: "request",
				dueAt: later,
			})
			.onConflictDoUpdate({
				target: [workDue.orgId, workDue.kind, workDue.objectId],
				set: { dueAt: later },
			})
			.returning();
		expect(updated).toMatchObject({ orgId: "org", dueAt: later });
		const [other] = await db
			.select()
			.from(workDue)
			.where(eq(workDue.orgId, "other"));
		expect(other?.dueAt).toBe(at);
	});
	it("reads the scoped epic and its Work progress", async () => {
		const epicId = "progress-epic";
		await db.insert(workCases).values({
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
		await db.insert(workCaseItems).values({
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
	it("binds a large candidate set once and preserves organization/project scope", async () => {
		const ids = Array.from({ length: 300 }, (_, index) => `absent-${index}`);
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
	});
	it("filters and reviews private JSON style rules without crossing owners", async () => {
		for (const [id, org, owner] of [
			["mine", "org", "owner"],
			["theirs", "org", "someone"],
			["other", "other", "owner"],
		])
			await db.insert(memoryFacts).values({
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
			await reviewPersonalCardStyleRule(db, "org", "owner", "theirs", false),
		).toBeNull();
		expect(
			(await reviewPersonalCardStyleRule(db, "org", "owner", "mine", false))
				?.reviewStatus,
		).toBe("rejected");
		expect(await listPersonalCardStyleRules(db, "org", "owner")).toEqual([]);
		await db.insert(organizationMembers).values({
			id: "member",
			organizationId: "org",
			descopeUserId: "subject",
			userId: "person",
			email: "person@example.test",
		});
		expect(await resolveCardStyleOwner(db, "org", "person")).toBe("subject");
		expect(
			await getPersonalCardStyleProposal(db, "org", "owner", "missing"),
		).toBeNull();
	});
	it("runs ordered dependent writes once, reads JSON retries and rolls back a later failure", async () => {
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
		await expect(
			db.batch([
				db.insert(workItemComments).values({
					id: "rollback",
					orgId: "org",
					workItemId: "review",
					authorType: "system",
					body: "Must roll back",
					createdAt: at,
				}),
				db.insert(workItemComments).values({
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
			await db
				.select()
				.from(workItemComments)
				.where(eq(workItemComments.id, "rollback")),
		).toEqual([]);
	});
	it("composes lazy raw statements and builders with ordered results and atomic rollback", async () => {
		const id = "raw'\\; -- $1 雪";
		const insert = (objectId: string) => sql`INSERT INTO ${workDue}
				(org_id, kind, object_id, due_at)
				VALUES (${"org"}, ${"approval-expiry"}, ${objectId}, ${at})`;
		const first = db.run(sql`${insert(id)} RETURNING object_id`);
		const all = db.all<{ object_id: string }>(
			sql`${insert("raw-all")} RETURNING object_id`,
		);
		const get = db.get<{ due_at: string }>(
			sql`UPDATE ${workDue} SET due_at = ${"later"} WHERE object_id = ${id} RETURNING due_at`,
		);
		const values = db.values<[string, string]>(
			sql`${insert("raw-values")} RETURNING object_id, due_at`,
		);
		// Give an accidentally eager implementation time to submit its writes.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(
			await db.all(
				sql`SELECT object_id FROM ${workDue} WHERE object_id IN (${id}, ${"raw-all"}, ${"raw-values"})`,
			),
		).toEqual([]);
		const results = await db.batch([
			first,
			db
				.update(workDue)
				.set({ dueAt: "builder" })
				.where(eq(workDue.objectId, id))
				.returning({ dueAt: workDue.dueAt }),
			all,
			get,
			values,
		]);
		expect(results[0]).toMatchObject({
			success: true,
			results: [{ object_id: id }],
		});
		expect(results[0].meta.changes).toBe(1);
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
						? db.insert(workDue).values({
								orgId: "org",
								kind: "approval-expiry",
								objectId: "raw-rollback",
								dueAt: at,
							})
						: db.run(insert("raw-rollback")),
					rawFailure
						? db.run(insert(id))
						: db.insert(workDue).values({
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
					sql`SELECT object_id FROM ${workDue} WHERE object_id IN (${"raw-rollback"}, ${"raw-skipped"})`,
				),
			).toEqual([]);
		}
		expect(
			await db.get(
				sql`SELECT object_id FROM ${workDue} WHERE object_id = ${"missing"}`,
			),
		).toBeUndefined();
		expect(
			await db.all<[string, string]>(
				sql`SELECT object_id, due_at FROM ${workDue} WHERE object_id = ${id}`,
				"arrays",
			),
		).toEqual([[id, "later"]]);
		expect(
			await db.get<[string]>(
				sql`SELECT object_id FROM ${workDue} WHERE object_id = ${id}`,
				"arrays",
			),
		).toEqual([id]);
		// Positional rows keep the SQL column order, not object key order.
		expect(
			await db.batch([
				db.values<[string, string]>(
					sql`SELECT object_id AS "2", due_at AS "1" FROM ${workDue} WHERE object_id = ${id}`,
				),
			]),
		).toEqual([[[id, "later"]]]);
	});
	it("round trips bound text, JSON updates and array punctuation without executing parameter text", async () => {
		const value = "quote'\\; -- $1 /* nested */ 雪";
		const [written] = await db.batch([
			db
				.insert(workItemComments)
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
					sql`SELECT id FROM ${workItemComments} WHERE id = ${value}`,
				)
			)[0]?.id,
		).toBe(value);
		const [row] = await db
			.select()
			.from(workItemComments)
			.where(anyIds(workItemComments.id, [value, 'comma,{}"\\']));
		expect(row?.body).toBe(value);
		await db
			.update(workItemComments)
			.set({
				metadata: jsonWrite(
					workItemComments.metadata,
					["changed", "nested"],
					true,
				),
			})
			.where(eq(workItemComments.id, value));
		const projected = await db
			.select({
				value: jsonRead(
					workItemComments.metadata,
					["changed", "nested"],
					"boolean",
				),
			})
			.from(workItemComments)
			.where(eq(workItemComments.id, value));
		expect(projected[0]?.value).toBe(true);
		const [time] = await db
			.select({ epoch: unixTime(sql`${"2026-10-20T12:00:00.900Z"}`) })
			.from(workItemComments)
			.limit(1);
		expect(Number(time?.epoch)).toBe(1792497600);
		await db
			.update(workItemComments)
			.set({ metadata: { cardStyle: { version: "invalid" } } })
			.where(eq(workItemComments.id, value));
		const [wrongType] = await db
			.select({
				number: jsonRead(
					workItemComments.metadata,
					["cardStyle", "version"],
					"number",
				),
			})
			.from(workItemComments)
			.where(eq(workItemComments.id, value));
		expect(wrongType?.number).toBeNull();
		expect(
			await db
				.select({ id: workItemComments.id })
				.from(workItemComments)
				.where(containsText(workItemComments.body, value)),
		).toHaveLength(1);
		expect(
			await db
				.select({ id: workItemComments.id })
				.from(workItemComments)
				.where(likeText(workItemComments.body, "QUOTE%")),
		).toHaveLength(1);
	});
	it("keeps a Worker's Check parked until its serving revision is confirmed", async () => {
		// The stored shape of a Check that returned cannot_judge for one Worker.
		const commitSha = "6".repeat(40);
		await db.insert(workItems).values({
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
		expect(await getWorkRunBlockWait(db, "org", "deploy-check", at)).toBeNull();
		expect(
			await listOpenWorkDeployBlockCommits(db, "org", "api", true),
		).toEqual([]);
	});
	it("lets due timer kinds take turns so one kind's backlog cannot starve another", async () => {
		await db.delete(workDue);
		for (let index = 0; index < WORK_DUE_CLAIM_LIMIT + 10; index++)
			await db.insert(workDue).values({
				orgId: "org",
				kind: "interaction-review-dispatch",
				objectId: `review-${index}`,
				dueAt: "2026-12-09T18:00:00.000Z",
			});
		await db.insert(workDue).values({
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
