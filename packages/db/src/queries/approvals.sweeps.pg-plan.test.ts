import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { STALE_OWNER_TOOL_RUN_MS } from "@tedix/api-contract/utils/owner-tool-execution";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { type ApprovalStatus, tediApprovalRequests } from "../schema/approvals";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	expireStaleApprovals,
	failConsumedStaleOwnerToolRuns,
	listDueOwnerToolApprovals,
	requeueStaleContinuableOwnerToolApprovals,
} from "./approvals";

const PG_MIGRATIONS = fileURLToPath(
	new URL("../../drizzle-pg", import.meta.url),
);
const PENDING = "idx_approval_requests_pending_expiry";
const RUNS = "idx_approval_requests_open_execution";
const UNCONSUMED = "idx_approval_requests_unconsumed";
const ORG = "org-example";
const OTHER_ORG = "org-other";
const ENDPOINT = "example.purge";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/**
 * The sweeps as they were on Postgres before they stated the derived columns:
 * every eligibility predicate read the JSON payload, so no index could serve
 * them and every call seq-scanned the whole table.
 */
const LEGACY_DUE = `SELECT id FROM tedi_approval_requests
	WHERE status = 'approved' AND action_type = 'mcp.tool_call'
		AND payload #>> '{kind}' = 'mcp_tool_call'
		AND payload #>> '{execution,status}' IN ('queued', 'running')
		AND (payload #>> '{execution,status}' = 'queued'
			OR (payload #>> '{execution,status}' = 'running' AND payload #>> '{execution,startedAt}' < $1))
		AND (payload #>> '{execution,status}' = 'running' OR payload #>> '{execution,nextAttemptAt}' <= $2)
		AND payload ->> 'consumedAt' IS NULL
		AND payload #>> '{execution,dismissedAt}' IS NULL
	ORDER BY payload #>> '{execution,nextAttemptAt}' NULLS FIRST, id
	LIMIT $3`;
const LEGACY_REQUEUE = `SELECT id FROM tedi_approval_requests
	WHERE status = 'approved' AND action_type = 'mcp.tool_call' AND expires_at > $1
		AND payload #>> '{execution,status}' IN ('queued', 'running', 'failed')
		AND payload #>> '{execution,dismissedAt}' IS NULL
		AND payload #>> '{kind}' = 'mcp_tool_call'
		AND payload #>> '{target,transport}' = 'rpc'
		AND payload #>> '{target,endpoint}' IN ($3)
		AND (CASE WHEN jsonb_typeof(payload #> '{args,dryRun}') = 'boolean'
			THEN (payload #>> '{args,dryRun}')::boolean END) = false
		AND ((payload #>> '{execution,status}' = 'running' AND payload #>> '{execution,startedAt}' < $2)
			OR (payload #>> '{execution,status}' = 'failed'
				AND coalesce((CASE WHEN jsonb_typeof(payload #> '{transientRetries}') = 'number'
					THEN (payload #>> '{transientRetries}')::numeric END), 0) < $4
				AND (strpos(payload #>> '{execution,error}', 'SERVICE_UNAVAILABLE') > 0
					OR strpos(payload #>> '{execution,error}', 'timed out') > 0)))`;
const LEGACY_FAIL_CONSUMED = `SELECT id FROM tedi_approval_requests
	WHERE status = 'approved' AND action_type = 'mcp.tool_call'
		AND payload #>> '{execution,status}' = 'running'
		AND payload #>> '{execution,dismissedAt}' IS NULL
		AND payload #>> '{kind}' = 'mcp_tool_call'
		AND payload #>> '{execution,startedAt}' < $1
		AND payload ->> 'consumedAt' IS NOT NULL`;
const LEGACY_EXPIRE = `SELECT id FROM tedi_approval_requests
	WHERE status = 'pending' AND expires_at <= $1`;

async function fixture() {
	const { db, engine, close } = await createPGliteFacade();
	const migrations = readMigrationFiles({ migrationsFolder: PG_MIGRATIONS });
	const splitIndex = migrations.findIndex((migration) =>
		migration.sql.some((statement) =>
			statement.includes("tedi_approval_requests_00_sync_payload_fields"),
		),
	);
	expect(splitIndex).toBeGreaterThan(0);
	for (const migration of migrations.slice(0, splitIndex))
		for (const ddl of migration.sql) await engine.exec(ddl);

	await db.insert(coreTable(db, organizations)).values([
		{ id: ORG, name: ORG, slug: ORG },
		{ id: OTHER_ORG, name: OTHER_ORG, slug: OTHER_ORG },
	]);
	await db.insert(coreTable(db, tedis)).values([
		{
			id: "tedi",
			organizationId: ORG,
			name: "tedi",
			slug: "tedi",
			scope: "organization",
		},
		{
			id: "other-tedi",
			organizationId: OTHER_ORG,
			name: "other",
			slug: "other",
			scope: "organization",
		},
	]);

	const now = Date.now();
	const at = (ago: number) => new Date(now - ago).toISOString();
	const rows: string[] = [];
	const add = (
		id: string,
		row: {
			org?: string;
			tedi?: string;
			actionType?: string;
			status?: string;
			expiresAt?: string;
			payload?: Record<string, unknown>;
		} = {},
	) => {
		const status = row.status ?? "approved";
		rows.push(
			`('${id}', '${row.tedi ?? ((row.org ?? ORG) === ORG ? "tedi" : "other-tedi")}', '${row.org ?? ORG}', '${row.actionType ?? "custom"}', 'Example', $$${JSON.stringify(row.payload ?? {})}$$::jsonb, '${status}', '${at(30 * DAY)}', '${row.expiresAt ?? at(29 * DAY)}', ${status === "pending" ? "NULL" : `'${at(29 * DAY)}'`})`,
		);
	};
	const call = (
		execution: Record<string, JsonValue> | null,
		extra: Record<string, JsonValue> = {},
	): Record<string, JsonValue> => ({
		kind: "mcp_tool_call",
		target: { transport: "rpc", endpoint: ENDPOINT },
		args: { dryRun: false },
		...(execution ? { execution } : {}),
		...extra,
	});
	const toolCall = (
		id: string,
		payload: Record<string, unknown>,
		row: { org?: string; status?: string; expiresAt?: string } = {},
	) =>
		add(id, {
			actionType: "mcp.tool_call",
			expiresAt: at(-DAY),
			payload,
			...row,
		});

	// Phase A, before the trigger and indexes land: every derived column is
	// populated by the migration's backfill, as for requests that already
	// existed when the migration ran. Settled history makes up most rows,
	// including payloads with no execution state or missing fields.
	for (let i = 0; i < 400; i++)
		add(`history-${i}`, {
			org: i % 5 ? ORG : OTHER_ORG,
			status: ["approved", "rejected", "expired", "cancelled"][i % 4],
			actionType: i % 3 ? "custom" : "bash_exec",
		});
	for (let i = 0; i < 300; i++)
		toolCall(
			`ran-${i}`,
			call({ status: "executed", startedAt: at(20 * DAY) }),
			{
				org: i % 6 ? ORG : OTHER_ORG,
				expiresAt: i % 10 ? at(19 * DAY) : at(-DAY),
			},
		);
	for (let i = 0; i < 12; i++)
		add(`pending-expired-${i}`, {
			org: i % 3 ? ORG : OTHER_ORG,
			status: "pending",
			expiresAt: at((i + 1) * HOUR),
		});
	for (let i = 0; i < 9; i++)
		add(`pending-open-${i}`, {
			org: i % 3 ? ORG : OTHER_ORG,
			status: "pending",
			expiresAt: at(-(i + 1) * HOUR),
			...(i % 2 ? { actionType: "mcp.tool_call", payload: call(null) } : {}),
		});
	add("expired-long-ago", { status: "expired", expiresAt: at(DAY) });
	add("rejected-past-window", { status: "rejected", expiresAt: at(DAY) });
	// An approved tool call that never queued a run has no execution object.
	toolCall("legacy-never-ran", call(null));

	const queued = (nextAttemptAt: string) => ({
		status: "queued",
		startedAt: at(2 * HOUR),
		nextAttemptAt,
	});
	const running = (startedAt: string) => ({
		status: "running",
		startedAt,
		nextAttemptAt: at(3 * HOUR),
	});
	const failed = (error: string) => ({
		status: "failed",
		startedAt: at(2 * HOUR),
		error,
	});
	const stale = at(STALE_OWNER_TOOL_RUN_MS + HOUR);
	toolCall("queued-due-1h", call(queued(at(HOUR))));
	toolCall("queued-due-2h-other-org", call(queued(at(2 * HOUR))), {
		org: OTHER_ORG,
	});
	const tie = at(90 * 60_000);
	toolCall("queued-tie-b", call(queued(tie)));
	toolCall("queued-tie-a", call(queued(tie)));
	toolCall("queued-not-due", call(queued(at(-HOUR))));
	toolCall("queued-consumed", call(queued(at(HOUR)), { consumedAt: at(HOUR) }));
	toolCall(
		"queued-dismissed",
		call({ ...queued(at(HOUR)), dismissedAt: at(HOUR / 2) }),
	);
	toolCall("queued-other-kind", {
		...call(queued(at(HOUR))),
		kind: "something_else",
	});
	toolCall("queued-window-passed", call(queued(at(HOUR))), {
		expiresAt: at(HOUR / 2),
	});
	toolCall("queued-but-pending", call(queued(at(HOUR))), {
		status: "pending",
	});
	toolCall("queued-but-rejected", call(queued(at(HOUR))), {
		status: "rejected",
	});
	add("queued-other-action", {
		actionType: "custom",
		expiresAt: at(-DAY),
		payload: call(queued(at(HOUR))),
	});
	toolCall("running-fresh", call(running(at(60_000))));
	toolCall("running-stale", call(running(stale)));
	toolCall(
		"running-stale-consumed",
		call(running(stale), { consumedAt: at(HOUR) }),
	);
	toolCall("running-stale-window-passed", call(running(stale)), {
		expiresAt: at(HOUR / 2),
	});
	toolCall("running-stale-dry-run", {
		...call(running(stale), { consumedAt: at(HOUR) }),
		args: { dryRun: true },
	});
	toolCall("running-stale-other-endpoint", {
		...call(running(stale), { consumedAt: at(HOUR) }),
		target: { transport: "rpc", endpoint: "example.other" },
	});
	toolCall("running-stale-mcp-transport", {
		...call(running(stale), { consumedAt: at(HOUR) }),
		target: { transport: "mcp", endpoint: ENDPOINT },
	});
	toolCall(
		"running-stale-dismissed",
		call(
			{ ...running(stale), dismissedAt: at(HOUR) },
			{ consumedAt: at(HOUR) },
		),
	);
	for (let i = 0; i < 6; i++)
		toolCall(
			`failed-transient-${i}`,
			call(
				failed(i % 2 ? "SERVICE_UNAVAILABLE: busy" : "the gateway timed out"),
				{
					consumedAt: at(HOUR),
					...(i % 3 ? { transientRetries: i } : {}),
				},
			),
			{ org: i % 2 ? ORG : OTHER_ORG },
		);
	toolCall(
		"failed-transient-exhausted",
		call(failed("SERVICE_UNAVAILABLE"), { transientRetries: 30 }),
	);
	toolCall("failed-refused", call(failed("FORBIDDEN: scope required")));
	toolCall("failed-transient-window-passed", call(failed("timed out")), {
		expiresAt: at(HOUR / 2),
	});
	toolCall(
		"failed-transient-dismissed",
		call({ ...failed("timed out"), dismissedAt: at(HOUR) }),
	);
	for (let i = 0; i < 40; i++)
		toolCall(`failed-old-${i}`, call(failed("timed out")), {
			org: i % 4 ? ORG : OTHER_ORG,
			expiresAt: at((i + 2) * DAY),
		});

	for (let start = 0; start < rows.length; start += 200)
		await engine.exec(
			`INSERT INTO tedi_approval_requests
				(id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at, resolved_at)
				VALUES ${rows.slice(start, start + 200).join(",\n")}`,
		);

	// The deployed migration backfills the derived columns, installs the
	// trigger and creates the partial indexes.
	for (const migration of migrations.slice(splitIndex))
		for (const ddl of migration.sql) await engine.exec(ddl);

	// Phase B: rows created after the trigger keep the columns in sync.
	const table = coreTable(db, tediApprovalRequests);
	const insert = (row: {
		id: string;
		org?: string;
		status?: ApprovalStatus;
		expiresAt?: string;
		payload: Record<string, JsonValue>;
	}) =>
		db.insert(table).values({
			id: row.id,
			tediId: (row.org ?? ORG) === ORG ? "tedi" : "other-tedi",
			orgId: row.org ?? ORG,
			actionType: "mcp.tool_call",
			description: "New",
			status: row.status ?? "approved",
			createdAt: at(30 * DAY),
			expiresAt: row.expiresAt ?? at(-DAY),
			payload: row.payload,
		});
	await insert({
		id: "new-running-stale",
		payload: call(running(stale)),
	});
	await insert({
		id: "new-queued-due",
		payload: call(queued(at(30 * 60_000))),
	});
	await insert({
		id: "new-executed",
		payload: call(
			{ status: "executed", startedAt: at(2 * HOUR) },
			{ consumedAt: at(HOUR) },
		),
	});
	await insert({
		id: "new-failed-transient",
		org: OTHER_ORG,
		payload: call(
			{
				status: "failed",
				startedAt: at(2 * HOUR),
				error: "the gateway timed out",
			},
			{ consumedAt: at(HOUR), transientRetries: 1 },
		),
	});
	return { db, engine, close, at, now };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** The statement Drizzle sent, captured for EXPLAIN. */
function capture(engine: Fixture["engine"]) {
	const captured: { sql: string; params: unknown[] }[] = [];
	const query = engine.query.bind(engine);
	engine.query = (async (
		statement: string,
		params?: unknown[],
		options?: unknown,
	) => {
		if (
			typeof statement === "string" &&
			!statement.startsWith("EXPLAIN") &&
			statement.includes('"tedi_approval_requests"')
		)
			captured.push({ sql: statement, params: params ?? [] });
		return query(statement, params as never, options as never);
	}) as typeof engine.query;
	return captured;
}

async function explain(
	engine: Fixture["engine"],
	options: string,
	sql: string,
	params: unknown[],
) {
	return (
		await engine.query<{ "QUERY PLAN": string }>(
			`EXPLAIN (${options}) ${sql}`,
			params as never,
		)
	).rows
		.map((row) => row["QUERY PLAN"])
		.join("\n");
}

/** ANALYZE runs the statement, so updates are explained inside a rolled-back transaction. */
async function explainAnalyzing(
	engine: Fixture["engine"],
	statement: { sql: string; params: unknown[] },
) {
	await engine.exec("BEGIN");
	try {
		return await explain(engine, "ANALYZE", statement.sql, statement.params);
	} finally {
		await engine.exec("ROLLBACK");
	}
}

/** Rows a plan node read: what it returned plus what its filter discarded. */
function rowsVisited(plan: string) {
	const filtered = [...plan.matchAll(/Rows Removed by Filter: (\d+)/g)].reduce(
		(total, match) => total + Number(match[1]),
		0,
	);
	const scanned = plan.match(
		/(?:Seq Scan|Index Scan|Index Only Scan|Bitmap Heap Scan) on tedi_approval_requests[\s\S]*?actual time=[\d.]+ \.\.[\d.]+ rows=(\d+)/,
	);
	return Number(scanned?.[1] ?? 0) + filtered;
}

const ids = async (
	engine: Fixture["engine"],
	sql: string,
	...params: unknown[]
) =>
	(await engine.query<{ id: string }>(sql, params as never)).rows.map(
		(row) => row.id,
	);

const snapshot = async (engine: Fixture["engine"]) =>
	new Map(
		(
			await engine.query<{ id: string; row: string }>(
				"SELECT id, (id || '|' || status || '|' || coalesce(resolved_at, '') || '|' || coalesce(resolved_by, '') || '|' || coalesce(resolution, '') || '|' || payload::text) AS row FROM tedi_approval_requests",
			)
		).rows.map((row) => [row.id, row.row]),
	);

const changed = (before: Map<string, string>, after: Map<string, string>) =>
	[...after]
		.filter(([id, row]) => before.get(id) !== row)
		.map(([id]) => id)
		.sort();

it("sweeps approval runs through the deployed partial indexes with the same eligibility and order as the JSON scan", async () => {
	const { db, engine, close, at } = await fixture();
	try {
		const derived = (
			await engine.query<Record<string, unknown>>(
				"SELECT id, execution_status, execution_dismissed_at, consumed_at FROM tedi_approval_requests WHERE id IN ('legacy-never-ran', 'queued-due-1h', 'running-stale-consumed', 'new-running-stale', 'new-executed') ORDER BY id",
			)
		).rows;
		// Backfilled legacy rows and trigger-written new rows expose the same
		// derived state, including NULL for missing execution/consumption.
		expect(derived).toEqual([
			{
				id: "legacy-never-ran",
				execution_status: null,
				execution_dismissed_at: null,
				consumed_at: null,
			},
			{
				id: "new-executed",
				execution_status: "executed",
				execution_dismissed_at: null,
				consumed_at: at(HOUR),
			},
			{
				id: "new-running-stale",
				execution_status: "running",
				execution_dismissed_at: null,
				consumed_at: null,
			},
			{
				id: "queued-due-1h",
				execution_status: "queued",
				execution_dismissed_at: null,
				consumed_at: null,
			},
			{
				id: "running-stale-consumed",
				execution_status: "running",
				execution_dismissed_at: null,
				consumed_at: at(HOUR),
			},
		]);

		const captured = capture(engine);
		const now = at(0);
		const staleBefore = at(STALE_OWNER_TOOL_RUN_MS);
		const expectedDue = await ids(engine, LEGACY_DUE, staleBefore, now, 100);
		expect(expectedDue).toEqual([
			"new-running-stale",
			"running-stale",
			"running-stale-window-passed",
			"queued-due-2h-other-org",
			"queued-tie-a",
			"queued-tie-b",
			"queued-due-1h",
			"queued-window-passed",
			"new-queued-due",
		]);

		// Equivalent eligibility and ordering for both cohorts, on every limit.
		for (const limit of [1, 3, 9, 100]) {
			captured.length = 0;
			const rows = await listDueOwnerToolApprovals(db, now, limit);
			expect(rows.map((row) => row.id)).toEqual(expectedDue.slice(0, limit));
			expect(captured).toHaveLength(1);
			const plan = await explainAnalyzing(engine, captured[0]!);
			expect(plan).not.toMatch(/Seq Scan on tedi_approval_requests/);
			expect(plan).toMatch(new RegExp(`${RUNS}|${UNCONSUMED}`));
			const legacyPlan = await explainAnalyzing(engine, {
				sql: LEGACY_DUE,
				params: [staleBefore, now, limit],
			});
			// JSON-predicate form: the run-state indexes cannot serve it, so the
			// planner falls back to reading every approved request.
			expect(legacyPlan).not.toMatch(new RegExp(`${RUNS}|${UNCONSUMED}`));
			expect(rowsVisited(plan)).toBeLessThan(rowsVisited(legacyPlan));
			// The same parameterized statement plans generically on the index.
			expect(
				await explain(
					engine,
					"GENERIC_PLAN",
					captured[0]!.sql,
					captured[0]!.params,
				),
			).toMatch(new RegExp(`${RUNS}|${UNCONSUMED}`));
		}

		// An empty queue takes the same plan and visits nothing.
		captured.length = 0;
		expect(
			await listDueOwnerToolApprovals(db, "1970-01-01T00:00:00.000Z"),
		).toEqual([]);
		const emptyPlan = await explainAnalyzing(engine, captured[0]!);
		expect(emptyPlan).not.toMatch(/Seq Scan on tedi_approval_requests/);
		expect(emptyPlan).toMatch(new RegExp(`${RUNS}|${UNCONSUMED}`));
		const legacyEmpty = await explainAnalyzing(engine, {
			sql: LEGACY_DUE,
			params: ["1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z", 100],
		});
		expect(rowsVisited(emptyPlan)).toBeLessThan(rowsVisited(legacyEmpty));

		// Expiry: the same pending rows, through the pending index.
		const expectedExpired = await ids(engine, LEGACY_EXPIRE, now);
		expect(expectedExpired).toHaveLength(12);
		captured.length = 0;
		let before = await snapshot(engine);
		expect(await expireStaleApprovals(db)).toBe(12);
		expect(changed(before, await snapshot(engine))).toEqual(
			[...expectedExpired].sort(),
		);
		const expirePlan = await explainAnalyzing(engine, captured.at(-1)!);
		expect(expirePlan).toContain(PENDING);
		expect(expirePlan).not.toMatch(/Seq Scan on tedi_approval_requests/);
		expect(
			await explain(
				engine,
				"GENERIC_PLAN",
				captured.at(-1)!.sql,
				captured.at(-1)!.params,
			),
		).toContain(PENDING);
		expect(await expireStaleApprovals(db)).toBe(0);

		// Stale consumed runs fail through the open-execution index.
		const expectedFailed = (
			await ids(engine, LEGACY_FAIL_CONSUMED, staleBefore)
		).sort();
		expect(expectedFailed).toEqual([
			"running-stale-consumed",
			"running-stale-dry-run",
			"running-stale-mcp-transport",
			"running-stale-other-endpoint",
		]);
		captured.length = 0;
		before = await snapshot(engine);
		expect(await failConsumedStaleOwnerToolRuns(db, { now, staleBefore })).toBe(
			4,
		);
		expect(changed(before, await snapshot(engine))).toEqual(expectedFailed);
		const failPlan = await explainAnalyzing(engine, captured.at(-1)!);
		expect(failPlan).toContain(RUNS);
		expect(failPlan).not.toMatch(/Seq Scan on tedi_approval_requests/);
		expect(
			await explain(
				engine,
				"GENERIC_PLAN",
				captured.at(-1)!.sql,
				captured.at(-1)!.params,
			),
		).toContain(RUNS);

		// Re-queue: same eligible set as the JSON scan, on both rounds.
		for (let round = 0; round < 2; round++) {
			const expected = (
				await ids(engine, LEGACY_REQUEUE, now, staleBefore, ENDPOINT, 30)
			).sort();
			captured.length = 0;
			before = await snapshot(engine);
			expect(
				await requeueStaleContinuableOwnerToolApprovals(db, {
					now,
					staleBefore,
					endpoints: [ENDPOINT],
				}),
			).toBe(expected.length);
			expect(changed(before, await snapshot(engine))).toEqual(expected);
			const requeuePlan = await explainAnalyzing(engine, captured.at(-1)!);
			expect(requeuePlan).toContain(RUNS);
			expect(requeuePlan).not.toMatch(/Seq Scan on tedi_approval_requests/);
			expect(
				await explain(
					engine,
					"GENERIC_PLAN",
					captured.at(-1)!.sql,
					captured.at(-1)!.params,
				),
			).toContain(RUNS);
			expect(expected).toEqual(
				round === 0
					? [
							...Array.from({ length: 6 }, (_, i) => `failed-transient-${i}`),
							"new-failed-transient",
							"new-running-stale",
							"running-stale",
						]
					: [],
			);
		}

		// A status passed as a parameter still plans against the index
		// predicate: 'approved' uses the run index, anything else cannot.
		const parameterized = (status: string) =>
			explain(
				engine,
				"GENERIC_PLAN",
				"SELECT id FROM tedi_approval_requests WHERE status = $1 AND action_type = 'mcp.tool_call' AND execution_status = 'queued' AND execution_dismissed_at IS NULL",
				[status],
			);
		expect(await parameterized("approved")).toContain(RUNS);
		expect(await parameterized("rejected")).not.toContain(RUNS);
	} finally {
		await close();
	}
}, 60000);
