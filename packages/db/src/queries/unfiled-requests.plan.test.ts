import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import {
	agentSessionRequests as pgAgentSessionRequests,
	learningInteractionEvents as pgLearningInteractionEvents,
	organizations as pgOrganizations,
} from "../schema-pg/core";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { pgTableDdl } from "../test/pg-schema-ddl";
import { emptyAutoCreatedProjects } from "./request-filings/cleanup";
import { pendingFilingWork } from "./request-filings/events";
import {
	countUnfiledRequests,
	hasUnfiledRequests,
	listUnfiledRequests,
} from "./request-filings/unfiled";

const ORG = "org-example";
const OWNER = "ada";
const NOW = "2026-11-04T20:00:00.000Z";

function seed() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const insertRequest = sqlite.prepare(`INSERT INTO agent_session_requests
		(id, organization_id, user_id, harness, session_key, project_id, kind, text, status, source_at, source_key, status_changed_at, created_at, updated_at)
		VALUES (?, ?, ?, 'claude-code', 'session', ?, 'request', ?, ?, ?, ?, ?, ?, ?)`);
	// The owner's closed and filed history dwarfs the open queue.
	for (let i = 0; i < 3000; i++) {
		const at = `2026-10-${String(1 + (i % 28)).padStart(2, "0")}T10:00:${String(i % 60).padStart(2, "0")}.000Z`;
		insertRequest.run(
			`closed-${i}`,
			ORG,
			OWNER,
			i % 3 === 0 ? null : "project-a",
			`closed ${i}`,
			i % 3 === 0 ? "done" : i % 3 === 1 ? "cancelled" : "open",
			at,
			`closed-${i}`,
			at,
			at,
			at,
		);
	}
	for (const [id, org, owner, projectId, status, sourceAt] of [
		["open-new", ORG, OWNER, null, "open", "2026-11-03T10:00:00.000Z"],
		["open-old", ORG, OWNER, null, "in_progress", "2026-11-01T10:00:00.000Z"],
		[
			"waiting",
			ORG,
			OWNER,
			null,
			"waiting_on_user",
			"2026-11-02T10:00:00.000Z",
		],
		["proposed", ORG, OWNER, null, "open", "2026-11-02T12:00:00.000Z"],
		["reproposed", ORG, OWNER, null, "open", "2026-11-02T11:00:00.000Z"],
		["filed", ORG, OWNER, "project-a", "open", "2026-11-03T11:00:00.000Z"],
		["done", ORG, OWNER, null, "done", "2026-11-03T12:00:00.000Z"],
		["foreign-owner", ORG, "grace", null, "open", "2026-11-03T13:00:00.000Z"],
		[
			"foreign-tenant",
			"org-other",
			OWNER,
			null,
			"open",
			"2026-11-03T14:00:00.000Z",
		],
	] as const) {
		insertRequest.run(
			id,
			org,
			owner,
			projectId,
			id,
			status,
			sourceAt,
			id,
			sourceAt,
			sourceAt,
			NOW,
		);
	}
	const insertEvent = sqlite.prepare(`INSERT INTO learning_interaction_events
		(id, organization_id, actor_type, client_event_id, event_kind, scope_kind, scope_id, surface, issue_key, metadata, occurred_at, created_at)
		VALUES (?, ?, 'system', ?, 'edited', 'personal', ?, 'request_filing', ?, ?, ?, ?)`);
	// Many non-pending filing events for the owner, later than every row.
	for (let i = 0; i < 2000; i++) {
		insertEvent.run(
			`history-${i}`,
			ORG,
			`history-${i}`,
			OWNER,
			`request-filing:closed-${i}`,
			JSON.stringify({ ledgerOwnerId: OWNER, pending: false }),
			"2026-11-04T21:00:00.000Z",
			NOW,
		);
	}
	// A pending proposal after the row's last update hides it from the queue;
	// one from before the update does not.
	insertEvent.run(
		"pending-proposed",
		ORG,
		"pending-proposed",
		OWNER,
		"request-filing:proposed",
		JSON.stringify({ ledgerOwnerId: OWNER, pending: true }),
		"2026-11-04T21:00:00.000Z",
		NOW,
	);
	insertEvent.run(
		"pending-stale",
		ORG,
		"pending-stale",
		OWNER,
		"request-filing:reproposed",
		JSON.stringify({ ledgerOwnerId: OWNER, pending: true }),
		"2026-11-04T19:00:00.000Z",
		NOW,
	);
	insertEvent.run(
		"pending-other-owner",
		ORG,
		"pending-other-owner",
		"grace",
		"request-filing:open-new",
		JSON.stringify({ ledgerOwnerId: "grace", pending: true }),
		"2026-11-04T21:00:00.000Z",
		NOW,
	);
	const db = createDbQueryClient(createD1Facade(sqlite));
	return { sqlite, db };
}

it("lists an owner's open unfiled requests newest first", async () => {
	const { sqlite, db } = seed();
	const rows = await listUnfiledRequests(db, {
		organizationId: ORG,
		userId: OWNER,
	});
	expect(rows.map((row) => row.id)).toEqual([
		"open-new",
		"reproposed",
		"waiting",
		"open-old",
	]);
	expect(rows.every((row) => row.projectId === null)).toBe(true);
	sqlite.close();
});

it("counts an owner's open unfiled requests", async () => {
	const { sqlite, db } = seed();
	await expect(
		countUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
	).resolves.toBe(5);
	sqlite.close();
});

it("checks unfiled request existence with owner and pending-filing fences", async () => {
	const { sqlite, db } = seed();
	await expect(
		hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
	).resolves.toBe(true);

	// Ownership isolation across user and organization boundaries.
	await expect(
		hasUnfiledRequests(db, { organizationId: ORG, userId: "nobody" }),
	).resolves.toBe(false);
	await expect(
		hasUnfiledRequests(db, { organizationId: "org-none", userId: OWNER }),
	).resolves.toBe(false);
	await expect(
		hasUnfiledRequests(db, { organizationId: ORG, userId: "grace" }),
	).resolves.toBe(true);
	await expect(
		hasUnfiledRequests(db, { organizationId: "org-other", userId: OWNER }),
	).resolves.toBe(true);

	// Foreign owner's pending ledger entry does not hide the owner's row.
	sqlite.exec(
		`DELETE FROM agent_session_requests WHERE id IN ('open-old', 'waiting', 'reproposed')`,
	);
	await expect(
		hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
	).resolves.toBe(true);

	// Only 'proposed' (current pending ledger entry) remains -> no eligible rows.
	sqlite.exec(`DELETE FROM agent_session_requests WHERE id = 'open-new'`);
	await expect(
		hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
	).resolves.toBe(false);

	// Updating the row past the pending ledger entry makes that entry stale -> eligible again.
	sqlite
		.prepare(`UPDATE agent_session_requests SET updated_at = ? WHERE id = ?`)
		.run("2026-11-04T22:00:00.000Z", "proposed");
	await expect(
		hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
	).resolves.toBe(true);
	sqlite.close();
});

async function seedPostgres() {
	const { db, engine, close } = await createPGliteFacade();
	await engine.exec(`CREATE TABLE "tedis" ("id" text PRIMARY KEY NOT NULL);`);
	for (const table of [
		pgOrganizations,
		pgAgentSessionRequests,
		pgLearningInteractionEvents,
	]) {
		for (const ddl of pgTableDdl(table)) await engine.exec(ddl);
	}
	const filingIndexes = await engine.query<{
		indexname: string;
		indexdef: string;
	}>(
		`SELECT indexname, indexdef FROM pg_indexes
		WHERE tablename = 'learning_interaction_events'
		AND indexname IN ('idx_learning_event_filing_owner_occurred', 'idx_learning_event_pending_filing')
		ORDER BY indexname`,
	);
	expect(filingIndexes.rows).toEqual([
		{
			indexname: "idx_learning_event_filing_owner_occurred",
			indexdef:
				"CREATE INDEX idx_learning_event_filing_owner_occurred ON public.learning_interaction_events USING btree (organization_id, ((metadata #>> '{ledgerOwnerId}'::text[])), surface, occurred_at, id)",
		},
		{
			indexname: "idx_learning_event_pending_filing",
			indexdef:
				"CREATE INDEX idx_learning_event_pending_filing ON public.learning_interaction_events USING btree (organization_id, issue_key, occurred_at) WHERE ((metadata #> '{pending}'::text[]) = 'true'::jsonb)",
		},
	]);
	for (const [id, name, slug] of [
		[ORG, "Example", "example"],
		["org-other", "Other", "other"],
	] as const) {
		await engine.query(
			`INSERT INTO organizations (id, name, slug, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)`,
			[id, name, slug, NOW],
		);
	}

	const reqValues: string[] = [];
	for (let i = 0; i < 3000; i++) {
		const at = `2026-10-${String(1 + (i % 28)).padStart(2, "0")}T10:00:${String(i % 60).padStart(2, "0")}.000Z`;
		const projectId = i % 3 === 0 ? "NULL" : `'project-a'`;
		const status = i % 3 === 0 ? "done" : i % 3 === 1 ? "cancelled" : "open";
		reqValues.push(
			`('closed-${i}','${ORG}','${OWNER}','claude-code','session',${projectId},'request','closed ${i}','${status}','${at}','closed-${i}','${at}','${at}','${at}')`,
		);
	}
	for (let i = 0; i < 40; i++) {
		const at = `2026-11-01T10:00:${String(i).padStart(2, "0")}.000Z`;
		reqValues.push(
			`('suppressed-${i}','${ORG}','${OWNER}','claude-code','session',NULL,'request','suppressed ${i}','open','${at}','suppressed-${i}','${at}','${at}','${NOW}')`,
		);
	}
	for (const [id, org, owner, projectId, status, sourceAt] of [
		["open-new", ORG, OWNER, null, "open", "2026-11-03T10:00:00.000Z"],
		["reproposed", ORG, OWNER, null, "open", "2026-11-02T11:00:00.000Z"],
		["foreign-owner", ORG, "grace", null, "open", "2026-11-03T13:00:00.000Z"],
		[
			"foreign-tenant",
			"org-other",
			OWNER,
			null,
			"open",
			"2026-11-03T14:00:00.000Z",
		],
	] as const) {
		reqValues.push(
			`('${id}','${org}','${owner}','claude-code','session',${projectId ? `'${projectId}'` : "NULL"},'request','${id}','${status}','${sourceAt}','${id}','${sourceAt}','${sourceAt}','${NOW}')`,
		);
	}
	await engine.exec(
		`INSERT INTO agent_session_requests (id, organization_id, user_id, harness, session_key, project_id, kind, text, status, source_at, source_key, status_changed_at, created_at, updated_at) VALUES ${reqValues.join(",")}`,
	);

	const eventValues: string[] = [];
	for (let i = 0; i < 3000; i++) {
		eventValues.push(
			`('history-${i}','${ORG}','service','history-${i}','edited','personal','${OWNER}','request_filing','request-filing:closed-${i}','{"ledgerOwnerId":"ada","pending":false}'::jsonb,'2026-11-04T21:00:00.000Z','${NOW}')`,
		);
	}
	for (let i = 0; i < 40; i++) {
		eventValues.push(
			`('pending-${i}','${ORG}','service','pending-${i}','delivered','personal','${OWNER}','request_filing','request-filing:suppressed-${i}','{"ledgerOwnerId":"ada","pending":true}'::jsonb,'2026-11-04T21:00:00.000Z','${NOW}')`,
		);
	}
	eventValues.push(
		`('pending-stale','${ORG}','service','pending-stale','delivered','personal','${OWNER}','request_filing','request-filing:reproposed','{"ledgerOwnerId":"ada","pending":true}'::jsonb,'2026-11-04T19:00:00.000Z','${NOW}')`,
		`('pending-other-owner','${ORG}','service','pending-other-owner','delivered','personal','grace','request_filing','request-filing:open-new','{"ledgerOwnerId":"grace","pending":true}'::jsonb,'2026-11-04T21:00:00.000Z','${NOW}')`,
	);
	await engine.exec(
		`INSERT INTO learning_interaction_events (id, organization_id, actor_type, client_event_id, event_kind, scope_kind, scope_id, surface, issue_key, metadata, occurred_at, created_at) VALUES ${eventValues.join(",")}`,
	);
	await engine.exec(
		`ANALYZE agent_session_requests; ANALYZE learning_interaction_events;`,
	);

	const captured: Array<{ sql: string; params: unknown[] }> = [];
	const rawQuery = engine.query.bind(engine);
	engine.query = (async (
		query: string,
		params?: unknown[],
		options?: never,
	) => {
		captured.push({ sql: query, params: params ?? [] });
		return rawQuery(query, params, options);
	}) as typeof engine.query;

	return { db, engine, rawQuery, captured, close };
}

it("lists and probes eligible unfiled requests on Postgres", async () => {
	const { db, engine, rawQuery, captured, close } = await seedPostgres();
	try {
		// 1. Matching case: suppressed rows + eligible rows -> true.
		await expect(
			hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
		).resolves.toBe(true);
		const listed = await listUnfiledRequests(db, {
			organizationId: ORG,
			userId: OWNER,
		});
		expect(listed.map((row) => row.id)).toEqual(["open-new", "reproposed"]);
		const unfenced = await rawQuery<{ id: string }>(
			`select r.id from agent_session_requests r
			where r.organization_id = $1 and r.user_id = $2 and r.project_id is null
			and r.status not in ('done', 'cancelled')
			and not exists (select 1 from learning_interaction_events e
				where e.organization_id = $1 and e.issue_key = 'request-filing:' || r.id
				and e.surface = 'request_filing' and (e.metadata #>> '{ledgerOwnerId}') = $2
				and e.metadata #> $3::text[] = 'true'::jsonb and e.occurred_at >= r.updated_at)
			order by r.source_at desc limit 200`,
			[ORG, OWNER, '{"pending"}'],
		);
		expect(listed.map((row) => row.id)).toEqual(
			unfenced.rows.map((row) => row.id),
		);

		// Original countUnfiledRequests preserves count behavior and pre-D SQL.
		await expect(
			countUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
		).resolves.toBe(42);
		const countQuery = captured.at(-1)!;
		expect(countQuery.sql).toMatch(/count\(\*\)/i);
		expect(countQuery.sql).not.toMatch(/offset 0/i);

		// Shared metadataFlag callers (autoCreated, actionable) preserve pre-D parameterized pgTextArray SQL.
		await engine.exec(`
			CREATE TABLE "projects" ("id" text PRIMARY KEY, "org_id" text NOT NULL, "status" text NOT NULL, "name" text NOT NULL, "metadata" jsonb, "created_at" text NOT NULL);
			CREATE TABLE "work_items" ("id" text PRIMARY KEY, "org_id" text NOT NULL, "project_id" text, "disposition" text NOT NULL, "source_intent_id" text);
			CREATE TABLE "os_workspace_projects" ("organization_id" text NOT NULL, "project_id" text NOT NULL, "status" text NOT NULL);
		`);
		await expect(emptyAutoCreatedProjects(db, ORG, NOW)).resolves.toEqual([]);
		const autoCreatedQuery = captured.at(-1)!;
		expect(autoCreatedQuery.sql).toContain(
			`"projects"."metadata" #> $3::text[] = 'true'::jsonb`,
		);
		expect(autoCreatedQuery.sql).not.toContain("'{autoCreated}'");
		expect(autoCreatedQuery.sql).not.toMatch(/offset 0/i);
		expect(autoCreatedQuery.params).toContain('{"autoCreated"}');

		await expect(
			pendingFilingWork(db, { organizationId: ORG, userId: OWNER }, 0.8),
		).resolves.toEqual([]);
		const actionableQuery = captured.at(-1)!;
		expect(actionableQuery.sql).toContain(
			`"learning_interaction_events"."metadata" #> $7::text[] = 'true'::jsonb`,
		);
		expect(actionableQuery.sql).not.toContain("'{actionable}'");
		expect(actionableQuery.sql).not.toMatch(/offset 0/i);
		expect(actionableQuery.params).toContain('{"actionable"}');

		// An owner with no open unfiled rows gets a negative answer.
		await expect(
			hasUnfiledRequests(db, { organizationId: ORG, userId: "nobody" }),
		).resolves.toBe(false);

		// Ownership isolation across user and organization boundaries.
		await expect(
			hasUnfiledRequests(db, { organizationId: "org-none", userId: OWNER }),
		).resolves.toBe(false);
		await expect(
			hasUnfiledRequests(db, { organizationId: ORG, userId: "grace" }),
		).resolves.toBe(true);
		await expect(
			hasUnfiledRequests(db, { organizationId: "org-other", userId: OWNER }),
		).resolves.toBe(true);

		// Foreign owner's pending ledger entry does not hide the owner's row.
		await engine.exec(
			`DELETE FROM agent_session_requests WHERE id = 'reproposed'`,
		);
		await expect(
			hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
		).resolves.toBe(true);

		// 3. All-suppressed case: only rows with current pending ledger entries remain -> false.
		await engine.exec(
			`DELETE FROM agent_session_requests WHERE id = 'open-new'`,
		);
		await expect(
			hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
		).resolves.toBe(false);

		// Updating a suppressed row past its pending event makes it eligible again -> true.
		await engine.query(
			`UPDATE agent_session_requests SET updated_at = $1 WHERE id = $2`,
			["2026-11-04T22:00:00.000Z", "suppressed-0"],
		);
		await expect(
			hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
		).resolves.toBe(true);
	} finally {
		await close();
	}
});
