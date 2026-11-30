import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";
import { getTableName } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import { createDbClient } from "@tedix/db/client";
import { coreTable } from "@tedix/db/core-store/client";
import {
	coreQueryDb,
	TRACKED_CLOSE_DELAY_MS,
	withCoreStore,
} from "@tedix/db/core-store/scope";
import { organizations, providerModelRateVersions } from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	osWorkspaces,
	osWorkspaceSummaries,
} from "@tedix/db/schema/os-workspaces";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
	workspaceOutputIndex,
} from "@tedix/db/schema/workspace-feed";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { WorkspaceDO } from "../src/do";
import { withWorkspaceCoreStore } from "../src/core-store";
import { turnPricingIdentity } from "../src/model";
import { priceTurn } from "../src/pricing";
import { workspaceSessionAccess } from "../src/session-access";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {},
	WorkerEntrypoint: class {},
}));

// Replace only the network connection; exercise the real scope and query code.
function bindPostgres(env: CoreStoreEnv, db: DbClient) {
	const connection = { db, closed: 0, stores: [] as { closed: boolean }[] };
	postgresConnections.set(env, connection);
	return connection;
}

const postgresConnections = vi.hoisted(
	() => new WeakMap<CoreStoreEnv, ReturnType<typeof bindPostgres>>(),
);
vi.mock("@tedix/db/core-store/client", async (original) => {
	const actual = await original<typeof import("@tedix/db/core-store/client")>();
	return {
		...actual,
		createCoreStore: (env: CoreStoreEnv) => {
			if (env.CORE_STORE !== "postgres") return actual.createCoreStore(env);
			const connection = postgresConnections.get(env);
			if (!connection) throw new Error("Core connection unavailable");
			const store = { closed: false };
			connection.stores.push(store);
			return {
				db: connection.db,
				close: async () => {
					store.closed = true;
					connection.closed++;
				},
			};
		},
	};
});

const scope = {
	organizationId: "fixture-org",
	workspaceId: "fixture-workspace",
};
const at = "2026-11-20T10:00:00.000Z";
const projectionTables = [
	osWorkspaces,
	osWorkspaceSummaries,
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
	workspaceOutputIndex,
	providerModelRateVersions,
];
const unavailableD1 = {
	prepare() {
		throw new Error("Postgres must not touch D1");
	},
} as unknown as D1Database;

async function seedPostgresProjection(
	engine: Awaited<ReturnType<typeof createPGliteFacade>>["engine"],
) {
	const names = new Set<string>(
		[organizations, ...projectionTables].map(getTableName),
	);
	const touchesFixture = (sql: string) => {
		const table = sql
			.trimStart()
			.match(
				/^(?:CREATE TABLE |ALTER TABLE |CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?"[^"]+" ON )"([^"]+)"/,
			)?.[1];
		return table !== undefined && names.has(table);
	};
	const [baseline, ...migrations] = readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../../packages/db/drizzle-pg", import.meta.url),
		),
	});
	if (!baseline) throw new Error("Postgres baseline migration missing");
	// Use the real table defaults, constraints and indexes without building
	// the rest of the core store. Keep follow-up DDL with its migration helpers.
	await engine.exec(baseline.sql.filter(touchesFixture).join("\n"));
	for (const migration of migrations.filter(({ sql }) =>
		sql.some(touchesFixture),
	)) {
		for (const ddl of migration.sql) await engine.exec(ddl);
	}
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('fixture-org','Fixture','fixture')",
	);
}

for (const dialect of ["d1", "postgres"] as const) {
	describe(dialect, () => {
		it("publishes activity, usage and prices through the selected core and closes each scope", async () => {
			const sqlite =
				dialect === "d1" ? new DatabaseSync(":memory:") : undefined;
			const pg =
				dialect === "postgres" ? await createPGliteFacade() : undefined;
			try {
				if (sqlite) {
					sqlite.exec(
						"CREATE TABLE organizations(id TEXT PRIMARY KEY); INSERT INTO organizations VALUES ('fixture-org');",
					);
					sqlite.exec(schemaDdl(...projectionTables));
				}
				if (pg) await seedPostgresProjection(pg.engine);
				const d1 = sqlite ? createD1Facade(sqlite) : unavailableD1;
				const db = pg?.db ?? createDbClient(d1);
				const env = {
					DB: d1,
					CORE_STORE: dialect,
					AI_GATEWAY_ACCOUNT_ID: "fixture-account",
				};
				const connection = pg && bindPostgres(env, db);
				await db.insert(coreTable(db, osWorkspaces)).values({
					id: scope.workspaceId,
					organizationId: scope.organizationId,
					name: "Fixture",
					status: "active",
					createdByKind: "user",
					createdById: "fixture-user",
				});
				await db.insert(coreTable(db, osWorkspaceSummaries)).values({
					workspaceId: scope.workspaceId,
					organizationId: scope.organizationId,
					revision: 1,
					workLinks: "[]",
					usage: "{}",
					runStatus: "{}",
					publishedAt: at,
					appliedAt: at,
					createdAt: at,
					updatedAt: at,
				});
				const scheduled: Promise<unknown>[] = [];
				const receiver = {
					env,
					ctx: {
						waitUntil: (promise: Promise<unknown>) => {
							scheduled.push(promise);
						},
					},
				} as unknown as WorkspaceDO;
				const methods = WorkspaceDO.prototype as unknown as {
					projectEvent(event: unknown): Promise<void>;
					projectUsage(scope: unknown, counts: unknown): Promise<void>;
				};
				const event = {
					...scope,
					kind: "run",
					id: "turn-1",
					revision: 1,
					actor: { kind: "user", id: "fixture-user" },
					changeRecordId: "action-1",
					at,
					summary: {
						action: {
							resource: "output",
							operation: "revise",
							outcome: "applied",
							surface: "workspace_object",
							traceId: "turn-1",
						},
					},
				};
				await methods.projectEvent.call(receiver, event);
				await methods.projectEvent.call(receiver, event);
				await methods.projectUsage.call(receiver, scope, {
					usage: { conversationCount: 1, messageCount: 2, runCount: 1 },
					runStatus: {
						total: 1,
						active: 0,
						latestStatus: "completed",
						latestRunId: "turn-1",
						updatedAt: at,
					},
				});
				expect(
					await db.select().from(coreTable(db, workspaceActivity)),
				).toHaveLength(1);
				const [summary] = await db
					.select()
					.from(coreTable(db, osWorkspaceSummaries));
				expect(JSON.parse(summary!.usage!)).toMatchObject({
					conversationCount: 1,
					messageCount: 2,
					runCount: 1,
				});
				await Promise.all(scheduled);
				if (connection) expect(connection.closed).toBe(3);
				const modelId = "@cf/example/model";
				await db.insert(coreTable(db, providerModelRateVersions)).values({
					id: "fixture-rate",
					...turnPricingIdentity(env, modelId)!,
					effectiveFrom: at,
					inputMicrousdPerMillion: 1_000_000,
					outputMicrousdPerMillion: 2_000_000,
					cacheReadMicrousdPerMillion: 500_000,
					cacheWriteMicrousdPerMillion: 3_000_000,
					currency: "USD",
					evidenceUri: "https://example.com/rates",
					evidenceDigest: "fixture-digest",
					verifiedAt: at,
					publishedAt: at,
					publishedBy: "fixture-user",
					changeReason: "fixture",
				});
				await withCoreStore(env, async () => {
					const query = coreQueryDb(env);
					const usage = {
						input: 10,
						output: 5,
						cacheRead: 4,
						cacheWrite: 2,
						partial: false,
					};
					const failedRead = vi
						.spyOn(query, "select")
						.mockImplementation(() => {
							throw new Error("Rate store unavailable");
						});
					try {
						expect(
							await priceTurn(
								query,
								env,
								modelId,
								{ ...usage, partial: true },
								at,
							),
						).toEqual({ costUnavailable: "usage incomplete" });
						expect(failedRead).not.toHaveBeenCalled();
						expect(await priceTurn(query, env, modelId, usage, at)).toEqual({
							costUnavailable: "price lookup failed",
						});
					} finally {
						failedRead.mockRestore();
					}
					expect(await priceTurn(query, env, modelId, usage, at)).toEqual({
						costUsd: 0.000028,
					});
					expect(
						await priceTurn(query, env, "@cf/example/missing", usage, at),
					).toEqual({ costUnavailable: "no price for this model" });
				});
				if (connection) expect(connection.closed).toBe(4);
			} finally {
				sqlite?.close();
				await pg?.close();
			}
		});
	});
}

it("keeps an unavailable core access check distinct from revoked access", async () => {
	await expect(
		workspaceSessionAccess(
			{ CORE_STORE: "postgres" },
			{ scope, actorKind: "user", actorId: "fixture-user", scopes: null },
		),
	).resolves.toBe("unknown");
});

it("keeps a turn's own scope open after the request scope closes", async () => {
	const db = createDbClient(unavailableD1);
	const { promise: gate, resolve: release } = Promise.withResolvers<void>();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const env: CoreStoreEnv = { CORE_STORE: "postgres" };
		const connection = bindPostgres(env, db);
		const scheduled: Promise<unknown>[] = [];
		const ctx = {
			waitUntil: (promise: Promise<unknown>) => {
				scheduled.push(promise);
			},
		};
		let nestedScopes = 0;
		// sendTurn's shape: the request scope returns while the turn it
		// schedules opens its own scope for the whole turn.
		await withWorkspaceCoreStore(env, ctx, async () => {
			ctx.waitUntil(
				withWorkspaceCoreStore(
					env,
					ctx,
					async () => {
						await withWorkspaceCoreStore(env, ctx, async () => {
							nestedScopes++;
						});
						await gate;
						expect(coreQueryDb(env)).toBe(db);
					},
					true,
				),
			);
		});
		expect(connection.stores).toHaveLength(2);
		// The request scope closes on its own schedule; the turn's stays open.
		await vi.advanceTimersByTimeAsync(TRACKED_CLOSE_DELAY_MS);
		await scheduled[1];
		expect(connection.stores[0]?.closed).toBe(true);
		expect(connection.stores[1]?.closed).toBe(false);
		release();
		await scheduled[0];
		await vi.advanceTimersByTimeAsync(TRACKED_CLOSE_DELAY_MS);
		await Promise.all(scheduled);
		expect(nestedScopes).toBe(1);
		expect(connection.stores[1]?.closed).toBe(true);
		expect(connection.closed).toBe(2);
	} finally {
		release();
		vi.useRealTimers();
	}
});
