import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "../client";
import { configureLogStore } from "../log-stores";
import { auditEvents } from "../schema/audit-events";
import { auditMetadataRefs } from "../schema/audit-metadata-refs";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { logPartition } from "../schema/logs-db";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { tableDdl } from "../test/schema-ddl";
import {
	listAnalyticsAuditActivityWindow,
	listRecentAnalyticsAuditActivity,
} from "./analytics-audit/activity";
import {
	listAnalyticsExecutionAuditRows,
	listAnalyticsTraceActivity,
} from "./analytics-audit/drilldown";
import { getAnalyticsAppFreshness } from "./analytics-audit/freshness";
import { insertAuditEvent, searchAuditEvents } from "./audit";
import { listTediObservabilityRows } from "./tedi-observability";
import { findKernelRunAssistantReply } from "./kernel-runtime-events/reads";
import {
	getCachedLogPartition,
	listCachedSealedLogPartitions,
	seedSealedLogPartitions,
} from "./log-partitions";
import { listTediRuntimeEventsForRouter } from "./tedi-runtime-events";

const ORG = "org-fictional-lighthouse";
const TEDI = "tedi-example";

function store(from: string, to?: string) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		[auditEvents, tediRuntimeEvents, tedis, logPartition]
			.flatMap((table) => tableDdl(table, { foreignKeys: false }))
			.join("\n"),
	);
	sqlite
		.prepare("INSERT INTO log_partition VALUES (?, ?, ?, ?, ?)")
		.run(from, to ? "sealed" : "active", from, to ?? null, from);
	const binding = createD1Facade(sqlite);
	return { sqlite, binding, db: createDbClient(binding) };
}

async function split() {
	const main = store("2026-01-01");
	const old = store("2026-01-01", "2026-01-31T23:59:59.999Z");
	const active = store("2026-02-01");
	for (const [source, id, at] of [
		[old, "old", "2026-01-01"],
		[main, "middle", "2026-01-02"],
		[active, "new", "2026-02-01"],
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
	configureLogStore(main.db, {
		LOGS_DB: active.binding,
		LOGS_DB_1: old.binding,
	});
	return { main, old, active };
}

describe("partition-aware query callers", () => {
	it.each([
		{ conversationId: "session", kind: "run.started" as const, limit: 1 },
		{ runId: "run", limit: 100 },
		{ runIds: ["run"], limit: 100 },
	])(
		"reuses analytics ranges for $limit-row event reads with %o and keeps sealed ranges after the active cache expires",
		async (filter) => {
			const { main, active, old } = await split();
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
			await listAnalyticsAuditActivityWindow(main.db, {
				organizationId: ORG,
				startSeconds: Date.parse("2026-02-01") / 1000,
				endSeconds: Date.parse("2026-02-03") / 1000,
				limit: 1,
			});
			const nextRequest = createDbClient(main.binding);
			configureLogStore(nextRequest, {
				LOGS_DB: active.binding,
				LOGS_DB_1: old.binding,
			});
			const oldPrepare = vi.spyOn(old.binding, "prepare");
			const activePrepare = vi.spyOn(active.binding, "prepare");
			const latest = () =>
				listTediRuntimeEventsForRouter(nextRequest, {
					organizationId: ORG,
					tediId: TEDI,
					...filter,
					since: "2026-02-01",
					order: "desc",
				});
			expect((await latest()).map((row) => row.id)).toEqual(["start"]);
			expect(oldPrepare).not.toHaveBeenCalled();
			const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
			try {
				expect((await latest()).map((row) => row.id)).toEqual(["start"]);
				expect(oldPrepare).not.toHaveBeenCalled();
				expect(activePrepare).toHaveBeenCalledWith(
					expect.stringContaining('from "tedi_runtime_events"'),
				);
				expect(activePrepare).not.toHaveBeenCalledWith(
					expect.stringContaining('from "log_partition"'),
				);
			} finally {
				clock.mockRestore();
			}
		},
	);

	it("adopts saved sealed ranges without waking their partition", async () => {
		const { main, old } = await split();
		const env = { LOGS_DB_1: old.binding };
		const row = {
			id: "2026-01-01",
			state: "sealed" as const,
			fromTs: "2026-01-01",
			toTs: "2026-01-31T23:59:59.999Z",
			createdAt: "2026-01-01",
		};
		seedSealedLogPartitions(
			env,
			[{ binding: "LOGS_DB_1", row }],
			Date.now() + 60_000,
		);
		expect(listCachedSealedLogPartitions(env)).toEqual([
			{ binding: "LOGS_DB_1", row },
		]);
		const prepare = vi.spyOn(old.binding, "prepare");
		await listTediRuntimeEventsForRouter(main.db, {
			organizationId: ORG,
			tediId: TEDI,
			runId: "run",
			limit: 100,
			since: "2026-02-01",
			order: "desc",
		});
		expect(prepare).not.toHaveBeenCalled();
	});

	it("reads recent replies only from main and searches logs for older attempts", async () => {
		const { main, active, old } = await split();
		using clock = vi.spyOn(Date, "now");
		clock.mockReturnValue(Date.parse("2026-01-17T00:00:00Z"));
		const prepares = [main, active, old].map(({ binding, sqlite }) => {
			sqlite.exec(
				tableDdl(kernelRuntimeEvents, {
					foreignKeys: false,
					expressionIndexes: true,
				}).join("\n"),
			);
			return vi.spyOn(binding, "prepare");
		});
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
		expect(
			await findKernelRunAssistantReply(main.db, {
				...input,
				notBefore: "2026-01-01",
			}),
		).toEqual({ id: "answer", createdAt: "2026-01-02" });
		// The unknown sealed range is searched without waiting, then learned.
		await vi.waitFor(() => expect(getCachedLogPartition(old.db)).toBeTruthy());
		for (const prepare of prepares.slice(0, 2))
			expect(prepare).not.toHaveBeenCalledWith(
				expect.stringContaining('from "log_partition"'),
			);
		for (const prepare of prepares) prepare.mockClear();
		expect(
			await findKernelRunAssistantReply(main.db, {
				...input,
				notBefore: "2026-01-03",
			}),
		).toBeUndefined();
		await main.db.insert(kernelRuntimeEvents).values({
			...reply,
			id: "recent",
			createdAt: "2026-01-03",
		});
		expect(
			await findKernelRunAssistantReply(main.db, {
				...input,
				notBefore: "2026-01-03",
			}),
		).toEqual({ id: "recent", createdAt: "2026-01-03" });
		for (const prepare of prepares.slice(1))
			expect(prepare).not.toHaveBeenCalled();
		clock.mockReturnValue(Date.parse("2026-03-01T00:00:00Z"));
		expect(
			await findKernelRunAssistantReply(main.db, {
				...input,
				notBefore: "2026-02-01",
			}),
		).toBeUndefined();
		expect(prepares[1]).toHaveBeenCalledWith(
			expect.stringContaining('from "kernel_runtime_events"'),
		);
		expect(prepares[2]).not.toHaveBeenCalled();
	});

	it("fans unbounded analytics out to historical bindings with tenant filters", async () => {
		const { main } = await split();
		const activity = await listRecentAnalyticsAuditActivity(main.db, {
			organizationId: ORG,
			limit: 2,
		});
		expect(activity.map((row) => row.resourceId)).toEqual(["new", "middle"]);
		const prepare = vi.spyOn(main.binding, "prepare");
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
		expect(prepare).not.toHaveBeenCalled();
		const trace = await listAnalyticsTraceActivity(main.db, {
			organizationId: ORG,
			traceId: "trace-example",
		});
		expect(trace.map((row) => row.resourceId)).toEqual([
			"old",
			"middle",
			"new",
		]);
		expect(
			await listRecentAnalyticsAuditActivity(main.db, {
				organizationId: "org-other",
				limit: 5,
			}),
		).toEqual([]);
	});

	it("passes date windows to directory pruning for search and analytics", async () => {
		const { main, active } = await split();
		const prepare = vi.spyOn(active.binding, "prepare");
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
		const page = await searchAuditEvents(main.db, {
			organizationId: ORG,
			startDate: "2026-01-01",
			endDate: "2026-01-31",
			offset: 1,
			limit: 1,
		});
		expect(page.data.map((row) => row.id)).toEqual(["old"]);
		expect(page.total).toBe(2);
		expect(
			prepare.mock.calls.filter(([sql]) => sql.includes('"audit_events"')),
		).toEqual([]);
	});

	it("merges observability across partitions after checking main ownership", async () => {
		const { main } = await split();
		await main.db.insert(tedis).values({
			id: TEDI,
			organizationId: ORG,
			name: "Example",
			slug: "example",
		});
		const input = {
			organizationId: ORG,
			tediId: TEDI,
			from: "2026-01-01",
			to: "2026-03-01",
			limit: 2,
		};
		const prepare = vi.spyOn(main.binding, "prepare");
		const rows = await listTediObservabilityRows(main.db, input);
		expect(rows.runtimeEvents.map((row) => row.id)).toEqual(["new", "middle"]);
		expect(rows.auditEvents.map((row) => row.id)).toEqual(["new", "middle"]);
		expect(rows.runtimeTruncated).toBe(true);
		expect(rows.auditTruncated).toBe(true);
		const other = await listTediObservabilityRows(main.db, {
			...input,
			organizationId: "org-other",
		});
		expect(other.runtimeEvents).toEqual([]);
		expect(other.auditEvents).toEqual([]);
		// The merged search still reads historical audit rows on main.
		expect(
			prepare.mock.calls.filter(
				([sql]) =>
					sql.includes('"audit_events"') && sql.includes('join "tedis"'),
			),
		).toEqual([]);
	});

	it("keeps writers on LOGS_DB", async () => {
		const { main, old, active } = await split();
		await insertAuditEvent(main.db, {
			id: "written",
			actorId: "user-example",
			organizationId: ORG,
			actorType: "user",
			action: "mcp.tool.execute",
			resourceType: "mcp_tool",
		});
		expect(
			active.sqlite
				.prepare("SELECT id FROM audit_events WHERE id = 'written'")
				.get(),
		).toEqual({ id: "written" });
		expect(
			old.sqlite
				.prepare("SELECT id FROM audit_events WHERE id = 'written'")
				.get(),
		).toBeUndefined();
	});

	it("reads historical dictionary references alongside inline identifiers across partitions", async () => {
		const { main, old, active } = await split();
		// Main and one logs database are migrated; the sealed partition is not.
		for (const migrated of [main, active])
			migrated.sqlite.exec(
				tableDdl(auditMetadataRefs, { foreignKeys: false }).join("\n"),
			);
		await active.db.insert(auditMetadataRefs).values([
			{ organizationId: ORG, ref: "a1", kind: "app", value: "app-example" },
			{
				organizationId: ORG,
				ref: "c1",
				kind: "client",
				value: "client-example",
			},
		]);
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
		expect(
			active.sqlite
				.prepare("SELECT metadata FROM audit_events WHERE id = 'compact'")
				.get()?.metadata,
		).not.toContain("app-example");
		expect(
			old.sqlite
				.prepare("SELECT metadata FROM audit_events WHERE id = 'old'")
				.get()?.metadata,
		).toContain("app-example");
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
		const { main, old } = await split();
		old.sqlite.exec("DROP TABLE audit_events");
		await expect(
			listRecentAnalyticsAuditActivity(main.db, {
				organizationId: ORG,
				limit: 5,
			}),
		).rejects.toThrow();
		main.sqlite.exec("DROP TABLE audit_events");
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
