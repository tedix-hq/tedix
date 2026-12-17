import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
	completeWorkflowRunRecord,
	createWorkflowRunRecord,
	getLatestWorkflowRunRecordsByTypes,
} from "../queries/workflow-runs";
import {
	countRoutingPicksByRoute,
	insertRoutingDecision,
	listRoutingHistory,
	readRoutingModeScopes,
	upsertRoutingModeSetting,
} from "../queries/routing-mode";
import { coreTable } from "../core-store/client";
import { listAutomationInventory } from "../queries/automation-inventory";
import {
	activateCmsBundle,
	compareAndSetCmsDeployAdmission,
	compareAndSetCmsHumanAuthMarker,
	getCmsDeploymentRoute,
	getCmsHumanAuthorityRow,
	getCmsTemplateOwner,
	readCmsBundleGeneration,
	readCmsDeployAdmission,
	readCmsFleetBundles,
	readCmsHumanAuthMarker,
} from "../queries/cms-control-plane";
import {
	getBackgroundMemoryChangeSlotsRemaining,
	reserveBackgroundMemoryChangeSlots,
} from "../queries/background-memory-budget";
import {
	reserveDeckRankingBudget,
	reserveDeckRankingSlots,
} from "../queries/deck-curator-budget";
import { cmsSites } from "../schema/cms-sites";
import { organizations } from "../schema/organizations";
import { projects } from "../schema/projects";
import { tenantBundles } from "../schema/tenant-bundles";
import type { DbClient } from "../client";
import { createMigratedStore } from "./migrated-stores";

const now = "2026-11-28T00:00:00.000Z";

async function seedOrganization(db: DbClient, id: string) {
	await db.insert(coreTable(db, organizations)).values({
		id,
		name: id,
		slug: id,
	});
}

for (const store of ["d1", "postgres"] as const)
	describe(`ported ops queries on ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			const fixture = await createMigratedStore(store);
			db = fixture.db;
			close = fixture.close;
		}, 120000);
		afterAll(async () => {
			await close?.();
		});

		describe("automation-inventory", () => {
			beforeAll(async () => {
				await seedOrganization(db, "ai-org");
				await db.insert(coreTable(db, projects)).values({
					id: "ai-proj",
					orgId: "ai-org",
					key: "AI",
					name: "Recurring",
					createdAt: now,
					metadata: {
						recurringWork: [{ enabled: true }, { enabled: false }, {}],
					},
				});
			});

			it("counts recurring work per organization", async () => {
				const inventory = await listAutomationInventory(
					db,
					{ limit: 10 },
					new Date("2026-11-28T12:00:00.000Z"),
				);
				expect(inventory.nextCursor).toBeNull();
				const row = inventory.organizations.find(
					(entry) => entry.organizationId === "ai-org",
				);
				expect(row?.recurringWork).toEqual({ enabled: 2, disabled: 1 });
				expect(row?.commitmentWakesPending).toBe(0);
				expect(row?.cmsTenantSites).toBe(0);
				expect(row?.factories).toMatchObject({
					healthy: 0,
					idle: 0,
					paused: 0,
					archived: 0,
					failing: 0,
					not_firing: 0,
					pending: 0,
				});
			});
		});

		describe("cms-control-plane", () => {
			beforeAll(async () => {
				await db.insert(coreTable(db, organizations)).values({
					id: "cms-org",
					name: "cms-org",
					slug: "cms-org",
					descopeTenantId: "tenant-cms",
				});
				await db.insert(coreTable(db, cmsSites)).values({
					id: "cms-site",
					organizationId: "cms-org",
					slug: "acme",
					name: "Acme",
					canonicalUrl: "https://acme.example.com",
					templateSlug: "tedix",
					status: "active",
					config: {
						blog: {
							authDescopeTenantId: "tenant-explicit",
							humanAssertionBundleEtag: "etag-v1",
							defaultLocale: "en",
						},
					},
				});
				const bundles = coreTable(db, tenantBundles);
				await db.insert(bundles).values([
					{
						id: "cms-b1",
						slug: "acme",
						version: 1,
						r2Prefix: "acme/v1/",
						mainModule: "entry.mjs",
						etag: "etag-v1",
						modulesJson: ["entry.mjs"],
						isActive: true,
						deployedAt: now,
					},
					{
						id: "cms-b2",
						slug: "acme",
						version: 2,
						r2Prefix: "acme/v2/",
						mainModule: "entry.mjs",
						etag: "etag-v2",
						modulesJson: ["entry.mjs"],
						isActive: false,
						deployedAt: now,
					},
				]);
			});

			it("reads deployment routes, authority and fleet bundles", async () => {
				expect(await getCmsDeploymentRoute(db, "acme")).toEqual({
					templateSlug: "tedix",
					publicUrl: "https://acme.example.com",
				});
				expect(await getCmsTemplateOwner(db, "acme")).toEqual({
					organizationId: "cms-org",
					blogTemplateSlug: "tedix",
					metaTemplateSlug: null,
				});

				const authority = await getCmsHumanAuthorityRow(db, "acme");
				expect(authority).toMatchObject({
					siteId: "cms-site",
					status: "active",
					ownerTenantId: "tenant-cms",
					explicitTenantId: "tenant-explicit",
					humanAssertionBundleEtag: "etag-v1",
					blogType: "object",
					activeBundleCount: 1,
					activeVersion: 1,
					activeBundleEtag: "etag-v1",
					r2Prefix: "acme/v1/",
					mainModule: "entry.mjs",
				});
				expect(authority?.modulesJson).toContain("entry.mjs");
				expect(authority?.retiredAt).toBeNull();

				expect(await readCmsBundleGeneration(db, "acme")).toMatchObject({
					nextVersion: 3,
					activeVersion: 1,
					activeEtag: "etag-v1",
					activeCount: 1,
				});
				const fleet = await readCmsFleetBundles(db);
				expect(fleet).toHaveLength(1);
				expect(fleet[0]).toMatchObject({
					slug: "acme",
					activeVersion: 1,
					latestVersion: 2,
					defaultLocale: "en",
					publicSiteUrl: "https://acme.example.com",
					templateSlug: "tedix",
				});
			});

			it("activates bundles and carries the human auth marker", async () => {
				const result = await activateCmsBundle(db, {
					slug: "acme",
					targetId: "cms-b2",
					expectedActiveVersion: 1,
					carry: { previousEtag: "etag-v1", targetEtag: "etag-v2" },
				});
				expect(result).toEqual({ activated: true, carried: true });

				const authority = await getCmsHumanAuthorityRow(db, "acme");
				expect(authority?.activeVersion).toBe(2);
				expect(authority?.activeBundleEtag).toBe("etag-v2");
				expect(await readCmsHumanAuthMarker(db, "acme")).toBe("etag-v2");

				expect(
					await compareAndSetCmsHumanAuthMarker(db, {
						slug: "acme",
						expectedSiteId: "cms-site",
						expectedTenantId: "tenant-explicit",
						expectedVersion: 2,
						expectedBundleEtag: "etag-v2",
						expectedCurrentMarker: "etag-v2",
						enabled: true,
					}),
				).toBe(true);
				expect(
					await compareAndSetCmsHumanAuthMarker(db, {
						slug: "acme",
						expectedSiteId: "cms-site",
						expectedTenantId: "tenant-explicit",
						expectedVersion: 2,
						expectedBundleEtag: "etag-v2",
						expectedCurrentMarker: "etag-v2",
						enabled: false,
					}),
				).toBe(true);
				expect(await readCmsHumanAuthMarker(db, "acme")).toBeNull();
			});

			it("CASes deploy admission on the site config", async () => {
				const site = { siteId: "cms-site", slug: "acme", restoreEpoch: 0 };
				expect(await readCmsDeployAdmission(db, site)).toBeNull();
				expect(
					await compareAndSetCmsDeployAdmission(db, site, null, "job-1"),
				).toBe(true);
				expect(await readCmsDeployAdmission(db, site)).toBe("job-1");
				expect(
					await compareAndSetCmsDeployAdmission(db, site, "job-1", "job-2"),
				).toBe(true);
				expect(
					await compareAndSetCmsDeployAdmission(db, site, "job-1", "job-3"),
				).toBe(false);
			});
		});

		describe("organization change budgets", () => {
			it("reserves background memory change slots atomically", async () => {
				await seedOrganization(db, "bud-org");
				await seedOrganization(db, "bud-org-2");
				const input = { organizationId: "bud-org", maxSlots: 3, dailyLimit: 5 };
				expect(await reserveBackgroundMemoryChangeSlots(db, input)).toEqual({
					reserved: 3,
					capReached: false,
					logCap: false,
				});
				expect(await reserveBackgroundMemoryChangeSlots(db, input)).toEqual({
					reserved: 2,
					capReached: true,
					logCap: true,
				});
				expect(await reserveBackgroundMemoryChangeSlots(db, input)).toEqual({
					reserved: 0,
					capReached: true,
					logCap: false,
				});
				expect(
					await getBackgroundMemoryChangeSlotsRemaining(db, {
						organizationId: "bud-org",
						dailyLimit: 5,
					}),
				).toBe(0);
				expect(
					await getBackgroundMemoryChangeSlotsRemaining(db, {
						organizationId: "bud-org-2",
						dailyLimit: 5,
					}),
				).toBe(5);
				expect(
					await reserveBackgroundMemoryChangeSlots(db, {
						organizationId: "bud-org-2",
						maxSlots: 0,
						dailyLimit: 5,
					}),
				).toEqual({ reserved: 0, capReached: true, logCap: false });
			});

			it("reserves deck ranking budget and slots", async () => {
				await seedOrganization(db, "deck-org");
				await seedOrganization(db, "deck-org-2");
				expect(
					await reserveDeckRankingSlots(db, {
						organizationId: "deck-org",
						amountMicros: 100,
						dailyLimitMicros: 250,
						maxCards: 10,
					}),
				).toBe(2);
				expect(
					await reserveDeckRankingBudget(db, {
						organizationId: "deck-org",
						amountMicros: 100,
						dailyLimitMicros: 250,
					}),
				).toBe(false);
				expect(
					await reserveDeckRankingBudget(db, {
						organizationId: "deck-org-2",
						amountMicros: 100,
						dailyLimitMicros: 1000,
					}),
				).toBe(true);
				const [org] = await db
					.select({ metadata: organizations.metadata })
					.from(organizations)
					.where(eq(organizations.id, "deck-org"));
				const budget = (
					org?.metadata as {
						deckRankerBudget?: { reservedMicros?: number };
					}
				)?.deckRankerBudget;
				expect(budget?.reservedMicros).toBe(200);
			});
		});

		it("persists workflow completion and JSON output", async () => {
			const created = await createWorkflowRunRecord(db, {
				workflowType: "receipt",
				workflowId: "receipt",
				trigger: "test",
				output: { nested: [true, null] },
			});
			expect(created.output).toEqual({ nested: [true, null] });
			const completed = await completeWorkflowRunRecord(db, created.id, {
				status: "completed",
				output: { result: [1, 2] },
			});
			expect(completed).toMatchObject({
				id: created.id,
				status: "completed",
				output: { result: [1, 2] },
			});
			expect(
				await getLatestWorkflowRunRecordsByTypes(db, [
					"receipt",
					...Array.from({ length: 150 }, (_, i) => `missing-${i}`),
				]),
			).toEqual([completed]);
		}, 30_000);

		// A D1-only migration previously left routingMode.get failing on Postgres.
		if (store === "postgres")
			it("persists routing settings and Clef decision history on migrated Postgres", async () => {
				const organizationId = "routing-org";
				await seedOrganization(db, organizationId);
				const now = "2026-11-30T12:00:00.000Z";
				for (const mode of ["economy", "quality"] as const) {
					await upsertRoutingModeSetting(db, {
						organizationId,
						scope: "organization",
						scopeId: organizationId,
						mode,
						economySuccessFloor: 0.8,
						updatedBy: "user-a",
						now,
					});
				}
				expect(
					await readRoutingModeScopes(db, { organizationId }),
				).toMatchObject([
					{ scope: "organization", mode: "quality", economySuccessFloor: 0.8 },
				]);

				const workItemId = "item-a";
				const detail = {
					selectedModel: "sample-model",
					effort: "high",
					chosenKey: "claude-code.0",
					afterAttemptId: null,
					scoring: null,
					probabilities: null,
					menu: [],
				};
				for (const id of ["pick-a", "pick-b"]) {
					await insertRoutingDecision(db, {
						id,
						organizationId,
						workItemId,
						workVersion: 1,
						fingerprint: "same",
						workTitle: "Example",
						mode: "quality",
						modeSource: "organization",
						status: "ok",
						executor: "claude-code",
						offered: ["claude-code"],
						model: "clef",
						latencyMs: 120,
						reason: "highest success",
						createdAt: now,
						detail,
					});
				}
				const { data } = await listRoutingHistory(db, {
					organizationId,
					workItemId,
					decider: "Clef",
					collapse: true,
					limit: 5,
				});
				expect(data).toMatchObject([
					{ decider: "Clef", repeatCount: 2, detail },
				]);
				expect(data[0]?.decisionIds.toSorted()).toEqual(["pick-a", "pick-b"]);
			}, 30_000);

		it("counts Clef picks per route, once per Work revision and never shadows", async () => {
			const organizationId = "picks-org";
			await seedOrganization(db, organizationId);
			const detail = (
				selectedModel: string | null,
				extra: Record<string, unknown> = {},
			) => ({
				selectedModel,
				effort: null,
				chosenKey: "route.0",
				afterAttemptId: null,
				scoring: null,
				probabilities: null,
				menu: [],
				...extra,
			});
			const row = (
				id: string,
				workItemId: string | null,
				executor: string,
				createdAt: string,
				routeDetail: ReturnType<typeof detail>,
				workVersion = 1,
			) => ({
				id,
				organizationId,
				workItemId,
				workVersion,
				workTitle: "Example",
				mode: "quality" as const,
				modeSource: "organization" as const,
				status: "ok" as const,
				executor,
				offered: [executor],
				model: "clef",
				latencyMs: 1,
				createdAt,
				detail: routeDetail,
			});
			const at = (minute: number) =>
				`2026-12-16T12:${String(minute).padStart(2, "0")}:00.000Z`;
			for (const decision of [
				row("a1", "w1", "t3", at(1), detail("opus")),
				// The runner asked again while the Work waited: the newest ask counts.
				row("a2", "w1", "t3", at(2), detail("sonnet")),
				// A retry after a failed attempt is its own pick.
				row("a3", "w1", "t3", at(3), detail("sonnet", { afterAttemptId: "x" })),
				row("a4", "w2", "codex", at(4), detail(null)),
				row("a5", "w3", "t3", at(5), detail("sonnet", { shadow: true })),
				row("a6", null, "t3", at(6), detail("sonnet")),
				row("a7", "w4", "t3", at(0), detail("sonnet")),
				{
					...row("a8", "w5", "t3", at(7), detail("sonnet")),
					decider: "Jev" as const,
				},
				{
					...row("a9", "w6", "t3", at(8), detail("sonnet")),
					status: "unavailable" as const,
				},
			])
				await insertRoutingDecision(db, decision);
			const counts = await countRoutingPicksByRoute(db, {
				organizationId,
				since: at(1),
			});
			expect(
				counts.toSorted((a, b) =>
					`${a.tool}${a.model}`.localeCompare(`${b.tool}${b.model}`),
				),
			).toEqual([
				{ tool: "codex", model: null, picks: 1 },
				{ tool: "t3", model: "sonnet", picks: 3 },
			]);
		}, 30_000);
	});
