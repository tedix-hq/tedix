import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { createD1Facade } from "../test/d1-facade";
import { createPGliteFacade } from "../test/pglite-facade";
import { schemaDdl } from "../test/schema-ddl";
import { organizations } from "../schema/organizations";
import { apps } from "../schema/apps";
import { appCatalog } from "../schema/catalog";
import { appTools } from "../schema/tools";
import { organizationMembers } from "../schema/organization-members";
import { users } from "../schema/users";
import { tedis } from "../schema/tedis";
import { apiKeys } from "../schema/api-keys";
import { osWorkspaces } from "../schema/os-workspaces";
import { projects } from "../schema/projects";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "../schema/control-plane";
import { providerInstallations } from "../schema/provider-installations";
import { widgetEvents, type NewWidgetEvent } from "../schema/analytics";
import { auditEvents } from "../schema/audit-events";
import { auditMetadataRefs } from "../schema/audit-metadata-refs";
import { tediRuntimeEvents } from "../schema/runtime-event-ledgers";
import { tediRationaleRecords } from "../schema/rationale-records";
import {
	listAnalyticsAuditActivityWindow,
	listRecentAnalyticsAuditActivity,
} from "./analytics-audit/activity";
import {
	listAnalyticsExecutionAuditRows,
	listAnalyticsTraceActivity,
} from "./analytics-audit/drilldown";
import {
	listAnalyticsRationaleEvidence,
	listAnalyticsRuntimeTraceEvidence,
} from "./analytics-audit/evidence";
import { getAnalyticsAppFreshness } from "./analytics-audit/freshness";
import {
	getOrganizationIdForApp,
	getOrganizationIdsForApps,
	listEmbeddedAttentionReviews,
	listEmbeddedProviderActivity,
	trackEmbeddedAttentionOutcome,
	trackEmbeddedAttentionOutcomes,
	trackWidgetEvent,
	trackWidgetEvents,
} from "./analytics";
import {
	listAnalyticsAppsByIds,
	listAnalyticsAppsBySlugs,
	listAnalyticsOrganizationMembers,
	listAnalyticsTedis,
	listAnalyticsTools,
	listAnalyticsUsers,
} from "./analytics-hydration";

const at = "2026-09-01T12:00:00.000Z";
const candidates = Array.from(
	{ length: 300 },
	(_, index) => `missing-${index}`,
);

for (const store of ["d1", "postgres"] as const)
	describe(`analytics core store: ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = new DatabaseSync(":memory:");
				sqlite.exec(
					schemaDdl(
						organizations,
						appCatalog,
						apps,
						appTools,
						organizationMembers,
						users,
						runtimeProfiles,
						policyPacks,
						workspaceTemplateSets,
						tedis,
						apiKeys,
						projects,
						osWorkspaces,
						widgetEvents,
						providerInstallations,
						auditEvents,
						auditMetadataRefs,
						tediRuntimeEvents,
						tediRationaleRecords,
					),
				);
				db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				// Use the entire generated migration, retaining checks, indexes and FKs.
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await db.insert(coreTable(db, organizations)).values([
				{ id: "org", name: "Org", slug: "org" },
				{ id: "other", name: "Other", slug: "other" },
			]);
			await db.insert(coreTable(db, apps)).values([
				{ id: "app", organizationId: "org", name: "App", slug: "app" },
				{
					id: "other-app",
					organizationId: "other",
					name: "Other",
					slug: "other-app",
					sourceAppId: "app",
				},
			]);
			const rpcTool = {
				toolTypeId: "rpc",
				inputSchema: { type: "object" as const, properties: {} },
			};
			await db.insert(coreTable(db, appTools)).values([
				{
					...rpcTool,
					id: "tool",
					appId: "app",
					toolId: 'lookup"\\,{}',
					title: "Lookup",
				},
				{
					...rpcTool,
					id: "other-tool",
					appId: "other-app",
					toolId: "private",
					title: "Private",
				},
			]);
			await db
				.insert(coreTable(db, users))
				.values({ id: "user", email: "global@example.test", name: "Global" });
			await db.insert(coreTable(db, organizationMembers)).values([
				{
					id: "member",
					organizationId: "org",
					descopeUserId: "user",
					email: "org@example.test",
				},
				{
					id: "other-member",
					organizationId: "other",
					descopeUserId: "user",
					email: "other@example.test",
				},
			]);
			await db.insert(coreTable(db, tedis)).values([
				{
					id: "tedi",
					organizationId: "org",
					name: "Tedi",
					slug: "tedi",
					descopeUserId: "tedi-user",
				},
				{
					id: "other-tedi",
					organizationId: "other",
					name: "Other",
					slug: "other",
					descopeUserId: "other-user",
				},
			]);
			await db.insert(coreTable(db, apiKeys)).values([
				{
					id: "key",
					organizationId: "org",
					name: "Test",
					keyHash: "fictional-hash",
					keyPreview: "test",
				},
				{
					id: "other-key",
					organizationId: "other",
					name: "Other",
					keyHash: "fictional-other-hash",
					keyPreview: "other",
				},
			]);
			const timestamps = { createdAt: at, updatedAt: at };
			const workspace = {
				...timestamps,
				name: "Test",
				createdByKind: "service" as const,
				createdById: "test",
			};
			await db.insert(coreTable(db, osWorkspaces)).values([
				{ ...workspace, id: "workspace", organizationId: "org" },
				{ ...workspace, id: "other-workspace", organizationId: "other" },
			]);
			const installation = {
				...timestamps,
				hostTenantArgument: "tenantId",
				hostTenantNamespace: "test",
				provisionedBy: "test",
			};
			await db.insert(coreTable(db, providerInstallations)).values([
				{
					...installation,
					id: "installation",
					providerOrganizationId: "org",
					providerAppId: "app",
					providerApiKeyId: "key",
					externalTenantId: "tenant",
					customerOrganizationId: "org",
					primaryWorkspaceId: "workspace",
					primaryTediId: "tedi",
					allowedOrigin: "https://example.test",
				},
				{
					...installation,
					id: "other-installation",
					providerOrganizationId: "other",
					providerAppId: "other-app",
					providerApiKeyId: "other-key",
					externalTenantId: "other-tenant",
					customerOrganizationId: "other",
					primaryWorkspaceId: "other-workspace",
					primaryTediId: "other-tedi",
					allowedOrigin: "https://other.example.test",
				},
			]);
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("resolves compact audit refs within their tenant and preserves epoch windows and numeric metadata", async () => {
			await db.insert(coreTable(db, auditMetadataRefs)).values([
				{ organizationId: "org", ref: "a", kind: "app", value: "app" },
				{ organizationId: "other", ref: "a", kind: "app", value: "other-app" },
				{ organizationId: "org", ref: "c", kind: "client", value: "client" },
				{
					organizationId: "other",
					ref: "c",
					kind: "client",
					value: "other-client",
				},
			]);
			const audit = {
				organizationId: "org",
				actorId: "user",
				actorType: "user" as const,
			};
			const metadata = {
				_r: { a: "a", c: "c" },
				executionId: "execution",
				traceId: "trace",
				subjectIsActor: true,
				durationMs: 8,
				toolCount: 4,
				namespaceCount: 2,
				httpStatus: "200",
			};
			await db.insert(coreTable(db, auditEvents)).values([
				{
					...audit,
					id: "audit-inline",
					action: "mcp.tool.execute",
					resourceType: "tool",
					resourceId: "lookup",
					metadata: { ...metadata, appId: "app", subjectUserId: "subject" },
					timestamp: new Date(100_000),
				},
				{
					...audit,
					id: "audit-compact",
					action: "mcp.code.execute",
					resourceType: "code",
					resourceId: "code",
					metadata,
					timestamp: new Date(110_000),
				},
				{
					...audit,
					id: "audit-private",
					organizationId: "other",
					actorId: "other-user",
					action: "mcp.tool.error",
					resourceType: "tool",
					resourceId: "private",
					metadata,
					timestamp: new Date(105_000),
				},
			]);
			expect(
				await getAnalyticsAppFreshness(db, {
					organizationId: "org",
					appId: "app",
					windowStartSeconds: 100,
					windowEndSeconds: 110,
				}),
			).toMatchObject({
				countsRow: {
					totalEvents: 2,
					toolExecutions: 1,
					codeExecutions: 1,
					toolErrors: 0,
				},
				latestRow: {
					timestamp: 110,
					durationMs: 8,
					toolCount: 4,
					namespaceCount: 2,
				},
			});
			expect(
				await listRecentAnalyticsAuditActivity(db, {
					organizationId: "org",
					appId: "app",
					limit: 10,
				}),
			).toMatchObject([
				{
					timestamp: 110,
					clientId: "client",
					subjectUserId: "user",
					httpStatus: "200",
				},
				{ timestamp: 100, subjectUserId: "subject" },
			]);
			expect(
				await listRecentAnalyticsAuditActivity(db, {
					organizationId: "org",
					appId: "other-app",
					limit: 10,
				}),
			).toEqual([]);
			expect(
				await listAnalyticsAuditActivityWindow(db, {
					organizationId: "org",
					appId: "app",
					startSeconds: 100,
					endSeconds: 100,
					limit: 10,
				}),
			).toMatchObject([{ timestamp: 100 }]);
			expect(
				await listAnalyticsExecutionAuditRows(db, {
					organizationId: "org",
					executionId: "execution",
				}),
			).toMatchObject([{ timestamp: 100 }, { timestamp: 110 }]);
			expect(
				await listAnalyticsTraceActivity(db, {
					organizationId: "org",
					traceId: "trace",
				}),
			).toMatchObject([{ timestamp: 100 }, { timestamp: 110 }]);
		});

		it("applies the trace limit across large candidate sets and excludes another tenant's evidence", async () => {
			const traceId = 'trace"\\,{}';
			const runtimeEvent = {
				organizationId: "org",
				tediId: "tedi",
				kind: "run.started" as const,
				runtimeBackend: "custom" as const,
				payload: {},
				createdAt: at,
			};
			await db.insert(coreTable(db, tediRuntimeEvents)).values([
				{
					...runtimeEvent,
					id: "runtime-later",
					traceId: "later",
					createdAt: "2026-09-01T13:00:00.000Z",
				},
				{ ...runtimeEvent, id: "runtime-earlier", traceId },
				{
					...runtimeEvent,
					id: "runtime-private",
					organizationId: "other",
					tediId: "other-tedi",
					traceId,
					createdAt: "2026-09-01T11:00:00.000Z",
				},
			]);
			const rationale = {
				action: "test",
				rationale: "test",
				createdAt: at,
			};
			await db.insert(coreTable(db, tediRationaleRecords)).values([
				{ ...rationale, id: "decision", orgId: "org", tediId: "tedi" },
				{
					...rationale,
					id: "private-decision",
					orgId: "other",
					tediId: "other-tedi",
				},
			]);
			expect(
				await listAnalyticsRuntimeTraceEvidence(db, {
					organizationId: "org",
					traceIds: ["later", ...candidates, traceId],
					limit: 1,
				}),
			).toMatchObject([{ traceId, createdAt: at }]);
			expect(
				await listAnalyticsRationaleEvidence(db, {
					organizationId: "org",
					decisionIds: [...candidates, "decision", "private-decision"],
				}),
			).toMatchObject([{ id: "decision" }]);
		});

		it("hydrates large intersecting identity sets without leaking scoped members or duplicating tedis", async () => {
			expect(await getOrganizationIdForApp(db, "app")).toBe("org");
			expect(await getOrganizationIdForApp(db, "absent")).toBeNull();
			expect(
				await getOrganizationIdsForApps(db, [...candidates, "app", "app"]),
			).toEqual(new Map([["app", "org"]]));
			expect(
				await listAnalyticsAppsByIds(db, [...candidates, "app", "app"]),
			).toEqual([{ id: "app", name: "App", slug: "app" }]);
			expect(
				await listAnalyticsAppsBySlugs(db, [...candidates, "other-app"]),
			).toMatchObject([{ id: "other-app", sourceAppId: "app" }]);
			expect(
				await listAnalyticsTools(db, {
					appIds: [...candidates, "app"],
					toolIds: [...candidates, 'lookup"\\,{}', "private"],
				}),
			).toEqual([{ appId: "app", toolId: 'lookup"\\,{}', title: "Lookup" }]);
			expect(
				await listAnalyticsOrganizationMembers(db, {
					organizationId: "org",
					userIds: [...candidates, "user"],
				}),
			).toMatchObject([{ email: "org@example.test" }]);
			expect(
				await listAnalyticsUsers(db, [...candidates, "user"]),
			).toMatchObject([{ id: "user", name: "Global" }]);
			expect(
				await listAnalyticsTedis(db, {
					organizationId: "org",
					principalIds: [...candidates, "tedi-user", "other-user"],
					tediIds: ["tedi", "other-tedi"],
					slugs: ["tedi", "other"],
				}),
			).toMatchObject([{ id: "tedi", slug: "tedi" }]);
		});

		it("rolls back bulk writes on a later conflict and accepts replay alongside new events", async () => {
			const events: NewWidgetEvent[] = Array.from(
				{ length: 25 },
				(_, index) => ({
					id: `bulk-${index}`,
					organizationId: "org",
					appId: "app",
					sessionId: "session",
					eventType: "attention_impression",
					itemId: null,
					itemPosition: index,
					widgetKey: "deck",
					displayMode: "inline",
					metadata: { index },
					createdAt: at,
				}),
			);
			const first = events[0]!;
			await trackWidgetEvents(db, events);
			await expect(
				trackWidgetEvents(db, [
					...events.map((event) => ({ ...event, id: `rollback-${event.id}` })),
					first,
				]),
			).rejects.toThrow();
			const newEvents = events.map((event) => ({
				...event,
				id: `new-${event.id}`,
			}));
			await trackEmbeddedAttentionOutcomes(db, [first, ...newEvents]);

			const table = coreTable(db, widgetEvents);
			const rows = await db.select({ id: table.id }).from(table);
			expect(rows.map(({ id }) => id).sort()).toEqual(
				[...events, ...newEvents].map(({ id }) => id).sort(),
			);
		});

		it("filters embedded activity by provider, host user and normalized time and fences review identities", async () => {
			const metadata = {
				installationId: "installation",
				tediId: "tedi",
				hostOrganizationId: "tenant",
				hostUserId: "person",
				origin: "https://example.test",
			};
			const event = (
				id: string,
				overrides: Partial<NewWidgetEvent> = {},
			): NewWidgetEvent => ({
				id,
				organizationId: "org",
				appId: "app",
				sessionId: "session",
				eventType: "attention_review",
				widgetKey: "quiet",
				metadata,
				createdAt: at,
				...overrides,
			});
			await trackWidgetEvent(
				db,
				event("review", { createdAt: "2026-09-01T14:00:00+02:00" }),
			);
			await trackEmbeddedAttentionOutcome(db, event("review"));
			await trackWidgetEvents(db, [
				event("busy-1", {
					widgetKey: "busy",
					createdAt: "2026-09-01T12:01:00.000Z",
				}),
				event("busy-2", {
					widgetKey: "busy",
					createdAt: "2026-09-01T12:02:00.000Z",
				}),
				event("wrong-user", {
					metadata: { ...metadata, hostUserId: "someone" },
					createdAt: "2026-09-01T15:00:00+03:00",
				}),
				event("wrong-org", {
					organizationId: "other",
					appId: "other-app",
					metadata: { ...metadata, installationId: "other-installation" },
				}),
			]);
			expect(
				await listEmbeddedProviderActivity(db, {
					providerOrganizationId: "org",
					from: at,
					to: at,
					limit: 10,
					installationId: "installation",
					hostUserId: "person",
				}),
			).toMatchObject([
				{ id: "review", installationId: "installation", hostUserId: "person" },
			]);
			expect(
				await listEmbeddedProviderActivity(db, {
					providerOrganizationId: "org",
					from: at,
					to: "2026-09-02T00:00:00.000Z",
					limit: 10,
					installationId: "other-installation",
				}),
			).toEqual([]);
			expect(
				await listEmbeddedAttentionReviews(db, {
					organizationId: "org",
					appId: "app",
					...metadata,
					attentionRefs: ["quiet", "busy"],
				}),
			).toEqual([
				{ attentionRef: "quiet", reviewedAt: "2026-09-01T14:00:00+02:00" },
				{ attentionRef: "busy", reviewedAt: "2026-09-01T12:02:00.000Z" },
			]);
		});
	});
