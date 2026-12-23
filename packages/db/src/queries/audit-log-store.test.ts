import { count, eq, sql } from "drizzle-orm";
import { listGovernanceAuditEvents } from "./governance-overview";
import { listHomeOperatorDecisionAuditEvents } from "./home-reflection";
import { coreDb, withCoreStore } from "../core-store/scope";
import { organizations } from "../schema/organizations";
import {
	getOrganizationById,
	updateOrganization,
} from "./organizations/records";
import {
	drainAuditDeliveryOutbox,
	readAuditDrainPage,
} from "./audit-delivery/drain";
import { readAuditEventById, readAuditStores } from "./audit-delivery/read";
import { auditReadColumns, auditReadTable } from "./audit-delivery/tables";
import type { OrganizationAuditEvent } from "./durable-sqlite/organization-log-rpc";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { configureLogStore } from "../log-stores";
import { coreTable, postgresClientView } from "../core-store/client";
import { configureAuditDelivery } from "./audit-delivery-context";
import {
	createIsolatedDatabase,
	createMigratedPostgres,
	migratedTemplate,
	testPostgresUrl,
} from "../test/test-postgres";
import { auditDeliveryOutbox, auditEvents } from "../schema/audit-events";
import { auditMetadataRefs } from "../schema/audit-metadata-refs";
import { logPartition } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import type {
	LogArchiveReadRequest,
	LogArchiveSource,
} from "../utils/log-archive";

import {
	buildInsertAuditEventStatement,
	insertAuditEvent,
	insertAuditEventsBatch,
} from "./audit/write";
import {
	getAuditEventsByResource,
	readAuditDailyExportPage,
	searchAuditEvents,
} from "./audit/search";
import { moveRoutineAuditEventsToLogs } from "./audit/compaction";
import { d1RetentionPolicyCutoff, isD1RetentionExpired } from "./d1-retention";
import { getD1RetentionTableSpec } from "./d1-retention-tables";
import { readD1RetentionPage } from "./d1-retention-rows";
import { deleteD1RetentionRows } from "./d1-retention-guards";
import {
	copyD1RetentionRowsToLogs,
	verifyD1LogsCopy,
} from "./d1-retention-copy";
import { listRecentAnalyticsAuditActivity } from "./analytics-audit/activity";
import { getAnalyticsAppFreshness } from "./analytics-audit/freshness";

function store() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			auditDeliveryOutbox,
			auditEvents,
			auditMetadataRefs,
			logPartition,
		),
	);
	sqlite.exec(
		"INSERT INTO log_partition VALUES ('open', 'active', '1970-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z')",
	);
	const binding = createD1Facade(sqlite);
	return { sqlite, binding, db: createDbClient(binding) };
}

function logStores() {
	const main = store();
	const logs = store();
	configureLogStore(main.db, { LOGS_DB: logs.binding });
	return { main, logs };
}

const coreDialects = ["d1", "postgres"] as const;
type CoreDialect = (typeof coreDialects)[number];

async function auditCore(dialect: CoreDialect) {
	if (dialect === "postgres") return createMigratedPostgres();
	const { db, sqlite } = store();
	return { db, close: () => sqlite.close() };
}

async function scopedCoreBindings(
	dialect: CoreDialect,
	onTestFinished: (cleanup: () => void | Promise<void>) => void,
) {
	if (dialect === "postgres") {
		const database = await createIsolatedDatabase(
			testPostgresUrl(),
			await migratedTemplate(),
		);
		onTestFinished(database.drop);
		return { CORE_STORE: dialect, CORE_DATABASE_URL: database.url };
	}
	const main = store();
	onTestFinished(() => main.sqlite.close());
	main.sqlite.exec(schemaDdl(organizations));
	return { CORE_STORE: dialect, DB: main.binding };
}

async function failOutboxOperation(
	db: DbClient,
	dialect: CoreDialect,
	operation: "INSERT" | "DELETE",
) {
	const table = "audit_delivery_outbox";
	const trigger = `fail_outbox_${operation.toLowerCase()}`;
	const message = `outbox ${operation.toLowerCase()} unavailable`;
	if (dialect === "postgres") {
		await db.run(
			sql.raw(`
			CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION '${message}'; END;
			$$
		`),
		);
		await db.run(
			sql.raw(`
			CREATE TRIGGER ${trigger} BEFORE ${operation} ON ${table}
			FOR EACH ROW EXECUTE FUNCTION ${trigger}()
		`),
		);
		return () => db.run(sql.raw(`DROP TRIGGER ${trigger} ON ${table}`));
	}
	await db.run(
		sql.raw(`
		CREATE TRIGGER ${trigger} BEFORE ${operation} ON ${table}
		BEGIN SELECT RAISE(ABORT, '${message}'); END
	`),
	);
	return () => db.run(sql.raw(`DROP TRIGGER ${trigger}`));
}

async function coreRowCount(
	db: DbClient,
	table: typeof auditEvents | typeof auditDeliveryOutbox,
) {
	const [row] = await db.select({ n: count() }).from(coreTable(db, table));
	return row?.n;
}

const event = {
	organizationId: "org-example",
	actorId: "user-example",
	actorType: "user" as const,
	action: "mcp.tool.execute",
	resourceType: "mcp_tool",
	resourceId: "example_tool",
	metadata: {
		appId: "app-example",
		clientId: "client-example",
		oauthClientId: "client-example",
	},
};

describe("optional audit log store", () => {
	it("fills filtered archive pages before applying the limit and offset", async () => {
		const main = store();
		const timestamp = new Date("2026-01-01T00:00:00Z");
		const cursor = { timestamp: timestamp.toISOString(), id: "8" };
		const boundary = `${cursor.timestamp}\u0000${cursor.id}`;
		const row = {
			...event,
			timestamp,
			ipAddress: null,
			userAgent: null,
			traceId: null,
		};
		const archive = [
			{ ...row, id: "8", action: "mcp.tool.error" },
			{ ...row, id: "7", resourceType: "other" },
			{ ...row, id: "6", resourceId: "other" },
			{ ...row, id: "5", actorId: "other" },
			{ ...row, id: "4" },
			{ ...row, id: "3", actorType: "service" },
			{ ...row, id: "2", action: "mcp.tool.error" },
			{ ...row, id: "1" },
		];
		const source: LogArchiveSource = {
			listPartitions: async () => [],
			receipt: async () => null,
			async readPage<T>(request: LogArchiveReadRequest) {
				const start =
					request.cursor === boundary ? 1 : Number(request.cursor ?? 0);
				const end = start + Math.min(request.limit, 2);
				const hasMore = end < archive.length;
				return {
					rows: archive.slice(start, end) as T[],
					nextCursor: hasMore ? String(end) : undefined,
					hasMore,
				};
			},
		};
		configureLogStore(main.db, {}, [source]);

		const result = await searchAuditEvents(main.db, {
			...event,
			cursor,
			limit: 1,
			offset: 1,
		});
		expect(result.data.map(({ id }) => id)).toEqual(["1"]);
		expect(result.total).toBe(2);

		const resource = await getAuditEventsByResource(
			main.db,
			event.organizationId,
			event.resourceType,
			event.resourceId,
			1,
			[event.action],
		);
		expect(resource.map(({ id }) => id)).toEqual(["5"]);
	});

	it("routes policy approvals and drains atomic receipts without losing rows on failure or replay", async () => {
		const { main, logs } = logStores();
		const policy = {
			...event,
			action: "approval.approved",
			metadata: { resolvedBy: "policy", approvalReason: "Tenant rule" },
		};
		await insertAuditEvent(main.db, { ...policy, id: "direct" });
		await insertAuditEvent(main.db, {
			...event,
			id: "human",
			action: "approval.approved",
		});
		const atomic = {
			...policy,
			id: "atomic",
			occurredAt: new Date("2026-11-28T00:00:00Z"),
		};
		await insertAuditEventsBatch(main.db, [
			atomic,
			{ ...policy, id: "other", organizationId: "org-other" },
		]);
		await main.db.batch([
			buildInsertAuditEventStatement(main.db, {
				...event,
				id: "expiry",
				action: "interaction.expiry.run",
				metadata: { expiredIds: ["request"] },
			}).statement,
		]);
		logs.sqlite.exec(
			"CREATE TRIGGER fail_copy BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'copy failed'); END",
		);
		await expect(moveRoutineAuditEventsToLogs(main.db)).rejects.toThrow();
		expect(
			main.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
		).toEqual({ n: 4 });
		logs.sqlite.exec("DROP TRIGGER fail_copy");
		await insertAuditEvent(logs.db, {
			...atomic,
			metadata: { resolvedBy: "policy", approvalReason: "Wrong copy" },
		});
		await expect(moveRoutineAuditEventsToLogs(main.db)).rejects.toThrow(
			"copy mismatch",
		);
		expect(
			main.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
		).toEqual({ n: 4 });
		logs.sqlite.exec("DELETE FROM audit_events WHERE id='atomic'");
		// A semantically identical copy can have a different JSON key order.
		await insertAuditEvent(logs.db, {
			...atomic,
			metadata: { approvalReason: "Tenant rule", resolvedBy: "policy" },
		});
		main.sqlite.exec(
			"CREATE TRIGGER fail_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT,'delete failed'); END",
		);
		await expect(moveRoutineAuditEventsToLogs(main.db)).rejects.toThrow();
		expect(
			logs.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
		).toEqual({ n: 4 });
		main.sqlite.exec("DROP TRIGGER fail_delete");
		expect(await moveRoutineAuditEventsToLogs(main.db)).toBe(3);
		expect(await moveRoutineAuditEventsToLogs(main.db)).toBe(0);
		expect(main.sqlite.prepare("SELECT id FROM audit_events").all()).toEqual([
			{ id: "human" },
		]);
		const rows = await searchAuditEvents(main.db, {
			organizationId: event.organizationId,
			action: "approval.approved",
		});
		expect(rows.data.map((row) => row.id).sort()).toEqual([
			"atomic",
			"direct",
			"human",
		]);
		main.sqlite.close();
		logs.sqlite.close();
	});

	it("moves fresh approvals and expiry receipts before either historical backlog", async () => {
		const { main, logs } = logStores();
		const old = new Date("2026-10-27T10:00:00Z");
		const fresh = new Date("2026-11-26T09:00:00Z");
		await insertAuditEventsBatch(main.db, [
			...Array.from({ length: 250 }, (_, i) => ({
				...event,
				id: `old-expiry-${i}`,
				action: "interaction.expiry.run",
				occurredAt: old,
			})),
			...Array.from({ length: 250 }, (_, i) => ({
				...event,
				id: `old-approval-${i}`,
				action: "approval.approved",
				actorId: "policy",
				occurredAt: old,
			})),
			{
				...event,
				id: "fresh-approval",
				action: "approval.approved",
				metadata: { resolvedBy: "policy" },
				occurredAt: fresh,
			},
			{
				...event,
				id: "fresh-expiry",
				action: "interaction.expiry.run",
				occurredAt: fresh,
			},
			{ ...event, id: "human", action: "approval.approved", occurredAt: fresh },
		]);
		await moveRoutineAuditEventsToLogs(main.db);
		expect(
			logs.sqlite
				.prepare("SELECT id FROM audit_events WHERE timestamp = ? ORDER BY id")
				.all(fresh.getTime() / 1000),
		).toEqual([{ id: "fresh-approval" }, { id: "fresh-expiry" }]);
		main.sqlite.close();
		logs.sqlite.close();
	});

	it("persists access denials with full attribution when the dictionary is overloaded", async () => {
		const { main, logs } = logStores();
		const prepare = main.binding.prepare.bind(main.binding);
		vi.spyOn(main.binding, "prepare").mockImplementation((query) => {
			if (query.includes("audit_metadata_refs"))
				throw new Error("D1_ERROR: database is overloaded");
			return prepare(query);
		});
		await insertAuditEvent(main.db, {
			...event,
			id: "denied",
			action: "mcp.access.denied",
		});
		expect(
			main.sqlite
				.prepare(
					"SELECT action, metadata FROM audit_events WHERE id = 'denied'",
				)
				.get(),
		).toEqual({
			action: "mcp.access.denied",
			metadata: JSON.stringify({
				appId: "app-example",
				clientId: "client-example",
			}),
		});
		expect(
			logs.sqlite.prepare("SELECT count(*) AS n FROM audit_events").get(),
		).toEqual({ n: 0 });
		main.sqlite.close();
		logs.sqlite.close();
	});

	it("redirects execution telemetry while retaining authority, payments and batch audit in main", async () => {
		const main = store();
		const logs = store();
		await insertAuditEvent(main.db, {
			...event,
			id: "legacy",
			occurredAt: new Date("2026-10-06T12:00:00Z"),
		});
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		await insertAuditEvent(main.db, { ...event, id: "telemetry" });
		const retained = [
			"mcp.payment.required",
			"mcp.future.action",
			"approval.approved",
		];
		for (const action of retained) {
			await insertAuditEvent(main.db, { ...event, id: action, action });
		}
		await main.db.batch([
			buildInsertAuditEventStatement(main.db, { ...event, id: "batch" })
				.statement,
		]);
		expect(
			main.sqlite.prepare("SELECT id FROM audit_events ORDER BY id").all(),
		).toEqual([...retained, "batch", "legacy"].sort().map((id) => ({ id })));
		expect(logs.sqlite.prepare("SELECT id FROM audit_events").all()).toEqual([
			{ id: "telemetry" },
		]);
		const table = getD1RetentionTableSpec("audit_events")!;
		const cutoff = d1RetentionPolicyCutoff(
			table,
			new Date("2026-10-21T12:00:00Z"),
			{ keepDays: 90 },
		);
		const expired = (await readD1RetentionPage(main.db, table, null)).filter(
			(row) => isD1RetentionExpired(table, row.timestamp, cutoff, row.action),
		);
		const copied = await copyD1RetentionRowsToLogs(logs.db, table, expired);
		const verification = verifyD1LogsCopy(table, expired, copied);
		expect(verification.missing).toEqual([]);
		expect(verification.mismatched).toEqual([]);
		expect(await deleteD1RetentionRows(main.db, table, expired, cutoff)).toBe(
			1,
		);
		const resource = await getAuditEventsByResource(
			main.db,
			event.organizationId,
			event.resourceType,
			event.resourceId,
			10,
			[event.action],
		);
		expect(resource.map(({ id }) => id).sort()).toEqual([
			"batch",
			"legacy",
			"telemetry",
		]);
		expect(resource.find(({ id }) => id === "legacy")?.metadata).toEqual({
			appId: "app-example",
			clientId: "client-example",
		});
	});

	it("combines analytics from main and logs", async () => {
		const { main, logs } = logStores();
		await insertAuditEvent(main.db, {
			...event,
			id: "old",
			action: "mcp.session.open",
			occurredAt: new Date("2026-01-01T00:00:00Z"),
		});
		await insertAuditEvent(main.db, {
			...event,
			id: "new",
			occurredAt: new Date("2026-01-03T00:00:00Z"),
		});
		await insertAuditEvent(main.db, {
			...event,
			id: "middle",
			action: "mcp.tool.error",
			occurredAt: new Date("2026-01-02T00:00:00Z"),
		});
		const activity = await listRecentAnalyticsAuditActivity(main.db, {
			organizationId: event.organizationId,
			limit: 2,
		});
		expect(activity.map((row) => row.action)).toEqual([
			"mcp.tool.execute",
			"mcp.tool.error",
		]);
		expect(activity[0]?.oauthClientId).toBe("client-example");
		await insertAuditEvent(main.db, {
			...event,
			id: "security",
			action: "mcp.access.denied",
			occurredAt: new Date("2026-01-04T00:00:00Z"),
		});
		const freshness = await getAnalyticsAppFreshness(main.db, {
			organizationId: event.organizationId,
			appId: "app-example",
			windowStartSeconds: 0,
			windowEndSeconds: 2000000000,
		});
		expect(freshness.countsRow).toEqual({
			totalEvents: 4,
			toolExecutions: 1,
			toolErrors: 1,
			codeExecutions: 0,
		});
		expect(freshness.latestRow?.action).toBe("mcp.access.denied");
		main.sqlite.close();
		logs.sqlite.close();
	});

	it("preserves audit search across rotation with duplicates and tenant scope", async () => {
		const main = store();
		const old = store();
		const active = store();
		await insertAuditEvent(old.db, {
			...event,
			id: "old",
			occurredAt: new Date("2026-01-01"),
		});
		await insertAuditEvent(main.db, {
			...event,
			id: "duplicate",
			occurredAt: new Date("2026-01-02"),
		});
		await insertAuditEvent(old.db, {
			...event,
			id: "duplicate",
			occurredAt: new Date("2026-01-02"),
		});
		await insertAuditEvent(active.db, {
			...event,
			id: "new",
			occurredAt: new Date("2026-01-03"),
		});
		configureLogStore(main.db, {
			LOGS_DB: active.binding,
			LOGS_DB_9: old.binding,
		});
		const result = await searchAuditEvents(main.db, {
			organizationId: event.organizationId,
			limit: 2,
			offset: 1,
		});
		expect(result.data.map((row) => row.id)).toEqual(["duplicate", "old"]);
		expect(
			(
				await getAuditEventsByResource(
					main.db,
					event.organizationId,
					event.resourceType,
					event.resourceId,
				)
			).map((row) => row.id),
		).toEqual(["new", "duplicate", "old"]);
		expect(
			(await searchAuditEvents(main.db, { organizationId: "org-other" })).data,
		).toEqual([]);
	});
});

it.each(coreDialects)(
	"applies the same tied timestamp cursor in %s core and LOGS_DB before merging",
	async (dialect) => {
		const main = await auditCore(dialect);
		const logs = store();
		try {
			for (const [db, ids] of [
				[main.db, ["d", "b"]],
				[logs.db, ["e", "c", "a"]],
			] as const) {
				for (const id of ids)
					await insertAuditEvent(db, {
						...event,
						id,
						occurredAt: new Date("2026-01-01T00:00:00Z"),
					});
			}
			configureLogStore(
				main.db,
				{ LOGS_DB: logs.binding },
				[],
				dialect === "postgres" ? postgresClientView(main.db) : undefined,
			);
			const result = await searchAuditEvents(main.db, {
				organizationId: event.organizationId,
				limit: 2,
				cursor: { timestamp: "2026-01-01T00:00:00Z", id: "d" },
			});
			expect(result.data.map((row) => row.id)).toEqual(["c", "b"]);
		} finally {
			logs.sqlite.close();
			await main.close();
		}
	},
);

it("finds an audit event by ID beyond the newest archive page", async () => {
	const main = store();
	const archived = { ...event, id: "old" };
	const readPage = vi.fn(async ({ cursor }: LogArchiveReadRequest) =>
		cursor === "older"
			? { rows: [archived], hasMore: false }
			: {
					rows: Array.from({ length: 1000 }, (_, index) => ({
						...event,
						id: `new-${index}`,
					})),
					hasMore: true,
					nextCursor: "older",
				},
	);
	configureLogStore(main.db, {}, [
		{
			listPartitions: async () => [],
			readPage: readPage as LogArchiveSource["readPage"],
			receipt: async () => null,
		},
	]);
	try {
		expect(
			await readAuditEventById(main.db, event.organizationId, archived.id),
		).toEqual(archived);
		expect(readPage).toHaveBeenLastCalledWith(
			expect.objectContaining({
				table: "audit_events",
				ownerId: event.organizationId,
				cursor: "older",
			}),
		);
	} finally {
		main.sqlite.close();
	}
});

it.for(coreDialects)(
	"keeps %s core audit delivery atomic and pending until both stores confirm",
	async (dialect, { onTestFinished }) => {
		const coreBindings = await scopedCoreBindings(dialect, onTestFinished);
		const logs = store();
		onTestFinished(() => logs.sqlite.close());
		const delivered = new Map<string, Map<string, OrganizationAuditEvent>>();
		let unavailable = true;
		const bindings = {
			...coreBindings,
			LOGS_DB: logs.binding,
			WORKSPACE_RUNTIME: {
				async organizationAuditAppend(
					org: string,
					events: OrganizationAuditEvent[],
				) {
					if (unavailable) throw new Error("Store unavailable");
					const records =
						delivered.get(org) ?? new Map<string, OrganizationAuditEvent>();
					for (const item of events)
						records.set(item.id, structuredClone(item));
					delivered.set(org, records);
					return { status: "live" as const, value: events };
				},
			},
		};
		await withCoreStore(bindings, async () => {
			const db = coreDb(bindings);
			await db.insert(coreTable(db, organizations)).values({
				id: event.organizationId,
				name: "Before",
				slug: "example",
			});
			const audit = {
				...event,
				id: "atomic",
				action: "approval.approved",
				occurredAt: new Date("2026-11-26T00:00:00Z"),
			};
			const restoreInsert = await failOutboxOperation(db, dialect, "INSERT");
			await expect(
				updateOrganization(db, event.organizationId, { name: "After" }, audit),
			).rejects.toThrow("outbox insert unavailable");
			expect((await getOrganizationById(db, event.organizationId))?.name).toBe(
				"Before",
			);
			await restoreInsert();
			await expect(
				updateOrganization(db, event.organizationId, { name: "After" }, audit),
			).resolves.toMatchObject({ name: "After" });
			await insertAuditEvent(db, {
				...event,
				id: "denied",
				action: "mcp.access.denied",
			});
			await insertAuditEventsBatch(db, [
				{ ...event, id: "batch", organizationId: "org-other" },
			]);
			expect(
				await readAuditEventById(db, event.organizationId, "atomic"),
			).toMatchObject({ id: "atomic" });
			expect(
				await readAuditEventById(db, "org-other", "atomic"),
			).toBeUndefined();
			expect(
				await listGovernanceAuditEvents(db, event.organizationId),
			).toHaveLength(1);
			expect(
				await listHomeOperatorDecisionAuditEvents(db, {
					organizationId: event.organizationId,
					since: new Date(0),
					actions: [audit.action],
					limit: 10,
				}),
			).toHaveLength(1);
			await expect(drainAuditDeliveryOutbox(db, bindings)).rejects.toThrow(
				"pending",
			);
			expect(await coreRowCount(db, auditDeliveryOutbox)).toBe(3);
			unavailable = false;
			const restoreDelete = await failOutboxOperation(db, dialect, "DELETE");
			await expect(drainAuditDeliveryOutbox(db, bindings)).rejects.toThrow(
				"pending",
			);
			await restoreDelete();
			expect(await drainAuditDeliveryOutbox(db, bindings)).toBe(3);
			await insertAuditEvent(db, {
				...audit,
				ignoreDuplicates: true,
				occurredAt: new Date("2026-11-27T00:00:00Z"),
			});
			expect(await drainAuditDeliveryOutbox(db, bindings)).toBe(1);
			expect(await drainAuditDeliveryOutbox(db, bindings)).toBe(0);
			expect(delivered.get(event.organizationId)?.size).toBe(2);
			expect(delivered.get("org-other")?.size).toBe(1);
			expect(delivered.get(event.organizationId)?.get("atomic")).toMatchObject({
				actorId: event.actorId,
				timestamp: 1795651200,
			});
			expect(
				(
					await searchAuditEvents(db, {
						organizationId: event.organizationId,
					})
				).data,
			).toHaveLength(2);
			expect(await coreRowCount(db, auditEvents)).toBe(0);
			expect(await coreRowCount(db, auditDeliveryOutbox)).toBe(0);
			expect(
				logs.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
			).toEqual({ n: 3 });
			await insertAuditEventsBatch(db, [{ ...event, id: "moving" }]);
			let moved = false;
			const duringDelivery = await readAuditStores(db, async (store) => {
				const table = auditReadTable(store);
				const rows = await store
					.select(auditReadColumns(store))
					.from(table)
					.where(eq(table.id, "moving"));
				if (!rows.length && !moved) {
					moved = true;
					await drainAuditDeliveryOutbox(db, bindings);
				}
				return rows;
			});
			expect(duringDelivery?.flat().some((row) => row.id === "moving")).toBe(
				true,
			);
		});
		if (dialect === "d1") {
			const workflowDb = coreDb(bindings);
			await insertAuditEvent(workflowDb, { ...event, id: "workflow" });
			expect(await drainAuditDeliveryOutbox(workflowDb, bindings)).toBe(1);
			expect(await coreRowCount(workflowDb, auditEvents)).toBe(0);
		}
	},
);

it.each(coreDialects)(
	"delivers older %s expiry receipts before newer events with smaller IDs",
	async (dialect) => {
		const { db, close } = await auditCore(dialect);
		const logs = store();
		const append = vi.fn(
			async (_org: string, events: OrganizationAuditEvent[]) => ({
				status: "live" as const,
				value: events,
			}),
		);
		const bindings = {
			LOGS_DB: logs.binding,
			WORKSPACE_RUNTIME: { organizationAuditAppend: append },
		};
		try {
			configureAuditDelivery(db, bindings);
			const expiry = {
				...event,
				id: "z-expiry",
				action: "interaction.expiry.run",
				occurredAt: new Date("2026-11-01T00:00:00Z"),
			};
			const newerAt = new Date("2026-11-02T00:00:00Z");
			const newer = Array.from({ length: 500 }, (_, index) => ({
				...event,
				id: `a-newer-${String(index).padStart(3, "0")}`,
				occurredAt: newerAt,
			}));
			// D1 uses insertion order; Postgres must deliver the older event even if queued last.
			await insertAuditEventsBatch(
				db,
				dialect === "postgres" ? [...newer, expiry] : [expiry, ...newer],
			);
			// One organization is capped at 100 slots of the 500-row page.
			expect(await drainAuditDeliveryOutbox(db, bindings)).toBe(100);
			expect(append.mock.calls[0]![1][0]?.id).toBe("z-expiry");
			expect(
				logs.sqlite
					.prepare("SELECT id FROM audit_events WHERE id = 'z-expiry'")
					.get(),
			).toEqual({ id: "z-expiry" });
			expect(await coreRowCount(db, auditDeliveryOutbox)).toBe(401);
			expect(await drainAuditDeliveryOutbox(db, bindings)).toBe(100);
			expect(append.mock.calls[1]![1][0]?.id).toBe("a-newer-099");
		} finally {
			logs.sqlite.close();
			await close();
		}
	},
);

it.each([
	{ dialect: "d1", backlog: 600 },
	{ dialect: "postgres", backlog: 150 },
] as const)(
	"caps a failing organization's share of the $dialect drain page",
	async ({ dialect, backlog }) => {
		const { db, close } = await auditCore(dialect);
		const logs = store();
		const delivered = new Map<string, OrganizationAuditEvent[]>();
		let unavailable = true;
		const append = vi.fn(
			async (org: string, events: OrganizationAuditEvent[]) => {
				if (org === "org-bad" && unavailable)
					throw new Error("Store unavailable");
				const rows = delivered.get(org) ?? [];
				rows.push(...events.map((row) => structuredClone(row)));
				delivered.set(org, rows);
				return { status: "live" as const, value: events };
			},
		);
		const bindings = {
			LOGS_DB: logs.binding,
			WORKSPACE_RUNTIME: { organizationAuditAppend: append },
		};
		const stuckIds = Array.from(
			{ length: backlog },
			(_, i) => `stuck-${String(i).padStart(4, "0")}`,
		);
		const healthyIds = Array.from(
			{ length: 60 },
			(_, i) => `healthy-${String(i).padStart(4, "0")}`,
		);
		const pending = [
			...stuckIds.map((id) => ({ ...event, id, organizationId: "org-bad" })),
			...healthyIds.map((id) => ({ ...event, id, organizationId: "org-good" })),
		];

		try {
			configureAuditDelivery(db, bindings);
			await insertAuditEventsBatch(db, pending);

			await expect(drainAuditDeliveryOutbox(db, bindings)).rejects.toThrow(
				"pending",
			);
			const failedAttempt = append.mock.calls.find(
				([org]) => org === "org-bad",
			);
			expect(failedAttempt?.[1].map((row) => row.id)).toEqual(
				stuckIds.slice(0, 100),
			);
			expect(
				delivered
					.get("org-good")
					?.map((row) => row.id)
					.sort(),
			).toEqual(healthyIds);
			expect(
				logs.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
			).toEqual({ n: 60 });

			unavailable = false;
			for (let remaining = backlog; remaining > 0; remaining -= 100)
				expect(await drainAuditDeliveryOutbox(db, bindings)).toBe(
					Math.min(100, remaining),
				);
			expect(await drainAuditDeliveryOutbox(db, bindings)).toBe(0);
			expect(delivered.get("org-bad")?.map((row) => row.id)).toEqual(stuckIds);
		} finally {
			logs.sqlite.close();
			await close();
		}
	},
);

it("reaches healthy tenants queued behind a capped head page", async () => {
	const main = store();
	const logs = store();
	const bulk = Array.from({ length: 450 }, (_, i) => ({
		...event,
		id: `bulk-${i}`,
		organizationId: "org-bulk",
	}));
	const tail = Array.from({ length: 60 }, (_, i) => ({
		...event,
		id: `tail-${i}`,
		organizationId: "org-tail",
	}));
	try {
		configureAuditDelivery(main.db, {
			LOGS_DB: logs.binding,
			WORKSPACE_RUNTIME: {},
		});
		await insertAuditEventsBatch(main.db, [...bulk, ...tail]);
		expect((await readAuditDrainPage(main.db)).map(({ id }) => id)).toEqual(
			[...bulk.slice(0, 100), ...tail].map(({ id }) => id),
		);
	} finally {
		main.sqlite.close();
		logs.sqlite.close();
	}
});

it("fills a Postgres drain page in time and ID order across many organizations", async () => {
	const pg = await createMigratedPostgres();
	try {
		await pg.engine.exec(`
			INSERT INTO audit_delivery_outbox
				(id, organization_id, actor_id, actor_type, action, resource_type, timestamp)
			SELECT 'z-bulk-' || lpad(n::text, 3, '0'), 'org-bulk', 'user-1', 'user',
				'organization.updated', 'organization', timestamptz '2026-11-01T00:00:00Z'
			FROM generate_series(0, 509) n
			UNION ALL
			SELECT 'small-' || lpad(n::text, 3, '0'), 'org-' || lpad((n / 10)::text, 2, '0'),
				'user-1', 'user', 'organization.updated', 'organization', timestamptz '2026-11-02T00:00:00Z'
			FROM generate_series(0, 409) n
		`);
		const page = await readAuditDrainPage(pg.db);
		expect(page.map(({ id }) => id)).toEqual([
			...Array.from(
				{ length: 100 },
				(_, i) => `z-bulk-${String(i).padStart(3, "0")}`,
			),
			...Array.from(
				{ length: 400 },
				(_, i) => `small-${String(i).padStart(3, "0")}`,
			),
		]);
		expect(page[0]?.orderKey).toEqual(new Date("2026-11-01T00:00:00Z"));
	} finally {
		await pg.close();
	}
});

it("queues Postgres audit writes on the outbox and drains them to LOGS_DB", async () => {
	const pg = await createMigratedPostgres();
	const logs = store();
	try {
		const delivered = new Map<string, OrganizationAuditEvent[]>();
		const bindings = {
			LOGS_DB: logs.binding,
			WORKSPACE_RUNTIME: {
				async organizationAuditAppend(
					org: string,
					events: OrganizationAuditEvent[],
				) {
					delivered.set(org, events);
					return { status: "live" as const, value: events };
				},
			},
		};
		configureLogStore(pg.db, bindings, [], postgresClientView(pg.db));
		configureAuditDelivery(pg.db, bindings);
		const change = { ...event, action: "organization.updated" };
		await insertAuditEvent(pg.db, {
			...change,
			id: "pending",
			occurredAt: new Date("2026-10-25T14:59:59.500Z"),
		});
		await insertAuditEvent(pg.db, {
			...event,
			id: "telemetry",
			action: "mcp.tool.execute",
			occurredAt: new Date("2026-10-25T14:59:59.000Z"),
		});
		await insertAuditEvent(pg.db, {
			...event,
			id: "policy",
			action: "approval.approved",
			metadata: { resolvedBy: "policy" },
			occurredAt: new Date("2026-10-25T15:00:00Z"),
		});
		const other = {
			...change,
			id: "batch-pending",
			organizationId: "org-other",
			occurredAt: new Date("2026-10-25T14:59:59Z"),
		};
		await insertAuditEventsBatch(pg.db, [
			{ ...other, metadata: { aa: 2, zz: 1 } },
		]);
		// Routine receipts write straight to LOGS_DB; the rest waits on the outbox.
		expect(
			logs.sqlite.prepare("SELECT id FROM audit_events ORDER BY id").all(),
		).toEqual([{ id: "policy" }, { id: "telemetry" }]);
		expect(
			(
				await pg.engine.query(
					"SELECT id FROM audit_delivery_outbox ORDER BY id",
				)
			).rows,
		).toEqual([{ id: "batch-pending" }, { id: "pending" }]);
		expect(
			(await pg.engine.query("SELECT count(*)::int AS n FROM audit_events"))
				.rows,
		).toEqual([{ n: 0 }]);
		const found = await searchAuditEvents(pg.db, {
			organizationId: event.organizationId,
		});
		expect(found.data.map((row) => row.id).sort()).toEqual([
			"pending",
			"policy",
			"telemetry",
		]);
		const exportPage = {
			organizationId: event.organizationId,
			startDate: "2026-10-25T14:00:00.000Z",
			endDate: "2026-10-25T14:59:59.999Z",
			limit: 1,
		};
		const [first] = await readAuditDailyExportPage(pg.db, exportPage);
		expect(first?.id).toBe("telemetry");
		const nextPage = {
			...exportPage,
			cursor: { id: "telemetry", timestamp: "2026-10-25T14:59:59.000Z" },
		};
		expect((await readAuditDailyExportPage(pg.db, nextPage))[0]).toMatchObject({
			id: "pending",
			timestamp: new Date("2026-10-25T14:59:59.500Z"),
		});
		// A legacy LOGS_DB copy may serialize metadata differently from jsonb.
		await insertAuditEvent(logs.db, { ...other, metadata: { zz: 1, aa: 2 } });
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(2);
		expect((await readAuditDailyExportPage(pg.db, nextPage))[0]).toMatchObject({
			id: "pending",
			timestamp: new Date("2026-10-25T14:59:59.000Z"),
		});
		expect(delivered.get("org-other")?.map((row) => row.id)).toEqual([
			"batch-pending",
		]);
		expect(
			logs.sqlite.prepare("SELECT id FROM audit_events ORDER BY id").all(),
		).toEqual(
			["batch-pending", "pending", "policy", "telemetry"].map((id) => ({ id })),
		);
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(0);
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
});

it("moves Postgres routine receipts whose milliseconds and trace_id LOGS_DB cannot hold", async () => {
	const pg = await createMigratedPostgres();
	const logs = store();
	try {
		configureLogStore(
			pg.db,
			{ LOGS_DB: logs.binding },
			[],
			postgresClientView(pg.db),
		);
		await pg.db.insert(coreTable(pg.db, auditEvents)).values({
			...event,
			id: "policy-approval",
			action: "approval.approved",
			metadata: { resolvedBy: "policy", traceId: "trace-example" },
			timestamp: new Date("2026-11-29T16:00:00.123Z"),
		});
		expect(await moveRoutineAuditEventsToLogs(pg.db)).toBe(1);
		expect(
			logs.sqlite.prepare("SELECT id, trace_id FROM audit_events").all(),
		).toEqual([{ id: "policy-approval", trace_id: "trace-example" }]);
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
});
