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
import { searchAuditEvents } from "./audit/search";
import { listTediObservabilityRows } from "./tedi-observability";
import { findKernelRunAssistantReply } from "./kernel-runtime-events/single-run-reads";
import {
	getCachedLogPartition,
	listCachedSealedLogPartitions,
	seedSealedLogPartitions,
} from "./log-partitions";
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
		const rows = await listTediObservabilityRows(main.db, input);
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
