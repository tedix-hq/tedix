import { profileFixture } from "./runtime-profile-fixture";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, URL } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import pg from "pg";
import postgres from "postgres";
import type { DbClient } from "../client";
import type { BatchResult, RunAtomicBatch } from "../core-store/batch";
import { adaptPostgresClient } from "../core-store/postgres-adapter";
import { RAW_TYPES } from "../core-store/postgres-types";
import { getPostgresRelations } from "../schema-pg/relations";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The real Postgres server for this test run. The shared Vitest global
 * setup starts a disposable one in Docker and sets TEST_POSTGRES_URL; set it
 * yourself to use a server you already run. Loopback only.
 */
export function testPostgresUrl(): string {
	const url = process.env.TEST_POSTGRES_URL;
	if (!url)
		throw new Error(
			"Real Postgres tests need TEST_POSTGRES_URL. Use the workspace test runner with Postgres global setup, or set TEST_POSTGRES_URL to a loopback server.",
		);
	if (!LOOPBACK.has(new URL(url).hostname))
		throw new Error("TEST_POSTGRES_URL must be loopback");
	return url;
}

export function withDatabase(url: string, database: string): string {
	const target = new URL(url);
	target.pathname = `/${database}`;
	return target.href;
}

export function corePostgresMigrations(): MigrationMeta[] {
	return readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../drizzle-pg", import.meta.url),
		),
	});
}

/**
 * One session per server for creating and dropping test databases, instead of
 * a new connection for each.
 */
const maintenanceSessions = new Map<string, postgres.Sql>();
function maintenanceSession(serverUrl: string): postgres.Sql {
	let session = maintenanceSessions.get(serverUrl);
	if (!session) {
		session = postgres(serverUrl, {
			max: 1,
			// Closes when idle, so the process can exit, and reopens on use.
			idle_timeout: 1,
			onnotice: () => {},
		});
		maintenanceSessions.set(serverUrl, session);
	}
	return session;
}

export async function applyMigrations(
	url: string,
	migrations: readonly MigrationMeta[],
): Promise<void> {
	const sql = postgres(url, { max: 1, onnotice: () => {} });
	try {
		for (const migration of migrations)
			for (const statement of migration.sql)
				if (statement.trim()) await sql.unsafe(statement);
	} finally {
		await sql.end();
	}
}

const templates = new Map<string, Promise<string>>();

/**
 * A database with every core migration applied, built once per server and
 * migration set. Fixtures copy it (CREATE DATABASE ... TEMPLATE), which takes
 * milliseconds instead of replaying 140 migrations per test file.
 */
export function migratedTemplate(serverUrl = testPostgresUrl()) {
	let template = templates.get(serverUrl);
	if (!template) {
		// Reading every migration file takes about 17 ms, so do it once.
		const migrations = corePostgresMigrations();
		const name = `tedix_template_${createHash("sha256")
			.update(migrations.map((migration) => migration.hash).join("\n"))
			.digest("hex")
			.slice(0, 16)}`;
		template = buildTemplate(serverUrl, name, migrations);
		templates.set(serverUrl, template);
	}
	return template;
}

async function buildTemplate(
	serverUrl: string,
	name: string,
	migrations: MigrationMeta[],
): Promise<string> {
	const sql = postgres(serverUrl, { max: 1, onnotice: () => {} });
	try {
		// Parallel suites on one server build the template once.
		await sql`select pg_advisory_lock(hashtext('tedix-test-template'))`;
		const [present] =
			await sql`select 1 from pg_database where datname = ${name}`;
		if (!present) {
			const building = `${name}_build`;
			await sql.unsafe(`DROP DATABASE IF EXISTS "${building}" WITH (FORCE)`);
			await sql.unsafe(`CREATE DATABASE "${building}" TEMPLATE template0`);
			await applyMigrations(withDatabase(serverUrl, building), migrations);
			// Minimal SQL fixtures omit control-plane setup. Use a real referenced
			// profile for them while keeping explicit nulls and dangling IDs invalid.
			const fixture = postgres(withDatabase(serverUrl, building), { max: 1 });
			try {
				await fixture.unsafe(profileFixture);
			} finally {
				await fixture.end();
			}
			await sql.unsafe(`ALTER DATABASE "${building}" RENAME TO "${name}"`);
		}
		return name;
	} finally {
		await sql.end();
	}
}

/** A fresh database of its own, so parallel test files never share rows. */
export async function createIsolatedDatabase(
	serverUrl: string,
	template = "template0",
	locale?: string,
): Promise<{ url: string; name: string; drop: () => Promise<void> }> {
	// The shared server drops a gone owner's databases by this number.
	const owner = process.env.TEDIX_TEST_OWNER;
	const name = `tedix_test_${owner ? `o${owner}_` : ""}${randomUUID().replaceAll("-", "").slice(0, 24)}`;
	const sql = maintenanceSession(serverUrl);
	for (let attempt = 0; ; attempt++) {
		try {
			// Copies the template's files instead of logging each page: about 20 ms less.
			await sql`CREATE DATABASE ${sql(name)} TEMPLATE ${sql(template)} STRATEGY file_copy ${
				locale
					? sql.unsafe(
							`LOCALE_PROVIDER libc LOCALE E'${locale.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`,
						)
					: sql``
			}`;
			break;
		} catch (error) {
			// Another session may still be leaving the template.
			if ((error as { code?: string }).code !== "55006" || attempt >= 20)
				throw error;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	return {
		url: withDatabase(serverUrl, name),
		name,
		drop: async () => {
			await maintenanceSession(serverUrl).unsafe(
				`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
			);
		},
	};
}

/** The raw SQL surface tests use to seed and inspect rows. */
export interface PostgresTestEngine {
	exec(sql: string): Promise<void>;
	query<T = Record<string, unknown>>(
		sql: string,
		params?: unknown[],
	): Promise<{ rows: T[]; affectedRows: number }>;
}

/** Sends one query at a time, in call order, without node-postgres's deprecated queue. */
class SerialClient extends pg.Client {
	#tail: Promise<unknown> = Promise.resolve();
	override query(...args: unknown[]): never {
		const send = () =>
			(super.query as (...a: unknown[]) => Promise<unknown>).apply(this, args);
		if (typeof args.at(-1) === "function") return send() as never;
		const result = this.#tail.then(send);
		this.#tail = result.catch(() => undefined);
		return result as never;
	}
}

/**
 * One Postgres session for both the query client and raw test SQL, so session
 * settings such as `session_replication_role` apply to the queries under test.
 * A batch is sent in one go between BEGIN and COMMIT: nothing else can join its
 * transaction, and a failed statement rolls back the whole batch.
 */
export async function createPostgresSessionStore(
	url: string,
	observe?:
		| ((query: string, params: unknown[]) => void)
		| {
				onBatch: (statements: Parameters<RunAtomicBatch>[0]) => void;
				onBuilderQuery?: (query: string, params: unknown[]) => void;
		  },
) {
	const onQuery = typeof observe === "function" ? observe : undefined;
	const onBuilderQuery =
		typeof observe === "object" ? observe.onBuilderQuery : onQuery;
	const client: pg.Client = new SerialClient({ connectionString: url });
	client.on("error", () => undefined);
	await client.connect();
	const send = (statement: { sql: string; params: unknown[] }) =>
		client
			.query({
				text: statement.sql,
				values: statement.params,
				rowMode: "array",
				types: RAW_TYPES,
			})
			.then((result): BatchResult => ({
				rows: result.rows as unknown[][],
				count: result.rowCount ?? 0,
				columns: result.fields.map((field) => field.name),
			}));
	const run: RunAtomicBatch = async (statements) => {
		if (typeof observe === "object") observe.onBatch(statements);
		// Intercept before dispatch so an injected failure cannot leave a
		// partial batch or an open transaction on this shared session.
		for (const { sql, params } of statements) onQuery?.(sql, params);
		if (statements.length === 1) return [await send(statements[0]!)];
		// Queued in one tick: node-postgres sends them in order on this session.
		const begin = client.query("BEGIN");
		const sent = statements.map(send);
		// COMMIT of a failed transaction rolls it back.
		const commit = client.query("COMMIT");
		const settled = await Promise.allSettled([begin, ...sent, commit]);
		const failure = settled.find((result) => result.status === "rejected");
		if (failure) throw (failure as PromiseRejectedResult).reason;
		return settled
			.slice(1, -1)
			.map((result) => (result as PromiseFulfilledResult<BatchResult>).value);
	};
	const pg = drizzle({
		client,
		relations: getPostgresRelations(),
		logger: onBuilderQuery && { logQuery: onBuilderQuery },
	});
	const db: DbClient = adaptPostgresClient(pg, run);
	const engine: PostgresTestEngine = {
		exec: async (sql) => {
			await client.query(sql);
		},
		query: async <T>(sql: string, params?: unknown[]) => {
			const result = await client.query(sql, params);
			return {
				rows: result.rows as T[],
				affectedRows: result.rowCount ?? 0,
			};
		},
	};
	return {
		db,
		pg,
		engine,
		close: () => client.end(),
	};
}

/** A fresh copy of the migrated core schema on the test server. */
export async function createMigratedPostgres(
	observe?: Parameters<typeof createPostgresSessionStore>[1],
) {
	return createTestPostgres(await migratedTemplate(), observe);
}

/** Start empty for tests that insert legacy rows between migrations. */
export async function createTestPostgres(
	template = "template0",
	observe?: Parameters<typeof createPostgresSessionStore>[1],
) {
	const database = await createIsolatedDatabase(testPostgresUrl(), template);
	try {
		const session = await createPostgresSessionStore(database.url, observe);
		return {
			...session,
			url: database.url,
			close: async () => {
				try {
					await session.close();
				} finally {
					await database.drop();
				}
			},
		};
	} catch (error) {
		await database.drop();
		throw error;
	}
}
