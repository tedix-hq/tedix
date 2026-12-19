import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { skillEntries, skillUsageEvents } from "../schema/cognitive";
import { dispatcherHealthReports } from "../schema/dispatcher-health";
import { memoryEdges } from "../schema/memory-edges";
import { memoryFacts } from "../schema/memory-facts";
import { organizations } from "../schema/organizations";
import { organizationMembers } from "../schema/organization-members";
import { principalIdentities } from "../schema/principal-identities";
import { tediRationaleRecords } from "../schema/rationale-records";
import { tedis } from "../schema/tedis";
import { users } from "../schema/users";
import { workItems, workItemRelations } from "../schema/work-items";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import { claimMachineToolCalls } from "./machines/claim-round";
import { isMachineReporter, listMachines } from "./machines/reports";
import {
	createMachineToolCall,
	readMachineToolCall,
	listMachineToolCallsInRange,
} from "./machines/tool-calls";
import {
	insertOidcRecord,
	consumeOidcLogin,
	deleteOidcSession,
	resolveOidcSessionContext,
	getOidcOrganization,
	resolveOidcMember,
} from "./oidc-sessions";
import { oidcSessions } from "../schema/oidc-sessions";
import { recordGraphRetrievalBenchmarkResult } from "./benchmark-results";
import { startGraphRetrievalBenchmarkRunPair } from "./benchmark-runs";
import {
	createGraphRetrievalBenchmarkSuite,
	addGraphRetrievalBenchmarkCase,
	lockGraphRetrievalBenchmarkSuite,
} from "./benchmark-suites";
import {
	completeEligibleGraphRetrievalBenchmarkRunPair,
	completeGraphRetrievalBenchmarkRun,
} from "./graph-retrieval-benchmarks";
import {
	getGraphRetrievalBenchmarkCaseById,
	listCanonicalBenchmarkFacts,
	listCanonicalBenchmarkEdges,
} from "./graph-retrieval-runtime";
import { auditMemoryGraph } from "./memory-audit";
import { createHistoryReader, HISTORY_TABLES } from "./history-export";
import {
	graphRetrievalBenchmarkCases,
	graphRetrievalBenchmarkRuns,
	graphRetrievalBenchmarkSuites,
	graphRetrievalBenchmarkResults,
} from "../schema/graph-retrieval-benchmarks";
import { policyPacks } from "../schema/control-plane";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { getPublishedModelCatalog } from "./model-catalog";
import { getInstallationTrustPolicy } from "./installation-trust";
import { workEvents } from "../schema/work-events";
import { getKnowledgeMarketReport } from "./knowledge-market/report";
import { getOrgGraphHealth } from "./org-graph-health/report";

const at = "2026-11-27T00:00:00.000Z";
for (const store of ["d1", "postgres"] as const) {
	describe(`remaining g-o core queries: ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				close = fixture.close;
			}
			await db.insert(coreTable(db, organizations)).values([
				{
					id: "org",
					name: "Example",
					slug: "example",
					metadata: {
						identityProvider: {
							kind: "oidc",
							issuer: "https://identity.example",
							clientId: "client",
							redirectUri: "https://app.example/callback",
							scopes: ["openid"],
							scopeMapping: {},
							sessionSeconds: 600,
						},
					},
				},
				{ id: "other", name: "Other", slug: "other" },
			]);
			await db.insert(coreTable(db, tedis)).values({
				id: "tedi",
				organizationId: "org",
				name: "Tedi",
				slug: "tedi",
			});
			await db.insert(coreTable(db, memoryFacts)).values([
				{
					id: "fact",
					organizationId: "org",
					tediId: "tedi",
					content: "Core fact",
					factType: "technical",
					metadata: { producer: "test" },
				},
				{
					id: "foreign",
					organizationId: "other",
					content: "Foreign core fact",
					factType: "technical",
					metadata: { producer: "test" },
				},
			]);
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		it("loads trusted policy wrappers from the selected store", async () => {
			const trust = {
				version: 1,
				aggregate: {
					sharedSourceOrganizationIds: ["org"],
					aggregateHostOrganizationIds: ["other"],
				},
			};
			const modelCatalog = modelCatalogConfig([
				modelCatalogEntry("azure-openai/example-custom"),
			]);
			for (const [slug, definition] of [
				["installation-trust", { installationTrust: trust }],
				["model-catalog", { modelCatalog }],
			] as const) {
				await db.insert(coreTable(db, policyPacks)).values({
					id: slug,
					name: slug,
					slug,
					scope: "system",
					target: "shared",
					status: "active",
					version: 1,
					publishedAt: at,
					publishedBy: "test",
					definition,
				});
			}
			expect(await getInstallationTrustPolicy(db)).toEqual(trust);
			expect(await getPublishedModelCatalog(db)).toEqual(modelCatalog);
		});

		it("claims and answers only the machine and reporter's own queue", async () => {
			await db.insert(coreTable(db, dispatcherHealthReports)).values({
				orgId: "org",
				reporterId: "reporter",
				executor: "codex",
				lane: "codex",
				running: true,
				machineName: "studio",
				observedAt: at,
				reportedAt: at,
				reportedBy: "owner",
				machineTools: ["read_runner_state"],
			});
			expect(
				await isMachineReporter(db, {
					orgId: "org",
					machineName: "studio",
					reporterId: "reporter",
					reportedBy: "owner",
				}),
			).toBe(true);
			expect((await listMachines(db, { orgId: "org", at }))[0]).toMatchObject({
				machineName: "studio",
				online: true,
			});
			const call = {
				machineName: "studio",
				tool: "read_runner_state",
				input: "{}",
				requestedBy: { type: "tedi", id: "tedi" },
				at,
			} as const;
			for (const orgId of ["org", "other"])
				await createMachineToolCall(db, {
					...call,
					id: `call-${orgId}`,
					orgId,
				});
			await expect(
				createMachineToolCall(db, {
					...call,
					id: "oversized",
					orgId: "org",
					input: "x".repeat(220001),
				}),
			).rejects.toThrow();
			const claim = {
				orgId: "org",
				machineName: "studio",
				reporterId: "reporter",
				limit: 10,
				at,
			};
			expect(
				(await claimMachineToolCalls(db, claim)).calls.map((x) => x.id),
			).toEqual(["call-org"]);
			const results = [{ callId: "call-org", ok: true, result: "answer" }];
			expect(
				(
					await claimMachineToolCalls(db, {
						...claim,
						reporterId: "wrong",
						results,
					})
				).stored,
			).toBe(0);
			await claimMachineToolCalls(db, { ...claim, results });
			expect(
				await readMachineToolCall(db, { orgId: "org", id: "call-org", at }),
			).toMatchObject({ status: "done", result: "answer" });
			expect(
				await readMachineToolCall(db, { orgId: "other", id: "call-org", at }),
			).toBeNull();
			expect(
				await listMachineToolCallsInRange(db, {
					orgId: "org",
					from: at,
					until: "2026-11-28",
					writesOnly: false,
					order: "oldest",
					limit: 10,
				}),
			).toMatchObject([{ id: "call-org", resultChars: 6 }]);
		});

		it("consumes OIDC logins once and resolves only active issuer membership", async () => {
			const now = Math.floor(Date.now() / 1000);
			const expiresAt = now + 600;
			await db.insert(coreTable(db, oidcSessions)).values({
				id: "stale-login",
				organizationId: "org",
				kind: "login",
				configDigest: "digest",
				expiresAt: now - 60,
			});
			await insertOidcRecord(db, {
				id: "login",
				organizationId: "org",
				kind: "login",
				configDigest: "digest",
				expiresAt,
			});
			expect(
				await db
					.select({ id: coreTable(db, oidcSessions).id })
					.from(coreTable(db, oidcSessions))
					.where(eq(coreTable(db, oidcSessions).id, "stale-login")),
			).toEqual([]);
			expect(await consumeOidcLogin(db, "login", expiresAt)).toBeUndefined();
			expect(await consumeOidcLogin(db, "login", expiresAt - 1)).toMatchObject({
				id: "login",
			});
			expect(
				await consumeOidcLogin(db, "login", expiresAt - 1),
			).toBeUndefined();
			await db
				.insert(coreTable(db, users))
				.values({ id: "user", email: "user@example.test", name: "User" });
			await db.insert(coreTable(db, principalIdentities)).values({
				id: "identity",
				principalType: "user",
				principalId: "user",
				provider: "oidc",
				issuer: "https://identity.example",
				subject: "subject",
			});
			await db.insert(coreTable(db, organizationMembers)).values({
				id: "member",
				organizationId: "org",
				userId: "user",
				descopeUserId: "legacy",
				email: "user@example.test",
				role: "member",
				customPermissions: ["apps:read"],
			});
			await insertOidcRecord(db, {
				id: "session",
				organizationId: "org",
				kind: "session",
				subject: "subject",
				configDigest: "digest",
				scopes: ["openid"],
				expiresAt,
			});
			expect(
				await resolveOidcSessionContext(db, "session", expiresAt - 1),
			).toMatchObject({
				session: { id: "session", scopes: ["openid"] },
				member: {
					userId: "user",
					role: "member",
					permissions: ["apps:read"],
				},
			});
			expect(
				await resolveOidcSessionContext(db, "session", expiresAt),
			).toBeUndefined();
			expect(
				await resolveOidcMember(
					db,
					"other",
					"https://identity.example",
					"subject",
				),
			).toBeUndefined();
			const membersTable = coreTable(db, organizationMembers);
			await db
				.update(membersTable)
				.set({ status: "deactivated" })
				.where(eq(membersTable.id, "member"));
			expect(
				(await resolveOidcSessionContext(db, "session", expiresAt - 1))?.member,
			).toBeUndefined();
			expect(
				await resolveOidcMember(
					db,
					"org",
					"https://identity.example",
					"subject",
				),
			).toBeUndefined();
			await deleteOidcSession(db, "session");
			expect(
				await resolveOidcSessionContext(db, "session", expiresAt - 1),
			).toBeUndefined();
			await db
				.update(coreTable(db, organizations))
				.set({ metadata: { retiredAt: at } })
				.where(eq(coreTable(db, organizations).id, "other"));
			expect(await getOidcOrganization(db, "other")).toBeUndefined();
		});

		it("locks benchmark definitions and grants eligibility only to the built-in pair", async () => {
			await createGraphRetrievalBenchmarkSuite(db, {
				id: "suite",
				organizationId: "org",
				name: "Suite",
				version: 1,
				split: "validation",
				createdByType: "system",
				createdById: "test",
				createdAt: at,
			});
			const factIds = ["fact", "target"];
			const expectedEdges = [
				{
					sourceFactId: "fact",
					targetFactId: "target",
					relationType: "requires",
				},
			];
			const benchmarkCase = {
				id: "case",
				organizationId: "org",
				suiteId: "suite",
				expectedSuiteRevision: 0,
				caseKey: "one",
				query: "find",
				expectedFactIds: factIds,
				anchorFactIds: ["fact"],
				expectedEdges,
				expectedPaths: [{ factIds, edges: expectedEdges }],
				validAt: at,
				checksum: "case-hash",
				createdAt: at,
			};
			await addGraphRetrievalBenchmarkCase(db, benchmarkCase);
			expect(
				await lockGraphRetrievalBenchmarkSuite(db, {
					organizationId: "org",
					suiteId: "suite",
					expectedRevision: 1,
					minimumCaseCount: 1,
					definitionChecksum: "suite-hash",
					lockedAt: at,
				}),
			).toMatchObject({ status: "locked", revision: 1, caseCount: 1 });
			await expect(
				addGraphRetrievalBenchmarkCase(db, {
					...benchmarkCase,
					id: "late",
					expectedSuiteRevision: 1,
					caseKey: "late",
					checksum: "late",
				}),
			).rejects.toMatchObject({ reason: "case_conflict" });
			expect(
				await getGraphRetrievalBenchmarkCaseById(db, {
					organizationId: "org",
					caseId: "case",
				}),
			).toMatchObject({ expectedFactIds: ["fact", "target"] });
			expect(
				await getGraphRetrievalBenchmarkCaseById(db, {
					organizationId: "other",
					caseId: "case",
				}),
			).toBeNull();
			const run = {
				organizationId: "org",
				suiteId: "suite",
				suiteChecksum: "suite-hash",
				pairedRunKey: "built-pair",
				retrievalPolicyVersion: "anchor-vs-projected-path-expansion-v1",
				harnessVersionId: "builtin:1",
				modelProvider: "none",
				modelId: "deterministic-retrieval-only",
				modelVersion: "1",
				seed: 0,
				startedAt: at,
				projectionSnapshot: {
					configured: true,
					healthy: true,
					passesGate: true,
					state: "ready" as const,
					projectionEpoch: "epoch",
					persistedWatermark: 1,
					gdsWatermark: 1,
					gdsEpoch: "epoch",
					nodeMismatchCount: 0,
					edgeMismatchCount: 0,
					lifecycleMismatchCount: 0,
					certifiedAt: at,
				},
			};
			await startGraphRetrievalBenchmarkRunPair(db, {
				baseline: { ...run, id: "baseline", variant: "baseline" },
				graph: { ...run, id: "graph", variant: "graph" },
			});
			await expect(
				db
					.update(coreTable(db, graphRetrievalBenchmarkSuites))
					.set({ name: "changed" })
					.where(eq(coreTable(db, graphRetrievalBenchmarkSuites).id, "suite")),
			).rejects.toThrow();
			await expect(
				db
					.update(coreTable(db, graphRetrievalBenchmarkCases))
					.set({ query: "changed" })
					.where(eq(coreTable(db, graphRetrievalBenchmarkCases).id, "case")),
			).rejects.toThrow();
			const result = {
				id: "result-graph",
				organizationId: "org",
				runId: "graph",
				caseId: "case",
				origin: "builtin" as const,
				retrievedFactIds: ["fact"],
				metrics: {
					factRecall: 1,
					factPrecision: 1,
					edgeRecall: 1,
					edgePrecision: 1,
					pathValidity: 1,
					expectedPathCoverage: 1,
					temporalAccuracy: 1,
					forbiddenFactRate: 0,
					citationRecall: 0,
					citationPrecision: 1,
					unsupportedInferenceRate: 0,
					answerScore: 0,
				},
				inputTokens: 0,
				outputTokens: 0,
				latencyMs: 1,
				costUsd: 0,
				passed: true,
				createdAt: at,
			};
			await recordGraphRetrievalBenchmarkResult(db, result);
			await recordGraphRetrievalBenchmarkResult(db, {
				...result,
				id: "result-baseline",
				runId: "baseline",
			});
			const completed = await completeEligibleGraphRetrievalBenchmarkRunPair(
				db,
				{
					organizationId: "org",
					pairedRunKey: run.pairedRunKey,
					baselineRunId: "baseline",
					graphRunId: "graph",
					completedAt: at,
				},
			);
			const eligibleRun = {
				eligible: true,
				status: "completed",
				aggregateMetrics: { caseCount: 1 },
			};
			expect(completed).toMatchObject({
				baselineRun: eligibleRun,
				graphRun: eligibleRun,
			});
			// A replay would find the existing result if the completed-run guard did not fire.
			await expect(
				recordGraphRetrievalBenchmarkResult(db, result),
			).rejects.toThrow();
			const results = coreTable(db, graphRetrievalBenchmarkResults);
			await expect(
				db.delete(results).where(eq(results.id, result.id)),
			).rejects.toThrow();

			await db.insert(coreTable(db, graphRetrievalBenchmarkRuns)).values({
				...run,
				id: "manual",
				variant: "graph",
				pairedRunKey: "manual-pair",
				harnessVersionId: null,
				status: "running",
			});
			await recordGraphRetrievalBenchmarkResult(db, {
				...result,
				id: "result-manual",
				runId: "manual",
				origin: "manual",
			});
			expect(
				await completeGraphRetrievalBenchmarkRun(db, {
					organizationId: "org",
					runId: "manual",
					completedAt: at,
				}),
			).toMatchObject({ status: "completed", caseCount: 1, eligible: false });
		});

		it("scopes canonical graph facts and edges to their organization", async () => {
			await db.insert(coreTable(db, memoryFacts)).values({
				id: "target",
				organizationId: "org",
				content: "Target",
				factType: "technical",
			});
			const edge = {
				sourceFactId: "fact",
				targetFactId: "target",
				relationType: "related_to",
			} as const;
			await db
				.insert(coreTable(db, memoryEdges))
				.values({ id: "edge", ...edge });
			expect(
				(
					await listCanonicalBenchmarkFacts(db, {
						organizationId: "org",
						factIds: ["fact", "foreign"],
					})
				).map((x) => x.id),
			).toEqual(["fact"]);
			expect(
				await listCanonicalBenchmarkEdges(db, {
					organizationId: "org",
					sourceFactIds: ["fact"],
				}),
			).toEqual([edge]);
			expect(
				await listCanonicalBenchmarkEdges(db, {
					organizationId: "other",
					sourceFactIds: ["fact"],
				}),
			).toEqual([]);
		});

		it("audits core memory with JSON, substring filters and exact tenant scope", async () => {
			const result = await auditMemoryGraph(
				{ db, organizationId: "org", tediId: "tedi" },
				{ scope: "all", search: "CORE", producer: "test" },
			);
			expect(result.facts).toMatchObject([{ id: "fact", producer: "test" }]);
			expect(result.counts.total).toBe(1);
		});

		it("pages core history for one organization", async () => {
			await db.insert(coreTable(db, workItems)).values({
				id: "history-work",
				orgId: "org",
				title: "History",
				workKind: "coding",
				createdAt: at,
				admissionSpecRevision: "spec-test",
			});
			await db.insert(coreTable(db, workEvents)).values({
				id: "history-event",
				orgId: "org",
				workItemId: "history-work",
				eventType: "comment",
				actorType: "system",
				actorId: "test",
				occurredAt: at,
			});
			const reader = createHistoryReader(db);
			const table = HISTORY_TABLES.find((x) => x.table === "work_events")!;
			const page = {
				from: at,
				to: "2026-11-28T00:00:00Z",
				after: 0,
				highWater: await reader.highWater(table),
			};
			expect(
				await reader.page(table, { ...page, organization: "org" }),
			).toMatchObject([{ id: "history-event", __rowid: expect.any(Number) }]);
			expect(
				await reader.page(table, { ...page, organization: "other" }),
			).toEqual([]);
		});

		it("counts skill flows, commons inventory, and fact citations in the knowledge market", async () => {
			await db.insert(coreTable(db, tedis)).values({
				id: "skill-consumer",
				organizationId: "org",
				name: "Skill Consumer",
				slug: "skill-consumer",
			});
			const skill = { organizationId: "org", content: "# Skill" };
			await db.insert(coreTable(db, skillEntries)).values([
				{ ...skill, id: "owned", title: "Owned", tediId: "tedi" },
				{ ...skill, id: "shared-used", title: "Used commons skill" },
				{ ...skill, id: "shared-unused", title: "Unused commons skill" },
				{
					...skill,
					id: "shared-archived",
					title: "Archived commons skill",
					lifecycleState: "archived",
				},
			]);
			const createdAt = new Date().toISOString();
			const usage = {
				organizationId: "org",
				source: "direct",
				outcome: "success",
				createdAt,
			} as const;
			await db.insert(coreTable(db, skillUsageEvents)).values([
				{
					...usage,
					id: "peer-usage",
					runId: "peer-run",
					skillId: "owned",
					tediId: "skill-consumer",
				},
				{
					...usage,
					id: "commons-usage",
					runId: "commons-run",
					skillId: "shared-used",
				},
			]);
			await db.insert(coreTable(db, tediRationaleRecords)).values({
				id: "rationale",
				orgId: "org",
				tediId: "skill-consumer",
				action: "review",
				rationale: "uses fact",
				evidence: { factIds: ["fact"] },
				createdAt,
			});

			const report = await getKnowledgeMarketReport(db, { orgId: "org" });
			expect(report.orgRollup).toMatchObject({
				totalSkillExecutions: 2,
				tediActorExecutions: 1,
				commons: { totalSkills: 2, usedSkills: 1, deadSkills: 1 },
				pairFlows: [{ ownerTediId: "tedi", userTediId: "skill-consumer" }],
			});
			expect(
				report.tedis.find(({ tediId }) => tediId === "tedi"),
			).toMatchObject({
				ownedSkills: 1,
				repute: {
					skillsUsedByOthers: 1,
					executionsByOthers: 1,
					distinctConsumers: 1,
					factCitationsByOthers: 1,
				},
			});
		});

		it("walks a dependency chain once and excludes other organizations", async () => {
			await db.insert(coreTable(db, workItems)).values(
				["root", "middle", "leaf"].map((id) => ({
					id,
					orgId: "org",
					title: id,
					workKind: "coding" as const,
					disposition: "accepted" as const,
					accountableOwnerType: "tedi" as const,
					accountableOwnerId: "tedi",
					acceptedAt: at,
					createdAt: at,
					admissionSpecRevision: "spec-test",
				})),
			);
			await db.insert(coreTable(db, workItemRelations)).values([
				{
					id: "root-middle",
					orgId: "org",
					fromWorkItemId: "root",
					toWorkItemId: "middle",
					relationType: "blocks",
					createdAt: at,
				},
				{
					id: "middle-leaf",
					orgId: "org",
					fromWorkItemId: "middle",
					toWorkItemId: "leaf",
					relationType: "blocks",
					createdAt: at,
				},
			]);
			expect(
				(await getOrgGraphHealth(db, { orgId: "org", now: at }))
					.rootBlockers[0],
			).toMatchObject({ id: "root", downstreamBlockedCount: 2 });
			expect(
				(await getOrgGraphHealth(db, { orgId: "other", now: at })).rootBlockers,
			).toEqual([]);
		});
	});
}
