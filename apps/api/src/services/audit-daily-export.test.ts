import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { configureLogStore } from "@tedix/db/log-stores";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { logPartition } from "@tedix/db/schema/logs-db";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	AUDIT_DAILY_EXPORT_PART_ROWS,
	auditDailyExportKey,
	runAuditDailyExport,
} from "./audit-daily-export";

const NOW = new Date("2026-10-26T03:00:00Z");
const ORG = "org-lighthouse";
const OTHER = "org-orchard";

class MemoryBucket {
	readonly objects = new Map<string, Uint8Array>();
	readonly metadata = new Map<string, Record<string, string>>();
	puts = 0;
	async head(key: string) {
		return this.objects.has(key)
			? { key, customMetadata: this.metadata.get(key) }
			: null;
	}
	async put(key: string, value: Uint8Array, options: R2PutOptions) {
		if (this.objects.has(key) && options.onlyIf) return null;
		this.puts += 1;
		this.objects.set(key, value);
		this.metadata.set(key, options.customMetadata ?? {});
		return { key, size: value.byteLength };
	}

	async delete(keys: string[]) {
		for (const key of keys) this.objects.delete(key);
	}
}

function store() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(organizations, auditEvents, logPartition));
	const binding = createD1Facade(sqlite);
	return { sqlite, binding, db: createDbClient(binding) };
}

function fixture() {
	const main = store();
	const logs = store();
	logs.sqlite.exec(
		"INSERT INTO log_partition VALUES ('open', 'active', '1970-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z')",
	);
	configureLogStore(main.db, { LOGS_DB: logs.binding });
	for (const [id, slug] of [
		[ORG, "lighthouse"],
		[OTHER, "orchard"],
	])
		main.sqlite
			.prepare("INSERT INTO organizations(id, name, slug) VALUES(?,?,?)")
			.run(id, slug, slug);
	const bucket = new MemoryBucket();
	return {
		db: main.db,
		logsDb: logs.db,
		bucket,
		r2: bucket as unknown as R2Bucket,
	};
}

async function lines(bucket: MemoryBucket, key: string) {
	const body = bucket.objects.get(key);
	if (!body) throw new Error(`missing ${key}`);
	const text = await new Response(
		new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip")),
	).text();
	return text
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
}

describe("audit daily export", () => {
	it("writes each organization's finished hours as gzip JSON Lines, main and logs store alike", async () => {
		const { db, bucket, r2 } = fixture();
		await insertAuditEvent(db, {
			organizationId: ORG,
			id: "app-event",
			actorId: "user-ada",
			actorType: "user",
			action: "app.created",
			resourceType: "app",
			occurredAt: new Date("2026-10-25T09:15:00Z"),
		});
		await insertAuditEvent(db, {
			organizationId: ORG,
			id: "tool-event",
			actorId: "user-ada",
			actorType: "user",
			action: "mcp.tool.execute",
			resourceType: "mcp_tool",
			metadata: { requestRunId: "run-1" },
			occurredAt: new Date("2026-10-25T09:59:59Z"),
		});
		// Today is not finished, so it waits for tomorrow's run.
		await insertAuditEvent(db, {
			organizationId: ORG,
			id: "today-event",
			actorId: "user-ada",
			actorType: "user",
			action: "app.created",
			resourceType: "app",
			occurredAt: new Date("2026-10-26T01:00:00Z"),
		});

		const result = await runAuditDailyExport({
			db,
			bucket: r2,
			now: NOW,
			budgetMs: 60_000,
		});

		const key = auditDailyExportKey(ORG, Date.parse("2026-10-25T09:00:00Z"));
		expect(key).toBe("audit-exports/v1/org-lighthouse/2026-10-25/09.jsonl.gz");
		expect([...bucket.objects.keys()]).toEqual([key]);
		const rows = await lines(bucket, key);
		expect(rows.map((row) => row.id)).toEqual(["tool-event", "app-event"]);
		expect(rows[0]).toMatchObject({
			organizationId: ORG,
			action: "mcp.tool.execute",
			metadata: { requestRunId: "run-1" },
			timestamp: "2026-10-25T09:59:59.000Z",
		});
		expect(result).toMatchObject({
			organizations: 2,
			objectsWritten: 1,
			eventsWritten: 2,
			stoppedBy: "done",
			errors: 0,
		});
	});

	it("skips hours already exported, so reruns and backfill write nothing twice", async () => {
		const { db, bucket, r2 } = fixture();
		await insertAuditEvent(db, {
			organizationId: OTHER,
			actorId: "user-bo",
			actorType: "user",
			action: "app.created",
			resourceType: "app",
			occurredAt: new Date("2026-10-20T12:00:00Z"),
		});
		await runAuditDailyExport({ db, bucket: r2, now: NOW, budgetMs: 60_000 });
		expect(bucket.puts).toBe(1);
		const again = await runAuditDailyExport({
			db,
			bucket: r2,
			now: NOW,
			budgetMs: 60_000,
		});
		expect(bucket.puts).toBe(1);
		expect(again.objectsWritten).toBe(0);
	});

	it("resumes a busy hour across stores without rewriting a completed part or skipping tied rows", async () => {
		const { db, logsDb, bucket, r2 } = fixture();
		// Byte order puts "a" before "Z" in descending order. Locale order
		// would pick the wrong cursor at the part boundary.
		const ids = [
			...Array.from(
				{ length: AUDIT_DAILY_EXPORT_PART_ROWS - 1 },
				(_, index) => `z-${String(index).padStart(4, "0")}`,
			).reverse(),
			"a",
			"Z",
		];
		for (const [index, id] of ids.entries())
			await insertAuditEvent(index % 2 === 0 ? db : logsDb, {
				organizationId: ORG,
				id,
				actorId: "user-ada",
				actorType: "user",
				action: "app.created",
				resourceType: "app",
				occurredAt: new Date("2026-10-25T14:00:00Z"),
			});
		const first = "audit-exports/v1/org-lighthouse/2026-10-25/14.jsonl.gz";
		const second = "audit-exports/v1/org-lighthouse/2026-10-25/14-2.jsonl.gz";
		const run = { db, bucket: r2, now: NOW, budgetMs: 60_000 };

		expect(
			await runAuditDailyExport({
				...run,
				clock: () => bucket.puts * run.budgetMs,
			}),
		).toMatchObject({
			objectsWritten: 1,
			eventsWritten: AUDIT_DAILY_EXPORT_PART_ROWS,
			stoppedBy: "time_budget",
		});
		expect([...bucket.objects.keys()]).toEqual([first]);

		expect(await runAuditDailyExport(run)).toMatchObject({
			objectsWritten: 1,
			eventsWritten: 1,
			errors: 0,
		});
		expect([...bucket.objects.keys()]).toEqual([first, second]);
		expect((await lines(bucket, first)).map((row) => row.id)).toEqual(
			ids.slice(0, AUDIT_DAILY_EXPORT_PART_ROWS),
		);
		expect((await lines(bucket, second)).map((row) => row.id)).toEqual(["Z"]);
		expect(await runAuditDailyExport(run)).toMatchObject({ objectsWritten: 0 });
		expect(bucket.puts).toBe(2);
	});

	it("logs the UTC day and hour of a failed write", async () => {
		const { db, bucket, r2 } = fixture();
		await insertAuditEvent(db, {
			organizationId: ORG,
			actorId: "user-ada",
			actorType: "user",
			action: "app.created",
			resourceType: "app",
			occurredAt: new Date("2026-10-25T14:00:00Z"),
		});
		vi.spyOn(bucket, "put").mockRejectedValueOnce(new Error());
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const result = await runAuditDailyExport({
				db,
				bucket: r2,
				now: NOW,
				budgetMs: 60_000,
			});
			expect(result.errors).toBe(1);
			const entry = warn.mock.calls.find(([message]) =>
				String(message).includes("audit.daily_export.organization_failed"),
			);
			expect(JSON.parse(entry?.[0])).toMatchObject({
				organizationId: ORG,
				day: "2026-10-25",
				hour: 14,
			});
		} finally {
			warn.mockRestore();
		}
	});

	it("preserves existing objects and their bytes beyond 13 months", async () => {
		const { db, bucket, r2 } = fixture();
		const old = "audit-exports/v1/org-lighthouse/2025-09-25/23.jsonl.gz";
		const kept = "audit-exports/v1/org-lighthouse/2025-09-26/00.jsonl.gz";
		const otherOrg = "audit-exports/v1/org-other/2024-01-01/00.jsonl.gz";
		for (const key of [old, kept, otherOrg])
			bucket.objects.set(key, new Uint8Array([1]));

		const result = await runAuditDailyExport({
			db,
			bucket: r2,
			now: NOW,
			budgetMs: 60_000,
		});

		expect(result.objectsDeleted).toBe(0);
		expect(bucket.objects.get(old)).toEqual(new Uint8Array([1]));
		expect(bucket.objects.has(kept)).toBe(true);
		expect(bucket.objects.has(otherOrg)).toBe(true);
	});
});
