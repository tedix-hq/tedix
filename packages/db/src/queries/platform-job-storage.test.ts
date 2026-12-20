import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { type TediCallCost, tediCallCosts } from "../schema/tedi-usage";
import {
	billingSettlementCursors,
	billingUsageCharges,
	billingUsageQuarantines,
} from "../schema/billing-usage";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { recordBillingUsageQuarantines } from "./billing/usage-quarantines";
import {
	advanceGatewayLogIngestionCursor,
	getGatewayLogIngestionCursor,
} from "./gateway-log-ingestion";
import { listUnrecordedProviderUsageCalls } from "./unrecorded-provider-usage";
import {
	commitUnsettledBillableGatewayScan,
	scanUnsettledBillableGatewayCalls,
} from "./unsettled-gateway-calls";

async function store() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example')",
	);
	return fixture;
}

const settlementTables = [
	tediCallCosts,
	billingUsageCharges,
	billingUsageQuarantines,
	billingSettlementCursors,
];

interface CallRow {
	id: string;
	snapshotAt?: string;
	orgId?: string | null;
	reservation?: string | null;
	success?: number;
	dataQuality?: string;
	cost?: number;
	usageKind?: string | null;
	usageUnit?: string | null;
	usageQuantity?: number | null;
}

/** A reserved, successful, attributed token call unless the row says otherwise. */
function insertCall(engine: PostgresTestEngine, row: CallRow) {
	return engine.query(
		`INSERT INTO tedi_call_costs (id, gateway_log_id, gateway_id, org_id, billing_reservation_id, snapshot_at, model, provider, success, data_quality, input_tokens, total_tokens, estimated_cost_usd, usage_kind, usage_unit, usage_quantity) VALUES ($1, $2, 'gateway', $3, $4, $5, 'model', 'workers-ai', $6, $7, 100, 100, $8, $9, $10, $11)`,
		[
			row.id,
			row.id,
			row.orgId === undefined ? "org" : row.orgId,
			row.reservation === undefined ? "reservation" : row.reservation,
			row.snapshotAt ?? "2020-01-01",
			row.success !== 0,
			row.dataQuality ?? "ok",
			row.cost ?? 0,
			row.usageKind ?? null,
			row.usageUnit ?? null,
			row.usageQuantity ?? null,
		],
	);
}

const ids = (calls: Array<{ call: TediCallCost }>) =>
	calls.map(({ call }) => call.gatewayLogId);

it("watermarks settlement in bounded windows, includes late rows and rejects stale commits", async () => {
	const { db, engine } = await store();
	const insert = (id: string, reservation?: string | null) =>
		insertCall(engine, { id, reservation });
	const at = "2026-10-22T00:00:00.000Z";
	const read = (now = at) =>
		scanUnsettledBillableGatewayCalls(db, { limit: 2, now, scanWindow: 3 });
	const commit = (scan: Awaited<ReturnType<typeof read>>, now = at) =>
		commitUnsettledBillableGatewayScan(db, scan, { failedRowids: [], now });
	await insert("held-1");
	// A call without a reservation or wallet hold is never settled.
	await insert("unreserved", null);
	const first = await read();
	expect(first.mode).toBe("full");
	expect(ids(first.calls)).toEqual(["held-1"]);
	await recordBillingUsageQuarantines(
		db,
		first.calls.map(({ call }) => ({
			gatewayLogId: call.gatewayLogId,
			organizationId: call.orgId,
			reason: "invalid_attribution",
			sourceSnapshotAt: call.snapshotAt,
			createdAt: at,
		})),
	);
	expect(await commit(first)).toBe(true);
	await insert("late");
	const late = await read();
	expect(late.mode).toBe("incremental");
	expect(ids(late.calls)).toEqual(["late"]);
	expect(await commit(late)).toBe(true);
	expect(await commit(late)).toBe(false);
	for (let i = 0; i < 8; i++) await insert(`unreserved-${i}`, null);
	const window = await read();
	expect(window.throughRowid - window.expected!.afterRowid).toBe(3);
	expect(window.moreAbove).toBe(true);
	expect(window.calls).toEqual([]);
	expect((await read("2026-10-23T00:00:00.000Z")).mode).toBe("incremental");
	// Historical recovery uses bounded pages without delaying new calls.
	await insert("another-held");
	const recoveredAt = "2026-10-30T00:00:00.000Z";
	const recovered = new Set<string>();
	for (let page = 0; page < 8; page++) {
		if (page === 3) await insert("new-during-backstop");
		const scan = await read(recoveredAt);
		if (scan.backstop)
			expect(
				scan.backstop.throughRowid - (scan.backstop.expected?.afterRowid ?? 0),
			).toBeLessThanOrEqual(3);
		if (page === 3) {
			expect(ids(scan.currentCalls ?? [])).toContain("new-during-backstop");
			expect(scan.backstop?.moreAbove).toBe(true);
		}
		for (const id of ids(scan.calls)) recovered.add(id);
		expect(await commit(scan, recoveredAt)).toBe(true);
	}
	expect([...recovered].sort()).toEqual([
		"another-held",
		"late",
		"new-during-backstop",
	]);
});

it("seeks the bounded rowid range for D1 settlement reads", async () => {
	using sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(...settlementTables));
	let query = "";
	const db = createDbClient(
		createD1Facade(sqlite, {
			onPrepare: (sql) => {
				if (/as "call_rowid"/i.test(sql) && /\browid\s*>/i.test(sql))
					query = sql;
			},
		}),
	);
	await scanUnsettledBillableGatewayCalls(db, {
		limit: 2,
		now: "2026-10-22T00:00:00.000Z",
		scanWindow: 3,
	});
	// The incremental read seeks the rowid range instead of scanning history.
	const plan = sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(2, 3, 2)
		.map((row) => String(row.detail));
	expect(plan).toEqual(
		expect.arrayContaining([
			expect.stringMatching(
				/SEARCH tedi_call_costs USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/,
			),
		]),
	);
	expect(
		plan.some((detail) => /TEMP B-TREE|SCAN tedi_call_costs/.test(detail)),
	).toBe(false);
});

it.each([false, true])(
	"advances a bounded queue of unpriced holds without changing source evidence or reservations (units=%s)",
	async (units) => {
		const { engine, db } = await store();
		await engine.exec(
			`INSERT INTO billing_plan_versions (id, plan_key, version, name, max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task, effective_at) VALUES ('plan','fixture',1,'Fixture',1,1,1,'2026-09-01');
			INSERT INTO billing_usage_reservations (id, organization_id, plan_version_id, source, provider, model, period_start, period_end, idempotency_key, expires_at, estimated_charge_micros, created_at, updated_at) VALUES ('reservation', 'org', 'plan', 'kernel', 'workers-ai', 'model', '2026-09-01', '2026-10-01', 'reservation', '2026-09-30', 123, '2026-09-01', '2026-09-01')`,
		);
		for (const [id, dataQuality, snapshotAt] of [
			["held", "quarantined_no_pricing", "2026-09-01"],
			["valid", "ok", "2026-09-02"],
		] as const) {
			await insertCall(engine, {
				id,
				dataQuality,
				snapshotAt,
				orgId: units ? null : "org",
				...(units && {
					usageKind: "voice_tts",
					usageUnit: "characters",
					usageQuantity: 42,
				}),
			});
		}
		const rows = async (table: string) =>
			(await engine.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
		const sourceBefore = await rows("tedi_call_costs");
		const reservationsBefore = await rows("billing_usage_reservations");
		const read = async () =>
			units
				? (await listUnrecordedProviderUsageCalls(db, 1)).map(
						(call) => call.gatewayLogId,
					)
				: ids(
						(
							await scanUnsettledBillableGatewayCalls(db, {
								limit: 1,
								now: "2026-09-20",
							})
						).calls,
					);
		expect(await read()).toEqual(["held"]);
		const hold = {
			gatewayLogId: "held",
			organizationId: units ? null : "org",
			reason: "unpriced_usage" as const,
			sourceSnapshotAt: "2026-09-01",
			createdAt: "2026-09-20",
			metadata: { billingReservationId: "reservation" },
		};
		expect(await recordBillingUsageQuarantines(db, [hold])).toBe(1);
		expect(await recordBillingUsageQuarantines(db, [hold])).toBe(0);
		expect(await read()).toEqual(["valid"]);
		expect(await rows("tedi_call_costs")).toEqual(sourceBefore);
		expect(await rows("billing_usage_reservations")).toEqual(
			reservationsBefore,
		);
		expect(await rows("billing_usage_charges")).toEqual([]);
		expect(await rows("billing_provider_usage")).toEqual([]);
	},
);

describe("unsettled gateway call watermark", () => {
	const LIMIT = 6;
	const SCAN_WINDOW = 10;
	const SWEEP_MS = 5 * 60 * 60 * 1_000;

	/**
	 * One ledger history, applied tick by tick: billable rows, rows that are
	 * not this queue's (no reservation, provider units, failed, unattributed),
	 * late Gateway rows whose snapshot predates everything settled so far, and
	 * calls whose settlement fails transiently a given number of times.
	 */
	function history(tick: number): Array<CallRow & { failures?: number }> {
		if (tick >= 12) return [];
		const rows: Array<CallRow & { failures?: number }> = [];
		for (let i = 0; i < 4; i++) {
			rows.push({
				id: `t${tick}-${i}`,
				snapshotAt: `2026-09-${String(10 + tick).padStart(2, "0")}T00:0${i}:00Z`,
				cost: tick * 10 + i + 0.25,
				failures: i === 1 && tick % 3 === 0 ? 1 : i === 2 && tick === 4 ? 4 : 0,
			});
		}
		rows.push(
			{ id: `t${tick}-noreserve`, cost: 9, reservation: null },
			{ id: `t${tick}-units`, cost: 9, usageKind: "voice_tts" },
			{ id: `t${tick}-failed`, cost: 9, success: 0 },
			{ id: `t${tick}-unattributed`, cost: 9, orgId: null },
		);
		if (tick % 4 === 2) {
			rows.push({
				id: `t${tick}-late`,
				snapshotAt: "2026-08-01T00:00:00Z",
				cost: 0.5,
			});
		}
		return rows;
	}

	/** A ledger plus a settlement tick that records each scan's window. */
	async function ledger() {
		const { engine, db } = await store();
		const failuresLeft = new Map<string, number>();
		const windows: Array<{ mode: string; after: number; through: number }> = [];
		const insert = async (tick: number) => {
			for (const row of history(tick)) {
				failuresLeft.set(row.id, row.failures ?? 0);
				await insertCall(engine, row);
			}
		};
		/** Settle one call: a transient failure leaves no row, success is durable. */
		const settle = async (call: TediCallCost, now: string) => {
			const left = failuresLeft.get(call.gatewayLogId) ?? 0;
			if (left > 0) {
				failuresLeft.set(call.gatewayLogId, left - 1);
				return false;
			}
			await engine.query(
				"INSERT INTO billing_usage_quarantines (id, gateway_log_id, organization_id, reason, source_snapshot_at, metadata, created_at) VALUES ($1, $2, 'org', 'unpriced_usage', $3, '{}', $4)",
				[`q-${call.gatewayLogId}`, call.gatewayLogId, call.snapshotAt, now],
			);
			return true;
		};
		const tick = async (hour: number) => {
			const now = new Date(Date.UTC(2026, 9, 1, hour)).toISOString();
			const scan = await scanUnsettledBillableGatewayCalls(db, {
				limit: LIMIT,
				now,
				scanWindow: SCAN_WINDOW,
				fullSweepMs: SWEEP_MS,
			});
			windows.push({
				mode: scan.mode,
				after: scan.expected?.afterRowid ?? 0,
				through: scan.throughRowid,
			});
			const failedRowids: number[] = [];
			for (const { call, rowid } of scan.calls)
				if (!(await settle(call, now))) failedRowids.push(rowid);
			await commitUnsettledBillableGatewayScan(db, scan, {
				failedRowids,
				now,
				scanWindow: SCAN_WINDOW,
			});
		};
		const settled = async () =>
			(
				await engine.query<{ calls: number; cost: number; ids: string }>(
					"SELECT count(*)::int AS calls, round(sum(c.estimated_cost_usd)::numeric, 6)::double precision AS cost, string_agg(c.gateway_log_id, ',' ORDER BY c.gateway_log_id COLLATE \"C\") AS ids FROM billing_usage_quarantines q JOIN tedi_call_costs c ON c.gateway_log_id = q.gateway_log_id",
				)
			).rows[0]!;
		return { insert, tick, settled, windows };
	}

	it("settles every billable call within the watermark window", async () => {
		const l = await ledger();
		for (let t = 0; t < 60; t++) {
			await l.insert(t);
			await l.tick(t);
		}
		const expectedIds = Array.from({ length: 12 }, (_, tick) => [
			...Array.from({ length: 4 }, (_, call) => `t${tick}-${call}`),
			...(tick % 4 === 2 ? [`t${tick}-late`] : []),
		]).flat();
		expect(await l.settled()).toMatchObject({
			calls: 51,
			cost: 2725.5,
			ids: expectedIds.sort().join(","),
		});
		// The watermark carried the ticks while rows were still arriving, and
		// no incremental read walked more than its window.
		const incremental = l.windows.filter((w) => w.mode === "incremental");
		expect(
			l.windows.slice(1, 12).filter((w) => w.mode === "incremental").length,
		).toBeGreaterThanOrEqual(6);
		for (const w of incremental)
			expect(w.through - w.after).toBeLessThanOrEqual(SCAN_WINDOW);
	});

	it("retries a one-off transient failure before the next full sweep", async () => {
		const l = await ledger();
		await l.insert(0);
		for (let drain = 0; drain < 3; drain++) await l.tick(0);
		expect(l.windows.filter((w) => w.mode === "full")).toHaveLength(1);
		expect((await l.settled()).ids.split(",")).toContain("t0-1");
	});
});

describe("gateway log cursor CAS", () => {
	const start = {
		gatewayId: "default",
		expected: null,
		lastLogCreatedAt: "2026-09-24T00:00:01.000Z",
		lastLogId: "first",
		updatedAt: "2026-09-24T00:00:02.000Z",
	};

	it("admits one first writer per gateway and isolates another gateway", async () => {
		const { db } = await store();
		const [first, second] = await Promise.all([
			advanceGatewayLogIngestionCursor(db, start),
			advanceGatewayLogIngestionCursor(db, { ...start, lastLogId: "rival" }),
		]);
		expect([first, second].sort()).toEqual([false, true]);
		expect(
			await advanceGatewayLogIngestionCursor(db, {
				...start,
				gatewayId: "test-llm-gateway",
			}),
		).toBe(true);
		expect((await getGatewayLogIngestionCursor(db, "default"))?.lastLogId).toBe(
			first ? "first" : "rival",
		);
	});

	it("rejects stale, regressing, and same-timestamp advances", async () => {
		const { db } = await store();
		expect(await advanceGatewayLogIngestionCursor(db, start)).toBe(true);
		const stale = {
			lastLogCreatedAt: start.lastLogCreatedAt,
			lastLogId: start.lastLogId,
		};
		const current = {
			lastLogCreatedAt: "2026-09-24T00:00:03.000Z",
			lastLogId: "three",
		};
		expect(
			await advanceGatewayLogIngestionCursor(db, {
				...start,
				...current,
				expected: stale,
			}),
		).toBe(true);
		for (const change of [
			{ expected: stale, lastLogCreatedAt: "2026-09-24T00:00:04.000Z" },
			{
				expected: { ...current, lastLogId: "wrong" },
				lastLogCreatedAt: "2026-09-24T00:00:04.000Z",
			},
			{ expected: current, lastLogCreatedAt: current.lastLogCreatedAt },
		]) {
			expect(
				await advanceGatewayLogIngestionCursor(db, {
					...start,
					...change,
					lastLogId: "rejected",
				}),
			).toBe(false);
		}
		expect(await getGatewayLogIngestionCursor(db, "default")).toMatchObject(
			current,
		);
	});
});
