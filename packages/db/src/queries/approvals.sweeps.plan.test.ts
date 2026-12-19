import { expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { expireStaleApprovals } from "./approvals/expire";
import { requeueStaleContinuableOwnerToolApprovals } from "./owner-tool-approvals/sweeps";

const ORG = "org-example";
const ENDPOINT = "example.purge";
const PAST = "2000-01-01T00:00:00.000Z";
const FUTURE = "2100-01-01T00:00:00.000Z";
const NOW = "2026-12-01T00:00:00.000Z";
const EXPIRY_SEEK =
	/SEARCH tedi_approval_requests USING (?:COVERING )?INDEX idx_approval_requests_pending_expiry \(expires_at<\?\)/;
const TENANT_PENDING_SEEK =
	/SEARCH tedi_approval_requests USING (?:COVERING )?INDEX \w+ \(org_id=\? AND status=\?\)/;

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const plans: string[] = [];
	const db = createDbClient(
		createD1Facade(sqlite, {
			onPrepare(query) {
				const params = Array((query.match(/\?/g) ?? []).length).fill(null);
				const rows = sqlite
					.prepare(`EXPLAIN QUERY PLAN ${query}`)
					.all(...params);
				plans.push(rows.map((row) => row.detail).join("\n"));
			},
		}),
	);
	const insert = sqlite.prepare(`INSERT INTO tedi_approval_requests
		(id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at)
		VALUES (?, 'tedi-example', ?, ?, 'Example', ?, ?, ?, ?)`);
	const add = (
		id: string,
		{
			org = ORG,
			actionType = "custom",
			status = "pending",
			expiresAt = PAST,
			payload = {},
		} = {},
	) =>
		insert.run(
			id,
			org,
			actionType,
			JSON.stringify(payload),
			status,
			PAST,
			expiresAt,
		);

	const snapshot = () =>
		sqlite
			.prepare(`SELECT id, status, resolved_at, resolved_by, resolution, payload
				FROM tedi_approval_requests ORDER BY id`)
			.all();
	const changedSince = (before: ReturnType<typeof snapshot>) =>
		snapshot().filter(
			(row, i) => JSON.stringify(row) !== JSON.stringify(before[i]),
		);
	return { db, add, plans, snapshot, changedSince };
}

it("seeks overdue pending approvals for both scoped and global expiry", async () => {
	const { db, add, plans, snapshot, changedSince } = fixture();
	add("local-due");
	add("other-due", { org: "org-other" });
	add("local-open", { expiresAt: FUTURE });
	add("local-rejected", { status: "rejected" });

	const changed = async (
		options?: Parameters<typeof expireStaleApprovals>[1],
	) => {
		const before = snapshot();
		await expireStaleApprovals(db, options);
		return changedSince(before);
	};

	expect(
		await changed({ organizationId: ORG, resolvedBy: "user-example" }),
	).toMatchObject([
		{ id: "local-due", status: "expired", resolved_by: "user-example" },
	]);
	expect(await changed()).toMatchObject([
		{ id: "other-due", status: "expired" },
	]);
	const [scopedPlan, globalPlan] = plans;
	// SQLite can seek directly to the tenant's pending rows for the scoped update.
	expect(scopedPlan).toMatch(TENANT_PENDING_SEEK);
	expect(globalPlan).toMatch(EXPIRY_SEEK);
});

it("seeks live interrupted runs and transient failures without requeuing ineligible calls", async () => {
	const { db, add, plans, snapshot, changedSince } = fixture();
	const running = { status: "running", startedAt: PAST };
	const timedOut = { status: "failed", error: "the gateway timed out" };
	const toolCall = (
		id: string,
		payload: Record<string, unknown>,
		expiresAt = FUTURE,
	) =>
		add(id, {
			actionType: "mcp.tool_call",
			status: "approved",
			expiresAt,
			payload: {
				kind: "mcp_tool_call",
				target: { transport: "rpc", endpoint: ENDPOINT },
				args: { dryRun: false },
				...payload,
			},
		});
	toolCall("interrupted", { execution: running, consumedAt: PAST });
	toolCall("timeout", {
		execution: timedOut,
		consumedAt: PAST,
		transientRetries: 2,
	});
	toolCall("expired", { execution: running }, NOW);
	toolCall("dismissed", { execution: { ...running, dismissedAt: PAST } });
	toolCall("refused", { execution: { status: "failed", error: "FORBIDDEN" } });
	toolCall("wrong-transport", {
		execution: running,
		target: { transport: "mcp", endpoint: ENDPOINT },
	});

	const before = snapshot();
	const requeue = () =>
		requeueStaleContinuableOwnerToolApprovals(db, {
			now: NOW,
			staleBefore: NOW,
			endpoints: [ENDPOINT],
		});
	await requeue();

	const changed = changedSince(before);
	expect(
		changed.map(({ id, payload }) => {
			const { execution, consumedAt, transientRetries } = JSON.parse(
				String(payload),
			);
			return { id, status: execution.status, consumedAt, transientRetries };
		}),
	).toEqual([
		{
			id: "interrupted",
			status: "queued",
			consumedAt: undefined,
			transientRetries: 0,
		},
		{
			id: "timeout",
			status: "queued",
			consumedAt: undefined,
			transientRetries: 3,
		},
	]);
	expect(plans).toEqual([
		expect.stringMatching(
			/SEARCH tedi_approval_requests USING (?:COVERING )?INDEX idx_approval_requests_open_execution \(execution_status=\? AND expires_at>\?\)/,
		),
	]);
	expect(await requeue()).toBe(0);
});
