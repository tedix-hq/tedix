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
import {
	countUnfiledRequests,
	emptyAutoCreatedProjects,
	hasUnfiledRequests,
	listUnfiledRequests,
	pendingFilingWork,
} from "./request-filings";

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
	const plans: string[] = [];
	const queries: string[] = [];
	const db = createDbQueryClient(
		createD1Facade({
			prepare(query) {
				queries.push(query);
				plans.push(
					...sqlite
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
						.map((row) => String(row.detail)),
				);
				return sqlite.prepare(query);
			},
			exec: (query) => sqlite.exec(query),
		}),
	);
	return { sqlite, db, plans, queries };
}

it("lists an owner's open unfiled requests from the partial index, newest first", async () => {
	const { sqlite, db, plans } = seed();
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
	expect(plans).toContainEqual(
		expect.stringMatching(
			/^SEARCH agent_session_requests USING INDEX idx_agent_session_requests_open_unfiled \(organization_id=\? AND user_id=\?\)/,
		),
	);
	expect(plans).toContainEqual(
		expect.stringMatching(
			/^SEARCH e USING INDEX idx_learning_event_pending_filing \(organization_id=\? AND issue_key=\? AND occurred_at>\?\)/,
		),
	);
	expect(
		plans.some((plan) =>
			/TEMP B-TREE|^SCAN |idx_learning_event_filing_owner_occurred/.test(plan),
		),
	).toBe(false);
	sqlite.close();
});

it("counts an owner's open unfiled requests from the partial index", async () => {
	const { sqlite, db, plans } = seed();
	await expect(
		countUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
	).resolves.toBe(5);
	expect(plans).toContainEqual(
		expect.stringMatching(
			/idx_agent_session_requests_open_unfiled \(organization_id=\? AND user_id=\?\)/,
		),
	);
	expect(plans.some((plan) => /TEMP B-TREE|^SCAN /.test(plan))).toBe(false);
	sqlite.close();
});

it("checks unfiled request existence with one narrow row and identical eligibility predicates", async () => {
	const { sqlite, db, plans, queries } = seed();
	await expect(
		hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
	).resolves.toBe(true);
	expect(queries[0]).toMatch(/^select "id" from "agent_session_requests" /i);
	expect(queries[0]).toMatch(/limit \?$/i);
	expect(queries[0]).not.toMatch(/offset 0/i);
	expect(plans).toContainEqual(
		expect.stringMatching(
			/^SEARCH agent_session_requests USING INDEX idx_agent_session_requests_open_unfiled \(organization_id=\? AND user_id=\?\)/,
		),
	);
	expect(plans).toContainEqual(
		expect.stringMatching(
			/^SEARCH e USING INDEX idx_learning_event_pending_filing \(organization_id=\? AND issue_key=\? AND occurred_at>\?\)/,
		),
	);
	expect(
		plans.some((plan) =>
			/TEMP B-TREE|^SCAN |idx_learning_event_filing_owner_occurred/.test(plan),
		),
	).toBe(false);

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
	await engine.exec(`
		CREATE INDEX idx_learning_event_filing_owner_occurred
		ON learning_interaction_events (organization_id, (metadata #>> '{ledgerOwnerId}'), surface, occurred_at, id);
		CREATE INDEX idx_learning_event_pending_filing
		ON learning_interaction_events (organization_id, issue_key, occurred_at)
		WHERE metadata #> '{pending}' = 'true'::jsonb;
	`);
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

	const explainBound = async (query: string, params: unknown[]) => {
		const res = await rawQuery<{ "QUERY PLAN": string }>(
			`EXPLAIN (ANALYZE, BUFFERS) ${query}`,
			params,
		);
		return res.rows.map((row) => row["QUERY PLAN"]);
	};
	const explainGeneric = async (query: string) => {
		const [res] = await engine.exec(`EXPLAIN (GENERIC_PLAN) ${query}`);
		return (res?.rows ?? []).map((row) =>
			String((row as Record<string, unknown>)["QUERY PLAN"]),
		);
	};

	return {
		db,
		engine,
		rawQuery,
		captured,
		explainBound,
		explainGeneric,
		close,
	};
}

it("probes the pending-filing index per candidate row on Postgres for has/list unfiled requests", async () => {
	const {
		db,
		engine,
		rawQuery,
		captured,
		explainBound,
		explainGeneric,
		close,
	} = await seedPostgres();
	try {
		// 1. Matching case: suppressed rows + eligible rows -> true.
		await expect(
			hasUnfiledRequests(db, { organizationId: ORG, userId: OWNER }),
		).resolves.toBe(true);
		const probe = captured.at(-1)!;
		expect(probe.sql).toMatch(/^select "id" from "agent_session_requests" /i);
		expect(probe.sql).toContain("(e.metadata #>> '{ledgerOwnerId}') =");
		expect(probe.sql).toContain("e.metadata #> '{pending}' = 'true'::jsonb");
		expect(probe.sql).not.toMatch(/::text\[\]/);
		expect(probe.sql).toMatch(/offset 0\)\)\)\s+limit \$6$/i);
		expect(probe.params).toEqual([ORG, OWNER, ORG, "request_filing", OWNER, 1]);

		const boundMatchingPlan = await explainBound(probe.sql, probe.params);
		const genericPlan = await explainGeneric(probe.sql);
		for (const plan of [boundMatchingPlan, genericPlan]) {
			const text = plan.join("\n");
			expect(text).toMatch(/NOT EXISTS\(SubPlan /);
			expect(text).toMatch(
				/Index Scan using idx_learning_event_pending_filing on learning_interaction_events e/,
			);
			expect(text).not.toMatch(
				/Anti Join|Materialize|idx_learning_event_issue|idx_learning_event_filing_owner_occurred/,
			);
		}

		// listUnfiledRequests uses the same fenced partial-index probe, walks the
		// open-unfiled index newest first, and returns what the unfenced
		// anti-join form returned.
		const listed = await listUnfiledRequests(db, {
			organizationId: ORG,
			userId: OWNER,
		});
		expect(listed.map((row) => row.id)).toEqual(["open-new", "reproposed"]);
		const listQuery = captured.at(-1)!;
		expect(listQuery.sql).toContain(
			"e.metadata #> '{pending}' = 'true'::jsonb",
		);
		expect(listQuery.sql).not.toMatch(/::text\[\]/);
		expect(listQuery.sql).toMatch(
			/offset 0\)\)\) order by "agent_session_requests"\."source_at" desc limit \$6$/i,
		);
		expect(listQuery.params).toEqual([
			ORG,
			OWNER,
			ORG,
			"request_filing",
			OWNER,
			200,
		]);
		for (const plan of [
			await explainBound(listQuery.sql, listQuery.params),
			await explainGeneric(listQuery.sql),
		]) {
			const text = plan.join("\n");
			expect(text).toMatch(/NOT EXISTS\(SubPlan /);
			expect(text).toMatch(
				/Index Scan using idx_learning_event_pending_filing on learning_interaction_events e/,
			);
			expect(text).not.toMatch(
				/Anti Join|Materialize|idx_learning_event_issue|idx_learning_event_filing_owner_occurred/,
			);
		}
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

		// 2. Empty case: owner with no open unfiled rows -> false, 0 SubPlan searches.
		await expect(
			hasUnfiledRequests(db, { organizationId: ORG, userId: "nobody" }),
		).resolves.toBe(false);
		const emptyProbe = captured.at(-1)!;
		const emptyPlan = (
			await explainBound(emptyProbe.sql, emptyProbe.params)
		).join("\n");
		expect(emptyPlan).toMatch(/NOT EXISTS\(SubPlan /);
		expect(emptyPlan).toMatch(/idx_learning_event_pending_filing/);
		expect(emptyPlan).toMatch(/never executed/);
		expect(emptyPlan).not.toMatch(/Anti Join|Materialize/);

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
		const allSuppressedProbe = captured.at(-1)!;
		const allSuppressedPlan = (
			await explainBound(allSuppressedProbe.sql, allSuppressedProbe.params)
		).join("\n");
		expect(allSuppressedPlan).toMatch(/NOT EXISTS\(SubPlan /);
		expect(allSuppressedPlan).toMatch(/idx_learning_event_pending_filing/);
		expect(allSuppressedPlan).not.toMatch(
			/Anti Join|Materialize|idx_learning_event_issue/,
		);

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
