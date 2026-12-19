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
import { apps } from "../schema/apps";
import { appCatalog } from "../schema/catalog";
import { appTools } from "../schema/tools";
import { deleteApp, getAppById, getAppsBySlugsWithTools } from "./app-records";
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
import { inferCatalogToolOutputSchemas } from "./tools/output-inference";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	corePostgresMigrations,
	createIsolatedDatabase,
	migratedTemplate,
	testPostgresUrl,
} from "../test/test-postgres";
import { registerCmsSiteIfAbsent } from "./cms-sites";
import { closeCmsRestoreFence } from "./cms-restore-fences/fences";
import { reserveCmsDeprovisionOperation } from "./cms-deprovision-operations";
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
	fetchAppSecretsForHydration,
	fetchOrgSecretsForHydration,
} from "./app-adapter-secret-bindings";
import {
	AGGREGATE_APPS_PATH,
	CONNECTION_PROVIDER_ID_PATH,
	applyAppReferenceWrites,
	listAppToolsByConnectionProvider,
	listAppsReferencingConnectionProvider,
} from "./app-reference-maintenance";
import { tedis } from "../schema/tedis";
import { insertTediRuntimeEvent } from "./tedi-runtime-events";
import { findOrphanRuns } from "./tedi-orphan-runs";
import {
	claimTediArtifact,
	markTediArtifactPublished,
} from "./cognitive-runtime";
import {
	upsertAdapter,
	getEnabledAdapters,
	toggleAdapterEnabled,
	deleteAdapter,
} from "./adapters";
import { memoryDomains, memoryFacts } from "../schema/memory-facts";
import { tediExpertise } from "../schema/tedi-expertise";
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
import { projects } from "../schema/projects";
import {
	listSiteVersionProjects,
	saveSiteVersionReport,
} from "./site-versions";
import {
	listCmsTemplateUpstreamProjects,
	saveCmsTemplateUpstreamReport,
} from "./cms-template-upstream";
import { getOrganizationModelFallback } from "./model-catalog";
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

function rpcToolRow(
	appId: string,
	toolId: string,
	endpoint: string,
	fields: Partial<typeof appTools.$inferInsert> = {},
) {
	return {
		id: `${appId}-${toolId}`,
		appId,
		toolId,
		title: toolId,
		toolTypeId: "rpc" as const,
		config: { endpoint },
		...fields,
	};
}

const nativeUrl = process.env.TEST_POSTGRES_URL;
const stores = nativeUrl
	? (["d1", "postgres", "native-postgres"] as const)
	: (["d1", "postgres"] as const);
const missingIds = Array.from({ length: 300 }, (_, i) => `missing-${i}`);

for (const store of stores) {
	describe(`Lane 11 core store: ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		let nativePeer: DbClient;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else if (store === "native-postgres") {
				const url = testPostgresUrl();
				const fixture = await createIsolatedDatabase(
					url,
					await migratedTemplate(url),
				);
				const env = {
					CORE_STORE: "postgres" as const,
					CORE_HYPERDRIVE: { connectionString: fixture.url },
				};
				const core = await createCoreStore(env);
				const peer = await createCoreStore(env);
				db = core.db;
				nativePeer = peer.db;
				close = async () => {
					try {
						await Promise.all([core.close(), peer.close()]);
					} finally {
						await fixture.drop();
					}
				};
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of corePostgresMigrations())
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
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
			await expect(activateAppConfigVersion(db, target)).resolves.toBe(
				"not_published",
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
			await activateAppConfigVersion(db, {
				...target,
				appId: "other-version-app",
			});
			const concurrent = await Promise.all([
				createAppConfigVersion(db, { appId: "version-app", config: "first" }),
				createAppConfigVersion(nativePeer ?? db, {
					appId: "version-app",
					config: "second",
				}),
			]);
			expect(concurrent.map((row) => row.version).sort()).toEqual([11, 12]);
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

		it("hydrates large secret sets without exposing another tenant's values", async () => {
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
			const bindings = await getBindingsBatch(db, adapter.appId, [
				...missingIds,
				adapter.id,
				adapter.id,
			]);
			expect(
				bindings
					.get(adapter.id)
					?.sort((a, b) => a.configPath.localeCompare(b.configPath)),
			).toMatchObject([
				{
					configPath: "auth.org",
					secretId: "org-secret",
					secretScope: "organization",
				},
				{ configPath: "auth.token", secretId: secret.id, secretScope: "app" },
			]);
			expect(
				await fetchAppSecretsForHydration(db, "secret-app", [
					...missingIds,
					secret.id,
					other.id,
					secret.id,
				]),
			).toEqual([{ id: secret.id, encryptedValue: "rotated" }]);
			expect(
				await fetchOrgSecretsForHydration(db, "org", [
					...missingIds,
					"org-secret",
					"other-org-secret",
				]),
			).toEqual([{ id: "org-secret", encryptedValue: "org-ciphertext" }]);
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
			const [scan] = await listAppsReferencingConnectionProvider(db, "old", {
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

		it("preserves orphan detection and immutable artifact ownership", async () => {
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
			expect(await findOrphanRuns(db, orphanScope)).toMatchObject([
				{ runId: "orphan-run", succeededLost: true },
			]);
			await insertTediRuntimeEvent(db, {
				...runtimeEvent,
				id: "runtime-terminal",
				kind: "run.completed",
			});
			expect(await findOrphanRuns(db, orphanScope)).toEqual([]);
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
					name: `Muscle ${usageCount}`,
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

		it("preserves recurring reconciliation findings and resolves absent ones atomically", async () => {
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
			await recordSiteReconciliation(db, {
				...input,
				runId: "reconcile-next",
				completedAt: "2026-11-25T01:00:01Z",
				findings: [recurring, { ...finding, code: "new" }],
			});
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
			expect(await getLatestSiteReconciliation(db, "org")).toEqual(latest);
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
			expect(Number(await countAutoSyncBaseApps(db))).toBe(1);
			await db.insert(coreTable(db, apps)).values(
				["lookup-sync-c", "lookup-sync-a", "lookup-sync-b"].map((id) =>
					appRow(id, {
						metadata: { mcpConfig: { openApiSync: { enabled: true } } },
					}),
				),
			);
			expect(
				(await listApiSyncApps(db, { source: "openapi", limit: 2 })).map(
					(app) => app.id,
				),
			).toEqual(["lookup-base", "lookup-sync-a"]);
			expect(
				(
					await listApiSyncApps(db, { source: "openapi", limit: 2, offset: 2 })
				).map((app) => app.id),
			).toEqual(["lookup-sync-b", "lookup-sync-c"]);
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
				const syncApps = await listApiSyncApps(db, { source: "openapi" });
				expect(syncApps.some((app) => app.id === "lookup-base")).toBe(enabled);
			}

			const select = vi.spyOn(db, "select");
			const ids = [...missingIds, "lookup-base"];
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
					await listBaseAppsForCatalogApps(db, [
						...missingIds,
						"lookup-catalog",
					])
				).map((row) => row.id),
			).toEqual(["lookup-base"]);
			expect(select).toHaveBeenCalledTimes(1);
			select.mockClear();
			const logos = await getInheritedAppLogos(db, [
				...missingIds.map((id) => ({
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
			const appId = "record-app";
			await db.insert(coreTable(db, apps)).values(appRow(appId));
			const schema = {
				type: "object" as const,
				description: 'a, b "quoted" \u005c path',
				properties: { id: { type: "string" as const } },
			};
			const tools = coreTable(db, appTools);
			await db.insert(tools).values([
				rpcToolRow(appId, "read_null", "records/null", {
					sortOrder: null,
					createdAt: null,
					inputSchema: schema,
				}),
				rpcToolRow(appId, "read_one", "records/one", {
					sortOrder: 1,
					inputSchema: schema,
				}),
				rpcToolRow(appId, "read_pending", "records/pending", {
					reviewState: "pending",
				}),
			]);
			const [contract] = await getAppsBySlugsWithTools(db, [
				{
					appId,
					slug: "ignored",
					hostOrganizationId: "org",
					projection: "contract",
					toolIds: [...missingIds, "read_null", "read_one", "read_pending"],
				},
			]);
			const projection = {
				inputSchema: { type: "object" },
				inputSchemaChars: JSON.stringify(schema).length,
			};
			expect(contract?.tools).toMatchObject([
				{ ...projection, toolId: "read_null" },
				{ ...projection, toolId: "read_one" },
			]);
			const select = vi.spyOn(db, "select");
			expect(
				await getAggregateAppLinkTargets(db, {
					ids: [...missingIds, appId],
					slugs: [],
				}),
			).toEqual([{ id: appId, slug: appId, organizationId: "org" }]);
			expect(select).toHaveBeenCalledTimes(1);
			select.mockClear();
			expect(
				await getAppsWithGatingByIds(
					db,
					[...missingIds, appId, "foreign-gateway"],
					"org",
				),
			).toEqual([{ id: appId, gatingMetadata: null }]);
			expect(select).toHaveBeenCalledTimes(1);
		});

		it("matches literal endpoint prefixes and slash-delimited descendants", async () => {
			const appId = "endpoint-prefix-app";
			await db.insert(coreTable(db, apps)).values(appRow(appId));
			const endpoints = [
				["underscore-exact", "/a_b"],
				["underscore-nested", "/A_B/c"],
				["underscore-lookalike", "/axb/c"],
				["outside-segment", "/a_bc/d"],
				["percent-nested", "/p%/c"],
				["percent-lookalike", "/path/c"],
				["escape-nested", "/wow!/c"],
			] as const;
			const tools = coreTable(db, appTools);
			for (const [sortOrder, [toolId, endpoint]] of endpoints.entries()) {
				await db
					.insert(tools)
					.values(rpcToolRow(appId, toolId, endpoint, { sortOrder }));
			}

			const results = await getAppsBySlugsWithTools(db, [
				{ slug: appId, endpointPrefixes: ["/a_b"] },
				{ slug: appId, endpointPrefixes: ["/p%"] },
				{ slug: appId, endpointPrefixes: ["/wow!"] },
			]);
			expect(
				results.map((result) => result?.tools.map((tool) => tool.toolId)),
			).toEqual([
				["underscore-exact", "underscore-nested"],
				["percent-nested"],
				["escape-nested"],
			]);
		});

		it.skipIf(store !== "native-postgres")(
			"serializes competing reference renames on separate connections",
			async () => {
				const table = coreTable(db, apps);
				const first = appRow("rename-race-a");
				const second = appRow("rename-race-b", { organizationId: "other" });
				await db.insert(table).values([first, second]);
				const rename = (client: DbClient, appId: string) =>
					applyAppReferenceWrites(client, [
						{ kind: "app_slug", appId, before: appId, after: "shared-rename" },
					]);
				const renames = await Promise.allSettled([
					rename(db, first.id),
					rename(nativePeer, second.id),
				]);
				expect(
					renames.filter((row) => row.status === "fulfilled"),
				).toHaveLength(1);
				expect(
					await db
						.select({ id: table.id })
						.from(table)
						.where(eq(table.slug, "shared-rename")),
				).toHaveLength(1);
			},
		);

		it.skipIf(store !== "native-postgres")(
			"serializes restore close against a separate connection's cleanup admission",
			async () => {
				for (let index = 0; index < 10; index++) {
					const id = `race-${index}`;
					await registerCmsSiteIfAbsent(db, {
						id,
						organizationId: "org",
						slug: id,
						name: id,
						canonicalUrl: `https://${id}.example.test`,
					});
					const site = { siteId: id, slug: id };
					const [closed, reserved] = await Promise.allSettled([
						closeCmsRestoreFence(nativePeer, {
							...site,
							generation: "generation",
							captureId: "capture",
						}),
						reserveCmsDeprovisionOperation(db, {
							...site,
							organizationId: "org",
							authoringAppId: null,
						}),
					]);
					if (closed.status === "rejected") throw closed.reason;
					expect(closed.value).toBe(reserved.status === "rejected");
					if (reserved.status === "rejected")
						expect(reserved.reason.message).toContain("restore_fenced");
				}
			},
		);
	});
}
