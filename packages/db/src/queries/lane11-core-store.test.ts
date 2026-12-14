import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { eq, sql } from "drizzle-orm";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable, createCoreStore } from "../core-store/client";
import postgres from "postgres";
import { apps } from "../schema/apps";
import { appCatalog } from "../schema/catalog";
import { appTools } from "../schema/tools";
import { tenantToolPolicyResourceGenerations } from "../schema/tenant-tool-policy";
import { deleteApp, getAppById, getAppsBySlugsWithTools } from "./app-records";
import { filterAppConnectionResourceTools } from "./app-connection-resource-access";
import {
	setAppGatewayMembership,
	upsertCmsGatewayMember,
} from "./app-gateway-membership";
import {
	countAutoSyncBaseApps,
	getAppBySlugForOrg,
	getInheritedAppLogos,
	listApiSyncApps,
	listBaseAppsForCatalogApps,
	listAppReferenceMetadataByIds,
	listPreviewSourceAppsByIds,
} from "./apps";
import { getAggregateAppLinkTargets } from "./aggregate-app-links";
import { getAppsWithGatingByIds } from "./app-gating";
import { inferCatalogToolOutputSchemas } from "./tools";
import { organizations } from "../schema/organizations";
import { cmsDomainClaims } from "../schema/cms-domain-claims";
import { cmsRestorePermits } from "../schema/cms-restore-fences";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	getCmsSiteById,
	getCmsSiteByActiveWwwAlias,
	registerCmsSite,
	registerCmsSiteWithinQuota,
	rotateCmsSitePageCacheRevision,
	moveCmsSiteToOrganization,
	pauseCmsSiteUnlessRestoring,
} from "./cms-sites";
import {
	reserveCmsDomainClaim,
	beginCmsDomainProvisioning,
	finishCmsDomainProvisioning,
	activateCmsDomainClaim,
	activateCmsWwwAliasClaim,
	beginRemovingCmsDomainClaim,
} from "./cms-domain-claims";
import {
	closeCmsRestoreFence,
	enterCmsRestorePermit,
	releaseCmsRestoreFence,
	leaveCmsRestorePermit,
	renewCmsRestorePermitLease,
	deleteExpiredCmsRestorePermitLeases,
	claimCmsCaptureCronPause,
	confirmCmsCaptureCronPause,
	assertCmsCaptureCronPause,
	releaseCmsCaptureCronPause,
	getCmsRestoreEpoch,
} from "./cms-restore-fences";
import {
	reserveCmsDeprovisionOperation,
	completeCmsDeprovisionOperation,
} from "./cms-deprovision-operations";
import { organizationSecrets } from "../schema/organization-secrets";
import {
	createAppConfigVersion,
	publishAppConfigVersion,
	activateAppConfigVersion,
	listAppConfigVersions,
} from "./app-config-versions";
import {
	createAppSecret,
	listAppSecrets,
	updateAppSecret,
} from "./app-secrets";
import {
	setBinding,
	getBindingsBatch,
	getUniqueSecretIds,
	fetchAppSecretsForHydration,
	fetchOrgSecretsForHydration,
} from "./app-adapter-secret-bindings";
import {
	AGGREGATE_APPS_PATH,
	CONNECTION_PROVIDER_ID_PATH,
	applyAppReferenceWrites,
	listAppToolsByConnectionProvider,
	listAppsWithAggregateEntriesMissingAppId,
} from "./app-reference-maintenance";
import { tedis } from "../schema/tedis";
import {
	insertTediRuntimeEvent,
	listTediRuntimeEventsForRouter,
	findOrphanRuns,
	upsertChatDispatchIdempotency,
	patchOldestQueuedDispatchRunId,
	getMappedDispatchRunId,
	claimTediArtifact,
	markTediArtifactPublished,
} from "./cognitive-runtime";
import {
	listPendingOrphanWorkflowCleanups,
	claimOrphanWorkflowCleanup,
	confirmOrphanWorkflowCleanup,
} from "./cognitive-runtime-orphan-cleanup";
import {
	upsertAdapter,
	getEnabledAdapters,
	toggleAdapterEnabled,
	deleteAdapter,
} from "./adapters";
import { connectionInstances } from "../schema/connection-instances";
import {
	memoryDomains,
	memoryFacts,
	tediExpertise,
} from "../schema/memory-graph";
import { tediRationaleRecords } from "../schema/rationale-records";
import { skillEntries, tediMuscleMemory } from "../schema/cognitive";
import {
	collectAllTediGrowthMetrics,
	createGrowthSnapshot,
	listGrowthSnapshots,
} from "./growth-snapshots";
import {
	recordSiteReconciliation,
	getLatestSiteReconciliation,
} from "./site-reconciliation";
import { batchNonEmpty } from "../utils/batch";
import { tenantBundles } from "../schema/tenant-bundles";
import { projects } from "../schema/projects";
import {
	getActiveTenantBundle,
	listPrunableTenantBundles,
	deleteTenantBundleRow,
} from "./tenant-bundles";
import {
	listSiteVersionProjects,
	saveSiteVersionReport,
} from "./site-versions";
import {
	listCmsTemplateUpstreamProjects,
	saveCmsTemplateUpstreamReport,
} from "./cms-template-upstream";
import { getOrganizationModelFallback } from "./model-fallback";
import {
	getEntityImageUrl,
	updateEntityImageUrl,
	listLegacyEntityImagesForPlatform,
} from "./entity-images";

function appRow(
	id: string,
	fields: Partial<Omit<typeof apps.$inferInsert, "id">> = {},
) {
	return { id, organizationId: "org", slug: id, name: id, ...fields };
}

function postgresMigrationStatements() {
	const migrations = readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../drizzle-pg", import.meta.url),
		),
	});
	return migrations.flatMap((migration) => migration.sql);
}

const nativeUrl = process.env.TEST_POSTGRES_URL;
const stores = nativeUrl
	? (["d1", "postgres", "native-postgres"] as const)
	: (["d1", "postgres"] as const);
for (const store of stores) {
	describe(`Lane 11 core store: ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		let nativeConnectionString: string;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else if (store === "native-postgres") {
				const target = new URL(nativeUrl!);
				if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))
					throw new Error("TEST_POSTGRES_URL must be loopback");
				const bootstrap = postgres(target.href, { max: 1, prepare: false });
				const database = `lane11_${crypto.randomUUID().replaceAll("-", "")}`;
				await bootstrap.unsafe(`CREATE DATABASE "${database}"`);
				target.pathname = `/${database}`;
				nativeConnectionString = target.href;
				const core = await createCoreStore({
					CORE_STORE: "postgres",
					CORE_HYPERDRIVE: { connectionString: target.href },
				});
				db = core.db;
				const admin = postgres(target.href, {
					max: 1,
					prepare: false,
					onnotice: () => {},
				});
				close = async () => {
					await core.close();
					await admin.end();
					try {
						await bootstrap.unsafe(`DROP DATABASE "${database}"`);
					} finally {
						await bootstrap.end();
					}
				};
				for (const ddl of postgresMigrationStatements())
					await admin.unsafe(ddl).simple();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const ddl of postgresMigrationStatements())
					await fixture.engine.exec(ddl);
			}
			await db.insert(coreTable(db, organizations)).values([
				{ id: "org", name: "Example", slug: "example" },
				{ id: "other", name: "Other", slug: "other" },
			]);
		}, 30_000);
		afterEach(() => vi.restoreAllMocks());
		afterAll(async () => {
			await close?.();
		});

		it("allocates and activates configuration versions atomically without cross-app writes", async () => {
			const app = coreTable(db, apps);
			await db.insert(app).values([
				appRow("version-app", {
					slug: "versions",
					latestConfigVersion: 9,
				}),
				appRow("other-version-app", {
					organizationId: "other",
					slug: "versions",
				}),
			]);
			const first = await createAppConfigVersion(db, {
				appId: "version-app",
				config: { nested: [true, null] },
			});
			expect(first).toMatchObject({
				version: 10,
				config: { nested: [true, null] },
			});
			const target = { appId: "version-app", versionId: first.id };
			await expect(activateAppConfigVersion(db, target)).rejects.toThrow(
				"must exist and be published",
			);
			await publishAppConfigVersion(db, target);
			if (store === "d1") {
				await db.run(
					sql`CREATE TRIGGER reject_activation BEFORE UPDATE OF active_config_version_id ON apps BEGIN SELECT RAISE(ABORT, 'reject activation'); END`,
				);
			} else {
				await db.run(
					sql`CREATE FUNCTION reject_activation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'reject activation'; END $$`,
				);
				await db.run(
					sql`CREATE TRIGGER reject_activation BEFORE UPDATE OF active_config_version_id ON apps FOR EACH ROW EXECUTE FUNCTION reject_activation()`,
				);
			}
			try {
				await expect(activateAppConfigVersion(db, target)).rejects.toThrow();
				expect(
					(await listAppConfigVersions(db, "version-app"))[0]?.activatedAt,
				).toBeNull();
			} finally {
				await db.run(
					sql.raw(
						store === "d1"
							? "DROP TRIGGER reject_activation"
							: "DROP TRIGGER reject_activation ON apps",
					),
				);
				if (store !== "d1")
					await db.run(sql`DROP FUNCTION reject_activation()`);
			}
			await activateAppConfigVersion(db, target);
			await expect(
				activateAppConfigVersion(db, { ...target, appId: "other-version-app" }),
			).rejects.toThrow();
			const concurrent = await Promise.all([
				createAppConfigVersion(db, { appId: "version-app", config: "first" }),
				createAppConfigVersion(db, { appId: "version-app", config: "second" }),
			]);
			expect(concurrent.map((row) => row.version).sort()).toEqual([11, 12]);
			expect(await listAppConfigVersions(db, "other-version-app")).toEqual([]);
			await expect(
				createAppConfigVersion(db, {
					appId: "missing-version-app",
					config: {},
				}),
			).rejects.toThrow();
			expect(await getAppById(db, "version-app")).toMatchObject({
				activeConfigVersionId: first.id,
				latestConfigVersion: 12,
			});
			expect(
				(await getAppById(db, "other-version-app"))?.activeConfigVersionId,
			).toBeNull();
		});

		it("hydrates bound secret sets once, preserving app and organization isolation", async () => {
			await db
				.insert(coreTable(db, apps))
				.values([
					appRow("secret-app"),
					appRow("other-secret-app", { organizationId: "other" }),
				]);
			const adapter = {
				id: "secret-adapter",
				appId: "secret-app",
				name: "Secrets",
				adapterType: "custom" as const,
			};
			const config = {
				baseUrl: "https://example.test",
				endpoints: { search: "/search" },
			};
			await upsertAdapter(db, { ...adapter, config });
			expect(
				(await upsertAdapter(db, { ...adapter, name: "Renamed" })).config,
			).toEqual(config);
			await toggleAdapterEnabled(db, adapter.id, false);
			expect(await getEnabledAdapters(db, adapter.appId)).toEqual([]);
			const secret = await createAppSecret(db, {
				appId: "secret-app",
				name: "TOKEN",
				encryptedValue: "ciphertext",
				hint: "hint",
			});
			const other = await createAppSecret(db, {
				appId: "other-secret-app",
				name: "TOKEN",
				encryptedValue: "other-ciphertext",
			});
			expect((await listAppSecrets(db, "secret-app"))[0]).not.toHaveProperty(
				"encryptedValue",
			);
			await updateAppSecret(db, secret.id, {
				encryptedValue: "rotated",
				keyVersion: 2,
			});
			const orgSecret = { name: "TOKEN", createdAt: "now", updatedAt: "now" };
			await db.insert(coreTable(db, organizationSecrets)).values([
				{
					...orgSecret,
					id: "org-secret",
					organizationId: "org",
					encryptedValue: "org-ciphertext",
				},
				{
					...orgSecret,
					id: "other-org-secret",
					organizationId: "other",
					encryptedValue: "other",
				},
			]);
			await setBinding(
				db,
				adapter.id,
				adapter.appId,
				"auth.token",
				secret.id,
				"app",
			);
			await setBinding(
				db,
				adapter.id,
				adapter.appId,
				"auth.org",
				"org-secret",
				"organization",
			);
			const candidates = Array.from(
				{ length: 250 },
				(_, i) => `absent-secret-${i}`,
			);
			const select = vi.spyOn(db, "select");
			const adapterCandidates = [...candidates, adapter.id, adapter.id];
			const bindings = await getBindingsBatch(
				db,
				adapter.appId,
				adapterCandidates,
			);
			expect(bindings.get(adapter.id)).toHaveLength(2);
			expect(getUniqueSecretIds(bindings)).toEqual({
				appSecretIds: [secret.id],
				orgSecretIds: ["org-secret"],
			});
			expect(select).toHaveBeenCalledTimes(1);
			select.mockClear();
			expect(
				await fetchAppSecretsForHydration(db, "secret-app", [
					...candidates,
					secret.id,
					other.id,
					secret.id,
				]),
			).toEqual([{ id: secret.id, encryptedValue: "rotated" }]);
			expect(select).toHaveBeenCalledTimes(1);
			select.mockClear();
			expect(
				await fetchOrgSecretsForHydration(db, "org", [
					...candidates,
					"org-secret",
					"other-org-secret",
				]),
			).toEqual([{ id: "org-secret", encryptedValue: "org-ciphertext" }]);
			expect(select).toHaveBeenCalledTimes(1);
			await deleteAdapter(db, adapter.id);
			expect(await getBindingsBatch(db, adapter.appId, [adapter.id])).toEqual(
				new Map(),
			);
		});

		it("rolls back reference repairs when a write has a stale token", async () => {
			const app = coreTable(db, apps);
			const tool = coreTable(db, appTools);
			await db.insert(app).values(
				appRow("reference-app", {
					slug: "references",
					metadata: {
						mcpConfig: {
							aggregateApps: [{ slug: "target" }],
							connectionProviderId: "old",
						},
						keep: true,
					},
				}),
			);
			await db.insert(tool).values({
				id: "reference-tool",
				appId: "reference-app",
				toolTypeId: "mcp",
				toolId: "read",
				title: "Read",
				config: { auth: { connectionId: "old" }, keep: true },
			});
			const rename = {
				kind: "app_slug" as const,
				appId: "reference-app",
				before: "references",
				after: "renamed-references",
			};
			const toolWrite = {
				kind: "app_tool_connection" as const,
				toolRowId: "reference-tool",
				before: "old",
				after: "new",
			};
			const [scan] = await listAppsWithAggregateEntriesMissingAppId(db, {
				organizationId: "org",
			});
			await applyAppReferenceWrites(db, [
				{
					kind: "app_metadata",
					appId: rename.appId,
					path: AGGREGATE_APPS_PATH,
					before: scan!.aggregateAppsJson,
					after: JSON.stringify([{ slug: "target", appId: "target-id" }]),
					afterIsJson: true,
				},
				{
					kind: "app_metadata",
					appId: rename.appId,
					path: CONNECTION_PROVIDER_ID_PATH,
					before: "old",
					after: "new",
					afterIsJson: false,
				},
				rename,
				toolWrite,
			]);
			const changed = await getAppById(db, rename.appId);
			expect(changed).toMatchObject({
				slug: rename.after,
				metadata: {
					keep: true,
					mcpConfig: {
						aggregateApps: [{ slug: "target", appId: "target-id" }],
						connectionProviderId: "new",
					},
				},
			});
			expect(await listAppToolsByConnectionProvider(db, "new")).toMatchObject([
				{ id: toolWrite.toolRowId },
			]);
			await expect(
				applyAppReferenceWrites(db, [
					{ ...rename, before: rename.after, after: "must-rollback" },
					{ ...toolWrite, before: "stale", after: "must-rollback" },
				]),
			).rejects.toThrow();
			expect(await getAppById(db, rename.appId)).toEqual(changed);
		});

		it("reads runtime run sets once and preserves orphan and immutable artifact ownership", async () => {
			await db.insert(coreTable(db, tedis)).values([
				{
					id: "runtime-tedi",
					organizationId: "org",
					name: "Runtime",
					slug: "runtime",
				},
				{
					id: "other-runtime-tedi",
					organizationId: "other",
					name: "Runtime",
					slug: "other-runtime",
				},
			]);
			const scope = { organizationId: "org", tediId: "runtime-tedi" };
			const at = "2026-11-25T00:00:00.000Z";
			const orphanScope = {
				organizationId: "org",
				now: new Date("2026-11-25T01:00:00.000Z"),
			};
			const runtimeEvent = {
				...scope,
				runId: "orphan-run",
				runtimeBackend: "cloudflare-agents" as const,
				createdAt: at,
			};
			await insertTediRuntimeEvent(db, {
				...runtimeEvent,
				id: "runtime-start",
				conversationId: "conversation",
				kind: "run.started",
			});
			await insertTediRuntimeEvent(db, {
				...runtimeEvent,
				id: "runtime-success",
				kind: "message.completed",
			});
			await insertTediRuntimeEvent(db, {
				...runtimeEvent,
				id: "runtime-other-run",
				runId: "second-run",
				kind: "tool.completed",
			});
			await insertTediRuntimeEvent(db, {
				...runtimeEvent,
				organizationId: "other",
				tediId: "other-runtime-tedi",
				id: "runtime-wrong-tenant",
				kind: "run.completed",
			});
			const select = vi.spyOn(db, "select");
			expect(
				await listTediRuntimeEventsForRouter(db, {
					...scope,
					runIds: [
						...Array.from({ length: 250 }, (_, i) => `absent-run-${i}`),
						"orphan-run",
						"second-run",
						"orphan-run",
					],
					order: "asc",
					limit: 10,
				}),
			).toMatchObject([
				{ id: "runtime-other-run" },
				{ id: "runtime-start" },
				{ id: "runtime-success" },
			]);
			expect(select).toHaveBeenCalledTimes(1);
			expect(await findOrphanRuns(db, orphanScope)).toMatchObject([
				{ runId: "orphan-run", succeededLost: true },
			]);
			await insertTediRuntimeEvent(db, {
				...runtimeEvent,
				id: "runtime-terminal",
				kind: "run.completed",
			});
			expect(await findOrphanRuns(db, orphanScope)).toEqual([]);
			await upsertChatDispatchIdempotency(db, {
				...scope,
				idempotencyKey: "runtime-dispatch",
				conversationId: "conversation",
				createdAt: at,
			});
			const patch = {
				tediId: scope.tediId,
				conversationId: "conversation",
				runId: "patched-run",
				cutoff: "2026-11-24T23:59:00.000Z",
				mappedAt: at,
			};
			expect(await patchOldestQueuedDispatchRunId(db, patch)).toBe(1);
			expect(await patchOldestQueuedDispatchRunId(db, patch)).toBe(0);
			expect(
				await getMappedDispatchRunId(db, {
					tediId: scope.tediId,
					idempotencyKey: "runtime-dispatch",
				}),
			).toBe("patched-run");
			const artifact = {
				...scope,
				id: "runtime-artifact",
				kind: "file" as const,
				name: "result.txt",
				uri: "r2://example/result",
				contentDigest: "digest",
				accessClassification: "runtime_private" as const,
				publicationState: "pending" as const,
				metadata: { longerKey: true, a: { z: 1, b: 2 } },
			};
			expect(await claimTediArtifact(db, artifact)).toMatchObject({
				created: true,
			});
			expect(await claimTediArtifact(db, artifact)).toMatchObject({
				created: false,
			});
			await expect(
				claimTediArtifact(db, {
					...artifact,
					tediId: "other-runtime-tedi",
					organizationId: "other",
				}),
			).rejects.toThrow("owned by another tedi");
			expect(
				await markTediArtifactPublished(db, {
					...scope,
					id: artifact.id,
					contentDigest: "wrong",
				}),
			).toBeNull();
			expect(
				await markTediArtifactPublished(db, {
					...scope,
					id: artifact.id,
					contentDigest: "digest",
				}),
			).toMatchObject({ publicationState: "ready" });
		});

		it("claims cleanup once, observes retry expiry and retains a durable confirmation", async () => {
			const scope = { organizationId: "org", tediId: "runtime-tedi" };
			const now = new Date("2026-11-25T02:00:00.000Z");
			await insertTediRuntimeEvent(db, {
				...scope,
				id: "cleanup-failure",
				runId: "runtime-tedi:mcp:cleanup",
				kind: "run.failed",
				runtimeBackend: "cloudflare-agents",
				runtimeMetadata: {
					source: "scheduled.sweepOrphanRuns",
					reason: "runtime_dropped",
				},
				createdAt: now.toISOString(),
			});
			const [item] = await listPendingOrphanWorkflowCleanups(db, now);
			expect(item).toMatchObject({ terminalEventId: "cleanup-failure" });
			if (!item) throw new Error("Missing cleanup candidate");
			expect(
				await claimOrphanWorkflowCleanup(
					db,
					{ ...item, organizationId: "other" },
					now,
				),
			).toBe(false);
			expect(await claimOrphanWorkflowCleanup(db, item, now)).toBe(true);
			expect(await claimOrphanWorkflowCleanup(db, item, now)).toBe(false);
			expect(await listPendingOrphanWorkflowCleanups(db, now)).toEqual([]);
			const later = new Date(now.getTime() + 11 * 60_000);
			expect(await listPendingOrphanWorkflowCleanups(db, later)).toHaveLength(
				1,
			);
			await confirmOrphanWorkflowCleanup(db, item, "terminated");
			await confirmOrphanWorkflowCleanup(db, item, "terminated");
			expect(await listPendingOrphanWorkflowCleanups(db, later)).toEqual([]);
		});

		it("filters large provider/instance sets with two tenant reads and no user-scope reads", async () => {
			const ids = Array.from({ length: 120 }, (_, i) => `policy-provider-${i}`);
			await db.batch(
				batchNonEmpty(
					ids.map((id) =>
						db.insert(coreTable(db, connectionInstances)).values({
							id,
							providerId: id,
							ownerUserId: "user",
							organizationId: "org",
							label: id,
							tokenIds: [],
							createdAt: "now",
							updatedAt: "now",
						}),
					),
				),
			);
			const tools = ids.map((id) => ({
				id,
				config: {
					transport: "mcp" as const,
					auth: {
						type: "connection" as const,
						connectionId: id,
						connectionInstanceId: id,
					},
				},
			}));
			const missing = {
				id: "missing",
				config: {
					auth: {
						type: "connection" as const,
						connectionId: ids[0]!,
						connectionInstanceId: "absent",
					},
				},
			};
			const user = {
				id: "user",
				config: {
					auth: { ...missing.config.auth, credentialScope: "user" as const },
				},
			};
			const wrongPair = {
				id: "wrong-pair",
				config: {
					auth: { ...missing.config.auth, connectionInstanceId: ids[1]! },
				},
			};
			const select = vi.spyOn(db, "select");
			expect(
				await filterAppConnectionResourceTools(
					db,
					{ organizationId: "org", metadata: null },
					[...tools, missing, user, wrongPair],
				),
			).toEqual([...tools, user]);
			expect(select).toHaveBeenCalledTimes(2);
			select.mockClear();
			expect(
				await filterAppConnectionResourceTools(
					db,
					{ organizationId: "other", metadata: null },
					[tools[0]!, user],
				),
			).toEqual([user]);
			expect(select).toHaveBeenCalledTimes(2);
			select.mockClear();
			expect(
				await filterAppConnectionResourceTools(
					db,
					{ organizationId: "missing", metadata: null },
					[user],
				),
			).toEqual([user]);
			expect(select).not.toHaveBeenCalled();
		});

		it("collects growth metrics with bounded sets, numeric results and structured snapshots", async () => {
			const rows = Array.from({ length: 120 }, (_, i) => ({
				id: `growth-tedi-${i}`,
				organizationId: "org",
				name: "Growth",
				status: "active" as const,
				slug: `growth-${i}`,
			}));
			await db.batch(
				batchNonEmpty(
					rows.map((row) => db.insert(coreTable(db, tedis)).values(row)),
				),
			);
			await db
				.insert(coreTable(db, memoryDomains))
				.values({ id: "growth-domain", organizationId: "org", name: "Growth" });
			const owner = { organizationId: "org", tediId: "growth-tedi-0" };
			const fact = {
				...owner,
				factType: "technical" as const,
				content: "Example",
			};
			await db.insert(coreTable(db, memoryFacts)).values([
				{ ...fact, id: "growth-fact", confidence: 0.8123 },
				{
					...fact,
					id: "growth-archived",
					confidence: 0.2,
					archivedAt: "2026-11-25",
				},
			]);
			await db.insert(coreTable(db, skillEntries)).values(
				[2, 3].map((revision) => ({
					...owner,
					id: `growth-skill-${revision}`,
					slug: `growth-skill-${revision}`,
					title: "Skill",
					description: "Example",
					content: "Body",
					revision,
				})),
			);
			await db.insert(coreTable(db, tediMuscleMemory)).values(
				[4, 6].map((usageCount) => ({
					...owner,
					id: `growth-muscle-${usageCount}`,
					kind: "action_template" as const,
					name: "Muscle",
					description: "Example",
					r2Path: `muscle-${usageCount}`,
					origin: "crystallized" as const,
					usageCount,
				})),
			);
			await db.insert(coreTable(db, tediExpertise)).values({
				id: "growth-expertise",
				tediId: owner.tediId,
				domainId: "growth-domain",
				expertiseLevel: "expert",
			});
			const rationale = {
				tediId: owner.tediId,
				orgId: owner.organizationId,
				action: "read",
				rationale: "Example",
				createdAt: "2026-11-26T00:00:00Z",
			};
			await db.insert(coreTable(db, tediRationaleRecords)).values([
				{ ...rationale, id: "growth-rationale", runId: "growth-run" },
				{
					...rationale,
					id: "growth-rationale-approved",
					runId: "growth-run-2",
					approvalRequestId: "growth-approval-1",
				},
			]);
			const batch = vi.spyOn(db, "batch");
			const collected = await collectAllTediGrowthMetrics(db, "2026-11-26");
			expect(batch).toHaveBeenCalledTimes(1);
			expect(batch.mock.calls[0]![0]).toHaveLength(2);
			const first = collected.find((row) => row.tediId === "growth-tedi-0")!;
			expect(first.metrics).toEqual({
				facts: 1,
				avgConfidence: 0.812,
				skills: 2,
				avgRevision: 2.5,
				muscles: 2,
				avgUsage: 5,
				domains: 1,
				autonomyRate: 0.5,
				expertiseLevels: { "growth-domain": "expert" },
			});
			expect(
				collected.filter((row) => row.tediId.startsWith("growth-tedi-")),
			).toHaveLength(120);
			await createGrowthSnapshot(db, first);
			await createGrowthSnapshot(db, {
				...first,
				metrics: { ...first.metrics, facts: 2 },
			});
			expect(await listGrowthSnapshots(db, first.tediId)).toMatchObject({
				total: 1,
				data: [{ metrics: { facts: 2 } }],
			});
		});

		it("preserves recurring reconciliation findings and resolves absent ones in one batch", async () => {
			const finding = {
				siteId: "reconcile-site",
				slug: "example",
				type: "cms" as const,
				code: "old",
				severity: "error" as const,
				detail: "Example",
			};
			const input = {
				organizationId: "org",
				source: "scheduled" as const,
				startedAt: "2026-11-25T00:00:00Z",
				completedAt: "2026-11-25T00:00:01Z",
				sitesChecked: 1,
			};
			const recurring = { ...finding, code: "recurring" };
			await recordSiteReconciliation(db, {
				...input,
				runId: "reconcile-first",
				findings: [finding, recurring],
			});
			const batch = vi.spyOn(db, "batch");
			await recordSiteReconciliation(db, {
				...input,
				runId: "reconcile-next",
				completedAt: "2026-11-25T01:00:01Z",
				findings: [recurring, { ...finding, code: "new" }],
			});
			expect(batch).toHaveBeenCalledTimes(1);
			const latest = await getLatestSiteReconciliation(db, "org");
			expect(latest?.findings).toHaveLength(2);
			expect(latest).toMatchObject({
				run: { id: "reconcile-next", issueCount: 2 },
				findings: expect.arrayContaining([
					expect.objectContaining({ code: "new", resolvedAt: null }),
					expect.objectContaining({
						code: "recurring",
						firstDetectedAt: input.completedAt,
						lastDetectedAt: "2026-11-25T01:00:01Z",
						resolvedAt: null,
					}),
				]),
			});
			expect(await getLatestSiteReconciliation(db, "other")).toBeNull();
			await expect(
				recordSiteReconciliation(db, {
					...input,
					runId: "reconcile-next",
					findings: [],
				}),
			).rejects.toThrow();
			expect(await getLatestSiteReconciliation(db, "org")).toMatchObject({
				findings: latest?.findings,
			});
			await recordSiteReconciliation(db, {
				...input,
				runId: "reconcile-clear",
				source: "manual",
				completedAt: "2026-11-25T02:00:01Z",
				findings: [],
			});
			expect(await getLatestSiteReconciliation(db, "org")).toMatchObject({
				run: { id: "reconcile-clear", issueCount: 0 },
				findings: [],
			});
		});

		it("retains active and referenced CMS generations", async () => {
			await db.insert(coreTable(db, tenantBundles)).values(
				[1, 2, 3].map((version) => ({
					id: `cms-bundle-${version}`,
					slug: "bundle-example",
					version,
					r2Prefix: `example/v${version}`,
					mainModule: "entry.mjs",
					etag: `etag-${version}`,
					modulesJson: ["entry.mjs"],
					isActive: version === 3,
				})),
			);
			expect(await getActiveTenantBundle(db, "bundle-example")).toMatchObject({
				version: 3,
				modulesJson: ["entry.mjs"],
			});
			expect(
				await listPrunableTenantBundles(db, "bundle-example", 0, {
					compressedVersions: [1, 2],
					referencedVersions: [2],
				}),
			).toMatchObject([{ version: 1 }]);
			expect(await deleteTenantBundleRow(db, "bundle-example", 3)).toBe(false);
			expect(await deleteTenantBundleRow(db, "bundle-example", 1)).toBe(true);
		});

		it("stores structured version/template reports only on the owning configured project", async () => {
			const table = coreTable(db, projects);
			const project = {
				key: "CMSREPORT",
				name: "CMS",
				createdAt: "2026-11-26",
				metadata: {
					siteVersionCheck: { enabled: true },
					cmsTemplateUpstreamCheck: { enabled: true },
					keep: [1, true],
				},
			};
			const projectId = "cms-report-project";
			await db.insert(table).values([
				{ ...project, id: projectId, orgId: "org" },
				{ ...project, id: "cms-other-project", orgId: "other" },
			]);
			const readMetadata = async () =>
				(
					await db
						.select({ metadata: table.metadata })
						.from(table)
						.where(eq(table.id, projectId))
				)[0]?.metadata;
			expect(
				(await listSiteVersionProjects(db, "org")).map((row) => row.id),
			).toEqual(["cms-report-project"]);
			expect(
				(await listCmsTemplateUpstreamProjects(db, "org")).map((row) => row.id),
			).toEqual(["cms-report-project"]);
			const version = {
				checkedAt: "2026-11-26",
				productRevision: "a".repeat(40),
				sites: [],
				alerts: [],
			};
			const template = {
				checkedAt: "2026-11-26",
				upstreamRevision: "b".repeat(40),
				projects: [],
			};
			await saveSiteVersionReport(db, projectId, "other", version);
			await saveCmsTemplateUpstreamReport(db, projectId, "other", template);
			expect(await readMetadata()).toEqual(project.metadata);
			await saveSiteVersionReport(db, projectId, "org", version);
			await saveCmsTemplateUpstreamReport(db, projectId, "org", template);
			expect(await readMetadata()).toEqual({
				...project.metadata,
				siteVersionReport: version,
				cmsTemplateUpstreamReport: template,
			});
		});

		it("keeps entity images and model fallback scoped to the owning tenant", async () => {
			const app = coreTable(db, apps);
			await db.insert(app).values(
				appRow("image-app", {
					slug: "images",
				}),
			);
			const input = {
				entityType: "app" as const,
				entityId: "image-app",
				organizationId: "org",
			};
			await updateEntityImageUrl(db, {
				...input,
				organizationId: "other",
				url: "https://other.example.test/logo",
			});
			expect(await getEntityImageUrl(db, input)).toBeNull();
			await updateEntityImageUrl(db, {
				...input,
				url: "https://example.test/logo",
			});
			expect(await getEntityImageUrl(db, input)).toBe(
				"https://example.test/logo",
			);
			expect(
				await listLegacyEntityImagesForPlatform(db, "app", 100),
			).toContainEqual({ id: "image-app", url: "https://example.test/logo" });
			const policy = { version: 1 as const, maxTransitions: 0, ladder: {} };
			await db
				.update(coreTable(db, organizations))
				.set({ metadata: { modelFallback: policy } })
				.where(eq(coreTable(db, organizations).id, "org"));
			expect(await getOrganizationModelFallback(db, "org")).toEqual(policy);
			expect(await getOrganizationModelFallback(db, "other")).toBeNull();
		});

		const site = (id: string) =>
			registerCmsSite(db, {
				id,
				organizationId: "org",
				slug: id,
				name: id,
				canonicalUrl: `https://${id}.example.test`,
			});

		it("preserves nested site config and enforces quota and tenant boundaries", async () => {
			const input = {
				id: "quota",
				organizationId: "org",
				slug: "quota",
				name: "Quota",
				canonicalUrl: "https://quota.example.test",
				config: { seo: { title: "Keep" } },
			};
			expect(await registerCmsSiteWithinQuota(db, input, 1)).toMatchObject({
				id: "quota",
			});
			expect(
				await registerCmsSiteWithinQuota(
					db,
					{ ...input, id: "overflow", slug: "overflow" },
					1,
				),
			).toBeNull();
			const cache = { siteId: "quota", slug: "quota", restoreEpoch: 0 };
			await rotateCmsSitePageCacheRevision(db, {
				...cache,
				revision: "shared",
			});
			await rotateCmsSitePageCacheRevision(db, {
				...cache,
				revision: "bucket",
				entryBucket: 7,
			});
			await rotateCmsSitePageCacheRevision(db, {
				...cache,
				restoreEpoch: 9,
				revision: "wrong",
			});
			expect((await getCmsSiteById(db, "quota"))?.config).toEqual({
				seo: { title: "Keep" },
				pageCacheRevision: "bucket",
				pageCacheSharedRevision: "shared",
				pageCacheEntryRevisions: { "7": "bucket" },
			});
			const move = {
				id: "quota",
				fromOrganizationId: "org",
				toOrganizationId: "other",
			};
			expect(
				await moveCmsSiteToOrganization(db, {
					...move,
					fromOrganizationId: "other",
				}),
			).toBe(false);
			expect(await moveCmsSiteToOrganization(db, move)).toBe(true);
			expect((await getCmsSiteById(db, "quota"))?.organizationId).toBe("other");
		});

		it("preserves restore epochs, permit drains and cleanup exclusion", async () => {
			await site("restore");
			const permit = {
				siteId: "restore",
				slug: "restore",
				restoreEpoch: 0,
				permitId: "lease:v1:restore",
				kind: "outer" as const,
			};
			const siteRef = { siteId: permit.siteId, slug: permit.slug };
			const fence = {
				...siteRef,
				generation: "generation",
				captureId: "capture",
			};
			const cleanup = {
				...siteRef,
				organizationId: "org",
				authoringAppId: null,
			};
			expect(await enterCmsRestorePermit(db, permit)).toBe(true);
			expect(await closeCmsRestoreFence(db, fence)).toBe(true);
			expect(await getCmsRestoreEpoch(db, permit)).toBe(1);
			expect(
				await enterCmsRestorePermit(db, { ...permit, permitId: "late" }),
			).toBe(false);
			expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
			expect(
				await pauseCmsSiteUnlessRestoring(db, {
					id: "restore",
					organizationId: "org",
					authoringAppId: null,
				}),
			).toBe(false);
			await expect(reserveCmsDeprovisionOperation(db, cleanup)).rejects.toThrow(
				"restore_fenced",
			);
			expect(await leaveCmsRestorePermit(db, permit)).toBe(true);
			expect(
				await releaseCmsRestoreFence(db, { ...fence, captureId: "wrong" }),
			).toBe(false);
			expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
			expect(await reserveCmsDeprovisionOperation(db, cleanup)).toMatchObject({
				id: "restore",
				status: "queued",
			});
			expect(
				await enterCmsRestorePermit(db, { ...permit, restoreEpoch: 1 }),
			).toBe(false);
			expect(
				await completeCmsDeprovisionOperation(db, {
					siteId: "restore",
					organizationId: "org",
					deleted: ["data"],
				}),
			).toMatchObject({ status: "succeeded", deleted: ["data"], errors: [] });
			expect(await getCmsSiteById(db, "restore")).toBeNull();
		});

		it("keeps capture ownership and lease-expiry boundaries", async () => {
			await site("capture");
			const pause = {
				siteId: "capture",
				slug: "capture",
				captureId: "capture",
			};
			const permit = {
				siteId: "capture",
				slug: "capture",
				restoreEpoch: 0,
				permitId: "lease:v1:capture",
				kind: "scheduled" as const,
			};
			expect(await claimCmsCaptureCronPause(db, pause)).toBe(true);
			expect(await enterCmsRestorePermit(db, permit)).toBe(false);
			expect(await confirmCmsCaptureCronPause(db, pause)).toBe(true);
			expect(await assertCmsCaptureCronPause(db, pause)).toBe(true);
			expect(
				await releaseCmsCaptureCronPause(db, { ...pause, captureId: "other" }),
			).toBe(false);
			expect(await releaseCmsCaptureCronPause(db, pause)).toBe(true);
			expect(await enterCmsRestorePermit(db, permit)).toBe(true);
			expect(await renewCmsRestorePermitLease(db, permit)).toBe(true);
			const permits = coreTable(db, cmsRestorePermits);
			await db
				.update(permits)
				.set({ enteredAt: "2000-01-01 00:00:00" })
				.where(eq(permits.id, permit.permitId));
			expect(await renewCmsRestorePermitLease(db, permit)).toBe(false);
			expect(
				await deleteExpiredCmsRestorePermitLeases(db, {
					siteId: "capture",
					limit: 1,
				}),
			).toEqual([
				{ id: permit.permitId, siteId: "capture", kind: "scheduled" },
			]);
		});

		it("binds provider routes and www aliases to the current tenant and apex", async () => {
			await site("domain");
			const primary = {
				id: "primary",
				siteId: "domain",
				organizationId: "org",
				hostname: "apex.example.test",
				verificationToken: "proof",
				expiresAt: "2099-01-01T00:00:00.000Z",
			};
			expect(
				await reserveCmsDomainClaim(db, {
					...primary,
					organizationId: "other",
				}),
			).toBeNull();
			const alias = {
				...primary,
				id: "alias",
				hostname: "www.apex.example.test",
				kind: "www_alias" as const,
			};
			for (const claim of [primary, alias]) {
				await reserveCmsDomainClaim(db, claim);
				const started = await beginCmsDomainProvisioning(db, claim);
				await finishCmsDomainProvisioning(db, {
					...claim,
					providerHostnameId: `provider-${claim.id}`,
					provisioningStartedAt: started!.updatedAt,
				});
				if (claim === primary) await activateCmsDomainClaim(db, primary);
				else await activateCmsWwwAliasClaim(db, alias);
			}
			expect((await getCmsSiteByActiveWwwAlias(db, alias.hostname))?.id).toBe(
				"domain",
			);
			await beginRemovingCmsDomainClaim(db, primary);
			expect(await getCmsSiteByActiveWwwAlias(db, alias.hostname)).toBeNull();
			const claims = coreTable(db, cmsDomainClaims);
			const base = {
				organizationId: "org",
				verificationToken: "proof",
				expiresAt: primary.expiresAt,
			};
			for (const claim of [
				{ ...base, id: "pending", siteId: "domain" },
				{
					...base,
					id: "organization",
					siteId: null,
					kind: "organization" as const,
				},
			]) {
				await db
					.insert(claims)
					.values({ ...claim, hostname: `${claim.id}.example.test` });
				await expect(
					db.insert(claims).values({
						...claim,
						id: `duplicate-${claim.id}`,
						hostname: `duplicate-${claim.id}.example.test`,
					}),
				).rejects.toThrow();
			}
		});
		it.skipIf(store !== "native-postgres")(
			"binds inferred JSON through the native PostgreSQL driver",
			async () => {
				await db.insert(coreTable(db, appCatalog)).values({
					id: "catalog",
					name: "Catalog",
					connectorType: "MCP",
					lastSyncedAt: "2026-11-25T00:00:00.000Z",
				});
				await db.insert(coreTable(db, apps)).values(
					appRow("inference-app", {
						catalogAppId: "catalog",
					}),
				);
				const tools = coreTable(db, appTools);
				await db.insert(tools).values({
					id: "inference-tool",
					appId: "inference-app",
					toolId: "list_records",
					title: "List records",
					toolTypeId: "mcp",
					config: {
						transport: "mcp",
						mcpServerId: "catalog",
						mcpToolName: "list_records",
					},
				});
				for (const sample of [{ count: 1 }, { next: true }]) {
					await inferCatalogToolOutputSchemas(
						db,
						"catalog",
						"list_records",
						() => sample,
					);
				}
				const [tool] = await db
					.select()
					.from(tools)
					.where(eq(tools.id, "inference-tool"));
				expect(tool?.outputSchema).toMatchObject({
					"x-tedix-provenance": "inferred",
					properties: { count: { type: "number" }, next: { type: "boolean" } },
				});
			},
		);

		it("resolves app references and inherited logos with one lookup per candidate set", async () => {
			await db.insert(coreTable(db, appCatalog)).values({
				id: "lookup-catalog",
				name: "Lookup",
				connectorType: "MCP",
				lastSyncedAt: "now",
				logoUrl: "https://example.test/logo.png",
			});
			await db.insert(coreTable(db, apps)).values([
				appRow("lookup-base", {
					slug: "lookup",
					catalogAppId: "lookup-catalog",
					metadata: {
						mcpConfig: { autoSync: true, openApiSync: { enabled: true } },
					},
				}),
				appRow("lookup-foreign", {
					organizationId: "other",
					slug: "lookup",
				}),
				appRow("lookup-proxy", {
					sourceAppId: "lookup-base",
					catalogAppId: "lookup-catalog",
				}),
			]);
			expect((await getAppBySlugForOrg(db, "LOOKUP", "other"))?.id).toBe(
				"lookup-foreign",
			);
			expect(await listApiSyncApps(db, { source: "openapi" })).toEqual([
				{ id: "lookup-base", slug: "lookup" },
			]);
			expect(Number(await countAutoSyncBaseApps(db))).toBe(1);
			const table = coreTable(db, apps);
			for (const [flag, enabled] of [
				[1, true],
				["1", false],
			] as const) {
				const metadata = JSON.stringify({
					mcpConfig: { openApiSync: { enabled: flag } },
				});
				await db
					.update(table)
					.set({
						metadata:
							store === "d1" ? sql`${metadata}` : sql`${metadata}::text::jsonb`,
					})
					.where(eq(table.id, "lookup-base"));
				expect((await listApiSyncApps(db, { source: "openapi" })).length).toBe(
					enabled ? 1 : 0,
				);
			}

			const missing = Array.from(
				{ length: 300 },
				(_, index) => `lookup-missing-${index}`,
			);
			const select = vi.spyOn(db, "select");
			const ids = [...missing, "lookup-base"];
			expect(await listAppReferenceMetadataByIds(db, ids)).toMatchObject([
				{ id: "lookup-base" },
			]);
			expect(select).toHaveBeenCalledTimes(1);
			select.mockClear();
			expect(await listPreviewSourceAppsByIds(db, ids)).toMatchObject([
				{ id: "lookup-base", sourceOrgSlug: "example" },
			]);
			expect(select).toHaveBeenCalledTimes(1);
			select.mockClear();
			expect(
				(
					await listBaseAppsForCatalogApps(db, [...missing, "lookup-catalog"])
				).map((row) => row.id),
			).toEqual(["lookup-base"]);
			expect(select).toHaveBeenCalledTimes(1);
			select.mockClear();
			const logos = await getInheritedAppLogos(db, [
				...missing.map((id) => ({
					id,
					logoUrl: null,
					sourceAppId: id,
					catalogAppId: id,
				})),
				{
					id: "lookup-proxy",
					logoUrl: null,
					sourceAppId: "lookup-base",
					catalogAppId: null,
				},
			]);
			expect(Object.fromEntries(logos)).toEqual({
				"lookup-proxy": "https://example.test/logo.png",
			});
			expect(select).toHaveBeenCalledTimes(2);
		});

		it("advances app and tool generations on authority changes and deletion", async () => {
			const table = coreTable(db, apps);
			const tools = coreTable(db, appTools);
			const generations = coreTable(db, tenantToolPolicyResourceGenerations);
			const generation = async (resourceId: string) =>
				(
					await db
						.select()
						.from(generations)
						.where(eq(generations.resourceId, resourceId))
				)[0]?.generation;
			await db.insert(table).values(appRow("generation-app"));
			expect(await generation("generation-app")).toBe(1);
			await db
				.update(table)
				.set({ name: "Renamed" })
				.where(eq(table.id, "generation-app"));
			expect(await generation("generation-app")).toBe(1);
			await db
				.update(table)
				.set({ metadata: { mcpConfig: { aggregateApps: [] } } })
				.where(eq(table.id, "generation-app"));
			expect(await generation("generation-app")).toBe(2);
			await db.insert(tools).values({
				id: "generation-tool",
				appId: "generation-app",
				toolId: "read",
				toolTypeId: "rpc",
				title: "Read",
			});
			expect(await generation("generation-tool")).toBe(1);
			await db
				.update(tools)
				.set({ enabled: false })
				.where(eq(tools.id, "generation-tool"));
			expect(await generation("generation-tool")).toBe(2);
			await db.delete(tools).where(eq(tools.id, "generation-tool"));
			expect(await generation("generation-tool")).toBe(3);
			await deleteApp(db, "generation-app");
			expect(await generation("generation-app")).toBe(3);
		});

		it("preserves gateway restrictions and tenant boundaries through toggles and deletion", async () => {
			const table = coreTable(db, apps);
			const initial = {
				custom: { keep: true },
				mcpConfig: {
					aggregateApps: [
						{ slug: "app-member", prefix: "keep", toolIds: ["read"] },
					],
					inactiveAggregateApps: [],
					toolScopes: { read: ["apps:read"] },
				},
			};
			await db.insert(table).values([
				appRow("app-member"),
				appRow("app-gateway", {
					metadata: initial,
				}),
				appRow("foreign-gateway", {
					organizationId: "other",
					metadata: initial,
				}),
			]);
			const member = { appId: "app-member", slug: "app-member" };
			await setAppGatewayMembership(db, "org", "app-gateway", member, true);
			await setAppGatewayMembership(db, "org", "app-gateway", member, false);
			const renamed = { ...member, slug: "renamed" };
			await setAppGatewayMembership(db, "org", "app-gateway", renamed, true);
			expect((await getAppById(db, "app-gateway"))?.metadata).toEqual({
				...initial,
				mcpConfig: {
					...initial.mcpConfig,
					aggregateApps: [{ ...renamed, prefix: "keep", toolIds: ["read"] }],
				},
			});
			await setAppGatewayMembership(db, "other", "app-gateway", member, false);
			const activeIds = async () => {
				const gateway = await getAppById(db, "app-gateway");
				const links = gateway?.metadata?.mcpConfig?.aggregateApps as Array<{
					appId: string;
				}>;
				return links.map((entry) => entry.appId).sort();
			};
			await Promise.all(
				["one", "two"].map((id) =>
					setAppGatewayMembership(
						db,
						"org",
						"app-gateway",
						{ appId: id, slug: id },
						true,
					),
				),
			);
			expect(await activeIds()).toEqual(["app-member", "one", "two"]);
			await deleteApp(db, "app-member");
			expect(await activeIds()).toEqual(["one", "two"]);
			expect((await getAppById(db, "foreign-gateway"))?.metadata).toEqual(
				initial,
			);
		});

		it("keeps both CMS gateway links and their routing fields when written concurrently", async () => {
			const table = coreTable(db, apps);
			const gatewayId = "cms-gateway";
			const marketing = {
				appId: "marketing-app",
				slug: "cms-acme-marketing",
				connectionLabel: "acme-marketing",
				prefix: "cms_acme_marketing",
			};
			const news = {
				appId: "news-app",
				slug: "cms-acme-news",
				connectionLabel: "acme-news",
				prefix: "cms_acme_news",
			};
			const existing = { appId: "mail", slug: "mail" };
			const restrictions = { prefix: "cms_blog", toolIds: ["theme_deploy"] };
			const toolScopes = { read: ["apps:read"] };
			await db.insert(table).values(
				appRow(gatewayId, {
					metadata: {
						custom: { keep: true },
						mcpConfig: {
							toolScopes,
							aggregateApps: [
								existing,
								{ slug: marketing.slug },
								{
									appId: "old-marketing",
									slug: marketing.slug,
									...restrictions,
								},
							],
						},
					},
				}),
			);

			await Promise.all([
				upsertCmsGatewayMember(db, "org", gatewayId, marketing),
				upsertCmsGatewayMember(db, "org", gatewayId, news),
			]);
			const metadata = (await getAppById(db, gatewayId))?.metadata;
			expect(metadata).toEqual({
				custom: { keep: true },
				mcpConfig: {
					toolScopes,
					aggregateApps: expect.arrayContaining([
						existing,
						{ ...marketing, ...restrictions },
						news,
					]),
				},
			});
			expect(metadata?.mcpConfig?.aggregateApps).toHaveLength(3);
		});

		it("hydrates ordered tools with large candidate sets and faithful compact contract schemas", async () => {
			await db.insert(coreTable(db, apps)).values(appRow("record-app"));
			const schema = {
				type: "object" as const,
				description: 'a, b "quoted" \u005c path',
				properties: { id: { type: "string" as const } },
			};
			const tools = coreTable(db, appTools);
			await db.insert(tools).values([
				{
					id: "record-null",
					appId: "record-app",
					toolId: "read_null",
					title: "Null",
					toolTypeId: "rpc",
					sortOrder: null,
					createdAt: null,
					inputSchema: schema,
					config: { endpoint: "records/null" },
				},
				{
					id: "record-one",
					appId: "record-app",
					toolId: "read_one",
					title: "One",
					toolTypeId: "rpc",
					sortOrder: 1,
					inputSchema: schema,
					config: { endpoint: "records/one" },
				},
				{
					id: "record-pending",
					appId: "record-app",
					toolId: "read_pending",
					title: "Pending",
					toolTypeId: "rpc",
					reviewState: "pending",
					config: { endpoint: "records/pending" },
				},
			]);
			const candidates = [
				...Array.from({ length: 300 }, (_, i) => `missing-${i}`),
				"read_null",
				"read_one",
				"read_pending",
			];
			const [contract] = await getAppsBySlugsWithTools(db, [
				{
					appId: "record-app",
					slug: "ignored",
					hostOrganizationId: "org",
					projection: "contract",
					toolIds: candidates,
				},
			]);
			const projection = {
				inputSchema: { type: "object" },
				inputSchemaChars: JSON.stringify(schema).length,
			};
			expect(contract?.tools).toMatchObject([
				{ ...projection, id: "record-null" },
				{ ...projection, id: "record-one" },
			]);
			const select = vi.spyOn(db, "select");
			expect(
				await getAggregateAppLinkTargets(db, {
					ids: [...candidates, "record-app"],
					slugs: [],
				}),
			).toEqual([
				{ id: "record-app", slug: "record-app", organizationId: "org" },
			]);
			expect(select).toHaveBeenCalledTimes(1);
			select.mockClear();
			expect(
				await getAppsWithGatingByIds(
					db,
					[...candidates, "record-app", "foreign-gateway"],
					"org",
				),
			).toEqual([{ id: "record-app", gatingMetadata: null }]);
			expect(select).toHaveBeenCalledTimes(1);
		});

		it.skipIf(store !== "native-postgres")(
			"serializes separate-connection version allocation and competing reference renames",
			async () => {
				const peer = await createCoreStore({
					CORE_STORE: "postgres",
					CORE_HYPERDRIVE: { connectionString: nativeConnectionString },
				});
				try {
					const table = coreTable(db, apps);
					await db.insert(table).values([
						appRow("version-race"),
						appRow("rename-race-a"),
						appRow("rename-race-b", {
							organizationId: "other",
						}),
					]);
					const clients = [db, peer.db];
					const versions = await Promise.all(
						clients.map((client, caller) =>
							createAppConfigVersion(client, {
								appId: "version-race",
								config: { caller },
							}),
						),
					);
					expect(versions.map((row) => row.version).sort()).toEqual([1, 2]);
					const renames = await Promise.allSettled(
						clients.map((client, index) => {
							const appId = ["rename-race-a", "rename-race-b"][index]!;
							return applyAppReferenceWrites(client, [
								{
									kind: "app_slug",
									appId,
									before: appId,
									after: "shared-rename",
								},
							]);
						}),
					);
					expect(
						renames.filter((row) => row.status === "fulfilled"),
					).toHaveLength(1);
					expect(
						await db
							.select({ id: table.id })
							.from(table)
							.where(eq(table.slug, "shared-rename")),
					).toHaveLength(1);
				} finally {
					await peer.close();
				}
			},
		);

		it.skipIf(store !== "native-postgres")(
			"serializes restore close against a separate connection's cleanup admission",
			async () => {
				const peer = await createCoreStore({
					CORE_STORE: "postgres",
					CORE_HYPERDRIVE: { connectionString: nativeConnectionString },
				});
				try {
					for (let index = 0; index < 10; index++) {
						const id = `race-${index}`;
						await site(id);
						const [closed, reserved] = await Promise.allSettled([
							closeCmsRestoreFence(peer.db, {
								siteId: id,
								slug: id,
								generation: "generation",
								captureId: "capture",
							}),
							reserveCmsDeprovisionOperation(db, {
								siteId: id,
								slug: id,
								organizationId: "org",
								authoringAppId: null,
							}),
						]);
						expect(closed.status).toBe("fulfilled");
						if (closed.status !== "fulfilled") throw closed.reason;
						expect(closed.value).toBe(reserved.status === "rejected");
						if (reserved.status === "rejected")
							expect(reserved.reason.message).toContain("restore_fenced");
					}
				} finally {
					await peer.close();
				}
			},
		);
	});
}
