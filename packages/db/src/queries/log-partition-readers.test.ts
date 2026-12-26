import {
	GOVERNANCE_AUDIT_ACTIONS,
	listGovernanceAuditEvents,
} from "./governance-overview";
import { listHomeOperatorDecisionAuditEvents } from "./home-reflection";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { DbClient } from "../client";
import { postgresClientView } from "../core-store/client";
import { configureLogStore, createLogPartitionClient } from "../log-stores";
import {
	kernelRuntimeEvents as pgKernelRuntimeEvents,
	organizations,
	tediRuntimeEvents as pgTediRuntimeEvents,
	tedis as pgTedis,
} from "../schema-pg/core";
import { auditEvents } from "../schema/audit-events";
import { auditMetadataRefs } from "../schema/audit-metadata-refs";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { logPartition } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { tableDdl } from "../test/schema-ddl";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	listAnalyticsAuditActivityWindow,
	listRecentAnalyticsAuditActivity,
} from "./analytics-audit/activity";
import {
	listAnalyticsExecutionAuditRows,
	listAnalyticsTraceActivity,
} from "./analytics-audit/drilldown";
import { getAnalyticsAppFreshness } from "./analytics-audit/freshness";
import { insertAuditEvent } from "./audit/write";
import { getAuditEventsByResource, searchAuditEvents } from "./audit/search";
import { listTediObservabilityRows } from "./tedi-observability";
import { findKernelRunAssistantReply } from "./kernel-runtime-events/single-run-reads";
import {
	getCachedLogPartition,
	listCachedSealedLogPartitions,
	seedSealedLogPartitions,
} from "./log-partitions";
import { listTediRuntimeEvents } from "./kernel-runtime-events/tedi-reads";
import { listPartitionTediEvents } from "./kernel-runtime-events/partition-reads";

import { listTediRuntimeEventsForRouter } from "./tedi-runtime-events";

const ORG = "org-fictional-lighthouse";
const TEDI = "tedi-example";
const SEALED = {
	id: "2026-01-01",
	state: "sealed",
	fromTs: "2026-01-01",
	toTs: "2026-01-31T23:59:59.999Z",
	createdAt: "2026-01-01",
} satisfies typeof logPartition.$inferInsert;
const ACTIVE_FROM = "2026-02-01";

function store() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		[auditEvents, tediRuntimeEvents, logPartition]
			.flatMap((table) => tableDdl(table, { foreignKeys: false }))
			.join("\n"),
	);
	const binding = createD1Facade(sqlite);
	return {
		sqlite,
		binding,
		db: createLogPartitionClient(binding) as DbClient,
	};
}

async function split<T extends { db: DbClient }>(main: T, view?: DbClient) {
	const old = store();
	const active = store();
	await old.db.insert(logPartition).values(SEALED);
	await active.db.insert(logPartition).values({
		id: ACTIVE_FROM,
		state: "active",
		fromTs: ACTIVE_FROM,
		createdAt: ACTIVE_FROM,
	});
	for (const [source, id, at] of [
		[old, "old", SEALED.fromTs],
		[main, "middle", "2026-01-02"],
		[active, "new", ACTIVE_FROM],
	] as const) {
		await insertAuditEvent(source.db, {
			id,
			organizationId: ORG,
			actorId: TEDI,
			actorType: "tedi",
			action: "mcp.tool.execute",
			resourceType: "mcp_tool",
			resourceId: id,
			occurredAt: new Date(at),
			metadata: {
				appId: "app-example",
				executionId: "execution-example",
				traceId: "trace-example",
			},
		});
	}
	for (const [source, id, at] of [
		[old, "old", SEALED.fromTs],
		[active, "new", ACTIVE_FROM],
	] as const) {
		await source.db.insert(tediRuntimeEvents).values({
			id,
			organizationId: ORG,
			tediId: TEDI,
			kind: "message.completed",
			runtimeBackend: "custom",
			payload: {},
			createdAt: `${at}T00:00:00.000Z`,
		});
	}
	const bindings = {
		LOGS_DB: active.binding,
		LOGS_DB_1: old.binding,
	};
	configureLogStore(main.db, bindings, [], view);
	return { main, old, active, bindings };
}

async function runtimeSplit() {
	const main = await createMigratedPostgres();
	onTestFinished(main.close);
	await main.db.insert(organizations).values([
		{ id: ORG, name: "Lighthouse", slug: "lighthouse" },
		{ id: "org-other", name: "Other", slug: "other" },
	]);
	return split(main, postgresClientView(main.db));
}

describe("partition-aware query callers", () => {
	it("reuses sealed analytics ranges across requests after the active range expires", async () => {
		const { main, active, old, bindings } = await runtimeSplit();
		await active.db.insert(tediRuntimeEvents).values({
			id: "start",
			organizationId: ORG,
			tediId: TEDI,
			conversationId: "session",
			runId: "run",
			kind: "run.started",
			runtimeBackend: "custom",
			createdAt: "2026-02-02",
		});
		const now = Date.now();
		using clock = vi.spyOn(Date, "now").mockReturnValue(now);
		await listAnalyticsAuditActivityWindow(main.db, {
			organizationId: ORG,
			startSeconds: Date.parse(ACTIVE_FROM) / 1000,
			endSeconds: Date.parse("2026-02-03") / 1000,
			limit: 1,
		});

		clock.mockReturnValue(now + 30_001);
		const nextRequest = postgresClientView(main.db);
		configureLogStore(nextRequest, bindings, [], postgresClientView(main.db));
		using oldPrepare = vi.spyOn(old.binding, "prepare");
		using activePrepare = vi.spyOn(active.binding, "prepare");
		for (const filter of [
			{ conversationId: "session", kind: "run.started" as const, limit: 1 },
			{ runId: "run", limit: 100 },
			{ runIds: ["run"], limit: 100 },
		]) {
			const rows = await listTediRuntimeEventsForRouter(nextRequest, {
				organizationId: ORG,
				tediId: TEDI,
				...filter,
				since: ACTIVE_FROM,
				order: "desc",
			});
			expect(rows.map((row) => row.id)).toEqual(["start"]);
		}
		expect(oldPrepare).not.toHaveBeenCalled();
		expect(activePrepare).not.toHaveBeenCalledWith(
			expect.stringContaining('from "log_partition"'),
		);
	});

	it("adopts saved sealed ranges without waking their partition", async () => {
		const { main, old, bindings } = await runtimeSplit();
		seedSealedLogPartitions(
			bindings,
			[{ binding: "LOGS_DB_1", row: SEALED }],
			Date.now() + 60_000,
		);
		using prepare = vi.spyOn(old.binding, "prepare");
		await listTediRuntimeEventsForRouter(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			runId: "run",
			since: ACTIVE_FROM,
		});
		expect(prepare).not.toHaveBeenCalled();
	});

	it("reads recent replies only from main and searches logs for older attempts", async () => {
		const { main, active, old } = await runtimeSplit();
		using clock = vi.spyOn(Date, "now");
		clock.mockReturnValue(Date.parse("2026-01-17T00:00:00Z"));
		const ddl = tableDdl(kernelRuntimeEvents, {
			foreignKeys: false,
			expressionIndexes: true,
		}).join("\n");
		for (const { sqlite } of [active, old]) sqlite.exec(ddl);
		const input = {
			organizationId: ORG,
			conversationId: "conversation",
			runId: "run",
			messageId: "reply",
		};
		const reply = {
			...input,
			id: "answer",
			kind: "message.completed" as const,
			createdAt: "2026-01-02",
			payload: { role: "assistant", content: "Done" },
		};
		await old.db.insert(kernelRuntimeEvents).values(reply);
		using activePrepare = vi.spyOn(active.binding, "prepare");
		using oldPrepare = vi.spyOn(old.binding, "prepare");
		const findReply = (
			notBefore: string,
			selection?: "latest" | "prefer-main",
		) =>
			findKernelRunAssistantReply(main.db, { ...input, notBefore, selection });
		await main.db.insert(pgKernelRuntimeEvents).values({
			...reply,
			id: "main-receipt",
			createdAt: SEALED.fromTs,
		});
		expect(await findReply(SEALED.fromTs, "prefer-main")).toEqual({
			id: "main-receipt",
			createdAt: SEALED.fromTs,
		});
		expect(oldPrepare).not.toHaveBeenCalled();
		expect(activePrepare).not.toHaveBeenCalled();
		expect((await findReply(SEALED.fromTs))?.id).toBe("answer");
		expect(await findReply(reply.createdAt, "prefer-main")).toEqual({
			id: "answer",
			createdAt: "2026-01-02",
		});
		// The unknown sealed range is searched without waiting, then learned.
		await vi.waitFor(() => expect(getCachedLogPartition(old.db)).toBeTruthy());
		expect(activePrepare).not.toHaveBeenCalledWith(
			expect.stringContaining('from "log_partition"'),
		);
		activePrepare.mockClear();
		oldPrepare.mockClear();
		await main.db.insert(pgKernelRuntimeEvents).values({
			...reply,
			id: "recent",
			createdAt: "2026-01-03",
		});
		expect(await findReply("2026-01-03")).toEqual({
			id: "recent",
			createdAt: "2026-01-03",
		});
		expect(activePrepare).not.toHaveBeenCalled();

		await active.db.insert(kernelRuntimeEvents).values({
			...reply,
			id: "active-reply",
			createdAt: ACTIVE_FROM,
		});
		clock.mockReturnValue(Date.parse("2026-03-01T00:00:00Z"));
		expect(await findReply(ACTIVE_FROM)).toEqual({
			id: "active-reply",
			createdAt: ACTIVE_FROM,
		});
		expect(oldPrepare).not.toHaveBeenCalled();
	});

	it("asks a sealed partition once for a reply it does not hold", async () => {
		const { main, active, old, bindings } = await runtimeSplit();
		using clock = vi.spyOn(Date, "now");
		clock.mockReturnValue(Date.parse("2026-03-01T00:00:00Z"));
		const ddl = tableDdl(kernelRuntimeEvents, {
			foreignKeys: false,
			expressionIndexes: true,
		}).join("\n");
		for (const { sqlite } of [active, old]) sqlite.exec(ddl);
		const input = {
			organizationId: ORG,
			conversationId: "conversation",
			runId: "run",
			messageId: "reply",
			notBefore: "2026-01-02",
			selection: "prefer-main" as const,
		};
		const saved = [{ binding: "LOGS_DB_1", row: SEALED }];
		seedSealedLogPartitions(bindings, saved, Date.now() + 60_000);
		using oldPrepare = vi.spyOn(old.binding, "prepare");
		expect(await findKernelRunAssistantReply(main.db, input)).toBeUndefined();
		expect(oldPrepare).toHaveBeenCalledTimes(1);
		expect(await findKernelRunAssistantReply(main.db, input)).toBeUndefined();
		expect(oldPrepare).toHaveBeenCalledTimes(1);

		// A restarted kernel object adopts the saved miss with the range.
		const restarted = {
			LOGS_DB: active.binding,
			LOGS_DB_1: createD1Facade(old.sqlite),
		};
		const nextMain = postgresClientView(main.db);
		configureLogStore(nextMain, restarted, [], postgresClientView(main.db));
		seedSealedLogPartitions(
			restarted,
			listCachedSealedLogPartitions(bindings),
			Date.now() + 60_000,
		);
		using restartedPrepare = vi.spyOn(restarted.LOGS_DB_1, "prepare");
		expect(await findKernelRunAssistantReply(nextMain, input)).toBeUndefined();
		expect(restartedPrepare).not.toHaveBeenCalled();

		// The writer still takes retention copies, so it is read every time.
		await active.db.insert(kernelRuntimeEvents).values({
			organizationId: ORG,
			conversationId: "conversation",
			runId: "run",
			messageId: "reply",
			id: "moved",
			kind: "message.completed",
			createdAt: "2026-01-03",
			payload: { role: "assistant", content: "Done" },
		});
		expect((await findKernelRunAssistantReply(nextMain, input))?.id).toBe(
			"moved",
		);
		// A later attempt asks a different question of the sealed partition.
		await findKernelRunAssistantReply(nextMain, {
			...input,
			notBefore: "2026-01-04",
		});
		expect(restartedPrepare).toHaveBeenCalledTimes(1);
	});

	it("fans unbounded analytics out to historical bindings with tenant filters", async () => {
		const { main } = await runtimeSplit();
		const execution = await listAnalyticsExecutionAuditRows(main.db, {
			organizationId: ORG,
			executionId: "execution-example",
		});
		expect(execution.map((row) => row.resourceId)).toEqual(["old", "new"]);
		await expect(
			listAnalyticsExecutionAuditRows(main.db, {
				organizationId: "org-other",
				executionId: "execution-example",
			}),
		).resolves.toEqual([]);
		const trace = await listAnalyticsTraceActivity(main.db, {
			organizationId: ORG,
			traceId: "trace-example",
		});
		expect(trace.map((row) => row.resourceId)).toEqual([
			"old",
			"middle",
			"new",
		]);
	});

	it("passes date windows to directory pruning for search and analytics", async () => {
		const { main, active } = await runtimeSplit();
		using prepare = vi.spyOn(active.binding, "prepare");
		const startSeconds = Date.parse("2026-01-01") / 1000;
		const endSeconds = Date.parse("2026-01-31") / 1000;
		const rows = await listAnalyticsAuditActivityWindow(main.db, {
			organizationId: ORG,
			startSeconds,
			endSeconds,
			limit: 1,
		});
		expect(rows.map((row) => row.resourceId)).toEqual(["middle"]);
		const freshness = await getAnalyticsAppFreshness(main.db, {
			organizationId: ORG,
			appId: "app-example",
			windowStartSeconds: startSeconds,
			windowEndSeconds: endSeconds,
		});
		expect(freshness.countsRow?.totalEvents).toBe(2);
		prepare.mockClear();
		const page = await searchAuditEvents(main.db, {
			organizationId: ORG,
			startDate: "2026-01-01",
			endDate: "2026-01-31",
			offset: 1,
			limit: 1,
		});
		expect(page.data.map((row) => row.id)).toEqual(["old"]);
		expect(page.total).toBe(2);
		expect(prepare).not.toHaveBeenCalled();
	});

	it("queries cold audit partitions in one batch each without reading their directories", async () => {
		const { main, old, active } = await runtimeSplit();
		const logStores = [old, active];
		const prepares = logStores.map(({ binding }) =>
			vi.spyOn(binding, "prepare"),
		);
		const batches = logStores.map(({ binding }) => vi.spyOn(binding, "batch"));
		const page = await searchAuditEvents(main.db, {
			organizationId: ORG,
			startDate: "2026-01-01",
			limit: 1,
			cursor: { timestamp: ACTIVE_FROM, id: "new" },
		});
		expect(page.data.map((row) => row.id)).toEqual(["middle"]);
		expect(page.total).toBe(3);
		for (const prepare of prepares)
			expect(prepare).not.toHaveBeenCalledWith(
				expect.stringContaining('"log_partition"'),
			);
		for (const batch of batches) expect(batch).toHaveBeenCalledTimes(1);
	});

	it.each([
		["final", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.999Z"],
		["first", "2026-01-01T00:00:00.999Z", "2026-01-01T00:00:00.000Z"],
	])(
		"keeps a cached sealed partition whose %s audit second overlaps",
		async (_edge, partitionTime, searchTime) => {
			const { main, bindings } = await runtimeSplit();
			seedSealedLogPartitions(
				bindings,
				[
					{
						binding: "LOGS_DB_1",
						row: { ...SEALED, fromTs: partitionTime, toTs: partitionTime },
					},
				],
				Date.now() + 60_000,
			);
			const page = await searchAuditEvents(main.db, {
				organizationId: ORG,
				startDate: searchTime,
				endDate: searchTime,
			});
			expect(page.data.map((row) => row.id)).toEqual(["old"]);
			expect(page.total).toBe(1);
		},
	);

	it("merges observability across partitions after checking main ownership", async () => {
		const { main, active } = await runtimeSplit();
		const input = {
			organizationId: ORG,
			tediId: TEDI,
			from: "2026-01-01",
			to: "2026-03-01",
			limit: 2,
		};
		const unowned = await listTediObservabilityRows(main.db, input);
		expect(unowned.auditEvents).toEqual([]);
		await main.db.insert(pgTedis).values({
			runtimeProfileId: "fixture-runtime",
			id: TEDI,
			organizationId: ORG,
			name: "Example",
			slug: "example",
		});
		await main.db.insert(pgTediRuntimeEvents).values({
			id: "middle",
			organizationId: ORG,
			tediId: TEDI,
			kind: "message.completed",
			runtimeBackend: "custom",
			payload: {},
			createdAt: "2026-01-02T00:00:00.000Z",
		});
		const original = active.binding.prepare.bind(active.binding);
		let overloaded = false;
		using prepare = vi
			.spyOn(active.binding, "prepare")
			.mockImplementation((query) => {
				if (
					!overloaded &&
					/^select/i.test(query) &&
					query.includes('from "audit_events"')
				) {
					overloaded = true;
					throw new Error("D1_ERROR: overloaded");
				}
				return original(query);
			});
		const rows = await listTediObservabilityRows(main.db, input);
		expect(overloaded).toBe(true);
		expect(prepare.mock.calls.every(([query]) => !/count\(/i.test(query))).toBe(
			true,
		);
		expect(rows.runtimeEvents.map((row) => row.id)).toEqual(["new", "middle"]);
		expect(rows.auditEvents.map((row) => row.id)).toEqual(["new", "middle"]);
		expect(rows.runtimeTruncated).toBe(true);
		expect(rows.auditTruncated).toBe(true);
		await insertAuditEvent(active.db, {
			id: "foreign-audit",
			organizationId: "org-other",
			actorId: TEDI,
			actorType: "tedi",
			action: "mcp.tool.execute",
			resourceType: "mcp_tool",
			occurredAt: new Date(ACTIVE_FROM),
		});
		const other = await listTediObservabilityRows(main.db, {
			...input,
			organizationId: "org-other",
		});
		expect(other.runtimeEvents).toEqual([]);
		expect(other.auditEvents).toEqual([]);
	});

	it("reads historical dictionary references alongside inline identifiers across partitions", async () => {
		const { main, old, active } = await runtimeSplit();
		// The core store and one logs database have it; the sealed partition does not.
		const ddl = tableDdl(auditMetadataRefs, { foreignKeys: false }).join("\n");
		active.sqlite.exec(ddl);
		await active.db.insert(auditMetadataRefs).values([
			{ organizationId: ORG, ref: "a1", kind: "app", value: "app-example" },
			{
				organizationId: ORG,
				ref: "c1",
				kind: "client",
				value: "client-example",
			},
		]);
		using oldPrepare = vi.spyOn(old.binding, "prepare");
		await insertAuditEvent(main.db, {
			id: "compact",
			organizationId: ORG,
			actorId: TEDI,
			actorType: "tedi",
			action: "mcp.tool.execute",
			resourceType: "mcp_tool",
			resourceId: "compact",
			occurredAt: new Date("2026-02-02"),
			metadata: { _r: { a: "a1", c: "c1" } },
		});
		expect(oldPrepare).not.toHaveBeenCalled();
		const activity = await listRecentAnalyticsAuditActivity(main.db, {
			organizationId: ORG,
			appId: "app-example",
			limit: 10,
		});
		expect(
			activity.map((row) => [row.resourceId, row.appId, row.clientId]),
		).toEqual([
			["compact", "app-example", "client-example"],
			["new", "app-example", null],
			["middle", "app-example", null],
			["old", "app-example", null],
		]);
		const found = await searchAuditEvents(main.db, { organizationId: ORG });
		expect(found.data.map((row) => [row.id, row.metadata?.appId])).toEqual([
			["compact", "app-example"],
			["new", "app-example"],
			["middle", "app-example"],
			["old", "app-example"],
		]);
	});

	it("still fails when a store is broken for another reason", async () => {
		const { main, old } = await runtimeSplit();
		old.sqlite.exec("DROP TABLE audit_events");
		await expect(
			listRecentAnalyticsAuditActivity(main.db, {
				organizationId: ORG,
				limit: 5,
			}),
		).rejects.toThrow();
		await main.engine.exec("DROP TABLE audit_events CASCADE");
		await expect(
			insertAuditEvent(main.db, {
				organizationId: ORG,
				actorId: TEDI,
				actorType: "tedi",
				action: "mcp.session.open",
				resourceType: "mcp_session",
				metadata: { appId: "app-example" },
			}),
		).rejects.toThrow();
	});
});

describe("busy logs read regressions", () => {
	it("seeks literal run prefixes using the real indexes and measures visited rows", async () => {
		const { sqlite, db } = store();
		onTestFinished(() => sqlite.close());
		sqlite.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<285880)
		INSERT INTO tedi_runtime_events (id,organization_id,tedi_id,kind,run_id,runtime_backend,created_at)
		SELECT printf('event-%06d',x),'${ORG}','${TEDI}','run.started',printf('z-%06d',x),'custom',printf('2026-02-%06d',x) FROM n`);
		for (const [id, runId] of [
			["match-1", "abcd-001"],
			["match-2", "abcd-002"],
			["upper", "ABCD-001"],
			["percent", "ab%cd"],
			["underscore", "ab_cd"],
			["last", "\u{10ffff}"],
			["last-tail", "\u{10ffff}x"],
			["carry", "a\u{10ffff}x"],
		] as const) {
			await db.insert(tediRuntimeEvents).values({
				id,
				runId,
				organizationId: ORG,
				tediId: TEDI,
				kind: "run.started",
				runtimeBackend: "custom",
				createdAt: "2026-01-01",
			});
		}
		await db.insert(tediRuntimeEvents).values({
			id: "other-tenant",
			runId: "abcd-003",
			organizationId: "org-other",
			tediId: TEDI,
			kind: "run.started",
			runtimeBackend: "custom",
			createdAt: "2026-01-01",
		});
		const built = listPartitionTediEvents(db, {
			organizationId: ORG,
			tediId: TEDI,
			runIdPrefix: "abcd",
			order: "desc",
			limit: 50,
		});
		const compiled = (
			built as unknown as {
				toSQL(): { sql: string; params: (string | number | null)[] };
			}
		).toSQL();
		const result = await built;
		expect(result.map((row) => row.id).sort()).toEqual(["match-1", "match-2"]);
		for (const prefix of ["AB", "ab%", "ab_", "\u{10ffff}", "a\u{10ffff}"]) {
			const rows = await listPartitionTediEvents(db, {
				organizationId: ORG,
				tediId: TEDI,
				runIdPrefix: prefix,
			});
			expect(rows.every((row) => row.runId!.startsWith(prefix))).toBe(true);
			expect(rows.length).toBe(prefix === "\u{10ffff}" ? 2 : 1);
		}
		const main = await createMigratedPostgres();
		onTestFinished(main.close);
		await main.db
			.insert(organizations)
			.values({ id: ORG, name: "Lighthouse", slug: "lighthouse" });
		await main.db.insert(pgTedis).values({
			runtimeProfileId: "fixture-runtime",
			id: TEDI,
			organizationId: ORG,
			name: "Example",
			slug: "example",
		});
		await main.db.insert(pgTediRuntimeEvents).values(
			["AB-1", "ab-1", "ab%1", "ab_1", "\u{10ffff}x", "a\u{10ffff}x"].map(
				(runId, i) => ({
					id: `pg-${i}`,
					organizationId: ORG,
					tediId: TEDI,
					runId,
					kind: "run.started" as const,
					runtimeBackend: "custom" as const,
					createdAt: "2026-01-01T00:00:00.000Z",
				}),
			),
		);
		for (const prefix of ["AB", "ab%", "ab_", "\u{10ffff}", "a\u{10ffff}"]) {
			const rows = await listTediRuntimeEvents(main.db, {
				organizationId: ORG,
				tediId: TEDI,
				runIdPrefix: prefix,
			});
			expect(rows).toHaveLength(1);
			expect(rows[0]!.runId!.startsWith(prefix)).toBe(true);
		}
		let visited = 0;
		sqlite.function("visit", (_id: unknown) => {
			visited++;
			return 1;
		});
		const before =
			"SELECT * FROM tedi_runtime_events WHERE visit(id) AND organization_id=? AND tedi_id=? AND run_id LIKE ? ORDER BY created_at DESC,id DESC LIMIT 50";
		const after = compiled.sql.replace(" where ", " where visit(id) AND ");
		const beforeArgs = [ORG, TEDI, "abcd%"];
		const afterArgs = compiled.params;
		const oldPlan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${before}`)
			.all(...beforeArgs);
		const newPlan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${after}`)
			.all(...afterArgs);
		sqlite.prepare(before).all(...beforeArgs);
		const beforeRows = visited;
		visited = 0;
		sqlite.prepare(after).all(...afterArgs);
		expect(beforeRows).toBeGreaterThanOrEqual(285880);
		expect(visited).toBe(2);
		expect(JSON.stringify(newPlan)).toContain("run_id>? AND run_id<?");
		console.log(
			"PREFIX_PROOF",
			JSON.stringify({ oldPlan, newPlan, beforeRows, afterRows: visited }),
		);
	});

	it("returns an Activity page without scanning its total, retries one overload, and fails closed on a persistent overload", async () => {
		const { sqlite, db, binding } = store();
		onTestFinished(() => sqlite.close());
		sqlite.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<285880)
		INSERT INTO audit_events (id,organization_id,actor_id,actor_type,action,resource_type,timestamp)
		SELECT printf('audit-%06d',x),'${ORG}','${TEDI}','tedi','run.started','tedi',x FROM n`);
		let visited = 0;
		sqlite.function("visit", (_id: unknown) => {
			visited++;
			return 1;
		});
		const countSql =
			"SELECT count(*) FROM audit_events WHERE visit(id) AND organization_id=?";
		const pageSql =
			"SELECT * FROM audit_events WHERE visit(id) AND organization_id=? ORDER BY timestamp DESC,id DESC LIMIT 50";
		const oldPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${countSql}`).all(ORG);
		const newPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${pageSql}`).all(ORG);
		sqlite.prepare(countSql).all(ORG);
		const beforeRows = visited;
		visited = 0;
		sqlite.prepare(pageSql).all(ORG);
		expect(beforeRows).toBe(285880);
		expect(visited).toBeLessThanOrEqual(51);
		console.log(
			"ACTIVITY_PROOF",
			JSON.stringify({ oldPlan, newPlan, beforeRows, afterRows: visited }),
		);
		const boundedSql =
			"SELECT count(*) FROM (SELECT id FROM audit_events WHERE visit(id) AND organization_id=? LIMIT 1001)";
		const boundedPlan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${boundedSql}`)
			.all(ORG);
		visited = 0;
		sqlite.prepare(boundedSql).all(ORG);
		expect(visited).toBe(1001);
		console.log(
			"BOUNDED_COUNT_PROOF",
			JSON.stringify({ boundedPlan, afterRows: visited }),
		);
		const counted = await searchAuditEvents(db, {
			organizationId: ORG,
			limit: 50,
		});
		expect(counted.total).toBeNull();
		expect(counted.data).toHaveLength(50);
		const original = binding.prepare.bind(binding);
		const spy = vi
			.spyOn(binding, "prepare")
			.mockImplementationOnce(() => {
				throw new Error("D1_ERROR: overloaded");
			})
			.mockImplementation(original);
		const page = await searchAuditEvents(db, {
			organizationId: ORG,
			limit: 50,
			withTotal: false,
		});
		expect(page.data).toHaveLength(50);
		expect(page.total).toBeNull();
		expect(spy.mock.calls.every(([query]) => !/count\(/i.test(query))).toBe(
			true,
		);
		spy.mockClear().mockImplementation(() => {
			throw new Error("D1_ERROR: overloaded");
		});
		await expect(
			searchAuditEvents(db, { organizationId: ORG, withTotal: false }),
		).rejects.toMatchObject({ cause: { message: "D1_ERROR: overloaded" } });
		expect(spy).toHaveBeenCalledTimes(2);
		spy.mockClear().mockImplementation(() => {
			throw new Error("D1_ERROR: syntax error");
		});
		await expect(
			searchAuditEvents(db, { organizationId: ORG, withTotal: false }),
		).rejects.toMatchObject({ cause: { message: "D1_ERROR: syntax error" } });
		expect(spy).toHaveBeenCalledTimes(1);
		spy.mockRestore();
		const splitStores = await runtimeSplit();
		onTestFinished(() => {
			splitStores.old.sqlite.close();
			splitStores.active.sqlite.close();
		});
		using oldPrepare = vi.spyOn(splitStores.old.binding, "prepare");
		const activeOriginal = splitStores.active.binding.prepare.bind(
			splitStores.active.binding,
		);
		let failed = false;
		using activePrepare = vi
			.spyOn(splitStores.active.binding, "prepare")
			.mockImplementation((query) => {
				if (!failed && query.includes("audit_events")) {
					failed = true;
					throw new Error("D1_ERROR: overloaded");
				}
				return activeOriginal(query);
			});
		const merged = await searchAuditEvents(splitStores.main.db, {
			organizationId: ORG,
			withTotal: false,
		});
		expect(merged.data.map((row) => row.id).sort()).toEqual([
			"middle",
			"new",
			"old",
		]);
		expect(merged.total).toBeNull();
		expect(
			oldPrepare.mock.calls.filter(([query]) => query.includes("audit_events")),
		).toHaveLength(1);
		expect(
			activePrepare.mock.calls.filter(([query]) =>
				query.includes("audit_events"),
			),
		).toHaveLength(2);
	});

	it("keeps sparse filtered pages off the time scan and bounds common probes, with unchanged results", async () => {
		const { sqlite } = store();
		onTestFinished(() => sqlite.close());
		sqlite.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<285880)
		INSERT INTO audit_events (id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp)
		SELECT printf('audit-%06d',x),'${ORG}','${TEDI}','tedi','common.' || (x%7),'common','common',x FROM n;
		WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<20)
		INSERT INTO audit_events (id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp)
		SELECT printf('rare-%06d',x),'${ORG}','${TEDI}','tedi','rare.' || (x%7),'rare','rare',x FROM n;
		INSERT INTO audit_events (id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp)
		VALUES ('other','org-other','${TEDI}','tedi','rare.0','rare','rare',300000);`);
		let visits = 0;
		sqlite.function("visit", (_id: unknown) => {
			visits++;
			return 1;
		});
		const recorded: { query: string; visits: number; plan: unknown[] }[] = [];
		const measured = createD1Facade({
			exec: (query) => sqlite.exec(query),
			prepare: (query) => {
				const statement = sqlite.prepare(query);
				return {
					all: (...params: unknown[]) => {
						if (/audit_events/i.test(query) && !/^PRAGMA/i.test(query)) {
							// Keep MIN's loose index seeks intact. Count examined page
							// and probe candidates, not just returned matching rows.
							const instrumented = query.replace(
								/\bwhere\s+(?=["(])/gi,
								"WHERE visit(id) AND ",
							);
							visits = 0;
							sqlite
								.prepare(instrumented)
								.all(...(params as (string | number | null)[]));
							recorded.push({
								query,
								visits,
								plan: sqlite
									.prepare(`EXPLAIN QUERY PLAN ${query}`)
									.all(...(params as (string | number | null)[])),
							});
						}
						return statement.all(...(params as (string | number | null)[]));
					},
					get: (...params: unknown[]) =>
						statement.get(...(params as (string | number | null)[])),
					run: (...params: unknown[]) =>
						statement.run(...(params as (string | number | null)[])),
				};
			},
		});
		const db = createLogPartitionClient(measured) as DbClient;
		const proof: unknown[] = [];
		for (const density of ["none", "rare", "common"]) {
			for (const window of [false, true]) {
				for (const filter of ["type", "id", "action", "combined", "actions"]) {
					if (window && filter === "actions") continue; // Resource history has no date-range argument.
					recorded.length = 0;
					const action = `${density}.0`;
					const input = {
						organizationId: ORG,
						withTotal: false,
						limit: 10,
						...(filter === "type" || filter === "combined"
							? { resourceType: density }
							: {}),
						...(filter === "id" || filter === "combined"
							? { resourceId: density }
							: {}),
						...(filter === "action" || filter === "combined" ? { action } : {}),
						...(window
							? {
									startDate: new Date(0).toISOString(),
									endDate: new Date(200000000).toISOString(),
								}
							: {}),
					};
					const actions = Array.from(
						{ length: 7 },
						(_, i) => `${density}.${i}`,
					);
					const found =
						filter === "actions"
							? await getAuditEventsByResource(
									db,
									ORG,
									density,
									density,
									10,
									actions,
								)
							: (await searchAuditEvents(db, input)).data;
					const clauses = ["organization_id=?"];
					const params: (string | number)[] = [ORG];
					if (
						filter === "type" ||
						filter === "combined" ||
						filter === "actions"
					) {
						clauses.push("resource_type=?");
						params.push(density);
					}
					if (
						filter === "id" ||
						filter === "combined" ||
						filter === "actions"
					) {
						clauses.push("resource_id=?");
						params.push(density);
					}
					if (filter === "action" || filter === "combined") {
						clauses.push("action=?");
						params.push(action);
					}
					if (filter === "actions") {
						clauses.push("action IN (?,?,?,?,?,?,?)");
						params.push(...actions);
					}
					if (window && filter !== "actions") {
						clauses.push("timestamp >= ? AND timestamp <= ?");
						params.push(0, 200000);
					}
					const before = `SELECT id FROM audit_events INDEXED BY idx_audit_events_org_timestamp WHERE visit(id) AND ${clauses.join(" AND ")} ORDER BY timestamp DESC,id DESC LIMIT 10`;
					visits = 0;
					const expected = sqlite
						.prepare(before)
						.all(...params)
						.map((row) => row.id);
					const beforeRows = visits;
					expect(found.map((row) => row.id)).toEqual(expected);
					const afterRows = recorded.reduce((sum, row) => sum + row.visits, 0);
					expect(afterRows).toBeLessThan(5000);
					if (density !== "common")
						expect(afterRows).toBeLessThan(filter === "type" ? 3000 : 100);
					proof.push({ density, window, filter, beforeRows, afterRows });
					console.log(
						"FILTER_PROOF",
						JSON.stringify({
							density,
							window,
							filter,
							beforeRows,
							afterRows,
							beforePlan: sqlite
								.prepare(`EXPLAIN QUERY PLAN ${before}`)
								.all(...params),
							queries: recorded.map(({ visits, plan }) => ({ visits, plan })),
						}),
					);
				}
			}
		}
		console.log("FILTER_SUMMARY", JSON.stringify(proof));
		sqlite.exec(
			"UPDATE audit_events SET action='approval.requested' WHERE organization_id='org-other'",
		);
		// Reproduce the production seven-action read, without resource filters.
		for (const density of ["none", "few", "many"]) {
			if (density !== "none") {
				const type = density === "few" ? "rare" : "common";
				const cases = GOVERNANCE_AUDIT_ACTIONS.map(
					(action, i) => "WHEN " + i + " THEN '" + action + "'",
				).join(" ");
				sqlite.exec(
					"UPDATE audit_events SET actor_type='user', action=CASE CAST(substr(id,-6) AS INTEGER)%7 " +
						cases +
						" END WHERE organization_id='" +
						ORG +
						"' AND resource_type='" +
						type +
						"'",
				);
			}
			for (const window of [false, true]) {
				recorded.length = 0;
				const rows = window
					? await listHomeOperatorDecisionAuditEvents(db, {
							organizationId: ORG,
							since: new Date(5000),
							actions: [...GOVERNANCE_AUDIT_ACTIONS],
							limit: 10,
						})
					: await listGovernanceAuditEvents(db, ORG, 10);
				const before =
					"SELECT timestamp FROM audit_events INDEXED BY idx_audit_events_org_timestamp WHERE visit(id) AND organization_id=? AND action IN (?,?,?,?,?,?,?)" +
					(window ? " AND actor_type='user' AND timestamp>=5" : "") +
					" ORDER BY timestamp DESC,id DESC LIMIT 10";
				const params = [ORG, ...GOVERNANCE_AUDIT_ACTIONS];
				visits = 0;
				const expected = sqlite
					.prepare(before)
					.all(...params)
					.map((row) => row.timestamp);
				const beforeRows = visits;
				expect(rows.map((row) => row.timestamp.getTime() / 1000)).toEqual(
					expected,
				);
				const afterRows = recorded.reduce((sum, row) => sum + row.visits, 0);
				expect(afterRows).toBeLessThan(5000);
				if (density !== "many") expect(afterRows).toBeLessThan(100);
				console.log(
					"SEVEN_ACTION_PROOF",
					JSON.stringify({
						density,
						window,
						beforeRows,
						afterRows,
						beforePlan: sqlite
							.prepare("EXPLAIN QUERY PLAN " + before)
							.all(...params),
						queries: recorded.map(({ visits, plan }) => ({ visits, plan })),
					}),
				);
			}
		}
		// A match set growing after the probe must switch to the time page.
		let grew = false;
		const racing = createLogPartitionClient(
			Object.assign(Object.create(measured) as typeof measured, {
				prepare: (query: string) => {
					if (!grew && query.includes("order by")) {
						sqlite.exec(
							`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<29999) INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,resource_id,timestamp) SELECT printf('race-%05d',i), '${ORG}', '${TEDI}', 'tedi', 'race', 'race', 'race', 1800000000+i FROM n`,
						);
						grew = true;
					}
					return measured.prepare(query);
				},
			}),
		) as DbClient;
		recorded.length = 0;
		const raced = await searchAuditEvents(racing, {
			organizationId: ORG,
			resourceType: "race",
			withTotal: false,
			limit: 10,
		});
		expect(grew).toBe(true);
		expect(raced.data.map((row) => row.id)).toEqual(
			Array.from({ length: 10 }, (_, i) => `race-${29999 - i}`),
		);
		expect(recorded.reduce((sum, row) => sum + row.visits, 0)).toBeLessThan(
			5000,
		);
		console.log(
			"RACE_PROOF",
			JSON.stringify(recorded.map(({ visits, plan }) => ({ visits, plan }))),
		);
		// Both physical index-name variants and absent hints must be safe.
		sqlite.exec(
			"DROP INDEX idx_audit_events_resource; CREATE INDEX idx_audit_events_resource_logs ON audit_events(organization_id,resource_type,resource_id,timestamp)",
		);
		const next = createLogPartitionClient(createD1Facade(sqlite)) as DbClient;
		expect(
			(
				await searchAuditEvents(next, {
					organizationId: ORG,
					resourceId: "rare",
					withTotal: false,
				})
			).data,
		).toHaveLength(20);
		sqlite.exec("DROP INDEX idx_audit_events_resource_logs");
		const noIndex = createLogPartitionClient(
			createD1Facade(sqlite),
		) as DbClient;
		expect(
			(
				await searchAuditEvents(noIndex, {
					organizationId: ORG,
					resourceId: "rare",
					withTotal: false,
				})
			).data,
		).toHaveLength(20);
	});

	it("retries both analytics history readers once without hiding a persistent failure", async () => {
		const { sqlite, db, binding } = store();
		sqlite.exec(tableDdl(auditMetadataRefs, { foreignKeys: false }).join("\n"));
		onTestFinished(() => sqlite.close());
		for (const read of [
			() =>
				listRecentAnalyticsAuditActivity(db, {
					organizationId: ORG,
					limit: 50,
				}),
			() =>
				listAnalyticsAuditActivityWindow(db, {
					organizationId: ORG,
					startSeconds: 0,
					endSeconds: 200000,
					limit: 50,
				}),
		]) {
			const original = binding.prepare.bind(binding);
			const spy = vi
				.spyOn(binding, "prepare")
				.mockImplementationOnce(() => {
					throw new Error("D1_ERROR: overloaded");
				})
				.mockImplementation(original);
			await expect(read()).resolves.toEqual([]);
			expect(
				spy.mock.calls.filter(([query]) =>
					query.includes('from "audit_events"'),
				),
			).toHaveLength(2);
			spy.mockClear().mockImplementation(() => {
				throw new Error("D1_ERROR: overloaded");
			});
			await expect(read()).rejects.toThrow();
			expect(spy).toHaveBeenCalledTimes(2);
			spy.mockRestore();
		}
	});
});
