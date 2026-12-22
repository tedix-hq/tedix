import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { sql } from "drizzle-orm";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import {
	createMigratedPostgres,
	createPostgresSessionStore,
} from "../../test/test-postgres";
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
	const { db, engine, close, url } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(seed);
	return { db, engine, url };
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
it("caps competing Postgres intake connections, isolates tenants and resets at UTC midnight", async () => {
	const { db, engine, url } = await fixture();
	await engine.exec(`
		INSERT INTO tedis(id,organization_id,name,slug) VALUES ('other-triager','other-org','Other triager','other-triager');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('other-reviews','other-org','REV','Other reviews','2026-10-01');
		INSERT INTO tedi_objectives(id,tedi_id,org_id,title,created_at,accountable_owner_type,accountable_owner_id)
		VALUES ('other-objective','other-triager','other-org','Other reviews','2026-10-01','tedi','other-triager');
		CREATE FUNCTION pause_contending_review() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			PERFORM pg_advisory_xact_lock(427, 1);
			RETURN NEW;
		END
		$$;
		CREATE TRIGGER pause_contending_review BEFORE INSERT ON work_items FOR EACH ROW
		WHEN (NEW.id LIKE 'contender-%') EXECUTE FUNCTION pause_contending_review();
	`);
	const peer = await createPostgresSessionStore(url);
	try {
		const beforeMidnight = { ...review, createdAt: "2026-10-20T23:59:59.999Z" };
		await createAgentReviewWithinDailyCap(db, beforeMidnight);
		const gate = await createPostgresSessionStore(url);
		try {
			// Pause the first insert after it counts. Without the cap lock, the
			// second insert reaches the trigger too, using the same stale count.
			await gate.engine.exec("SELECT pg_advisory_lock(427, 1)");
			const contenders = Promise.allSettled(
				[db, peer.db].map((connection, i) =>
					createAgentReviewWithinDailyCap(connection, {
						...beforeMidnight,
						id: `contender-${i}`,
						sourceIntentId: `contender-${i}`,
					}),
				),
			);
			try {
				await vi.waitFor(
					async () => {
						const { rows } = await gate.engine.query(`
							SELECT count(*)::int AS waiting
							FROM pg_locks
							WHERE locktype = 'advisory' AND NOT granted
								AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
						`);
						expect(rows).toEqual([{ waiting: 2 }]);
					},
					{ timeout: 3_000 },
				);
			} finally {
				await gate.engine.exec("SELECT pg_advisory_unlock(427, 1)");
			}
			expect(await contenders).toEqual(
				expect.arrayContaining([
					{ status: "fulfilled", value: true },
					{ status: "fulfilled", value: false },
				]),
			);
		} finally {
			await gate.close();
		}
		await createAgentReviewWithinDailyCap(peer.db, {
			...beforeMidnight,
			id: "other-review",
			orgId: "other-org",
			projectId: "other-reviews",
			objectiveId: "other-objective",
			leadTediId: "other-triager",
		});
		await createAgentReviewWithinDailyCap(peer.db, {
			...review,
			id: "tomorrow",
			sourceIntentId: "tomorrow",
			createdAt: review.nextDay,
			dayStart: review.nextDay,
			nextDay: "2026-10-22T00:00:00.000Z",
		});
		expect(
			(
				await engine.query(`
					SELECT org_id, project_id, created_at, count(*)::int AS total
					FROM work_items
					GROUP BY org_id, project_id, created_at
					ORDER BY org_id, project_id, created_at
				`)
			).rows,
		).toEqual([
			{
				org_id: "org",
				project_id: "reviews",
				created_at: beforeMidnight.createdAt,
				total: 2,
			},
			{
				org_id: "org",
				project_id: "reviews",
				created_at: review.nextDay,
				total: 1,
			},
			{
				org_id: "other-org",
				project_id: "other-reviews",
				created_at: beforeMidnight.createdAt,
				total: 1,
			},
		]);
		const { rows } = await engine.query(
			"SELECT metadata FROM work_items WHERE id = 'tomorrow'",
		);
		expect(rows).toEqual([{ metadata: review.metadata }]);
	} finally {
		await peer.close();
	}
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
