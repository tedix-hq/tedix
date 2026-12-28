import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";
import { createCoreStore } from "./client";
import { withQuerySignal } from "./query-signal";
import { auditEvents } from "../schema-pg/tables/access";
import { workDue } from "../schema-pg/tables/work";
import { pgTableDdl } from "../test/pg-schema-ddl";
import { createIsolatedDatabase, testPostgresUrl } from "../test/test-postgres";

function openCore(connectionString = testPostgresUrl()) {
	return createCoreStore({
		CORE_STORE: "postgres",
		CORE_HYPERDRIVE: { connectionString },
	});
}

it("stops an active Attention batch and lets the next read use the store", async () => {
	const { db, close, stats } = await openCore();
	const controller = new AbortController();
	const aborted = new Error("Page closed");
	try {
		const pending = withQuerySignal(controller.signal, () =>
			db.batch([db.run(sql`select pg_sleep(20)`), db.run(sql`select 2`)]),
		);
		const rejected = expect(pending).rejects.toBe(aborted);
		await vi.waitFor(() => expect(stats?.queries).toBe(2));
		controller.abort(aborted);
		await rejected;
		expect(await db.get(sql`select 3 as value`)).toEqual({ value: 3 });
	} finally {
		controller.abort(aborted);
		await close();
	}
});

it("logs Postgres failures once, with the original diagnostic and without values", async () => {
	const { db, close } = await openCore();
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await expect(
			db
				.select({ value: sql`${"private-type-binding"} is null` })
				.from(sql`(values (1)) as candidate(value)`)
				.execute(),
		).rejects.toHaveProperty("cause.code", "42P18");
		await expect(
			Promise.resolve(
				db.run(sql`select missing_column, ${"private-column-binding"}::text`),
			),
		).rejects.toHaveProperty("code", "42703");
		await expect(
			db.batch([
				db.run(sql`select 1`),
				db.run(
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
		await close();
	}
});

it("sends atomic batches in one PostgreSQL round trip", async ({
	onTestFinished,
}) => {
	const database = await createIsolatedDatabase(testPostgresUrl());
	onTestFinished(database.drop);
	const target = new URL(database.url);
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
		proxy.listen(0, "127.0.0.1");
		await once(proxy, "listening");
		const address = proxy.address();
		if (!address || typeof address === "string")
			throw new Error("Missing proxy port");
		const url = new URL(target);
		url.hostname = "127.0.0.1";
		url.port = String(address.port);
		url.searchParams.set("sslmode", "disable");
		core = await openCore(url.href);
		const db = core.db;
		for (const ddl of pgTableDdl(workDue)) await db.run(sql.raw(ddl));
		for (const ddl of pgTableDdl(auditEvents)) await db.run(sql.raw(ddl));
		const insert = (id: string) =>
			db.run(sql`INSERT INTO ${workDue}
			(org_id, kind, object_id, due_at)
			VALUES (${"org"}, ${"approval-expiry"}, ${id}, ${"2026-11-25"})`);
		const timestamp = new Date("2026-11-25T10:20:30.456Z");
		const metadata = { values: ["true", null, 2] };
		const readAudit = db
			.select({
				timestamp: sql`${auditEvents.timestamp}`
					.mapWith(auditEvents.timestamp)
					.as("event_time"),
				metadata: auditEvents.metadata,
			})
			.from(auditEvents)
			.where(eq(auditEvents.organizationId, "org"));
		const [, batchedAudit] = await db.batch([
			db.insert(auditEvents).values({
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
		frontend.length = backend.length = 0;
		const results = await db.batch([
			insert("first"),
			db
				.update(workDue)
				.set({ dueAt: "2026-11-26" })
				.where(eq(workDue.objectId, "first"))
				.returning({ dueAt: workDue.dueAt }),
			db.values(sql`SELECT object_id AS "2", due_at AS "1" FROM ${workDue}`),
		]);
		expect(results).toEqual([
			{ success: true, results: [], meta: { changes: 1 } },
			[{ dueAt: "2026-11-26" }],
			[["first", "2026-11-26"]],
		]);
		expect(frontend.filter((type) => type === "S")).toHaveLength(1);
		// A Flush means the driver waited for a Describe before sending the
		// rest: one Sync, but a round trip per statement.
		expect(frontend).not.toContain("H");
		expect(backend.filter((type) => type === "Z")).toHaveLength(1);
		frontend.length = backend.length = 0;
		await expect(
			db.batch([insert("rollback"), insert("first"), insert("skipped")]),
		).rejects.toHaveProperty("code", "23505");
		expect(backend.filter((type) => type === "C")).toHaveLength(1);
		expect(await db.select({ id: workDue.objectId }).from(workDue)).toEqual([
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
	}
}, 30000);

it("decodes a batch like a standalone query and isolates concurrent batches", async ({
	onTestFinished,
}) => {
	const database = await createIsolatedDatabase(testPostgresUrl());
	onTestFinished(database.drop);
	const { db, close } = await openCore(database.url);
	onTestFinished(close);
	const doc = { a: [1, "x", null], n: 1.5 };
	const probe = sql`SELECT ${"9007199254740991"}::int8 AS big,
				12.50::numeric AS exact, 1.5::float8 AS float, true AS flag,
				${doc}::jsonb AS doc, '"text"'::json AS scalar,
				ARRAY[1, 2]::int8[] AS bigs, ARRAY['a', 'b'] AS texts,
				'2026-11-25T10:20:30.456Z'::timestamptz AS at, '2026-11-25'::date AS day,
				'10:20:30'::time AS clock, '1 day'::interval AS span, NULL::text AS missing`;
	const [batched] = await db.batch([db.all(probe), db.run(sql`SELECT 1`)]);
	expect(batched).toEqual(await db.all(probe));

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
			db
				.batch([
					db.run(sql`INSERT INTO items VALUES (${id}, ${i}, ${{ id }})`),
					db.get(sql`SELECT id, n, doc FROM items WHERE id = ${id}`),
				])
				.then(([, row]) => row),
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
				value: { id, n: i, doc: { id } },
			},
			{ status: "fulfilled", value: { id } },
		]),
	);
	expect(await db.all(sql`SELECT id FROM items ORDER BY n`)).toEqual(
		tasks.map((id) => ({ id })),
	);
}, 30000);
