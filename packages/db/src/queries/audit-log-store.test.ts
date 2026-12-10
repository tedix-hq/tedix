import { asc, eq, getColumns, lte, sql } from "drizzle-orm";
import { listGovernanceAuditEvents } from "./governance-overview";
import { listHomeOperatorDecisionAuditEvents } from "./home-reflection";
import { coreDb, withCoreStore } from "../core-store/scope";
import { organizations } from "../schema/organizations";
import { updateOrganization } from "./organizations";
import {
	drainAuditDeliveryOutbox,
	readAuditDrainPage,
	readAuditEventById,
	readAuditStores,
	auditReadColumns,
	auditReadTable,
} from "./audit-delivery";
import type { OrganizationAuditEvent } from "./durable-sqlite/organization-log-rpc";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { configureLogStore, createDbClient } from "../client";
import { coreTable, postgresClientView } from "../core-store/client";
import { configureAuditDelivery } from "./audit-delivery-context";
import { createPGliteFacade } from "../test/pglite-facade";
import { pgTableDdl } from "../test/pg-schema-ddl";
import {
	auditDeliveryOutbox as pgAuditDeliveryOutbox,
	auditEvents as pgAuditEvents,
} from "../schema-pg/core";
import { auditDeliveryOutbox, auditEvents } from "../schema/audit-events";
import { auditMetadataRefs } from "../schema/audit-metadata-refs";
import { logPartition } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";

import {
	buildInsertAuditEventStatement,
	getAuditEventsByResource,
	insertAuditEvent,
	insertAuditEventsBatch,
	insertMcpAuditEventsBatch,
	moveRoutineAuditEventsToLogs,
	searchAuditEvents,
} from "./audit";
import {
	copyD1RetentionRowsToLogs,
	d1RetentionPolicyCutoff,
	deleteD1RetentionRows,
	getD1RetentionTableSpec,
	isD1RetentionExpired,
	readD1RetentionPage,
	verifyD1LogsCopy,
} from "./d1-retention";
import {
	getAnalyticsAppFreshness,
	listRecentAnalyticsAuditActivity,
} from "./analytics-audit";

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
	const binding = createD1Facade(sqlite);
	return { sqlite, binding, db: createDbClient(binding) };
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
	it("routes policy approvals and drains atomic receipts without losing rows on failure or replay", async () => {
		const main = store();
		const logs = store();
		configureLogStore(main.db, { LOGS_DB: logs.binding });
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
		await insertAuditEventsBatch(
			main.db,
			Array.from({ length: 20 }, (_, i) => ({
				...policy,
				id: `atomic-${i}`,
				organizationId: i % 2 ? "org-other" : event.organizationId,
			})),
		);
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
		).toEqual({ n: 22 });
		logs.sqlite.exec("DROP TRIGGER fail_copy");
		await insertAuditEvent(logs.db, {
			...policy,
			id: "atomic-0",
			metadata: { resolvedBy: "policy", approvalReason: "Wrong copy" },
		});
		await expect(moveRoutineAuditEventsToLogs(main.db)).rejects.toThrow(
			"copy mismatch",
		);
		expect(
			main.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
		).toEqual({ n: 22 });
		logs.sqlite.exec("DELETE FROM audit_events WHERE id='atomic-0'");
		main.sqlite.exec(
			"CREATE TRIGGER fail_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT,'delete failed'); END",
		);
		await expect(moveRoutineAuditEventsToLogs(main.db)).rejects.toThrow();
		expect(
			logs.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
		).toEqual({ n: 22 });
		main.sqlite.exec("DROP TRIGGER fail_delete");
		expect(await moveRoutineAuditEventsToLogs(main.db)).toBe(21);
		expect(await moveRoutineAuditEventsToLogs(main.db)).toBe(0);
		expect(main.sqlite.prepare("SELECT id FROM audit_events").all()).toEqual([
			{ id: "human" },
		]);
		const rows = await searchAuditEvents(main.db, {
			organizationId: event.organizationId,
			action: "approval.approved",
		});
		expect(rows.data).toHaveLength(12);
		expect(rows.data.find((row) => row.id === "atomic-0")?.metadata).toEqual(
			policy.metadata,
		);
		expect(
			await listGovernanceAuditEvents(main.db, event.organizationId, 20),
		).toHaveLength(12);
		expect(
			await listHomeOperatorDecisionAuditEvents(main.db, {
				organizationId: event.organizationId,
				since: new Date(0),
				actions: ["approval.approved"],
				limit: 20,
			}),
		).toHaveLength(12);
		main.sqlite.close();
		logs.sqlite.close();
	});

	it("moves fresh approvals and expiry receipts before either historical backlog", async () => {
		const main = store();
		const logs = store();
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		const old = new Date("2026-10-27T10:00:00Z");
		const fresh = new Date("2026-11-26T09:00:00Z");
		await insertAuditEventsBatch(main.db, [
			...Array.from({ length: 501 }, (_, i) => ({
				...event,
				id: `old-expiry-${i}`,
				action: "interaction.expiry.run",
				occurredAt: old,
			})),
			...Array.from({ length: 501 }, (_, i) => ({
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
		expect(await moveRoutineAuditEventsToLogs(main.db)).toBe(500);
		expect(
			logs.sqlite
				.prepare("SELECT id FROM audit_events WHERE timestamp = ? ORDER BY id")
				.all(fresh.getTime() / 1000),
		).toEqual([{ id: "fresh-approval" }, { id: "fresh-expiry" }]);
		expect(await moveRoutineAuditEventsToLogs(main.db)).toBe(500);
		expect(await moveRoutineAuditEventsToLogs(main.db)).toBe(4);
		expect(main.sqlite.prepare("SELECT id FROM audit_events").all()).toEqual([
			{ id: "human" },
		]);
		main.sqlite.close();
		logs.sqlite.close();
	});

	it("accepts a routine log copy whose JSON keys are ordered differently", async () => {
		const main = store();
		const logs = store();
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		const occurredAt = new Date("2026-11-28T00:00:00Z");
		await insertAuditEventsBatch(main.db, [
			{
				...event,
				id: "routine",
				action: "approval.approved",
				actorId: "policy",
				metadata: { resolvedBy: "policy", approvalReason: "Tenant rule" },
				occurredAt,
			},
		]);
		// A copy written before the Postgres cutover keeps its own key order.
		logs.sqlite
			.prepare(
				`INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
				 VALUES ('routine', ?, 'policy', 'user', 'approval.approved', 'mcp_tool', 'example_tool', ?, NULL, NULL, ?)`,
			)
			.run(
				event.organizationId,
				'{"approvalReason":"Tenant rule","resolvedBy":"policy"}',
				Math.floor(occurredAt.getTime() / 1000),
			);
		expect(await moveRoutineAuditEventsToLogs(main.db)).toBe(1);
		expect(
			main.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
		).toEqual({ n: 0 });
		main.sqlite.close();
		logs.sqlite.close();
	});

	it("writes 100 telemetry rows in one batch without dictionary access and retains inline metadata", async () => {
		const main = store();
		const logs = store();
		const batch = vi.spyOn(logs.binding, "batch");
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		// A missing dictionary makes any accidental read or dictionary write fail.
		logs.sqlite.exec("DROP TABLE audit_metadata_refs");
		const occurredAt = new Date("2026-11-23T15:00:00Z");
		await insertMcpAuditEventsBatch(
			main.db,
			Array.from({ length: 100 }, (_, i) => ({
				...event,
				id: `event-${i}`,
				occurredAt,
			})),
		);
		expect(batch).toHaveBeenCalledTimes(1);
		expect(
			logs.sqlite.prepare("SELECT count(*) AS n FROM audit_events").get(),
		).toEqual({ n: 100 });
		expect(
			main.sqlite.prepare("SELECT count(*) AS n FROM audit_events").get(),
		).toEqual({ n: 0 });
		const rows = await getAuditEventsByResource(
			main.db,
			event.organizationId,
			event.resourceType,
			event.resourceId,
		);
		expect(rows[0]!.metadata).toEqual({
			appId: "app-example",
			clientId: "client-example",
		});
		expect(rows[0]!.timestamp).toEqual(occurredAt);
		await expect(
			insertMcpAuditEventsBatch(main.db, [
				{ ...event, action: "mcp.access.denied" },
			]),
		).rejects.toThrow("Only MCP execution telemetry");
		main.sqlite.close();
		logs.sqlite.close();
	});

	it("persists access denials with full attribution when the dictionary is overloaded", async () => {
		const main = store();
		const logs = store();
		configureLogStore(main.db, { LOGS_DB: logs.binding });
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
		const telemetry = [
			"mcp.tool.execute",
			"mcp.tool.error",
			"mcp.code.execute",
			"mcp.code.error",
			"mcp.prompt.execute",
			"mcp.prompt.error",
			"mcp.resource.read",
			"mcp.resource.error",
		];
		for (const action of telemetry) {
			await insertAuditEvent(main.db, {
				...event,
				id: `legacy:${action}`,
				action,
				occurredAt: new Date("2026-10-06T12:00:00Z"),
			});
		}
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		for (const action of telemetry) {
			await insertAuditEvent(main.db, { ...event, id: action, action });
		}
		const retained = [
			"mcp.access.denied",
			"mcp.payment.required",
			"mcp.payment.rejected",
			"mcp.payment.settled",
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
		).toEqual(
			[...telemetry.map((action) => `legacy:${action}`), ...retained, "batch"]
				.sort()
				.map((id) => ({ id })),
		);
		expect(
			logs.sqlite.prepare("SELECT id FROM audit_events ORDER BY id").all(),
		).toEqual([...telemetry].sort().map((id) => ({ id })));
		const table = getD1RetentionTableSpec("audit_events")!;
		const cutoff = d1RetentionPolicyCutoff(
			table,
			new Date("2026-10-21T12:00:00Z"),
			{ keepDays: 90 },
		);
		const expired = (await readD1RetentionPage(main.db, table, null)).filter(
			(row) => isD1RetentionExpired(table, row.timestamp, cutoff, row.action),
		);
		expect(expired).toHaveLength(8);
		const copied = await copyD1RetentionRowsToLogs(logs.db, table, expired);
		const verification = verifyD1LogsCopy(table, expired, copied);
		expect(verification.missing).toEqual([]);
		expect(verification.mismatched).toEqual([]);
		expect(await deleteD1RetentionRows(main.db, table, expired, cutoff)).toBe(
			8,
		);
		expect(
			main.sqlite
				.prepare("SELECT id FROM audit_events WHERE id LIKE 'legacy:%'")
				.all(),
		).toEqual([]);
		for (const action of telemetry) {
			const result = await searchAuditEvents(main.db, {
				organizationId: event.organizationId,
				action,
			});
			expect(result.data.map((row) => row.id).sort()).toEqual(
				[
					action,
					`legacy:${action}`,
					...(action === event.action ? ["batch"] : []),
				].sort(),
			);
		}
	});

	it("retains legacy behavior without a binding and security events in main with a binding", async () => {
		const main = store();
		const logs = store();
		await insertAuditEvent(main.db, { ...event, id: "legacy" });
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		await insertAuditEvent(main.db, { ...event, id: "tool" });
		await insertAuditEvent(main.db, {
			...event,
			id: "denied",
			action: "mcp.access.denied",
		});
		expect(
			main.sqlite.prepare("SELECT id FROM audit_events ORDER BY id").all(),
		).toEqual([{ id: "denied" }, { id: "legacy" }]);
		expect(logs.sqlite.prepare("SELECT id FROM audit_events").all()).toEqual([
			{ id: "tool" },
		]);
		expect(
			(await searchAuditEvents(main.db, { organizationId: "org-other" })).total,
		).toBe(0);
		const resource = await getAuditEventsByResource(
			main.db,
			event.organizationId,
			event.resourceType,
			event.resourceId,
		);
		expect(resource).toHaveLength(3);
		expect(
			resource.every(
				(row) =>
					row.metadata?.clientId === "client-example" &&
					!("oauthClientId" in row.metadata),
			),
		).toBe(true);
	});

	it("paginates the merged timeline and sums analytics across the cutover", async () => {
		const main = store();
		const logs = store();
		await insertAuditEvent(main.db, {
			...event,
			id: "old",
			action: "mcp.session.open",
			occurredAt: new Date("2026-01-01T00:00:00Z"),
		});
		configureLogStore(main.db, { LOGS_DB: logs.binding });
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
		const page = await searchAuditEvents(main.db, {
			organizationId: event.organizationId,
			limit: 1,
			offset: 1,
		});
		expect(page.total).toBe(3);
		expect(page.data.map((row) => row.id)).toEqual(["middle"]);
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
		const prepare = vi.spyOn(main.binding, "prepare");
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
		expect(
			prepare.mock.calls.some(([statement]) => statement.includes("SUM(")),
		).toBe(false);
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

it("applies the same tied timestamp cursor in both stores before merging", async () => {
	const main = store();
	const logs = store();
	try {
		for (const [db, ids] of [
			[main.db, ["d", "b"]],
			[logs.db, ["c", "a"]],
		] as const) {
			for (const id of ids)
				await insertAuditEvent(db, {
					...event,
					id,
					occurredAt: new Date("2026-01-01T00:00:00Z"),
				});
		}
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		const result = await searchAuditEvents(main.db, {
			organizationId: event.organizationId,
			limit: 2,
			cursor: { timestamp: "2026-01-01T00:00:00Z", id: "d" },
		});
		expect(result.data.map((row) => row.id)).toEqual(["c", "b"]);
	} finally {
		main.sqlite.close();
		logs.sqlite.close();
	}
});

it("keeps atomic audit delivery pending until both stores confirm, then drains without main audit writes", async () => {
	const main = store();
	const logs = store();
	main.sqlite.exec(schemaDdl(organizations));
	await main.db
		.insert(organizations)
		.values({ id: event.organizationId, name: "Before", slug: "example" });
	const delivered = new Map<string, Map<string, OrganizationAuditEvent>>();
	let unavailable = true;
	const bindings = {
		DB: main.binding,
		LOGS_DB: logs.binding,
		WORKSPACE_RUNTIME: {
			async organizationAuditAppend(
				org: string,
				events: OrganizationAuditEvent[],
			) {
				if (unavailable) throw new Error("Store unavailable");
				const records =
					delivered.get(org) ?? new Map<string, OrganizationAuditEvent>();
				for (const item of events) records.set(item.id, structuredClone(item));
				delivered.set(org, records);
				return { status: "live" as const, value: events };
			},
		},
	};
	try {
		await withCoreStore(bindings, async () => {
			const audit = {
				...event,
				id: "atomic",
				action: "approval.approved",
				occurredAt: new Date("2026-11-26T00:00:00Z"),
			};
			main.sqlite.exec(
				"CREATE TRIGGER fail_outbox BEFORE INSERT ON audit_delivery_outbox BEGIN SELECT RAISE(ABORT,'outbox unavailable'); END",
			);
			await expect(
				updateOrganization(
					main.db,
					event.organizationId,
					{ name: "After" },
					audit,
				),
			).rejects.toThrow();
			expect(
				main.sqlite.prepare("SELECT name FROM organizations").get(),
			).toEqual({ name: "Before" });
			main.sqlite.exec("DROP TRIGGER fail_outbox");
			await updateOrganization(
				main.db,
				event.organizationId,
				{ name: "After" },
				audit,
			);
			await insertAuditEvent(main.db, {
				...event,
				id: "denied",
				action: "mcp.access.denied",
			});
			await insertAuditEventsBatch(main.db, [
				{ ...event, id: "batch", organizationId: "org-other" },
			]);
			await insertMcpAuditEventsBatch(main.db, [{ ...event, id: "telemetry" }]);
			expect(
				await readAuditEventById(main.db, event.organizationId, "atomic"),
			).toMatchObject({ id: "atomic" });
			expect(
				await readAuditEventById(main.db, "org-other", "atomic"),
			).toBeUndefined();
			expect(
				await listGovernanceAuditEvents(main.db, event.organizationId),
			).toHaveLength(1);
			expect(
				await listHomeOperatorDecisionAuditEvents(main.db, {
					organizationId: event.organizationId,
					since: new Date(0),
					actions: [audit.action],
					limit: 10,
				}),
			).toHaveLength(1);
			await expect(drainAuditDeliveryOutbox(main.db, bindings)).rejects.toThrow(
				"pending",
			);
			expect(
				main.sqlite
					.prepare("SELECT count(*) n FROM audit_delivery_outbox")
					.get(),
			).toEqual({ n: 4 });
			unavailable = false;
			main.sqlite.exec(
				"CREATE TRIGGER fail_delete BEFORE DELETE ON audit_delivery_outbox BEGIN SELECT RAISE(ABORT,'delete unavailable'); END",
			);
			await expect(drainAuditDeliveryOutbox(main.db, bindings)).rejects.toThrow(
				"pending",
			);
			main.sqlite.exec("DROP TRIGGER fail_delete");
			expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(4);
			await insertAuditEvent(main.db, {
				...audit,
				ignoreDuplicates: true,
				occurredAt: new Date("2026-11-27T00:00:00Z"),
			});
			expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(1);
			expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(0);
			expect(delivered.get(event.organizationId)?.size).toBe(3);
			expect(delivered.get("org-other")?.size).toBe(1);
			expect(delivered.get(event.organizationId)?.get("atomic")).toMatchObject({
				actorId: event.actorId,
				timestamp: 1795651200,
			});
			expect(
				(
					await searchAuditEvents(main.db, {
						organizationId: event.organizationId,
					})
				).data,
			).toHaveLength(3);
			expect(
				main.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
			).toEqual({ n: 0 });
			expect(
				main.sqlite
					.prepare("SELECT count(*) n FROM audit_delivery_outbox")
					.get(),
			).toEqual({ n: 0 });
			expect(
				logs.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
			).toEqual({ n: 4 });
			await insertAuditEvent(main.db, { ...event, id: "moving" });
			let moved = false;
			const duringDelivery = await readAuditStores(main.db, async (store) => {
				const table = auditReadTable(store);
				const rows = await store
					.select(auditReadColumns(store))
					.from(table)
					.where(eq(table.id, "moving"));
				if (!rows.length && !moved) {
					moved = true;
					await drainAuditDeliveryOutbox(main.db, bindings);
				}
				return rows;
			});
			expect(duringDelivery?.flat().some((row) => row.id === "moving")).toBe(
				true,
			);
		});
		const workflowDb = coreDb(bindings);
		await insertAuditEvent(workflowDb, { ...event, id: "workflow" });
		expect(await drainAuditDeliveryOutbox(workflowDb, bindings)).toBe(1);
		expect(
			main.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
		).toEqual({ n: 0 });
	} finally {
		main.sqlite.close();
		logs.sqlite.close();
	}
});

it("delivers older expiry receipts before newer events with smaller IDs", async () => {
	const main = store();
	const logs = store();
	const append = vi.fn(
		async (_org: string, events: OrganizationAuditEvent[]) => ({
			status: "live" as const,
			value: events,
		}),
	);
	const bindings = {
		DB: main.binding,
		LOGS_DB: logs.binding,
		WORKSPACE_RUNTIME: { organizationAuditAppend: append },
	};
	try {
		await withCoreStore(bindings, async () => {
			await insertAuditEvent(main.db, {
				...event,
				id: "z-expiry",
				action: "interaction.expiry.run",
			});
			for (let index = 0; index < 500; index++) {
				await insertAuditEvent(main.db, {
					...event,
					id: `a-newer-${index}`,
				});
			}
			// One organization is capped at 100 slots of the 500-row page.
			expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(100);
			expect(append.mock.calls[0]![1][0]?.id).toBe("z-expiry");
			expect(
				logs.sqlite
					.prepare("SELECT id FROM audit_events WHERE id = 'z-expiry'")
					.get(),
			).toEqual({ id: "z-expiry" });
			expect(
				main.sqlite
					.prepare("SELECT count(*) n FROM audit_delivery_outbox")
					.get(),
			).toEqual({ n: 401 });
			expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(100);
			expect(append.mock.calls[1]![1][0]?.id).toBe("a-newer-99");
		});
	} finally {
		main.sqlite.close();
		logs.sqlite.close();
	}
});

it("caps a persistently failing organization's share of the drain page", async () => {
	const main = store();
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
		DB: main.binding,
		LOGS_DB: logs.binding,
		WORKSPACE_RUNTIME: { organizationAuditAppend: append },
	};
	try {
		await withCoreStore(bindings, async () => {
			// A wedged tenant older than the page used to fill all 500 slots.
			await insertAuditEventsBatch(
				main.db,
				Array.from({ length: 600 }, (_, i) => ({
					...event,
					id: `stuck-${String(i).padStart(4, "0")}`,
					organizationId: "org-bad",
				})),
			);
			await insertAuditEventsBatch(
				main.db,
				Array.from({ length: 60 }, (_, i) => ({
					...event,
					id: `healthy-${String(i).padStart(4, "0")}`,
					organizationId: "org-good",
				})),
			);
			await expect(drainAuditDeliveryOutbox(main.db, bindings)).rejects.toThrow(
				"pending",
			);
			const calls = Object.fromEntries(
				append.mock.calls.map(([org, events]) => [org, events]),
			);
			// The wedged tenant keeps only its share, attempted oldest-first.
			expect(calls["org-bad"]!.map((row) => row.id)).toEqual(
				Array.from(
					{ length: 100 },
					(_, i) => `stuck-${String(i).padStart(4, "0")}`,
				),
			);
			expect(calls["org-good"]!.map((row) => row.id).sort()).toEqual(
				Array.from(
					{ length: 60 },
					(_, i) => `healthy-${String(i).padStart(4, "0")}`,
				).sort(),
			);
			// Healthy rows were acknowledged, verified in LOGS_DB and deleted;
			// the failing tenant's rows stay pending.
			expect(
				logs.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
			).toEqual({ n: 60 });
			expect(
				main.sqlite
					.prepare(
						"SELECT organization_id, count(*) n FROM audit_delivery_outbox GROUP BY organization_id",
					)
					.all(),
			).toEqual([{ organization_id: "org-bad", n: 600 }]);
			// Recovery drains the backlog in order over several ticks.
			unavailable = false;
			for (let tick = 0; tick < 6; tick++)
				expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(100);
			expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(0);
			expect(delivered.get("org-bad")!.map((row) => row.id)).toEqual(
				Array.from(
					{ length: 600 },
					(_, i) => `stuck-${String(i).padStart(4, "0")}`,
				),
			);
		});
	} finally {
		main.sqlite.close();
		logs.sqlite.close();
	}
});

it("reaches healthy tenants queued behind a capped head page", async () => {
	const main = store();
	const logs = store();
	const delivered = new Map<string, OrganizationAuditEvent[]>();
	const append = vi.fn(
		async (org: string, events: OrganizationAuditEvent[]) => {
			const rows = delivered.get(org) ?? [];
			rows.push(...events.map((row) => structuredClone(row)));
			delivered.set(org, rows);
			return { status: "live" as const, value: events };
		},
	);
	const bindings = {
		DB: main.binding,
		LOGS_DB: logs.binding,
		WORKSPACE_RUNTIME: { organizationAuditAppend: append },
	};
	try {
		await withCoreStore(bindings, async () => {
			// The head page ends inside a capped tenant's backlog; the healthy
			// tenant's rows that complete the page sit deeper in the queue.
			await insertAuditEventsBatch(
				main.db,
				Array.from({ length: 450 }, (_, i) => ({
					...event,
					id: `bulk-${String(i).padStart(4, "0")}`,
					organizationId: "org-bulk",
				})),
			);
			await insertAuditEventsBatch(
				main.db,
				Array.from({ length: 60 }, (_, i) => ({
					...event,
					id: `tail-${String(i).padStart(4, "0")}`,
					organizationId: "org-tail",
				})),
			);
			expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(160);
			expect(delivered.get("org-bulk")!.map((row) => row.id)).toEqual(
				Array.from(
					{ length: 100 },
					(_, i) => `bulk-${String(i).padStart(4, "0")}`,
				),
			);
			expect(delivered.get("org-tail")!.map((row) => row.id)).toEqual(
				Array.from(
					{ length: 60 },
					(_, i) => `tail-${String(i).padStart(4, "0")}`,
				),
			);
			// The next page continues the capped tenant's backlog in order.
			expect(await drainAuditDeliveryOutbox(main.db, bindings)).toBe(100);
			expect(delivered.get("org-bulk")!.map((row) => row.id)).toEqual(
				Array.from(
					{ length: 200 },
					(_, i) => `bulk-${String(i).padStart(4, "0")}`,
				),
			);
			expect(
				main.sqlite
					.prepare("SELECT count(*) n FROM audit_delivery_outbox")
					.get(),
			).toEqual({ n: 250 });
		});
	} finally {
		main.sqlite.close();
		logs.sqlite.close();
	}
});

it("caps a persistently failing organization's share of the Postgres drain page", async () => {
	const pg = await createPGliteFacade();
	const logs = store();
	try {
		for (const ddl of [
			...pgTableDdl(pgAuditEvents),
			...pgTableDdl(pgAuditDeliveryOutbox),
		])
			await pg.engine.exec(ddl);
		const delivered = new Map<string, OrganizationAuditEvent[]>();
		let unavailable = true;
		const bindings = {
			LOGS_DB: logs.binding,
			WORKSPACE_RUNTIME: {
				async organizationAuditAppend(
					org: string,
					events: OrganizationAuditEvent[],
				) {
					if (org === "org-bad" && unavailable)
						throw new Error("Store unavailable");
					const rows = delivered.get(org) ?? [];
					rows.push(...events.map((row) => structuredClone(row)));
					delivered.set(org, rows);
					return { status: "live" as const, value: events };
				},
			},
		};
		configureLogStore(pg.db, bindings, [], postgresClientView(pg.db));
		configureAuditDelivery(pg.db, bindings);
		const change = { ...event, action: "organization.updated" };
		for (let index = 0; index < 150; index++)
			await insertAuditEvent(pg.db, {
				...change,
				id: `stuck-${String(index).padStart(4, "0")}`,
				organizationId: "org-bad",
			});
		for (let index = 0; index < 60; index++)
			await insertAuditEvent(pg.db, {
				...change,
				id: `healthy-${String(index).padStart(4, "0")}`,
				organizationId: "org-good",
			});
		await expect(drainAuditDeliveryOutbox(pg.db, bindings)).rejects.toThrow(
			"pending",
		);
		expect(delivered.get("org-good") ?? []).toHaveLength(60);
		expect(delivered.has("org-bad")).toBe(false);
		expect(
			logs.sqlite.prepare("SELECT count(*) n FROM audit_events").get(),
		).toEqual({ n: 60 });
		expect(
			(
				await pg.engine.query(
					"SELECT count(*)::int AS n FROM audit_delivery_outbox",
				)
			).rows,
		).toEqual([{ n: 150 }]);
		unavailable = false;
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(100);
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(50);
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(0);
		expect(delivered.get("org-bad")!.map((row) => row.id)).toEqual(
			Array.from(
				{ length: 150 },
				(_, i) => `stuck-${String(i).padStart(4, "0")}`,
			),
		);
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
});

it("builds the Postgres drain page from organization shares exactly as ranking the queue", async () => {
	const pg = await createPGliteFacade();
	try {
		for (const ddl of pgTableDdl(pgAuditDeliveryOutbox))
			await pg.engine.exec(ddl);
		const outbox = coreTable(pg.db, auditDeliveryOutbox);
		// The previous plan: rank the whole queue per organization.
		const ranked = async () => {
			const page = pg.db
				.select({
					...getColumns(outbox),
					position:
						sql<number>`ROW_NUMBER() OVER (PARTITION BY ${outbox.organizationId} ORDER BY ${outbox.timestamp}, ${outbox.id})`.as(
							"drain_position",
						),
				})
				.from(outbox)
				.as("audit_delivery_page");
			return pg.db
				.select({ id: page.id })
				.from(page)
				.where(lte(page.position, 100))
				.orderBy(asc(page.timestamp), asc(page.id))
				.limit(500);
		};
		const queue = async (
			backlog: readonly (readonly [org: string, rows: number, start: number])[],
		) => {
			await pg.engine.exec("DELETE FROM audit_delivery_outbox");
			for (const [org, rows, start] of backlog)
				// Seconds repeat across organizations, so ids break timestamp ties.
				await pg.engine.query(
					`INSERT INTO audit_delivery_outbox
					   (id, organization_id, actor_id, actor_type, action, resource_type, timestamp)
					 SELECT $1 || '-' || lpad(n::text, 4, '0'), $1, 'user-1', 'user', 'organization.updated', 'organization',
					        timestamptz '2026-11-01T00:00:00Z' + ($2 + n / 3) * interval '1 second'
					 FROM generate_series(0, $3 - 1) n`,
					[org, start, rows],
				);
			const expected = (await ranked()).map((row) => row.id);
			const page = await readAuditDrainPage(pg.db);
			expect(page[0]?.orderKey).toBeInstanceOf(Date);
			expect(page[0]?.orderKey).toEqual(page[0]?.timestamp);
			const ids = page.map((row) => row.id);
			expect(ids).toEqual(expected);
			return ids;
		};
		// More organizations than one skip-scan round, behind a capped head page,
		// with enough small tenants to fill the page past their share.
		const many = [
			["org-bulk", 450, 0],
			["org-stuck", 300, 10],
			...Array.from(
				{ length: 45 },
				(_, i) =>
					[
						`org-${String(i).padStart(2, "0")}`,
						3 + ((i * 7) % 23),
						100 + i,
					] as const,
			),
		] as const;
		const full = await queue(many);
		expect(full).toHaveLength(500);
		expect(full.filter((id) => id.startsWith("org-bulk-"))).toHaveLength(100);
		expect(full.filter((id) => id.startsWith("org-stuck-"))).toHaveLength(100);
		// Shares that cannot fill the page.
		expect(
			await queue([
				["org-bulk", 600, 0],
				["org-b", 40, 5],
				["org-a", 120, 50],
			]),
		).toHaveLength(240);
		// One organization only.
		expect(await queue([["org-only", 700, 0]])).toHaveLength(100);
		// Below the page limit, the direct read must decode the same projection.
		expect(await queue([["org-only", 1, 0]])).toHaveLength(1);
	} finally {
		await pg.close();
	}
});

it("reaches healthy tenants queued behind a capped head page on Postgres", async () => {
	const pg = await createPGliteFacade();
	const logs = store();
	try {
		for (const ddl of [
			...pgTableDdl(pgAuditEvents),
			...pgTableDdl(pgAuditDeliveryOutbox),
		])
			await pg.engine.exec(ddl);
		const delivered = new Map<string, OrganizationAuditEvent[]>();
		const bindings = {
			LOGS_DB: logs.binding,
			WORKSPACE_RUNTIME: {
				async organizationAuditAppend(
					org: string,
					events: OrganizationAuditEvent[],
				) {
					const rows = delivered.get(org) ?? [];
					rows.push(...events.map((row) => structuredClone(row)));
					delivered.set(org, rows);
					return { status: "live" as const, value: events };
				},
			},
		};
		configureLogStore(pg.db, bindings, [], postgresClientView(pg.db));
		configureAuditDelivery(pg.db, bindings);
		const change = { ...event, action: "organization.updated" };
		// Postgres drains oldest timestamp first, so bulk rows must also be older.
		for (const [org, prefix, offset, count] of [
			["org-bulk", "bulk", 0, 450],
			["org-tail", "tail", 450, 60],
		] as const)
			for (let index = 0; index < count; index++)
				await insertAuditEvent(pg.db, {
					...change,
					id: `${prefix}-${String(index).padStart(4, "0")}`,
					organizationId: org,
					occurredAt: new Date(
						Date.parse("2026-11-01T00:00:00Z") + (offset + index) * 1000,
					),
				});
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(160);
		expect(delivered.get("org-bulk")!.map((row) => row.id)).toEqual(
			Array.from(
				{ length: 100 },
				(_, i) => `bulk-${String(i).padStart(4, "0")}`,
			),
		);
		expect(delivered.get("org-tail")!.map((row) => row.id)).toEqual(
			Array.from(
				{ length: 60 },
				(_, i) => `tail-${String(i).padStart(4, "0")}`,
			),
		);
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(100);
		expect(delivered.get("org-bulk")!.map((row) => row.id)).toEqual(
			Array.from(
				{ length: 200 },
				(_, i) => `bulk-${String(i).padStart(4, "0")}`,
			),
		);
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
});

it("queues Postgres audit writes on the outbox and drains them to LOGS_DB", async () => {
	const pg = await createPGliteFacade();
	const logs = store();
	try {
		for (const ddl of [
			...pgTableDdl(pgAuditEvents),
			...pgTableDdl(pgAuditDeliveryOutbox),
		])
			await pg.engine.exec(ddl);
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
		await insertAuditEvent(pg.db, { ...change, id: "pending" });
		await insertAuditEvent(pg.db, {
			...event,
			id: "telemetry",
			action: "mcp.tool.execute",
		});
		await insertAuditEvent(pg.db, {
			...event,
			id: "policy",
			action: "approval.approved",
			metadata: { resolvedBy: "policy" },
		});
		await insertMcpAuditEventsBatch(pg.db, [
			{ ...event, id: "batch-telemetry" },
		]);
		await insertAuditEventsBatch(pg.db, [
			{ ...change, id: "batch-pending", organizationId: "org-other" },
		]);
		// Routine receipts write straight to LOGS_DB; the rest waits on the outbox.
		expect(
			logs.sqlite.prepare("SELECT id FROM audit_events ORDER BY id").all(),
		).toEqual([
			{ id: "batch-telemetry" },
			{ id: "policy" },
			{ id: "telemetry" },
		]);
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
			"batch-telemetry",
			"pending",
			"policy",
			"telemetry",
		]);
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(2);
		expect(delivered.get("org-other")?.map((row) => row.id)).toEqual([
			"batch-pending",
		]);
		expect(
			(
				await pg.engine.query(
					"SELECT count(*)::int AS n FROM audit_delivery_outbox",
				)
			).rows,
		).toEqual([{ n: 0 }]);
		expect(
			logs.sqlite.prepare("SELECT count(*) AS n FROM audit_events").get(),
		).toEqual({ n: 5 });
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(0);
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
});

it("drains a Postgres outbox row whose LOGS_DB copy predates jsonb key order", async () => {
	const pg = await createPGliteFacade();
	const logs = store();
	try {
		for (const ddl of [
			...pgTableDdl(pgAuditEvents),
			...pgTableDdl(pgAuditDeliveryOutbox),
		])
			await pg.engine.exec(ddl);
		const bindings = {
			LOGS_DB: logs.binding,
			WORKSPACE_RUNTIME: {
				async organizationAuditAppend(
					_org: string,
					events: OrganizationAuditEvent[],
				) {
					return { status: "live" as const, value: events };
				},
			},
		};
		configureLogStore(pg.db, bindings, [], postgresClientView(pg.db));
		configureAuditDelivery(pg.db, bindings);
		const occurredAt = new Date("2026-11-28T00:00:00Z");
		const change = {
			...event,
			id: "pending",
			action: "organization.updated",
			occurredAt,
		};
		await insertAuditEvent(logs.db, {
			...change,
			metadata: { zz: 1, aa: 2 },
		});
		await insertAuditEvent(pg.db, {
			...change,
			metadata: { aa: 2, zz: 1 },
		});
		expect(
			(
				await pg.engine.query(
					"SELECT count(*)::int AS n FROM audit_delivery_outbox",
				)
			).rows,
		).toEqual([{ n: 1 }]);
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(1);
		expect(
			logs.sqlite.prepare("SELECT count(*) AS n FROM audit_events").get(),
		).toEqual({ n: 1 });
		expect(await drainAuditDeliveryOutbox(pg.db, bindings)).toBe(0);
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
});

it("moves Postgres routine receipts whose milliseconds and trace_id LOGS_DB cannot hold", async () => {
	const pg = await createPGliteFacade();
	const logs = store();
	try {
		for (const ddl of pgTableDdl(pgAuditEvents)) await pg.engine.exec(ddl);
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
