import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { apps as schemaApps } from "../../schema/apps";
import {
	appCatalog as schemaAppCatalog,
	appCatalogStoreListings as schemaStoreListings,
} from "../../schema/catalog";
import {
	appCatalogMcpPrompts,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
	appCatalogMcpTools as schemaMcpTools,
} from "../../schema/catalog-mcp";
import { upstreamDriftReports as schemaDriftReports } from "../../schema/catalog-sync";
import { appTools as schemaAppTools } from "../../schema/tools";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	buildCatalogQualityReport,
	runCatalogDriftDetection,
	runCatalogIntegrityMaintenance,
} from "./maintenance-reports";
import { syncCatalogToolsToApp } from "./sync-tools-to-app";
import type { ToolDriftReportItem } from "./drift-reports";
import { checkUpstreamDrift } from "./upstream-drift";

// Keep persistence real; replace the upstream probe and external app synchronization.
vi.mock("./upstream-drift", () => ({ checkUpstreamDrift: vi.fn() }));
vi.mock("./sync-tools-to-app", () => ({ syncCatalogToolsToApp: vi.fn() }));

const NOW = "2026-10-20T12:00:00.000Z";
const databases: DatabaseSync[] = [];
const listUpstreamTools = vi.fn();

afterEach(() => {
	for (const sqlite of databases.splice(0)) sqlite.close();
});

beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(checkUpstreamDrift).mockResolvedValue({
		addedTools: 0,
		removedTools: 0,
		changedTools: 0,
		drifts: [],
	});
});

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	// Pin now() for SQL cutoffs; JavaScript fake timers do not affect SQL now.
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-fictional', 'Fictional', 'org-fictional');
		CREATE SCHEMA test_clock;
		CREATE FUNCTION test_clock.now() RETURNS timestamptz LANGUAGE sql STABLE
			AS $$ SELECT '${NOW}'::timestamptz $$;
		SET search_path = test_clock, pg_catalog, "$user", public;
	`);
	// A read-only session rejects any write the callback attempts.
	const readOnly = async <T>(run: () => Promise<T>) => {
		await engine.exec("SET default_transaction_read_only = on");
		try {
			return await run();
		} finally {
			await engine.exec("SET default_transaction_read_only = off");
		}
	};
	const setMetadata = async (metadata: string, id?: string) => {
		await engine.query(
			`UPDATE apps SET metadata = $1::jsonb${id ? " WHERE id = $2" : ""}`,
			id ? [metadata, id] : [metadata],
		);
	};
	return { db, readOnly, setMetadata };
}

/** For cases that depend on D1 itself: its bound-parameter ceiling and malformed JSON text. */
function d1Setup() {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			schemaAppCatalog,
			schemaMcpTools,
			appCatalogMcpResources,
			appCatalogMcpResourceTemplates,
			appCatalogMcpPrompts,
			schemaStoreListings,
			schemaApps,
			schemaAppTools,
			schemaDriftReports,
		),
	);
	// Pin SQLite's clock; JavaScript fake timers do not affect SQL now.
	const d1 = createD1Facade(
		{
			prepare: (query) => sqlite.prepare(query.replaceAll("'now'", `'${NOW}'`)),
			exec: (query) => sqlite.exec(query),
		},
		{ maxBoundParams: 100 },
	);
	const setMetadata = async (metadata: string) => {
		sqlite.prepare("UPDATE apps SET metadata = ?").run(metadata);
	};
	return { db: createDbClient(d1), setMetadata };
}

type Db = DbClient;
const appCatalog = (db: Db) => coreTable(db, schemaAppCatalog);
const appCatalogStoreListings = (db: Db) => coreTable(db, schemaStoreListings);
const appCatalogMcpTools = (db: Db) => coreTable(db, schemaMcpTools);
const apps = (db: Db) => coreTable(db, schemaApps);
const appTools = (db: Db) => coreTable(db, schemaAppTools);
const upstreamDriftReports = (db: Db) => coreTable(db, schemaDriftReports);

async function seedCatalog(
	db: Db,
	id: string,
	values: Partial<typeof schemaAppCatalog.$inferInsert> = {},
) {
	await db.insert(appCatalog(db)).values({
		id,
		name: id,
		slug: id,
		connectorType: "MCP",
		status: "ENABLED",
		description:
			"A fictional catalog application with a complete public description for testing maintenance reports.",
		logoUrl: `https://assets.example.test/app_catalog/${id}.png`,
		richContent: {
			screenshotUrl: "https://assets.example.test/screenshot.png",
		},
		lastSyncedAt: NOW,
		...values,
	});
	await db.insert(appCatalogStoreListings(db)).values({
		id: `listing-${id}`,
		catalogAppId: id,
		source: "chatgpt",
		sourceAppId: id,
		lastSyncedAt: NOW,
	});
}

function seedTool(
	db: Db,
	catalogAppId: string,
	id: string,
	lastSeenAt = NOW,
	removedAt: string | null = null,
) {
	return db.insert(appCatalogMcpTools(db)).values({
		id,
		catalogAppId,
		toolName: `list_entries-${id}`,
		detectedAt: NOW,
		lastSeenAt,
		removedAt,
	});
}

function seedApp(
	db: Db,
	id: string,
	catalogAppId: string | null,
	values: Partial<typeof schemaApps.$inferInsert> = {},
) {
	return db.insert(apps(db)).values({
		id,
		catalogAppId,
		name: `Fictional ${id}`,
		slug: id,
		organizationId: "org-fictional",
		...values,
	});
}

function seedAppTool(db: Db, appId: string, id: string) {
	return db.insert(appTools(db)).values({
		id,
		appId,
		toolId: "list_entries",
		title: "List entries",
		toolTypeId: "mcp",
	});
}

describe("buildCatalogQualityReport", () => {
	it("counts only active stale rows strictly older than the cutoff", async () => {
		const { db } = await setup();
		await seedCatalog(db, "fictional-boundary");
		for (const [id, lastSeenAt, removedAt] of [
			["exact", "2026-10-06T12:00:00.000Z", null],
			["past", "2026-10-06T11:59:59.999Z", null],
			["recent", "2026-10-06T12:00:00.001Z", null],
			["removed", "2026-10-01T00:00:00.000Z", NOW],
		] as const)
			await seedTool(db, "fictional-boundary", id, lastSeenAt, removedAt);
		const report = await buildCatalogQualityReport(db, {
			staleLastSeenDays: 14,
		});
		expect(report.issues).toEqual([
			expect.objectContaining({
				code: "stale_last_seen",
				count: 1,
				details: {
					entity: "tool",
					staleLastSeenDays: 14,
					oldestLastSeenAt: "2026-10-06T11:59:59.999Z",
					newestLastSeenAt: "2026-10-06T11:59:59.999Z",
				},
			}),
		]);
	});

	it("reports every quality code once with exact severity and counts without writes", async () => {
		const { db, readOnly } = await setup();
		await seedCatalog(db, "missing-name", { name: "  " });
		await seedCatalog(db, "missing-slug", { slug: " " });
		await seedCatalog(db, "missing-logo", { logoUrl: null, richContent: null });
		await seedCatalog(db, "missing-description", { description: " " });
		await seedCatalog(db, "weak-description", { description: "Thin." });
		await seedCatalog(db, "missing-source");
		await db
			.update(appCatalogStoreListings(db))
			.set({ sourceAppId: " " })
			.where(eq(appCatalogStoreListings(db).catalogAppId, "missing-source"));
		await seedCatalog(db, "leak", { baseUrl: "http://localhost/rpc/tools" });
		await seedCatalog(db, "duplicate-a", { slug: "Fictional.Entry" });
		await seedCatalog(db, "duplicate-b", { slug: "fictional_entry" });
		await seedCatalog(db, "stale");
		await seedTool(db, "stale", "stale-tool", "2026-09-01T00:00:00.000Z");
		await seedCatalog(db, "disabled", {
			status: "DISABLED",
			name: "",
			slug: "",
			description: "",
			logoUrl: null,
		});
		const report = await readOnly(() => buildCatalogQualityReport(db));
		expect(report).toMatchObject({
			catalogAppId: null,
			staleLastSeenDays: 14,
			issueCount: 10,
			errorCount: 2,
			warningCount: 8,
			summary: "10 catalog quality issue(s): 2 error(s), 8 warning(s).",
		});
		expect(
			report.issues.map(
				(i) => `${i.catalogAppId} ${i.code} ${i.severity} ${i.count}`,
			),
		).toEqual([
			"missing-name missing_name error 1",
			"missing-description missing_description warning 1",
			"missing-logo missing_logo warning 1",
			"missing-slug missing_slug warning 1",
			"missing-logo asset_backfill_candidate warning 2",
			"weak-description weak_description warning 1",
			"missing-source missing_source_id error 1",
			"leak tenant_proxy_or_internal_leakage warning 1",
			"null duplicateish_slug warning 2",
			"stale stale_last_seen warning 1",
		]);
		expect(report.issues[4]?.details).toMatchObject({
			targets: ["logo", "screenshot"],
			hasSvgLogo: false,
		});
	});

	it("scopes ordinary issues and duplicate groups to catalogAppId", async () => {
		const { db } = await setup();
		await seedCatalog(db, "chosen", {
			description: "Short",
			slug: "same.slug",
		});
		await seedCatalog(db, "sibling", {
			description: "Other",
			slug: "same_slug",
		});
		await seedCatalog(db, "unrelated", { name: "" });
		const report = await buildCatalogQualityReport(db, {
			catalogAppId: "chosen",
		});
		expect(report).toMatchObject({ catalogAppId: "chosen", issueCount: 2 });
		expect(report.issues).toMatchObject([
			{ code: "weak_description", catalogAppId: "chosen" },
			{
				code: "duplicateish_slug",
				catalogAppId: null,
				count: 2,
				details: { catalogAppIds: ["chosen", "sibling"] },
			},
		]);
		expect(
			(await buildCatalogQualityReport(db, { catalogAppId: "absent" })).issues,
		).toEqual([]);
	});

	it("distinguishes missing listings from blank IDs and proxy tools from public proxies", async () => {
		const { db } = await setup();
		await seedCatalog(db, "fictional-proxy");
		await db.delete(appCatalogStoreListings(db));
		await seedApp(db, "base", null);
		await seedApp(db, "fictional-proxy", "fictional-proxy", {
			sourceAppId: "base",
			visibility: "public",
		});
		await seedAppTool(db, "fictional-proxy", "proxy-tool");
		const report = await buildCatalogQualityReport(db);
		expect(report).toMatchObject({ errorCount: 1, warningCount: 2 });
		expect(
			report.issues.map((i) => `${i.code} ${i.severity}: ${i.summary}`),
		).toEqual([
			"missing_source_id warning: fictional-proxy has no store listing source ID rows.",
			"tenant_proxy_or_internal_leakage error: fictional-proxy is a tenant proxy app with 1 direct tool row(s).",
			"tenant_proxy_or_internal_leakage warning: fictional-proxy is a tenant proxy app marked public.",
		]);
	});

	it.each([
		["data:image/png;base64,AA", null, true],
		["connectors://fictional", null, true],
		["https://google.com/s2/favicons?domain=example.test", null, true],
		["/relative/logo.png", null, true],
		["https://example.test/logo.png", null, true],
		["https://example.test/app_catalog/logo.png", "fetch_failed", true],
		["https://example.test/app_catalog/logo.png", null, false],
		["https://example.test/app_catalog%2Flogo.png", null, false],
	] as const)(
		"classifies logo %s with status %s",
		async (logoUrl, logoStatus, expected) => {
			const { db } = await setup();
			await seedCatalog(db, "fictional-asset", {
				logoUrl,
				rawData: { quality: { logoStatus } },
			});
			const report = await buildCatalogQualityReport(db);
			expect(
				report.issues.map((issue) => [issue.code, issue.details?.targets]),
			).toEqual(expected ? [["asset_backfill_candidate", ["logo"]]] : []);
		},
	);

	it.each([
		[0, 1],
		[400, 365],
	] as const)("clamps staleLastSeenDays %s to %s", async (input, expected) => {
		const { db } = await setup();
		await seedCatalog(db, "fictional-stale");
		await seedTool(db, "fictional-stale", "old", "2020-01-01T00:00:00.000Z");
		const report = await buildCatalogQualityReport(db, {
			staleLastSeenDays: input,
		});
		expect(report.staleLastSeenDays).toBe(expected);
		expect(report.issues[0]?.details?.staleLastSeenDays).toBe(expected);
	});

	it("caps quality results at 200 and scans over 100 apps within the D1 parameter ceiling", async () => {
		// Stays on D1: it asserts the D1 bound-parameter ceiling.
		const { db } = d1Setup();
		for (let index = 0; index < 205; index++)
			await seedCatalog(db, `fictional-${index}`, { name: "" });
		expect(await buildCatalogQualityReport(db)).toMatchObject({
			issueCount: 200,
			errorCount: 200,
		});
		expect(
			(await runCatalogIntegrityMaintenance(db, { apply: false })).checkedApps,
		).toBe(205);
	});
});

describe("runCatalogIntegrityMaintenance", () => {
	async function fixture() {
		const state = await setup();
		await seedCatalog(state.db, "a-fictional-repair", {
			mcpToolCount: 7,
			baseUrl: "https://api.example.test/mcp",
			description: "Short",
		});
		await seedCatalog(state.db, "b-fictional-other", { mcpToolCount: 9 });
		await state.db.insert(appCatalogMcpTools(state.db)).values({
			id: "repair-tool",
			catalogAppId: "a-fictional-repair",
			toolName: "list_entries",
			description: "Preserve description",
			inputSchema: { type: "object", properties: {} },
			detectedAt: NOW,
			lastSeenAt: NOW,
		});
		await seedApp(state.db, "base", "a-fictional-repair");
		await seedAppTool(state.db, "base", "undeclared");
		return state;
	}
	const catalogRows = (db: Db) =>
		db.select().from(appCatalog(db)).orderBy(appCatalog(db).id);

	it("apply:false writes nothing while composing integrity, quality and write-capability reports", async () => {
		const { db, readOnly } = await fixture();
		const report = await readOnly(() =>
			runCatalogIntegrityMaintenance(db, {
				apply: false,
				catalogAppId: "a-fictional-repair",
			}),
		);
		expect(report).toMatchObject({
			apply: false,
			checkedApps: 1,
			errorCount: 1,
			warningCount: 1,
			repaired: { provenanceRows: 0, toolCounts: 0 },
			qualityReport: { issueCount: 1 },
			writeCapabilityReport: { totalTools: 1, totalApps: 1 },
		});
		expect(report.issues.map((issue) => issue.code)).toEqual([
			"tool_count_mismatch",
			"missing_schema_provenance",
		]);
	});

	it.each([true, undefined])(
		"apply:%s repairs only provenance and tool count, preserving advisory issues and other apps",
		async (apply) => {
			const { db } = await fixture();
			const beforeTools = await db.select().from(appTools(db));
			const [beforeCatalog, beforeOther] = await catalogRows(db);
			const [beforeSnapshot] = await db.select().from(appCatalogMcpTools(db));
			// CURRENT_TIMESTAMP stamps the repair; only now() is pinned.
			const started = new Date().toISOString().replace("T", " ").slice(0, 19);
			const report = await runCatalogIntegrityMaintenance(db, {
				apply,
				catalogAppId: "a-fictional-repair",
			});
			expect(report).toMatchObject({
				apply: true,
				checkedApps: 1,
				issueCount: 0,
				repaired: { provenanceRows: 1, toolCounts: 1 },
				qualityReport: { issueCount: 1 },
				writeCapabilityReport: { totalTools: 1 },
			});
			const [repaired, other] = await catalogRows(db);
			expect([repaired, other]).toEqual([
				{
					...beforeCatalog,
					mcpToolCount: 1,
					updatedAt: expect.stringMatching(
						/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
					),
				},
				beforeOther,
			]);
			expect(repaired!.updatedAt! >= started).toBe(true);
			expect(await db.select().from(appCatalogMcpTools(db))).toEqual([
				{
					...beforeSnapshot,
					schemaDialect: "json-schema-2020-12",
					schemaSource: "mcp",
					schemaSourceRef: expect.any(String),
					schemaSourceHash: expect.any(String),
					schemaSyncedAt: expect.any(String),
				},
			]);
			expect(await db.select().from(appTools(db))).toEqual(beforeTools);
			const repeated = await runCatalogIntegrityMaintenance(db, {
				apply: true,
				catalogAppId: "a-fictional-repair",
			});
			expect(repeated.repaired).toEqual({ provenanceRows: 0, toolCounts: 0 });
		},
	);

	it("limit narrows integrity scanning and count repairs", async () => {
		const { db } = await setup();
		await seedCatalog(db, "a-fictional", { mcpToolCount: 3 });
		await seedCatalog(db, "b-fictional", { mcpToolCount: 4 });
		const report = await runCatalogIntegrityMaintenance(db, {
			apply: true,
			limit: 1,
		});
		expect(report).toMatchObject({
			checkedApps: 1,
			repaired: { toolCounts: 1 },
		});
		const counts = (await catalogRows(db)).map((row) => row.mcpToolCount);
		expect(counts).toEqual([0, 4]);
	});
});

describe("runCatalogDriftDetection", () => {
	async function seedCandidate(
		db: Db,
		id: string,
		values: Partial<typeof schemaAppCatalog.$inferInsert> = {},
	) {
		await seedCatalog(db, id, {
			mcpEndpointNormalized: `https://${id}.example.test/mcp`,
			healthStatus: "healthy",
			...values,
		});
	}
	const seedBase = (db: Db, catalogAppId: string, id = "base") =>
		seedApp(db, id, catalogAppId);
	function drift(driftType: ToolDriftReportItem["driftType"]) {
		return {
			addedTools: 0,
			removedTools: 0,
			changedTools: 1,
			drifts: [{ toolName: "list_entries", driftType }],
		};
	}
	const detect = (
		db: Db,
		options?: Parameters<typeof runCatalogDriftDetection>[2],
	) => runCatalogDriftDetection(db, listUpstreamTools, options);

	it.each([
		"schema_changed",
		"description_changed",
		"metadata_changed",
		"new_upstream",
		"removed_upstream",
	] as const)(
		"saves and resolves %s after syncing an eligible base app",
		async (driftType) => {
			const { db } = await setup();
			await seedCandidate(db, "fictional-drift");
			await seedBase(db, "fictional-drift");
			vi.mocked(checkUpstreamDrift).mockResolvedValue(drift(driftType));
			expect(await detect(db)).toMatchObject({
				reportsSaved: 1,
				autoSyncs: 1,
				failures: [],
			});
			expect(syncCatalogToolsToApp).toHaveBeenCalledExactlyOnceWith(db, {
				catalogAppId: "fictional-drift",
				appId: "base",
				mcpServerUrl: "https://fictional-drift.example.test/mcp",
				connectionProviderId: undefined,
				connectionScope: "tenant",
				dryRun: false,
				disableRemoved: true,
			});
			expect(await db.select().from(upstreamDriftReports(db))).toMatchObject([
				{
					catalogAppId: "fictional-drift",
					drifts: drift(driftType).drifts,
					resolvedAt: expect.any(String),
				},
			]);
		},
	);

	it("keeps manual reports unresolved when autoSync is false or a drift type is unrecognized", async () => {
		const { db } = await setup();
		await seedCandidate(db, "fictional-manual");
		await seedBase(db, "fictional-manual");
		vi.mocked(checkUpstreamDrift).mockResolvedValue(drift("schema_changed"));
		expect(await detect(db, { autoSync: false })).toMatchObject({
			reportsSaved: 1,
			autoSyncs: 0,
		});
		// An unrecognized future upstream value must stay manual at this boundary.
		vi.mocked(checkUpstreamDrift).mockResolvedValue(
			drift("manual_review" as ToolDriftReportItem["driftType"]),
		);
		expect(await detect(db)).toMatchObject({ reportsSaved: 1, autoSyncs: 0 });
		expect(syncCatalogToolsToApp).not.toHaveBeenCalled();
		expect(await db.select().from(upstreamDriftReports(db))).toEqual([
			expect.objectContaining({ resolvedAt: null }),
		]);
	});

	it("honors per-base-app opt-out and connection policy, excluding tenant proxies", async () => {
		const { db, setMetadata } = await setup();
		await seedCandidate(db, "fictional-policy");
		await seedBase(db, "fictional-policy", "opted-out");
		await seedBase(db, "fictional-policy", "opted-in");
		const setConfig = (id: string, mcpConfig: object) =>
			setMetadata(JSON.stringify({ mcpConfig }), id);
		await setConfig("opted-out", { autoSync: false });
		await setConfig("opted-in", {
			connectionProviderId: "fictional-provider",
			connectionScope: "user",
		});
		await seedApp(db, "proxy", "fictional-policy", { sourceAppId: "opted-in" });
		vi.mocked(checkUpstreamDrift).mockResolvedValue(drift("metadata_changed"));
		expect(await detect(db)).toMatchObject({ autoSyncs: 1 });
		expect(syncCatalogToolsToApp).toHaveBeenCalledExactlyOnceWith(
			db,
			expect.objectContaining({
				appId: "opted-in",
				connectionProviderId: "fictional-provider",
				connectionScope: "user",
			}),
		);
	});

	it.each(["{broken", "[]", "null", "42"])(
		"defaults malformed or non-object metadata %s to tenant sync",
		async (metadata) => {
			// Postgres jsonb cannot hold malformed JSON, so that case stays on D1.
			const { db, setMetadata } =
				metadata === "{broken" ? d1Setup() : await setup();
			await seedCandidate(db, "fictional-default");
			await seedBase(db, "fictional-default");
			await setMetadata(metadata);
			vi.mocked(checkUpstreamDrift).mockResolvedValue(drift("new_upstream"));
			expect(await detect(db)).toMatchObject({ autoSyncs: 1 });
			expect(syncCatalogToolsToApp).toHaveBeenCalledWith(
				db,
				expect.objectContaining({
					connectionScope: "tenant",
					connectionProviderId: undefined,
				}),
			);
		},
	);

	it("prioritizes base apps, applies limit and catalogAppId, and skips disabled, endpointless and auth-required upstreams", async () => {
		const { db } = await setup();
		await seedCandidate(db, "a-without-base");
		await seedCandidate(db, "z-with-base", { healthStatus: "degraded" });
		await seedBase(db, "z-with-base");
		await seedCandidate(db, "disabled", { status: "DISABLED" });
		await seedCatalog(db, "endpointless");
		await seedCandidate(db, "requires-auth", { healthStatus: "requires_auth" });
		const probed = () => {
			const probe = vi.mocked(checkUpstreamDrift);
			const ids = probe.mock.calls.map((call) => call[1]);
			probe.mockClear();
			return ids;
		};
		const scope = { checked: 1, candidates: 1 };
		expect(await detect(db, { limit: 1 })).toMatchObject(scope);
		expect(probed()).toEqual(["z-with-base"]);
		const chosen = { catalogAppId: "a-without-base" };
		expect(await detect(db, chosen)).toMatchObject(scope);
		expect(probed()).toEqual(["a-without-base"]);
		expect(await detect(db)).toMatchObject({
			checked: 2,
			candidates: 3,
			reportsSaved: 0,
		});
		expect(probed()).toHaveLength(2);
		expect(await db.select().from(upstreamDriftReports(db))).toEqual([]);
	});

	it("checks auth-required generated apps and leaves reports manual without a base app", async () => {
		const { db } = await setup();
		await seedCandidate(db, "fictional-generated", {
			healthStatus: "requires_auth",
			toolSource: "openapi",
		});
		vi.mocked(checkUpstreamDrift).mockResolvedValue(drift("schema_changed"));
		expect(await detect(db)).toMatchObject({
			checked: 1,
			reportsSaved: 1,
			autoSyncs: 0,
		});
		expect(syncCatalogToolsToApp).not.toHaveBeenCalled();
	});

	it("records failures per app and continues, preserving an unresolved report after sync failure", async () => {
		const { db } = await setup();
		await seedCandidate(db, "a-probe-failure");
		await seedCandidate(db, "b-sync-failure");
		await seedBase(db, "b-sync-failure");
		await seedCandidate(db, "c-success");
		vi.mocked(checkUpstreamDrift).mockImplementation(async (_db, id) => {
			if (id === "a-probe-failure") throw new Error("Fictional probe failed");
			return { ...drift("new_upstream"), addedTools: 1, removedTools: 1 };
		});
		vi.mocked(syncCatalogToolsToApp).mockRejectedValue("Fictional sync failed");
		expect(await detect(db)).toMatchObject({
			checked: 3,
			reportsSaved: 2,
			totalDrifts: 2,
			autoSyncs: 0,
			failures: [
				{ catalogAppId: "b-sync-failure", error: "Fictional sync failed" },
				{ catalogAppId: "a-probe-failure", error: "Fictional probe failed" },
			],
		});
		expect(await db.select().from(upstreamDriftReports(db))).toEqual([
			expect.objectContaining({
				catalogAppId: "b-sync-failure",
				resolvedAt: null,
				summary:
					"Drift detected for b-sync-failure: 1 added, 1 removed, 1 changed",
			}),
			expect.objectContaining({ catalogAppId: "c-success", resolvedAt: null }),
		]);
	});
});
