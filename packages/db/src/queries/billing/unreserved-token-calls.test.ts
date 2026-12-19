import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { providerExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts } from "../../schema/tedi-usage";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import {
	listUnreservedTokenCallGroups,
	listUnreservedTokenCallOrganizations,
	readUnreservedTokenCallTotals,
} from "./unreserved-token-calls";

const window = { sinceInclusive: "2026-11-23" };

for (const store of ["d1", "postgres"] as const)
	describe(`unreserved token calls on ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite({ foreignKeys: false });
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org", name: "Org", slug: "org" });
			const identity = {
				provider: "azure-openai" as const,
				requestModel: "custom",
				gatewayAccountId: "account",
				gatewayId: "gateway",
				transportKind: "gateway-https" as const,
				apiKind: "azure-responses" as const,
				providerResource: "resource",
				providerOrigin: "https://resource.openai.azure.com",
				deployment: "custom",
			};
			await db.insert(coreTable(db, providerExecutionAttempts)).values({
				...identity,
				id: "own-key-execution",
				organizationId: "org",
				source: "kernel",
				idempotencyKey: "own-key",
				settlementMode: "external",
				billingReservationId: null,
				authorizedAt: "2026-12-01T00:00:00.000Z",
				sendBefore: "2026-12-01T00:10:00.000Z",
				deploymentScope: '["azure-openai","resource","custom"]',
			});
			const call = {
				orgId: "org",
				gatewayId: "llm",
				model: "custom",
				provider: "azure-openai",
				success: true,
				snapshotAt: "2026-12-01T00:00:00.000Z",
				createdAt: "2026-12-01 00:00:01",
			};
			await db.insert(coreTable(db, tediCallCosts)).values([
				{
					...call,
					id: "own-key",
					gatewayLogId: "log-own-key",
					executionId: "own-key-execution",
				},
				{ ...call, id: "leak", gatewayLogId: "log-leak" },
			]);
			await db.insert(coreTable(db, tediCallCosts)).values([
				{
					...call,
					id: "own-key-runner",
					gatewayLogId: "log-runner",
					gatewayId: "provider-key-attempt",
					provider: "aws-bedrock",
					source: "key:runner",
				},
				{
					...call,
					id: "live-voice",
					gatewayLogId: "log-voice",
					provider: "workers-ai",
					model: "@cf/deepgram/flux",
					source: "ai-gateway-log:voice-stt",
				},
				{
					...call,
					id: "held",
					gatewayLogId: "log-held",
					billingReservationId: "wallet-hold",
				},
				{
					...call,
					id: "before-cutover",
					gatewayLogId: "log-before",
					createdAt: "2026-11-22 23:59:59",
				},
			]);
		}, 60000);
		afterAll(async () => {
			await close?.();
		});

		it("separates calls declared free from calls with no reason", async () => {
			expect(await readUnreservedTokenCallTotals(db, window)).toMatchObject({
				calls: 4,
				declaredFreeCalls: 3,
				undeclaredCalls: 1,
				organizations: 1,
			});
			const paths = await listUnreservedTokenCallGroups(db, window, {
				limit: 10,
			});
			expect(paths.totalGroups).toBe(4);
			expect(
				paths.groups.map(({ admission, declaredFree, calls }) => ({
					admission,
					declaredFree,
					calls,
				})),
			).toEqual(
				expect.arrayContaining([
					{ admission: "external", declaredFree: true, calls: 1 },
					{ admission: "organization_key", declaredFree: true, calls: 1 },
					{ admission: "voice_evidence", declaredFree: true, calls: 1 },
					{ admission: "no_execution", declaredFree: false, calls: 1 },
				]),
			);
			expect(
				await listUnreservedTokenCallOrganizations(db, window, { limit: 10 }),
			).toEqual({
				totalOrganizations: 1,
				organizations: [
					{
						organizationId: "org",
						declaredFreeCalls: 3,
						undeclaredCalls: 1,
						newestSnapshotAt: "2026-12-01T00:00:00.000Z",
					},
				],
			});
		});
	});
