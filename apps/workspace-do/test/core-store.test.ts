import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { coreTable } from "@tedix/db/core-store/client";
import {
	coreQueryDb,
	TRACKED_CLOSE_DELAY_MS,
	withCoreStore,
} from "@tedix/db/core-store/scope";
import { providerModelRateVersions } from "@tedix/db/schema";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "@tedix/db/test/test-postgres";
import {
	osWorkspaces,
	osWorkspaceSummaries,
} from "@tedix/db/schema/os-workspaces";
import { workspaceActivity } from "@tedix/db/schema/workspace-feed";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { createWorkspaceActivity } from "../src/workspace-activity";
import { withWorkspaceCoreStore } from "../src/core-store";
import { priceTurn, turnPricingIdentity } from "../src/pricing";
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
const unavailableD1 = {
	prepare() {
		throw new Error("Postgres must not touch D1");
	},
} as unknown as D1Database;

async function seedPostgresProjection(engine: PostgresTestEngine) {
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('fixture-org','Fixture','fixture')",
	);
}

it("publishes activity, usage and prices through Postgres and closes each scope", async () => {
	const pg = await createMigratedPostgres();
	try {
		await seedPostgresProjection(pg.engine);
		const { db } = pg;
		const env = {
			DB: unavailableD1,
			CORE_STORE: "postgres" as const,
			AI_GATEWAY_ACCOUNT_ID: "fixture-account",
		};
		const connection = bindPostgres(env, db);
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
		const activity = createWorkspaceActivity({
			env,
			ctx: {
				waitUntil: (promise: Promise<unknown>) => {
					scheduled.push(promise);
				},
			},
		} as unknown as Parameters<typeof createWorkspaceActivity>[0]);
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
		} as const;
		await activity.projectEvent(event);
		await activity.projectEvent(event);
		await activity.projectUsage(scope, {
			usage: { conversationCount: 1, messageCount: 2, runCount: 1 },
			runStatus: {
				activeRunCount: 0,
				latestRun: { id: "turn-1", status: "completed", updatedAt: at },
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
		expect(connection.closed).toBe(3);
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
			const failedRead = vi.spyOn(query, "select").mockImplementation(() => {
				throw new Error("Rate store unavailable");
			});
			try {
				expect(
					await priceTurn(query, env, modelId, { ...usage, partial: true }, at),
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
		expect(connection.closed).toBe(4);
	} finally {
		await pg.close();
	}
});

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
