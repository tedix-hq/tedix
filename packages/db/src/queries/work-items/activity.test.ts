import { readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	createIsolatedDatabase,
	createMigratedPostgres,
	createPostgresSessionStore,
	testPostgresUrl,
} from "../../test/test-postgres";
import { listWorkActivity } from "./activity";
import { recordObservedWorkDeployments } from "./events";
import { gitCommitAliases, workEvents } from "../../schema-pg/tables/work";

async function seed(equalTimes = false, onQuery?: (query: string) => void) {
	const { db, engine, close } = await createMigratedPostgres(onQuery);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Feed fixture','feed-fixture');
		INSERT INTO projects (id,org_id,key,name,created_at) VALUES
			('proj','org','FEED','Feed fixture','2026-08-28T04:00:00.000Z');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES ('agent','org','Agent','agent');
		INSERT INTO tedi_objectives (id,org_id,tedi_id,title,created_at,accountable_owner_type,accountable_owner_id) VALUES
			('docs','org','agent','Docs','2026-08-28T04:00:00.000Z','tedi','agent'),
			('other-goal','org','agent','Other goal','2026-08-28T04:00:00.000Z','tedi','agent');
		INSERT INTO work_items (id,org_id,title,disposition,project_id,objective_id,work_kind,created_at,admission_spec_revision) VALUES
			('sweep','org','Curation sweep','accepted','proj','docs','coding','2026-08-28T04:00:00.000Z','test'),
			('other','org','Unrelated work','accepted','proj','other-goal','incident','2026-08-28T04:00:00.000Z','test');
		INSERT INTO work_events (id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES
			('e1','org','sweep','attempt.started','external_agent','agent','{}','2026-08-28T04:31:00.000Z'),
			('e2','org','sweep','attempt.settled','external_agent','agent','{}','2026-08-28T04:33:00.000Z'),
			('e3','org','other','attempt.started','external_agent','agent','{}','2026-08-28T04:32:00.000Z');
	`);
	if (equalTimes)
		await engine.exec(
			"UPDATE work_events SET occurred_at = '2026-08-28T04:33:00.000Z' WHERE id = 'e3'",
		);
	return db;
}

describe("listWorkActivity", () => {
	it("fills Tedis pages with visible entries, including trusted delegation notices", async () => {
		const db = await seed(true);
		const fyi = {
			classId: "delegated",
			homeRunId: "home-run",
			childRunId: "child-run",
			tediId: "agent",
			tediName: "Agent",
			task: "Review Work",
			outcome: "done",
		};
		const entries: Pick<
			typeof workEvents.$inferInsert,
			"id" | "eventType" | "actorType" | "actorId" | "payload"
		>[] = [
			{
				id: "human",
				eventType: "comment",
				actorType: "user",
				actorId: "viewer",
				payload: {},
			},
			{
				id: "heartbeat",
				eventType: "attempt.heartbeat",
				actorType: "tedi",
				actorId: "agent",
				payload: {},
			},
			{
				id: "valid",
				eventType: "delegation.fyi",
				actorType: "system",
				actorId: "home",
				payload: { delegationFyi: fyi },
			},
			{
				id: "malformed",
				eventType: "delegation.fyi",
				actorType: "system",
				actorId: "home",
				payload: { delegationFyi: { tediId: "agent" } },
			},
			{
				id: "spoofed",
				eventType: "delegation.fyi",
				actorType: "system",
				actorId: "elsewhere",
				payload: { delegationFyi: fyi },
			},
		];
		await db.insert(workEvents).values(
			entries.map((event) => ({
				orgId: "org",
				workItemId: "sweep",
				occurredAt: "2026-08-28T04:34:00.000Z",
				...event,
			})),
		);
		const params = { orgId: "org", feedActor: "tedis", limit: 2 } as const;
		const first = await listWorkActivity(db, params);
		expect(first.events.map(({ id }) => id)).toEqual(["valid", "e3"]);
		expect(first.events[0]?.delegationFyi).toEqual(fyi);
		const second = await listWorkActivity(db, {
			...params,
			cursor: first.nextCursor!,
		});
		expect(second.events.map(({ id }) => id)).toEqual(["e1"]);
		expect(second.nextCursor).toBeNull();
		expect(
			(
				await listWorkActivity(db, {
					...params,
					cursor: { at: "2026-08-27T00:00:00.000Z", id: "earlier" },
				})
			).events,
		).toEqual([]);
	});

	it("counts the scoped half-open interval before paging evidence", async () => {
		const db = await seed();
		const params = {
			orgId: "org",
			insights: { from: "2026-08-28T04:31:00Z", until: "2026-08-28T04:33:00Z" },
			limit: 1,
		};
		const first = await listWorkActivity(db, params);
		expect(first.events.map((e) => e.id)).toEqual(["e3"]);
		expect(
			(
				await listWorkActivity(db, {
					...params,
					eventTypes: ["attempt.started", "work.completed"],
				})
			).insightTotals,
		).toEqual([
			{ eventType: "attempt.started", count: 2 },
			{ eventType: "work.completed", count: 0 },
		]);
		expect(first.insights).toEqual(
			[0, 6].map((bucket) => ({
				bucket,
				count: 1,
				eventType: "attempt.started",
			})),
		);
		expect(
			(await listWorkActivity(db, { ...params, cursor: first.nextCursor! }))
				.insights,
		).toEqual(first.insights);
		expect(
			(await listWorkActivity(db, { ...params, workItemId: "sweep" })).insights,
		).toEqual(first.insights!.slice(0, 1));
		expect(
			(
				await listWorkActivity(db, {
					...params,
					insights: { ...params.insights, actorId: "other" },
				})
			).insights,
		).toEqual([]);
		expect(
			(await listWorkActivity(db, { ...params, orgId: "elsewhere" })).insights,
		).toEqual([]);
	});
	it("continues through equal timestamps without duplicates and retains tenant scope", async () => {
		const db = await seed(true);
		const first = await listWorkActivity(db, { orgId: "org", limit: 1 });
		const second = await listWorkActivity(db, {
			orgId: "org",
			limit: 1,
			cursor: first.nextCursor!,
		});
		const third = await listWorkActivity(db, {
			orgId: "org",
			limit: 1,
			cursor: second.nextCursor!,
		});
		expect(
			[...first.events, ...second.events, ...third.events].map((e) => e.id),
		).toEqual(["e3", "e2", "e1"]);
		expect(third.nextCursor).toBeNull();
		expect(
			(
				await listWorkActivity(db, {
					orgId: "another-org",
					cursor: first.nextCursor!,
				})
			).events,
		).toEqual([]);
	});
	it("filters the objective before taking the newest event and retains tenant scope", async () => {
		const db = await seed();
		const result = await listWorkActivity(db, {
			orgId: "org",
			objectiveId: "other-goal",
			limit: 1,
		});
		expect(result.events.map((event) => event.id)).toEqual(["e3"]);
		expect(result.events[0]?.workItemKind).toBe("incident");
		expect(
			(
				await listWorkActivity(db, {
					orgId: "another-org",
					objectiveId: "other-goal",
				})
			).events,
		).toEqual([]);
	});
	it("scopes to one Work Item when workItemId is supplied", async () => {
		const db = await seed();
		const { events } = await listWorkActivity(db, {
			orgId: "org",
			workItemId: "sweep",
		});
		expect(events.map((e) => e.id)).toEqual(["e2", "e1"]);
	});

	it("polls by append sequence across equal and late timestamps without skipping the next page", async () => {
		const db = await seed(true);
		const first = await listWorkActivity(db, {
			orgId: "org",
			afterSequence: 0,
			limit: 1,
		});
		expect(first.events.map((e) => e.id)).toEqual(["e1"]);
		expect(first).toMatchObject({
			nextSequence: 1,
			truncated: true,
			nextCursor: null,
		});
		const second = await listWorkActivity(db, {
			orgId: "org",
			afterSequence: first.nextSequence,
			limit: 2,
		});
		expect(second.events.map((e) => e.id)).toEqual(["e2", "e3"]);
		expect(second).toMatchObject({ nextSequence: 3, truncated: false });
		await db.insert(workEvents).values({
			id: "late",
			orgId: "org",
			workItemId: "sweep",
			eventType: "comment",
			actorType: "external_agent",
			actorId: "agent",
			occurredAt: "2026-08-27T00:00:00.000Z",
		});
		const late = await listWorkActivity(db, {
			orgId: "org",
			afterSequence: second.nextSequence,
		});
		expect(late.events.map((e) => e.id)).toEqual(["late"]);
		expect(late.nextSequence).toBe(4);
		const empty = await listWorkActivity(db, {
			orgId: "org",
			afterSequence: late.nextSequence,
		});
		expect(empty).toMatchObject({
			events: [],
			nextSequence: 4,
			truncated: false,
		});
	});

	it("returns a source revision only from the deployment observer's own events", async () => {
		const db = await seed();
		const [linked, rewritten, unlinked, claimed] = ["a", "b", "c", "d"].map(
			(digit) => digit.repeat(40),
		) as [string, string, string, string];
		await db.insert(gitCommitAliases).values({
			oldSha: linked,
			newSha: rewritten,
			repository: "example/product",
		});
		const deploy = {
			orgId: "org",
			liveAt: "2026-08-28T05:00:00.000Z",
			surface: "api",
		};
		await recordObservedWorkDeployments(db, {
			...deploy,
			repository: "example/product",
			work: [{ workItemId: "sweep", commitSha: linked }],
		});
		await recordObservedWorkDeployments(db, {
			...deploy,
			work: [{ workItemId: "other", commitSha: unlinked }],
		});
		const event = {
			orgId: "org",
			workItemId: "sweep",
			occurredAt: deploy.liveAt,
			payload: {
				commitSha: claimed,
				surface: "api",
				repository: "example/product",
			},
		};
		await db.insert(workEvents).values([
			{
				...event,
				id: "claimed-live",
				eventType: "work.went_live",
				actorType: "external_agent",
				actorId: "ship",
			},
			{
				...event,
				id: "landed",
				eventType: "work.landed",
				actorType: "system",
				actorId: "ship",
			},
			{
				...event,
				id: "malformed-live",
				eventType: "work.went_live",
				actorType: "system",
				actorId: "ship",
				payload: { commitSha: "main", surface: "api" },
			},
		]);
		const { events } = await listWorkActivity(db, { orgId: "org" });
		expect(
			Object.fromEntries(
				events.flatMap(({ id, sourceRevision }) =>
					sourceRevision ? [[id, sourceRevision]] : [],
				),
			),
		).toEqual({
			[`work-live:sweep:${linked}`]: {
				commitSha: rewritten,
				surface: "api",
				repository: "example/product",
				url: `https://github.com/example/product/commit/${rewritten}`,
			},
			[`work-live:other:${unlinked}`]: {
				commitSha: unlinked,
				surface: "api",
				repository: null,
				url: null,
			},
		});
		expect(
			(await listWorkActivity(db, { orgId: "another-org" })).events,
		).toEqual([]);
	});

	it("filters before a forward page and keeps another tenant's checkpoint empty", async () => {
		const db = await seed();
		const result = await listWorkActivity(db, {
			orgId: "org",
			afterSequence: 0,
			projectId: "proj",
			objectiveId: "other-goal",
			eventTypes: ["attempt.started"],
			limit: 1,
		});
		expect(result.events.map((e) => e.id)).toEqual(["e3"]);
		expect(result).toMatchObject({ nextSequence: 3, truncated: false });
		expect(
			await listWorkActivity(db, {
				orgId: "another-org",
				afterSequence: 0,
			}),
		).toMatchObject({ events: [], nextSequence: 0, truncated: false });
	});
});

it("backfills Postgres activity scope and keeps it current as Work is filed", async ({
	onTestFinished,
}) => {
	const database = await createIsolatedDatabase(testPostgresUrl());
	onTestFinished(database.drop);
	const { db, engine, close } = await createPostgresSessionStore(database.url);
	const migrationSql = (name: string) =>
		readFileSync(
			new URL(`../../../drizzle-pg/${name}/migration.sql`, import.meta.url),
			"utf8",
		);
	try {
		await engine.exec(migrationSql("20261125174940_core"));
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
			INSERT INTO projects (id, org_id, key, name, created_at) VALUES
				('old-project', 'org', 'OLD', 'Old project', '2026-12-01T00:00:00Z'),
				('new-project', 'org', 'NEW', 'New project', '2026-12-01T00:00:00Z');
			INSERT INTO tedis (id, organization_id, name, slug) VALUES ('agent', 'org', 'Agent', 'agent');
			INSERT INTO tedi_objectives (id, org_id, tedi_id, title, created_at)
			VALUES ('goal', 'org', 'agent', 'Goal', '2026-12-01T00:00:00Z');
			INSERT INTO work_items (id, org_id, project_id, objective_id, title, created_at, admission_spec_revision)
			VALUES ('task', 'org', 'old-project', 'goal', 'Task', '2026-12-01T00:00:00Z', 'test');
			INSERT INTO work_events (id, org_id, work_item_id, event_type, actor_type, actor_id, occurred_at)
			VALUES ('historical', 'org', 'task', 'comment', 'system', 'agent', '2026-12-11T00:00:00Z');
		`);
		await engine.exec(migrationSql("20261212215607_work-event-scope"));
		const feed = (filters: Parameters<typeof listWorkActivity>[1]) =>
			listWorkActivity(db, filters).then(({ events }) =>
				events.map(({ id }) => id),
			);
		expect(
			await feed({
				orgId: "org",
				projectId: "old-project",
				objectiveId: "goal",
			}),
		).toEqual(["historical"]);

		await engine.exec(`
			INSERT INTO work_events (id, org_id, work_item_id, event_type, actor_type, actor_id, occurred_at)
			VALUES ('recent', 'org', 'task', 'comment', 'system', 'agent', '2026-12-12T00:00:00Z');
		`);
		const itemEvents = ["recent", "historical"];
		expect(
			await feed({
				orgId: "org",
				projectId: "old-project",
				objectiveId: "goal",
			}),
		).toEqual(itemEvents);

		await engine.exec(
			`UPDATE work_items SET project_id = 'new-project', objective_id = NULL WHERE id = 'task'`,
		);
		expect(await feed({ orgId: "org", projectId: "new-project" })).toEqual(
			itemEvents,
		);
		expect(await feed({ orgId: "org", projectId: "old-project" })).toEqual([]);
		expect(await feed({ orgId: "org", objectiveId: "goal" })).toEqual([]);
	} finally {
		await close();
	}
}, 30_000);

it("resolves 50 distinct activity commits in one alias statement without changing payloads", async () => {
	const statements: string[] = [];
	const db = await seed(false, (query) => statements.push(query));
	const expected = new Map<string, string>();
	const payloads = new Map<string, unknown>();
	for (let i = 0; i < 50; i++) {
		const oldSha = `a${i.toString(16).padStart(39, "0")}`;
		const newSha = `b${i.toString(16).padStart(39, "0")}`;
		// An absent alias (including a dropped commit) must remain visible.
		if (i !== 49)
			await db
				.insert(gitCommitAliases)
				.values({ oldSha, newSha, repository: "example/product" });
		const id = `alias-${i}`;
		const stored = i % 2 === 0 ? newSha.toUpperCase() : oldSha;
		const payload = { settlement: { mode: "commit", commitShas: [stored] } };
		payloads.set(id, payload);
		expected.set(id, i === 49 ? oldSha : newSha);
		await db.insert(workEvents).values({
			id,
			orgId: "org",
			workItemId: "sweep",
			eventType: "attempt.settled",
			actorType: "system",
			actorId: "system",
			payload,
			occurredAt: "2026-08-29T00:00:00Z",
		});
	}
	statements.length = 0;
	const { events } = await listWorkActivity(db, { orgId: "org", limit: 50 });
	expect(events).toHaveLength(50);
	for (const event of events)
		expect(event.settlement?.commitSha).toBe(expected.get(event.id));
	expect(
		statements.filter((query) => query.includes('"git_commit_aliases"')),
	).toHaveLength(1);
	for (const row of await db
		.select({ id: workEvents.id, payload: workEvents.payload })
		.from(workEvents)) {
		if (payloads.has(row.id)) expect(row.payload).toEqual(payloads.get(row.id));
	}
});
