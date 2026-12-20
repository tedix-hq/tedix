import { expect, it, onTestFinished } from "vite-plus/test";
import { sql } from "drizzle-orm";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	buildAgentReviewsForTriageStatement,
	claimAgentReviewRetry,
	listAgentReviewsForTriage,
	recordAgentReviewTriageNotice,
} from "./agent-review-triage";
import {
	createAgentReviewWithinDailyCap,
	purgeExpiredAgentReviews,
} from "./agent-review-intake";
const seed = `INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other-org','Other org','other-org'),('other','Other','other');
 INSERT INTO tedis(id,organization_id,name,slug) VALUES ('triager','org','Triager','triager');
 INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('reviews','org','REV','Reviews','2026-10-01');
 INSERT INTO tedi_objectives(id,tedi_id,org_id,title,created_at,accountable_owner_type,accountable_owner_id) VALUES ('objective','triager','org','Reviews','2026-10-01','tedi','triager');`;

function d1Fixture() {
	const sqlite = createMigratedSqlite();
	onTestFinished(() => sqlite.close());
	sqlite.exec(seed);
	return createDbQueryClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
}

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(seed);
	return { db, engine };
}
const policy = {
	orgId: "org",
	projectId: "reviews",
	leadTediId: "triager",
	maxRetries: 1,
	retryBefore: "2026-10-20T11:30:00.000Z",
	recentAfter: "2026-10-13T12:00:00.000Z",
	limit: 2,
};
const review = {
	id: "review",
	orgId: "org",
	projectId: "reviews",
	objectiveId: "objective",
	leadTediId: "triager",
	title: "review",
	description: "report",
	sourceIntentId: "intent",
	metadata: { agentReview: true },
	createdAt: "2026-10-20T09:00:00.000Z",
	dayStart: "2026-10-20T00:00:00.000Z",
	nextDay: "2026-10-21T00:00:00.000Z",
	dailyCap: 2,
};
it("atomically caps new reviews in D1, isolates organizations and resets at UTC midnight", async () => {
	const db = d1Fixture();
	const results = await Promise.all(
		Array.from({ length: 12 }, (_, i) =>
			createAgentReviewWithinDailyCap(db, {
				...review,
				id: `r${i}`,
				sourceIntentId: `intent${i}`,
			}),
		),
	);
	expect(results.filter(Boolean)).toHaveLength(2);
	expect(
		await createAgentReviewWithinDailyCap(db, {
			...review,
			id: "other-org",
			orgId: "other-org",
		}),
	).toBe(true);
	expect(
		await createAgentReviewWithinDailyCap(db, {
			...review,
			id: "tomorrow",
			sourceIntentId: "tomorrow",
			dayStart: review.nextDay,
			nextDay: "2026-10-22T00:00:00.000Z",
			createdAt: review.nextDay,
		}),
	).toBe(true);
});
it("bounds pending selection, retry claims and daily digest without trusting forged results", async () => {
	const { db, engine } = await fixture();
	await createAgentReviewWithinDailyCap(db, review);
	expect(
		(await listAgentReviewsForTriage(db, policy)).map((r) => r.id),
	).toEqual(["review"]);
	const claim = {
		orgId: "org",
		workItemId: "review",
		retry: 0,
		tickSlotId: "reviews:tick:0",
		at: "2026-10-20T11:00:00.000Z",
	};
	expect(await claimAgentReviewRetry(db, claim)).toBe(true);
	expect(await claimAgentReviewRetry(db, claim)).toBe(false);
	await claimAgentReviewRetry(db, { ...claim, retry: 1 });
	expect(await listAgentReviewsForTriage(db, policy)).toEqual([]);
	await engine.exec(
		`INSERT INTO work_item_comments (id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES ('forged','org','review','tedi','other','result','{"agentReviewTriageResult":true}','2026-10-20T12:00:00Z')`,
	);
	expect(
		await listAgentReviewsForTriage(db, { ...policy, maxRetries: 2 }),
	).toHaveLength(1);
	await engine.exec(
		`UPDATE work_item_comments SET author_id='triager' WHERE id='forged'`,
	);
	expect(
		await listAgentReviewsForTriage(db, { ...policy, maxRetries: 2 }),
	).toEqual([]);
	const digest = {
		orgId: "org",
		projectId: "reviews",
		workItemId: "review",
		state: "digest" as const,
		at: "2026-10-20T12:00:00.000Z",
	};
	await recordAgentReviewTriageNotice(db, digest);
	await recordAgentReviewTriageNotice(db, {
		...digest,
		at: "2026-10-20T12:15:00.000Z",
	});
	expect(
		(await engine.query("SELECT count(*)::int AS n FROM work_events")).rows,
	).toEqual([{ n: 1 }]);
});
it("EXPLAIN uses the project/time index before bounded comment subqueries and excludes old reviews", async () => {
	const db = d1Fixture();
	await createAgentReviewWithinDailyCap(db, {
		...review,
		createdAt: "2026-07-01T00:00:00Z",
	});
	expect(await listAgentReviewsForTriage(db, policy)).toEqual([]);
	const plan = await db.all(
		sql`EXPLAIN QUERY PLAN ${buildAgentReviewsForTriageStatement(db, policy).getSQL()}`,
	);
	expect(JSON.stringify(plan)).toContain(
		"idx_work_items_org_project_created (org_id=? AND project_id=? AND created_at>?)",
	);
});
it("purges only expired intake reviews, preserving recent reviews, other tenants and derived proposals", async () => {
	const { db, engine } = await fixture();
	for (const entry of [
		{ ...review, createdAt: "2026-07-01T00:00:00Z" },
		{ ...review, id: "recent", sourceIntentId: "recent" },
		{
			...review,
			id: "other",
			orgId: "other",
			createdAt: "2026-07-01T00:00:00Z",
		},
		{
			...review,
			id: "proposal",
			sourceIntentId: "proposal",
			metadata: { agentReview: false },
			createdAt: "2026-07-01T00:00:00Z",
		},
	])
		await createAgentReviewWithinDailyCap(db, entry);
	await claimAgentReviewRetry(db, {
		orgId: "org",
		workItemId: "review",
		retry: 0,
		tickSlotId: "retention-slot",
		at: "2026-07-01T00:00:00Z",
	});
	expect(
		await purgeExpiredAgentReviews(db, {
			orgId: "org",
			projectId: "reviews",
			before: "2026-07-22T00:00:00Z",
		}),
	).toBe(1);
	expect(
		(await engine.query("SELECT count(*)::int AS n FROM work_item_comments"))
			.rows,
	).toEqual([{ n: 0 }]);
	expect(
		(await engine.query("SELECT id FROM work_items ORDER BY id")).rows,
	).toEqual([{ id: "other" }, { id: "proposal" }, { id: "recent" }]);
});

it("a repeated tick cannot spend its two slots on additional reviews", async () => {
	const { db } = await fixture();
	for (let i = 0; i < 4; i++)
		await createAgentReviewWithinDailyCap(db, {
			...review,
			id: `r${i}`,
			sourceIntentId: `intent${i}`,
			dailyCap: 50,
		});
	const results = await Promise.all(
		Array.from({ length: 4 }, (_, i) =>
			claimAgentReviewRetry(db, {
				orgId: "org",
				workItemId: `r${i}`,
				retry: 0,
				at: "2026-10-20T12:00:00.000Z",
				tickSlotId: `reviews:tick:${i % 2}`,
			}),
		),
	);
	expect(results.filter(Boolean)).toHaveLength(2);
});
