import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";
import { createCoreStore, coreTable } from "./client";
import { auditEvents } from "../schema/audit-events";
import { workDue } from "../schema/work-due";
import {
	auditEvents as pgAuditEvents,
	workDue as pgWorkDue,
} from "../schema-pg/core";
import { pgTableDdl } from "../test/pg-schema-ddl";
import { testPostgresUrl } from "../test/test-postgres";

it("logs Postgres failures once, with the original diagnostic and without values", async () => {
	const target = new URL(testPostgresUrl());
	const core = await createCoreStore({
		CORE_STORE: "postgres",
		CORE_HYPERDRIVE: { connectionString: target.href },
	});
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await expect(
			core.db
				.select({ value: sql`${"private-type-binding"} is null` })
				.from(sql`(values (1)) as candidate(value)`)
				.execute(),
		).rejects.toHaveProperty("cause.code", "42P18");
		await expect(
			Promise.resolve(
				core.db.run(
					sql`select missing_column, ${"private-column-binding"}::text`,
				),
			),
		).rejects.toHaveProperty("code", "42703");
		await expect(
			core.db.batch([
				core.db.run(sql`select 1`),
				core.db.run(
					sql`select 'private-sql-literal', ${"private-invalid-value"}::integer`,
				),
			]),
		).rejects.toHaveProperty("code", "22P02");
		expect(log.mock.calls).toEqual([
			[
				expect.objectContaining({
					sqlState: "42P18",
					dbMessage: "could not determine data type of parameter $1",
					parameter: 1,
				}),
			],
			[
				expect.objectContaining({
					sqlState: "42703",
					dbMessage: 'column "missing_column" does not exist',
					column: "missing_column",
				}),
			],
			[
				expect.objectContaining({
					operation: "postgres.batch",
					sqlState: "22P02",
					dbMessage: "invalid input syntax for type integer: [redacted]",
					query: "select",
				}),
			],
		]);
		expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
	} finally {
		log.mockRestore();
		await core.close();
	}
});

it("sends one protocol round trip per atomic batch over real PostgreSQL", async () => {
	const target = new URL(testPostgresUrl());
	const schema = `wire_${randomUUID().replaceAll("-", "")}`;
	const admin = postgres(target.href, {
		ssl: false,
		max: 1,
		fetch_types: false,
	});
	const frontend: string[] = [];
	const backend: string[] = [];
	const sockets = new Set<Socket>();
	// Decode messages across arbitrary TCP chunk boundaries; count Sync/ReadyForQuery,
	// not TCP writes, which the OS may split or coalesce.
	function decoder(types: string[], startup = false) {
		let buffer = Buffer.alloc(0);
		return (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			while (buffer.length >= (startup ? 4 : 5)) {
				const length = buffer.readUInt32BE(startup ? 0 : 1) + (startup ? 0 : 1);
				if (buffer.length < length) break;
				if (startup) startup = false;
				else types.push(String.fromCharCode(buffer[0]!));
				buffer = buffer.subarray(length);
			}
		};
	}
	let holdPeerOpen = false;
	const proxy = createServer({ allowHalfOpen: true }, (client) => {
		const upstream = createConnection({
			host: target.hostname.replaceAll(/[\[\]]/g, ""),
			port: Number(target.port || 5432),
		});
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.on("error", () => {
				client.destroy();
				upstream.destroy();
			});
		}
		client.on("data", decoder(frontend, true));
		upstream.on("data", decoder(backend));
		client.pipe(upstream).pipe(client, { end: false });
		upstream.on("end", () => {
			if (!holdPeerOpen) client.end();
		});
	});
	let core: Awaited<ReturnType<typeof createCoreStore>> | undefined;
	try {
		await admin.unsafe(`CREATE SCHEMA "${schema}"`);
		proxy.listen(0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string")
			throw new Error("Missing proxy port");
		const url = new URL(target);
		url.hostname = "127.0.0.1";
		url.port = String(address.port);
		url.searchParams.set("sslmode", "disable");
		url.searchParams.set("options", `-c search_path=${schema}`);
		core = await createCoreStore({
			CORE_STORE: "postgres",
			DB: undefined as unknown as D1Database,
			CORE_HYPERDRIVE: { connectionString: url.href },
		});
		const db = core.db;
		for (const ddl of pgTableDdl(pgWorkDue)) await db.run(sql.raw(ddl));
		for (const ddl of pgTableDdl(pgAuditEvents)) await db.run(sql.raw(ddl));
		const table = coreTable(db, workDue);
		const row = (id: string) => ({
			orgId: "org",
			kind: "approval-expiry" as const,
			objectId: id,
			dueAt: "2026-11-25",
		});
		const audit = coreTable(db, auditEvents);
		const timestamp = new Date("2026-11-25T10:20:30.456Z");
		const metadata = { values: ["true", null, 2] };
		const readAudit = db
			.select({
				timestamp: sql`${audit.timestamp}`
					.mapWith(audit.timestamp)
					.as("event_time"),
				metadata: audit.metadata,
			})
			.from(audit)
			.where(eq(audit.organizationId, "org"));
		const [, batchedAudit] = await db.batch([
			db.insert(audit).values({
				id: "audit",
				organizationId: "org",
				actorId: "actor",
				actorType: "user",
				action: "organization.updated",
				resourceType: "organization",
				timestamp,
				metadata,
			}),
			readAudit,
		]);
		const expectedAudit = [{ timestamp, metadata }];
		expect(batchedAudit).toEqual(expectedAudit);
		expect(await db.batch([readAudit])).toEqual([expectedAudit]);
		expect(await readAudit).toEqual(expectedAudit);
		frontend.length = backend.length = 0;
		const results = await db.batch([
			db.all<{ id: string }>(sql`INSERT INTO ${table}
					(org_id, kind, object_id, due_at)
					VALUES (${"org"}, ${"approval-expiry"}, ${"first"}, ${"2026-11-25"})
					RETURNING object_id AS id`),
			db
				.update(table)
				.set({ dueAt: "2026-11-26" })
				.where(eq(table.objectId, "first"))
				.returning({ dueAt: table.dueAt }),
			db.all(sql`SELECT object_id AS id, due_at AS "dueAt" FROM ${table}`),
			db.get(sql`SELECT object_id AS id FROM ${table}`),
			db.values(sql`SELECT object_id AS "2", due_at AS "1" FROM ${table}`),
			db.run(
				sql`UPDATE ${table} SET due_at = ${"2026-11-26"} RETURNING object_id AS id`,
			),
		]);
		expect(results).toEqual([
			[{ id: "first" }],
			[{ dueAt: "2026-11-26" }],
			[{ id: "first", dueAt: "2026-11-26" }],
			{ id: "first" },
			[["first", "2026-11-26"]],
			{ success: true, results: [{ id: "first" }], meta: { changes: 1 } },
		]);
		expect(frontend.filter((type) => type === "E")).toHaveLength(6);
		expect(frontend.filter((type) => type === "S")).toHaveLength(1);
		// A Flush means the driver waited for a Describe before sending the
		// rest: one Sync, but a round trip per statement.
		expect(frontend).not.toContain("H");
		expect(backend.filter((type) => type === "Z")).toHaveLength(1);
		frontend.length = backend.length = 0;
		await expect(
			db.batch([
				db.run(sql`INSERT INTO ${table} (org_id, kind, object_id, due_at)
						VALUES (${"org"}, ${"approval-expiry"}, ${"rollback"}, ${"2026-11-25"})`),
				db.insert(table).values(row("first")),
				db.run(sql`INSERT INTO ${table} (org_id, kind, object_id, due_at)
						VALUES (${"org"}, ${"approval-expiry"}, ${"skipped"}, ${"2026-11-25"})`),
			]),
		).rejects.toThrow();
		expect(backend.filter((type) => type === "C")).toHaveLength(1);
		expect(frontend.filter((type) => type === "S")).toHaveLength(1);
		expect(backend.filter((type) => type === "Z")).toHaveLength(1);
		expect(await db.select({ id: table.objectId }).from(table)).toEqual([
			{ id: "first" },
		]);

		// A proxy that never replies to Terminate must not tie up cleanup
		// once the transaction and its ReadyForQuery have completed.
		holdPeerOpen = true;
		let closed = false;
		const closing = core.close().then(() => {
			closed = true;
		});
		core = undefined;
		try {
			await vi.waitFor(() => expect(closed).toBe(true));
		} finally {
			for (const socket of sockets) socket.destroy();
			await closing;
		}
	} finally {
		await core?.close();
		for (const socket of sockets) socket.destroy();
		if (proxy.listening)
			await new Promise<void>((resolve, reject) =>
				proxy.close((error) => (error ? reject(error) : resolve())),
			);
		try {
			await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		} finally {
			await admin.end();
		}
	}
}, 30000);

it("decodes a batch as single statements and keeps concurrent batches apart", async () => {
	const target = new URL(testPostgresUrl());
	const schema = `wire_${randomUUID().replaceAll("-", "")}`;
	const admin = postgres(target.href, { max: 1, fetch_types: false });
	const url = new URL(target);
	url.searchParams.set("options", `-c search_path=${schema}`);
	const core = await createCoreStore({
		CORE_STORE: "postgres",
		CORE_HYPERDRIVE: { connectionString: url.href },
	});
	try {
		await admin.unsafe(`CREATE SCHEMA "${schema}"`);
		const db = core.db;
		const doc = { a: [1, "x", null], n: 1.5 };
		const probe = sql`SELECT ${"9007199254740991"}::int8 AS big,
				12.50::numeric AS exact, 1.5::float8 AS float, true AS flag,
				${doc}::jsonb AS doc, '"text"'::json AS scalar,
				ARRAY[1, 2]::int8[] AS bigs, ARRAY['a', 'b'] AS texts,
				'2026-11-25T10:20:30.456Z'::timestamptz AS at, '2026-11-25'::date AS day,
				'10:20:30'::time AS clock, '1 day'::interval AS span, NULL::text AS missing`;
		const alone = await db.all(probe);
		const [batched] = await db.batch([db.all(probe), db.run(sql`SELECT 1`)]);
		expect(batched).toEqual(alone);
		expect(alone).toEqual([
			{
				big: 9007199254740991,
				exact: "12.50",
				float: 1.5,
				flag: true,
				doc,
				scalar: "text",
				bigs: ["1", "2"],
				texts: ["a", "b"],
				at: "2026-11-25 10:20:30.456+00",
				day: "2026-11-25",
				clock: "10:20:30",
				span: "1 day",
				missing: null,
			},
		]);

		await db.run(
			sql`CREATE TABLE items (id text PRIMARY KEY, n int8 NOT NULL, doc jsonb)`,
		);
		const tasks = Array.from({ length: 12 }, (_, i) => `item-${i}`);
		const [failed, ...settled] = await Promise.allSettled([
			db.batch([
				db.run(sql`INSERT INTO items VALUES (${"rolled-back"}, 0, NULL)`),
				db.run(sql`INSERT INTO items VALUES (${"rolled-back"}, 0, NULL)`),
			]),
			...tasks.flatMap((id, i) => [
				db.batch([
					db.run(sql`INSERT INTO items VALUES (${id}, ${i}, ${{ id }})`),
					db.get(sql`SELECT id, n, doc FROM items WHERE id = ${id}`),
				]),
				db.get(sql`SELECT ${id}::text AS id`),
			]),
		]);
		expect(failed).toMatchObject({
			status: "rejected",
			reason: { code: "23505" },
		});
		expect(settled).toEqual(
			tasks.flatMap((id, i) => [
				{
					status: "fulfilled",
					value: [
						expect.objectContaining({ meta: { changes: 1 } }),
						{ id, n: i, doc: { id } },
					],
				},
				{ status: "fulfilled", value: { id } },
			]),
		);
		expect(
			await db.all(sql`SELECT id FROM items WHERE id = ${"rolled-back"}`),
		).toEqual([]);
		expect(await db.get(sql`SELECT count(*) AS rows FROM items`)).toEqual({
			rows: tasks.length,
		});
	} finally {
		await core.close();
		try {
			await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		} finally {
			await admin.end();
		}
	}
}, 30000);
