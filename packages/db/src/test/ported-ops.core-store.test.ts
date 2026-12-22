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
} from "../queries/routing-mode/decisions";
import {
	readRoutingModeScopes,
	upsertRoutingModeSetting,
} from "../queries/routing-mode/settings";
import { coreTable } from "../core-store/client";
import { listAutomationInventory } from "../queries/automation-inventory";
import {
	activateCmsBundle,
	readCmsBundleGeneration,
	readCmsFleetBundles,
} from "../queries/cms-control-plane/bundles";
import {
	compareAndSetCmsDeployAdmission,
	getCmsDeploymentRoute,
	getCmsTemplateOwner,
	readCmsDeployAdmission,
} from "../queries/cms-control-plane/deployment";
import {
	compareAndSetCmsHumanAuthMarker,
	getCmsHumanAuthorityRow,
	readCmsHumanAuthMarker,
} from "../queries/cms-control-plane/human-authority";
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

async function seedOrganizations(db: DbClient, ...ids: string[]) {
	await db
		.insert(coreTable(db, organizations))
		.values(ids.map((id) => ({ id, name: id, slug: id })));
}

const routingDecision = {
	workItemId: "item-a",
	workVersion: 1,
	mode: "quality",
	modeSource: "organization",
	status: "ok",
	executor: "t3",
	offered: ["t3"],
	model: "clef",
	latencyMs: 1,
	createdAt: now,
} satisfies Omit<
	Parameters<typeof insertRoutingDecision>[1],
	"id" | "organizationId"
>;

const routingDetail = {
	selectedModel: "sonnet",
	effort: null,
	chosenKey: "route.0",
	afterAttemptId: null,
	scoring: null,
	probabilities: null,
	menu: [],
};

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

		it("counts recurring work per organization", async () => {
			await seedOrganizations(db, "ai-org", "ai-other");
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
			const { organizations: inventory } = await listAutomationInventory(
				db,
				{ after: "ai-", limit: 2 },
				new Date(now),
			);
			expect(inventory).toMatchObject([
				{
					organizationId: "ai-org",
					recurringWork: { enabled: 2, disabled: 1 },
				},
				{
					organizationId: "ai-other",
					recurringWork: { enabled: 0, disabled: 0 },
				},
			]);
		});

		describe("cms-control-plane", () => {
			const site = { siteId: "cms-site", slug: "acme", restoreEpoch: 0 };

			beforeAll(async () => {
				await db.insert(coreTable(db, organizations)).values({
					id: "cms-org",
					name: "cms-org",
					slug: "cms-org",
					descopeTenantId: "tenant-cms",
				});
				await db.insert(coreTable(db, cmsSites)).values({
					id: site.siteId,
					organizationId: "cms-org",
					slug: site.slug,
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
				await db.insert(coreTable(db, tenantBundles)).values(
					[1, 2].map((version) => ({
						id: `cms-b${version}`,
						slug: site.slug,
						version,
						r2Prefix: `acme/v${version}/`,
						mainModule: "entry.mjs",
						etag: `etag-v${version}`,
						modulesJson: ["entry.mjs"],
						isActive: version === 1,
						deployedAt: now,
					})),
				);
			});

			it("reads deployment routes, authority and fleet bundles", async () => {
				expect(await getCmsDeploymentRoute(db, "acme")).toEqual({
					templateSlug: "tedix",
					publicUrl: "https://acme.example.com",
				});
				expect(await getCmsTemplateOwner(db, "acme")).toMatchObject({
					organizationId: "cms-org",
				});

				expect(await getCmsHumanAuthorityRow(db, "acme")).toMatchObject({
					ownerTenantId: "tenant-cms",
					explicitTenantId: "tenant-explicit",
					humanAssertionBundleEtag: "etag-v1",
					blogType: "object",
					activeBundleEtag: "etag-v1",
					modulesJson: '["entry.mjs"]',
				});

				expect(await readCmsBundleGeneration(db, "acme")).toMatchObject({
					nextVersion: 3,
				});
				expect(await readCmsFleetBundles(db)).toMatchObject([
					{
						slug: "acme",
						activeVersion: 1,
						latestVersion: 2,
						defaultLocale: "en",
					},
				]);
			});

			it("activates bundles and carries the human auth marker", async () => {
				const result = await activateCmsBundle(db, {
					slug: "acme",
					targetId: "cms-b2",
					expectedActiveVersion: 1,
					carry: { previousEtag: "etag-v1", targetEtag: "etag-v2" },
				});
				expect(result).toEqual({ activated: true, carried: true });

				expect(await readCmsBundleGeneration(db, "acme")).toMatchObject({
					activeVersion: 2,
					activeCount: 1,
				});
				expect(await readCmsHumanAuthMarker(db, "acme")).toBe("etag-v2");

				const marker = {
					slug: site.slug,
					expectedSiteId: site.siteId,
					expectedTenantId: "tenant-explicit",
					expectedVersion: 2,
					expectedBundleEtag: "etag-v2",
					expectedCurrentMarker: "etag-v2",
					enabled: false,
				};
				expect(
					await compareAndSetCmsHumanAuthMarker(db, {
						...marker,
						expectedTenantId: "tenant-cms",
					}),
				).toBe(false);
				expect(await compareAndSetCmsHumanAuthMarker(db, marker)).toBe(true);
				expect(await readCmsHumanAuthMarker(db, "acme")).toBeNull();
				await compareAndSetCmsHumanAuthMarker(db, {
					...marker,
					expectedCurrentMarker: null,
					enabled: true,
				});
				expect(await readCmsHumanAuthMarker(db, "acme")).toBe("etag-v2");
			});

			it("CASes deploy admission on the site config", async () => {
				await compareAndSetCmsDeployAdmission(db, site, null, "job-1");
				expect(
					await compareAndSetCmsDeployAdmission(db, site, "job-1", "job-2"),
				).toBe(true);
				expect(
					await compareAndSetCmsDeployAdmission(db, site, "job-1", "job-3"),
				).toBe(false);
				expect(await readCmsDeployAdmission(db, site)).toBe("job-2");
			});
		});

		describe("organization change budgets", () => {
			beforeAll(async () => {
				await seedOrganizations(db, "bud-org", "bud-other");
			});

			it("caps background memory changes per organization and logs the cap once", async () => {
				const budget = { organizationId: "bud-org", dailyLimit: 5 };
				const input = { ...budget, maxSlots: 3 };
				await reserveBackgroundMemoryChangeSlots(db, input);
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
				expect(await getBackgroundMemoryChangeSlotsRemaining(db, budget)).toBe(
					0,
				);
				expect(
					await getBackgroundMemoryChangeSlotsRemaining(db, {
						...budget,
						organizationId: "bud-other",
					}),
				).toBe(5);
			});

			it("reserves deck ranking budget and slots", async () => {
				const input = {
					organizationId: "bud-org",
					amountMicros: 100,
					dailyLimitMicros: 250,
				};
				expect(
					await reserveDeckRankingSlots(db, { ...input, maxCards: 10 }),
				).toBe(2);
				expect(await reserveDeckRankingBudget(db, input)).toBe(false);
				expect(
					await reserveDeckRankingBudget(db, {
						...input,
						organizationId: "bud-other",
					}),
				).toBe(true);
			});
		});

		it("persists workflow completion and JSON output", async () => {
			const created = await createWorkflowRunRecord(db, {
				workflowType: "receipt",
				workflowId: "receipt",
				trigger: "test",
			});
			await completeWorkflowRunRecord(db, created.id, {
				status: "completed",
				output: { result: [true, null] },
			});
			expect(
				await getLatestWorkflowRunRecordsByTypes(db, ["missing", "receipt"]),
			).toMatchObject([
				{
					id: created.id,
					status: "completed",
					output: { result: [true, null] },
				},
			]);
		}, 30_000);

		// A D1-only migration previously left routingMode.get failing on Postgres.
		if (store === "postgres")
			it("persists routing settings and Clef decision history on migrated Postgres", async () => {
				const organizationId = "routing-org";
				await seedOrganizations(db, organizationId);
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

				for (const id of ["pick-a", "pick-b"]) {
					await insertRoutingDecision(db, {
						...routingDecision,
						id,
						organizationId,
						fingerprint: "same",
						detail: routingDetail,
					});
				}
				const { data } = await listRoutingHistory(db, {
					organizationId,
					workItemId: routingDecision.workItemId,
					decider: "Clef",
					collapse: true,
					limit: 5,
				});
				expect(data).toMatchObject([
					{
						id: "pick-b",
						decider: "Clef",
						repeatCount: 2,
						decisionIds: expect.arrayContaining(["pick-a", "pick-b"]),
					},
				]);
			}, 30_000);

		it("counts Clef picks per route, once per Work revision and never shadows", async () => {
			const organizationId = "picks-org";
			await seedOrganizations(db, organizationId, "picks-other");
			const since = "2026-11-27T00:00:00.000Z";
			type Decision = Parameters<typeof insertRoutingDecision>[1];
			const decisions: (Partial<Decision> & Pick<Decision, "id">)[] = [
				{
					id: "first",
					createdAt: since,
					detail: { ...routingDetail, selectedModel: "opus" },
				},
				{ id: "latest" },
				{
					id: "retry",
					detail: { ...routingDetail, afterAttemptId: "failed-attempt" },
				},
				{ id: "revision", workVersion: 2 },
				{
					id: "standalone",
					workItemId: null,
					executor: "codex",
					detail: { ...routingDetail, selectedModel: null },
				},
				{
					id: "shadow",
					workItemId: "shadow",
					detail: { ...routingDetail, shadow: true },
				},
				{ id: "old", workItemId: "old", createdAt: "2026-11-26T00:00:00.000Z" },
				{ id: "jev", workItemId: "jev", decider: "Jev" },
				{ id: "failed", workItemId: "failed", status: "unavailable" },
				{ id: "other", workItemId: "other", organizationId: "picks-other" },
			];
			for (const decision of decisions) {
				await insertRoutingDecision(db, {
					...routingDecision,
					detail: routingDetail,
					organizationId,
					...decision,
				});
			}
			const counts = await countRoutingPicksByRoute(db, {
				organizationId,
				since,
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
