import { DatabaseSync } from "node:sqlite";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { createRouterClient } from "@orpc/server";
import { configureLogStore } from "@tedix/db/log-stores";
import { postgresClientView } from "@tedix/db/core-store/client";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { logPartition } from "@tedix/db/schema/logs-db";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { AUDIT_EXPORT_TRUNCATED_FILENAME } from "@tedix/api-contract/schemas/audit";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { auditContractRouter } from "./audit";
import { AUDIT_EXPORT_PAGE_SIZE } from "./audit-export";

const ORG_ID = "org-example";

/** Core Postgres plus the dedicated D1 logs store, as in the Worker. */
async function stores() {
	const main = await createMigratedPostgres();
	onTestFinished(main.close);
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(schemaDdl(auditEvents, logPartition));
	sqlite.exec(
		"INSERT INTO log_partition VALUES ('open', 'active', '1970-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z')",
	);
	configureLogStore(
		main.db,
		{ LOGS_DB: createD1Facade(sqlite) },
		[],
		postgresClientView(main.db),
	);
	return { main, logs: sqlite };
}

function createContext(
	db: BaseContext["db"],
	permissions = ["analytics:read"],
): BaseContext {
	return {
		authType: "user",
		db,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/audit/export"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-1",
			dct: "tenant-1",
			permissions,
			roles: [],
		},
	};
}

function createClient(db: BaseContext["db"], permissions?: string[]) {
	return createRouterClient(auditContractRouter, {
		context: createContext(db, permissions),
	});
}

const base = {
	organizationId: ORG_ID,
	actorId: "user-example",
	actorType: "user" as const,
	resourceType: "app",
};

function lines(text: string): string[] {
	return text.split("\r\n").filter(Boolean);
}

describe("audit export", () => {
	it("denies export to a user with only billing access", async () => {
		const { main } = await stores();
		await insertAuditEvent(main.db, { ...base, action: "app.created" });
		const client = createClient(main.db, ["billing:read"]);

		await expect(client.export({ format: "csv" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("exports complete JSONL events from both stores, newest first", async () => {
		const { main, logs } = await stores();
		const mainEvent = {
			...base,
			id: "main-event",
			action: "app.created",
			resourceId: "app-1",
			metadata: {
				bodyKey: "audit/org-example/main-event.json",
				bodyBytes: 9000,
			},
		};
		await insertAuditEvent(main.db, {
			...mainEvent,
			occurredAt: new Date("2026-01-01T00:00:00Z"),
		});
		await insertAuditEvent(main.db, {
			...base,
			id: "tool-event",
			action: "mcp.tool.execute",
			resourceType: "mcp_tool",
			occurredAt: new Date("2026-01-02T00:00:00Z"),
		});
		// The tool event really lives in the logs store, not the main table.
		expect(logs.prepare("SELECT id FROM audit_events").all()).toEqual([
			{ id: "tool-event" },
		]);

		const file = await createClient(main.db).export({ format: "jsonl" });
		expect(file.type).toBe("application/x-ndjson; charset=utf-8");
		expect(file.name).toMatch(/^audit-events-.+\.jsonl$/);
		const text = await file.text();
		expect(text.endsWith("\n")).toBe(true);
		const rows = text
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rows).toEqual([
			expect.objectContaining({ id: "tool-event" }),
			{
				...mainEvent,
				ipAddress: null,
				userAgent: null,
				timestamp: "2026-01-01T00:00:00.000Z",
			},
		]);
	});

	it("keeps every row in search and export when a stored actor type is unknown", async () => {
		const { main, logs } = await stores();
		await insertAuditEvent(main.db, {
			...base,
			id: "person-event",
			action: "app.created",
			occurredAt: new Date("2026-01-01T00:00:00Z"),
		});
		await insertAuditEvent(main.db, {
			...base,
			id: "system-event",
			actorId: "tedix",
			actorType: "system",
			action: "work.interaction.condition_cleared",
			resourceType: "work_interaction",
			occurredAt: new Date("2026-01-03T00:00:00Z"),
		});
		// Seed the stored value directly to model a writer newer than this reader.
		logs
			.prepare(
				`INSERT INTO audit_events
				(id, organization_id, actor_id, actor_type, action, resource_type, timestamp)
			 VALUES (?, ?, 'agent-example', 'future_actor', 'mcp.tool.execute', 'mcp_tool', ?)`,
			)
			.run("future-event", ORG_ID, Date.UTC(2026, 0, 2) / 1000);
		const client = createClient(main.db);
		const expected = [
			expect.objectContaining({ id: "system-event", actorType: "system" }),
			expect.objectContaining({ id: "future-event", actorType: "unknown" }),
			expect.objectContaining({ id: "person-event", actorType: "user" }),
		];

		const [page, jsonl, csv] = await Promise.all([
			client.search({ limit: 10 }),
			client.export({ format: "jsonl" }),
			client.export({ format: "csv" }),
		]);
		expect(page.data).toEqual(expected);
		expect(
			(await jsonl.text())
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual(expected);
		expect(
			lines(await csv.text())
				.slice(1)
				.map((line) => line.split(",").slice(1, 3)),
		).toEqual([
			["system-event", "system"],
			["future-event", "unknown"],
			["person-event", "user"],
		]);
		expect(logs.prepare("SELECT actor_type FROM audit_events").get()).toEqual({
			actor_type: "future_actor",
		});
	});

	it("escapes CSV cells, neutralises formulas and flattens attribution keys", async () => {
		const { main } = await stores();
		await insertAuditEvent(main.db, {
			...base,
			id: "event-1",
			action: '=HYPERLINK("x")',
			resourceId: 'name, with "quotes"',
			metadata: {
				subjectUserId: "user-subject",
				governance: { decision: "allow" },
				note: "line one\nline two",
			},
			occurredAt: new Date("2026-01-01T00:00:00Z"),
		});

		const file = await createClient(main.db).export({ format: "csv" });

		const text = await file.text();
		const [header] = lines(text);
		expect(header).toBe(
			"timestamp,id,actorType,actorId,action,resourceType,resourceId,subjectUserId,governance,metadata",
		);
		expect(text).toContain(
			`2026-01-01T00:00:00.000Z,event-1,user,user-example,"'=HYPERLINK(""x"")",app,"name, with ""quotes""",user-subject,"{""decision"":""allow""}",`,
		);
		// The metadata JSON cell keeps its escaped newline inside one quoted cell.
		expect(text).toContain('""note"":""line one\\nline two""');
		expect(lines(text)).toHaveLength(2);
	});

	it("honours the requested limit across search pages and rejects limits above the cap", async () => {
		const { main } = await stores();
		const total = AUDIT_EXPORT_PAGE_SIZE + 20;
		const limit = AUDIT_EXPORT_PAGE_SIZE + 10;
		const ids = Array.from(
			{ length: total },
			(_, index) => `event-${String(index).padStart(4, "0")}`,
		);
		for (const [index, id] of ids.entries()) {
			await insertAuditEvent(main.db, {
				...base,
				id,
				action: "mcp.tool.execute",
				resourceType: "mcp_tool",
				occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
			});
		}
		const client = createClient(main.db);

		const capped = await client.export({ format: "jsonl", limit });
		const cappedRows = (await capped.text())
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(capped.name).toMatch(/\.jsonl$/);
		// The OS reads the cut-off count back from the name with the shared pattern.
		expect(capped.name.match(AUDIT_EXPORT_TRUNCATED_FILENAME)?.[1]).toBe(
			String(limit),
		);
		expect(cappedRows.at(-1)).toEqual({
			_export: { truncated: true, events: limit, limit },
		});
		expect(cappedRows.slice(0, -1).map((row) => row.id)).toEqual(
			ids.slice(-limit).reverse(),
		);

		const all = await client.export({ format: "csv" });
		expect(all.name).not.toContain("truncated");
		expect(lines(await all.text())).toHaveLength(total + 1);

		// Exactly at the cap with nothing left out is complete, not truncated.
		const exact = await client.export({ format: "jsonl", limit: total });
		expect(exact.name).not.toContain("truncated");
		expect((await exact.text()).trimEnd().split("\n")).toHaveLength(total);

		await expect(
			client.export({ format: "csv", limit: 10_001 }),
		).rejects.toThrow();
	});

	it("answers GET /audit/export over REST with the file as the body", async () => {
		const { main } = await stores();
		await insertAuditEvent(main.db, {
			...base,
			id: "event-1",
			action: "app.created",
			occurredAt: new Date("2026-01-01T00:00:00Z"),
		});
		const handler = new OpenAPIHandler(auditContractRouter);

		const { response } = await handler.handle(
			new Request(
				"https://api.tedix.test/v1/audit/export?format=csv&action=app.created",
			),
			{ prefix: "/v1", context: createContext(main.db) },
		);

		expect(response?.status).toBe(200);
		expect(response?.headers.get("content-type")).toBe(
			"text/csv; charset=utf-8",
		);
		expect(response?.headers.get("content-disposition")).toMatch(
			/filename\*?=.*audit-events-.+\.csv/,
		);
		const text = await response!.text();
		expect(lines(text)[1]).toBe(
			`2026-01-01T00:00:00.000Z,event-1,user,user-example,app.created,app,,`,
		);
	});
});
