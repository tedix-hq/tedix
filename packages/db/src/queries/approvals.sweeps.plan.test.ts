import type { DatabaseSync } from "node:sqlite";
import { STALE_OWNER_TOOL_RUN_MS } from "@tedix/api-contract/utils/owner-tool-execution";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	expireStaleApprovals,
	listApprovalRequests,
	listDueOwnerToolApprovals,
	requeueStaleContinuableOwnerToolApprovals,
} from "./approvals";

const PENDING = "idx_approval_requests_pending_expiry";
const RUNS = "idx_approval_requests_open_execution";
const ORG = "org-example";
const OTHER_ORG = "org-other";
const ENDPOINT = "example.purge";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** The three sweeps as they were before they stated an index condition. */
const LEGACY_EXPIRE = `SELECT id FROM tedi_approval_requests
	WHERE status = ?1 AND expires_at < ?2`;
const LEGACY_EXPIRE_ORG = `${LEGACY_EXPIRE} AND org_id = ?3`;
const LEGACY_DUE = `SELECT id FROM tedi_approval_requests
	WHERE action_type = ?1 AND status = ?2
		AND json_extract(payload, '$.kind') = 'mcp_tool_call'
		AND (json_extract(payload, '$.execution.status') = 'queued' OR (json_extract(payload, '$.execution.status') = 'running' AND json_extract(payload, '$.execution.startedAt') < ?3))
		AND json_extract(payload, '$.execution.nextAttemptAt') <= ?4
		AND json_extract(payload, '$.consumedAt') IS NULL
		AND json_extract(payload, '$.execution.dismissedAt') IS NULL
	ORDER BY json_extract(payload, '$.execution.nextAttemptAt'), id LIMIT ?5`;
const LEGACY_REQUEUE = `SELECT id FROM tedi_approval_requests
	WHERE action_type = ?1 AND status = ?2 AND expires_at > ?3
		AND json_extract(payload, '$.kind') = 'mcp_tool_call'
		AND json_extract(payload, '$.target.transport') = 'rpc'
		AND json_extract(payload, '$.target.endpoint') IN (?4)
		AND json_extract(payload, '$.args.dryRun') = 0
		AND ((json_extract(payload, '$.execution.status') = 'running'
				AND json_extract(payload, '$.execution.startedAt') < ?5)
			OR (json_extract(payload, '$.execution.status') = 'failed'
				AND coalesce(json_extract(payload, '$.transientRetries'), 0) < ?6
				AND (instr(json_extract(payload, '$.execution.error'), 'SERVICE_UNAVAILABLE') > 0
					OR instr(json_extract(payload, '$.execution.error'), 'timed out') > 0)))
		AND json_extract(payload, '$.execution.dismissedAt') IS NULL`;

function fixture(withIndexes = true) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const now = Date.now();
	const at = (ago: number) => new Date(now - ago).toISOString();
	const insert = sqlite.prepare(
		"INSERT INTO tedi_approval_requests (id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at, resolved_at) VALUES (?, ?, ?, ?, 'Example', ?, ?, ?, ?, ?)",
	);
	let sequence = 0;
	const add = (
		id: string,
		row: {
			org?: string;
			actionType?: string;
			status?: string;
			expiresAt?: string;
			payload?: Record<string, unknown>;
		},
	) => {
		const status = row.status ?? "approved";
		insert.run(
			id,
			`tedi-${sequence % 7}`,
			row.org ?? ORG,
			row.actionType ?? "custom",
			JSON.stringify(row.payload ?? {}),
			status,
			at(30 * DAY + sequence++ * 1000),
			row.expiresAt ?? at(29 * DAY),
			status === "pending" ? null : at(29 * DAY),
		);
	};
	const call = (
		execution: Record<string, unknown> | null,
		extra: Record<string, unknown> = {},
	) => ({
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

	// History: almost every request was answered or closed long ago.
	for (let i = 0; i < 700; i++)
		add(`history-${i}`, {
			org: i % 5 ? ORG : OTHER_ORG,
			status: ["approved", "rejected", "expired", "cancelled"][i % 4],
			actionType: i % 3 ? "custom" : "bash_exec",
		});
	// Tool calls that ran, most of them in a window long past.
	for (let i = 0; i < 400; i++)
		toolCall(
			`ran-${i}`,
			call({ status: "executed", startedAt: at(20 * DAY) }),
			{
				org: i % 6 ? ORG : OTHER_ORG,
				expiresAt: i % 10 ? at(19 * DAY) : at(-DAY),
			},
		);

	// Pending requests: some past their window, some still open.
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
	// Already closed: the sweep must leave these alone.
	add("expired-long-ago", { status: "expired", expiresAt: at(DAY) });
	add("rejected-past-window", { status: "rejected", expiresAt: at(DAY) });

	// Tool calls waiting for the queue.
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
	// Two runs due at the same instant: the id breaks the tie.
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
	// A due run whose window has passed is still listed: the caller closes it.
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
		call(running(stale), {
			consumedAt: at(HOUR),
		}),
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
	// Failures nobody dismissed stay in the index; they are old and expired.
	for (let i = 0; i < 40; i++)
		toolCall(`failed-old-${i}`, call(failed("timed out")), {
			org: i % 4 ? ORG : OTHER_ORG,
			expiresAt: at((i + 2) * DAY),
		});

	if (!withIndexes) sqlite.exec(`DROP INDEX ${PENDING}; DROP INDEX ${RUNS};`);
	const db = createDbClient(createD1Facade(sqlite));
	return { sqlite, db, at, now };
}

const ids = (
	sqlite: DatabaseSync,
	query: string,
	...params: (string | number)[]
) =>
	sqlite
		.prepare(query)
		.all(...params)
		.map((row) => String(row.id));

const snapshot = (sqlite: DatabaseSync) =>
	new Map(
		sqlite
			.prepare(
				"SELECT id, status, resolved_at, resolved_by, resolution, payload FROM tedi_approval_requests",
			)
			.all()
			.map((row) => [String(row.id), JSON.stringify(row)]),
	);

function changed(before: Map<string, string>, after: Map<string, string>) {
	return [...after]
		.filter(([id, row]) => before.get(id) !== row)
		.map(([id]) => id)
		.sort();
}

describe("approval sweeps", () => {
	it("expires only overdue pending requests", async () => {
		const { sqlite, db } = fixture();
		const expected = ids(
			sqlite,
			LEGACY_EXPIRE,
			"pending",
			new Date().toISOString(),
		);
		expect(expected).toHaveLength(12);
		const before = snapshot(sqlite);
		expect(await expireStaleApprovals(db)).toBe(12);
		expect(changed(before, snapshot(sqlite))).toEqual([...expected].sort());
		expect(
			ids(
				sqlite,
				"SELECT id FROM tedi_approval_requests WHERE status = 'pending' ORDER BY id",
			),
		).toEqual([
			...Array.from({ length: 9 }, (_, i) => `pending-open-${i}`),
			"queued-but-pending",
		]);
		expect(await expireStaleApprovals(db)).toBe(0);
	});

	it("expires one organization's overdue requests and records who resolved them", async () => {
		const { sqlite, db } = fixture();
		const expected = ids(
			sqlite,
			LEGACY_EXPIRE_ORG,
			"pending",
			new Date().toISOString(),
			ORG,
		);
		expect(expected).toHaveLength(8);
		const before = snapshot(sqlite);
		expect(
			await expireStaleApprovals(db, {
				organizationId: ORG,
				resolvedBy: "user-example",
			}),
		).toBe(8);
		expect(changed(before, snapshot(sqlite))).toEqual([...expected].sort());
		expect(
			sqlite
				.prepare(
					"SELECT status, resolved_by, resolution FROM tedi_approval_requests WHERE id = 'pending-expired-1'",
				)
				.get(),
		).toMatchObject({
			status: "expired",
			resolved_by: "user-example",
		});
	});

	it("lists due tool calls in execution order up to the requested limit", async () => {
		const { sqlite, db, at } = fixture();
		const now = at(0);
		const staleBefore = new Date(
			Date.parse(now) - STALE_OWNER_TOOL_RUN_MS,
		).toISOString();
		const legacy = (limit: number) =>
			ids(
				sqlite,
				LEGACY_DUE,
				"mcp.tool_call",
				"approved",
				staleBefore,
				now,
				limit,
			);
		expect(legacy(100)).toEqual([
			"running-stale",
			"running-stale-window-passed",
			"queued-due-2h-other-org",
			"queued-tie-a",
			"queued-tie-b",
			"queued-due-1h",
			"queued-window-passed",
		]);
		for (const limit of [1, 3, 5, 100]) {
			const rows = await listDueOwnerToolApprovals(db, now, limit);
			expect(rows.map((row) => row.id)).toEqual(legacy(limit));
		}
		const [first] = await listDueOwnerToolApprovals(db, now, 1);
		expect(first).toMatchObject({
			id: "running-stale",
			orgId: ORG,
			actionType: "mcp.tool_call",
			status: "approved",
			payload: { kind: "mcp_tool_call", execution: { status: "running" } },
		});
		// Nothing is due an hour before the earliest attempt time.
		expect(await listDueOwnerToolApprovals(db, at(4 * HOUR))).toEqual([]);
	});

	it("re-queues interrupted tool calls and eligible transient failures once", async () => {
		const { sqlite, db, at } = fixture();
		const now = at(0);
		const staleBefore = at(STALE_OWNER_TOOL_RUN_MS);
		for (let round = 0; round < 2; round++) {
			const expected = ids(
				sqlite,
				LEGACY_REQUEUE,
				"mcp.tool_call",
				"approved",
				now,
				ENDPOINT,
				staleBefore,
				30,
			).sort();
			const before = snapshot(sqlite);
			expect(
				await requeueStaleContinuableOwnerToolApprovals(db, {
					now,
					staleBefore,
					endpoints: [ENDPOINT],
				}),
			).toBe(expected.length);
			expect(changed(before, snapshot(sqlite))).toEqual(expected);
			// Two stale runs and six transient failures, then nothing.
			expect(expected).toEqual(
				round === 0
					? [
							...Array.from({ length: 6 }, (_, i) => `failed-transient-${i}`),
							"running-stale",
							"running-stale-consumed",
						]
					: [],
			);
		}
		expect(
			sqlite
				.prepare(
					"SELECT json_extract(payload, '$.execution.status') AS status, json_extract(payload, '$.consumedAt') AS consumed, json_extract(payload, '$.transientRetries') AS retries FROM tedi_approval_requests WHERE id = 'failed-transient-2'",
				)
				.get(),
		).toEqual({ status: "queued", consumed: null, retries: 3 });
	});

	it("reports totals beyond the page for pending and attention lists", async () => {
		const { db } = fixture();
		const pending = await listApprovalRequests(db, {
			orgId: ORG,
			status: "pending",
			limit: 5,
		});
		expect(pending.total).toBeGreaterThan(pending.data.length);
		const attention = await listApprovalRequests(db, {
			orgId: ORG,
			executionAttentionOnly: true,
			limit: 5,
		});
		expect(attention.total).toBeGreaterThan(attention.data.length);
	});
});

it("answers the same on a database that does not have the indexes yet", async () => {
	const { sqlite, db, at } = fixture(false);
	const now = at(0);
	const staleBefore = at(STALE_OWNER_TOOL_RUN_MS);
	const due = ids(
		sqlite,
		LEGACY_DUE,
		"mcp.tool_call",
		"approved",
		staleBefore,
		now,
		100,
	);
	expect(
		(await listDueOwnerToolApprovals(db, now)).map((row) => row.id),
	).toEqual(due);
	const requeue = ids(
		sqlite,
		LEGACY_REQUEUE,
		"mcp.tool_call",
		"approved",
		now,
		ENDPOINT,
		staleBefore,
		30,
	);
	expect(requeue).toHaveLength(8);
	expect(
		await requeueStaleContinuableOwnerToolApprovals(db, {
			now,
			staleBefore,
			endpoints: [ENDPOINT],
		}),
	).toBe(8);
	const expire = ids(
		sqlite,
		LEGACY_EXPIRE,
		"pending",
		new Date().toISOString(),
	);
	expect(await expireStaleApprovals(db)).toBe(expire.length);
});
