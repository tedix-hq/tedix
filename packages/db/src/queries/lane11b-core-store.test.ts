import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { tediApprovalRequests } from "../schema/approvals";
import { skillEntries } from "../schema/cognitive";
import { policyPacks } from "../schema/control-plane";
import { kernelRuntimeEvents, memoryFacts } from "../schema-pg/core";
import { tediCronExecutions } from "../schema/cron-executions";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createMigratedStore } from "../test/migrated-stores";
import {
	getAlertState,
	listOpenAlertStates,
	markAlertsResolved,
	recordAlertState,
} from "./ops-alert-state";
import {
	countPendingApprovalsByTedi,
	countReviewFlaggedSkillsByTedi,
	summarizeCronExecutionsByTedi,
} from "./governance-overview";
import {
	hasActiveMemoryFactSource,
	listHomePlanDecisionEvents,
} from "./home-reflection";
import { getActivePolicyPackDefinition } from "./kernel-runtime-support";
import { appCatalog, apps } from "../schema-pg/core";
import {
	listMcpInventoryApps,
	listMcpSubscriptionTargetsForCatalogApp,
} from "./mcp-subscription-targets";
import {
	listUpstreamHealthByApp,
	recordUpstreamCall,
} from "./mcp-upstream-health";
import { resolveAgentLifecycleAuthorization } from "./mcp-agent-lifecycle";
import {
	claimDueMcpEventSubscriptions,
	deleteMcpEventSubscription,
	getMcpEventSubscription,
	recordMcpEventDelivery,
	upsertMcpEventSubscription,
} from "./mcp-event-subscriptions";

const stores = ["d1", "postgres"] as const;
for (const store of stores) {
	describe(`Lane 11b core store: ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			({ db, close } = await createMigratedStore(store));
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org", name: "Example", slug: "example" });
			await db.insert(coreTable(db, tedis)).values({
				id: "tedi-1",
				organizationId: "org",
				name: "Tedi",
				slug: "tedi",
			});
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		it.runIf(store === "postgres")(
			"upserts, lists and resolves ops alert state",
			async () => {
				const at = "2026-11-25T00:00:00.000Z";
				await recordAlertState(db, {
					conditionKey: "cost-ledger-dark",
					severity: "P1",
					metricBucket: "1",
					detail: "ledger dark",
					status: "open",
					firstSeenAt: at,
					lastSeenAt: at,
					notifyCount: 1,
				});
				await recordAlertState(db, {
					conditionKey: "cron-dark:tedi-1:nightly",
					severity: "P2",
					firstSeenAt: at,
					lastSeenAt: at,
				});
				await recordAlertState(db, {
					conditionKey: "cost-ledger-dark",
					severity: "P1",
					metricBucket: "2",
					detail: "still dark",
					status: "open",
					firstSeenAt: at,
					lastSeenAt: "2026-11-26T00:00:00.000Z",
					notifyCount: 2,
				});
				expect(await getAlertState(db, "cost-ledger-dark")).toMatchObject({
					metricBucket: "2",
					notifyCount: 2,
				});
				await markAlertsResolved(db, ["cron-dark:tedi-1:nightly"], at);
				expect(
					await getAlertState(db, "cron-dark:tedi-1:nightly"),
				).toMatchObject({
					status: "resolved",
				});
				expect(
					(await listOpenAlertStates(db)).map((r) => r.conditionKey),
				).toEqual(["cost-ledger-dark"]);
			},
		);

		it("groups governance counts per tedi", async () => {
			const at = "2026-11-25T00:00:00.000Z";
			const approvals = coreTable(db, tediApprovalRequests);
			await db.insert(approvals).values([
				{
					id: "ap-1",
					tediId: "tedi-1",
					orgId: "org",
					actionType: "cron_job",
					description: "pending one",
					payload: {},
					status: "pending",
					createdAt: at,
					expiresAt: "2026-12-01T00:00:00.000Z",
				},
				{
					id: "ap-2",
					tediId: "tedi-1",
					orgId: "org",
					actionType: "cron_job",
					description: "approved one",
					payload: {},
					status: "approved",
					createdAt: at,
					expiresAt: "2026-12-01T00:00:00.000Z",
				},
			]);
			expect(await countPendingApprovalsByTedi(db, "org")).toEqual([
				{ tediId: "tedi-1", count: 1 },
			]);

			const skills = coreTable(db, skillEntries);
			await db.insert(skills).values([
				{
					id: "skill-1",
					organizationId: "org",
					tediId: "tedi-1",
					title: "Flagged",
					content: "procedure",
					reviewFlaggedAt: at,
				},
				{
					id: "skill-2",
					organizationId: "org",
					title: "Clean",
					content: "procedure",
				},
			]);
			expect(await countReviewFlaggedSkillsByTedi(db, "org")).toEqual([
				{ tediId: "tedi-1", count: 1 },
			]);

			const cron = coreTable(db, tediCronExecutions);
			await db.insert(cron).values([
				{
					id: "cron-1",
					tediId: "tedi-1",
					orgId: "org",
					cronName: "nightly",
					fireKey: "cron:sched:1",
					status: "success",
					startedAt: "2026-11-24T12:00:00.000Z",
				},
				{
					id: "cron-2",
					tediId: "tedi-1",
					orgId: "org",
					cronName: "nightly",
					fireKey: "cron:sched:2",
					status: "failure",
					startedAt: "2026-11-25T12:00:00.000Z",
				},
			]);
			expect(
				await summarizeCronExecutionsByTedi(
					db,
					"org",
					"2026-11-25T00:00:00.000Z",
				),
			).toEqual([
				{
					tediId: "tedi-1",
					fires: 1,
					failures: 1,
					lastFireAt: "2026-11-25T12:00:00.000Z",
				},
			]);
		});

		if (store === "postgres")
			it("reads home reflection memory facts and plan decisions", async () => {
				await db.insert(memoryFacts).values({
					id: "fact-1",
					organizationId: "org",
					content: "deploys go through LEAD",
					factType: "decision",
					source: "conversation://s1",
				});
				expect(
					await hasActiveMemoryFactSource(db, {
						organizationId: "org",
						source: "conversation://s1",
					}),
				).toBe(true);
				expect(
					await hasActiveMemoryFactSource(db, {
						organizationId: "org",
						source: "conversation://missing",
					}),
				).toBe(false);

				const events = kernelRuntimeEvents;
				await db.insert(events).values([
					{
						id: "ev-1",
						organizationId: "org",
						kind: "decision.recorded",
						conversationId: "conv-1",
						payload: { action: "home.plan.approved" },
						createdAt: "2026-11-25T10:00:00.000Z",
					},
					{
						id: "ev-2",
						organizationId: "org",
						kind: "decision.recorded",
						conversationId: "conv-1",
						payload: { action: "other.action" },
						createdAt: "2026-11-25T11:00:00.000Z",
					},
				]);
				const decisions = await listHomePlanDecisionEvents(db, {
					organizationId: "org",
					since: "2026-11-25T00:00:00.000Z",
					limit: 10,
				});
				expect(decisions.map((row) => row.id)).toEqual(["ev-1"]);
			});

		it("prefers the organization policy pack and falls back to the system default", async () => {
			const packs = coreTable(db, policyPacks);
			await db.insert(packs).values([
				{
					id: "pack-org",
					organizationId: "org",
					name: "Org Policy",
					slug: "org-policy",
					scope: "organization",
					status: "active",
					version: 1,
					target: "tedi",
					publishedAt: "2026-01-01T00:00:00.000Z",
					definition: { source: "organization" },
				},
				{
					id: "pack-system",
					name: "System Default",
					slug: "system-default",
					scope: "system",
					status: "active",
					version: 3,
					target: "tedi",
					publishedAt: "2026-01-01T00:00:00.000Z",
					definition: { source: "system" },
				},
			]);
			expect(await getActivePolicyPackDefinition(db, "org")).toEqual({
				source: "organization",
			});
			expect(await getActivePolicyPackDefinition(db, "org-empty")).toEqual({
				source: "system",
			});
		});

		if (store === "postgres") {
			it("resolves MCP routes and scopes upstream health reads and writes to the app owner", async () => {
				await db.insert(appCatalog).values({
					id: "catalog",
					name: "Example",
					connectorType: "MCP",
					lastSyncedAt: "2026-01-01T00:00:00Z",
				});
				await db.insert(apps).values({
					id: "app",
					organizationId: "org",
					name: "Example",
					slug: "example",
					catalogAppId: "catalog",
				});
				expect(
					await listMcpSubscriptionTargetsForCatalogApp(db, "catalog"),
				).toEqual([{ id: "app", organizationId: "org" }]);
				expect(await listMcpInventoryApps(db, ["app", "other"])).toEqual([
					{
						id: "app",
						slug: "example",
						primaryDomain: null,
						customMcpDomain: null,
					},
				]);
				for (const organizationId of ["org", "other"]) {
					await recordUpstreamCall(db, {
						organizationId,
						appId: "app",
						call: { ok: true, at: "2026-01-01T00:00:00Z", latencyMs: 42 },
					});
				}
				expect(
					(await listUpstreamHealthByApp(db, "org", ["app"])).get("app"),
				).toMatchObject({
					state: "healthy",
					medianLatencyMs: 42,
					sampleCount: 1,
				});
				expect((await listUpstreamHealthByApp(db, "other", ["app"])).size).toBe(
					0,
				);
			});
		}

		it("resolves lifecycle authorization", async () => {
			// Runs the full attempt/session/principal join; no fixtures means deny.
			await expect(
				resolveAgentLifecycleAuthorization(db, {
					organizationId: "org",
					principalId: "principal-1",
					sessionId: "session-1",
					endpoint: "workItems/addComment",
					args: { id: "wi-1" },
				}),
			).resolves.toBe(false);
			await expect(
				resolveAgentLifecycleAuthorization(db, {
					organizationId: "org",
					principalId: "principal-1",
					sessionId: "session-1",
					endpoint: "workItems/removeMember",
					args: {},
				}),
			).resolves.toBe(false);
		});

		it.runIf(store === "postgres")(
			"upserts, claims, records and deletes mcp event subscriptions",
			async () => {
				const now = "2026-11-27T00:00:00.000Z";
				const params = {
					id: "sub-1",
					organizationId: "org",
					ownerSubject: "owner-1",
					mcpUrl: "https://mcp.example.com",
					eventName: "work.updated",
					arguments: { filter: "open" },
					callbackUrl: "https://callback.example.com/hook",
					sealedCredential: "sealed",
					cursor: "cursor-1",
					expiresAt: "2027-01-01T00:00:00.000Z",
					now,
				};
				await upsertMcpEventSubscription(db, params);
				for (let index = 2; index < 20; index++) {
					await upsertMcpEventSubscription(db, {
						...params,
						id: `sub-${index}`,
					});
				}
				expect(
					await upsertMcpEventSubscription(db, { ...params, id: "sub-20" }),
				).not.toBeNull();
				expect(
					await upsertMcpEventSubscription(db, {
						...params,
						id: "sub-over-cap",
					}),
				).toBeNull();
				expect(
					await upsertMcpEventSubscription(db, {
						...params,
						id: "sub-other-owner",
						ownerSubject: "owner-2",
					}),
				).not.toBeNull();

				const claimed = await claimDueMcpEventSubscriptions(db, {
					now: "2026-11-27T00:00:01.000Z",
					leaseUntil: "2026-11-27T00:05:00.000Z",
					limit: 50,
				});
				const mine = claimed.find((row) => row.id === "sub-1");
				expect(mine?.claimToken).toBeTruthy();
				expect(
					await recordMcpEventDelivery(db, {
						id: "sub-1",
						claimToken: mine!.claimToken!,
						organizationId: "org",
						cursor: "cursor-2",
						status: "active",
						consecutiveFailures: 0,
						nextAttemptAt: "2026-11-27T00:06:00.000Z",
						rateWindowStartedAt: null,
						rateWindowCount: 0,
						lastDeliveredAt: "2026-11-27T00:00:02.000Z",
						lastStatus: 200,
						now: "2026-11-27T00:00:02.000Z",
					}),
				).toBe(true);
				expect(await getMcpEventSubscription(db, params)).toMatchObject({
					cursor: "cursor-2",
					claimToken: null,
				});
				await deleteMcpEventSubscription(db, params);
				expect(await getMcpEventSubscription(db, params)).toBeNull();
			},
		);
	});
}
