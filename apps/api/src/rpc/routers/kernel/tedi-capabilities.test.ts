import type { DbClient } from "@tedix/db/client";
import type { Tedi } from "@tedix/db/schema/tedis";
import { getTableName, type Table } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { KernelContextCache } from "../../../kernel/context-cache";
import { getTediCapabilityCards } from "./tedi-capabilities";
import {
	deriveRequiresApproval,
	readOrgDispatchPolicyLayer,
} from "./tedi-delegation-policy";

function tedi(id: string, fields: Partial<Tedi> = {}) {
	return { id, slug: id, name: id, organizationId: "org-1", ...fields };
}

// Return projected rows to the real query helpers. This stub does not evaluate SQL predicates.
function stubDb(
	tables: Record<string, unknown[] | (() => unknown[])>,
	grants: unknown[] = [],
): DbClient {
	return {
		select: () => ({
			from: (table: Table) => ({
				where() {
					const source = tables[getTableName(table)];
					const rows = Promise.resolve().then(() =>
						typeof source === "function" ? source() : (source ?? []),
					);
					return Object.assign(rows, {
						orderBy: () => ({
							limit: async (count: number) => (await rows).slice(0, count),
						}),
					});
				},
			}),
		}),
		insert: () => ({
			values: () => ({ onConflictDoUpdate: async () => {} }),
		}),
		query: {
			organizations: { findFirst: async () => undefined },
			tediEntrustmentGrants: { findMany: async () => grants },
		},
	} as unknown as DbClient;
}

describe("getTediCapabilityCards", () => {
	it("omits unroutable tedis and ignores stale runtime status", async () => {
		const db = stubDb({
			tedis: [
				tedi("running", {
					runtimeKind: "agent",
					runtimeState: "active",
					runtimeStatus: "sleeping",
				}),
				tedi("standby", { runtimeKind: null, runtimeStatus: "sleeping" }),
				tedi("paused", { status: "paused" }),
				tedi("provisioning", { status: "provisioning" }),
				tedi("error", { status: "error" }),
				tedi("archived", { runtimeState: "archived" }),
			],
		});

		const cards = await getTediCapabilityCards(db, "org-1");
		expect(
			cards.map(({ tediId, availability }) => [tediId, availability]),
		).toEqual([
			["running", "running"],
			["standby", "standby"],
		]);
		expect(cards[1]).toMatchObject({ runtimeKind: "agent", embodied: false });
	});

	it("distinguishes a configured repository from a warm workstation lease", async () => {
		const db = stubDb({
			tedis: [
				tedi("repository", {
					repoConfig: { repoUrl: "https://example.com/repo" },
				}),
				tedi("browser"),
			],
			workstation_leases: [{ id: "lease-1", status: "active" }],
			workstation_participants: [
				{ leaseId: "lease-1", tediId: "browser", status: "active" },
			],
		});

		const cards = await getTediCapabilityCards(db, "org-1");
		expect(cards).toMatchObject([
			{
				tediId: "repository",
				embodied: true,
				hasRepository: true,
				hasWarmWorkstationLease: false,
			},
			{
				tediId: "browser",
				embodied: true,
				hasRepository: false,
				hasWarmWorkstationLease: true,
			},
		]);
	});

	it("keeps task-scoped delegation authority on the granted tedi", async () => {
		const scope = {
			actions: ["kernel.receive_delegation"],
			toolIds: [],
			environments: ["production"],
			spendPermission: "none",
			budgetPolicyId: null,
			constraints: { maximumRisk: "medium" },
		};
		const db = stubDb({ tedis: [tedi("finance"), tedi("ops")] }, [
			{
				id: "grant-1",
				tediId: "finance",
				revision: 1,
				lastDecisionId: "decision-1",
				activityVersion: 1,
				expiresAt: null,
				level: "autonomous",
				scope,
				roleAssignmentId: null,
				activity: {
					id: "activity-1",
					version: 1,
					taskFamily: "multi_hop_read",
					riskLevel: "medium",
					actionPatterns: ["kernel.receive_delegation"],
					toolIds: [],
				},
			},
		]);

		const cards = await getTediCapabilityCards(db, "org-1");
		expect(cards).toMatchObject([
			{
				tediId: "finance",
				delegationEntrustments: [
					{
						activityId: "activity-1",
						taskFamily: "multi_hop_read",
						riskLevel: "medium",
						scope,
					},
				],
			},
			{ tediId: "ops", delegationEntrustments: [] },
		]);
	});

	it("preserves coarse scope groups when the skill read fails", async () => {
		const db = stubDb({
			tedis: [tedi("ops")],
			skill_entries: () => {
				throw new Error("skills unavailable");
			},
		});

		const [card] = await getTediCapabilityCards(db, "org-1");
		expect(card!.skills).toEqual([]);
		expect(card!.scopeGroups).toContain("mcp:tedis");
		expect(card!.scopeGroups).not.toContain("mcp:tedis.read");
	});

	it("honors explicit approval overrides and falls back to the assigned pack or human approval", async () => {
		const db = stubDb({
			tedis: [
				tedi("no-pack"),
				tedi("force-auto", {
					policyPackId: "gated",
					governanceOverride: { requiresApproval: false },
				}),
				tedi("force-approval", {
					policyPackId: "auto",
					governanceOverride: { requiresApproval: true },
				}),
				tedi("reverted", { policyPackId: "auto", governanceOverride: null }),
				tedi("malformed", { policyPackId: "auto", governanceOverride: {} }),
			],
			policy_packs: [
				{ id: "gated", definition: { gatingPolicy: { dispatch: "deny" } } },
				{
					id: "auto",
					definition: { governancePolicy: { autoDispatch: true } },
				},
			],
		});

		const cards = await getTediCapabilityCards(db, "org-1");
		expect(cards).toMatchObject([
			{ tediId: "no-pack", requiresApproval: true },
			{
				tediId: "force-auto",
				requiresApproval: false,
				dispatchPolicy: { effect: "deny" },
			},
			{ tediId: "force-approval", requiresApproval: true },
			{ tediId: "reverted", requiresApproval: false },
			{ tediId: "malformed", requiresApproval: false },
		]);
	});

	it("reuses enrichment only within its organization and refreshes live lease state", async () => {
		const opts = { cache: { cache: new KernelContextCache() } };
		let leased = false;
		const org1 = stubDb({
			tedis: [tedi("ops", { policyPackId: "auto" })],
			skill_entries: () =>
				leased ? [] : [{ tediId: "ops", slug: "deploy-audit" }],
			policy_packs: () =>
				leased
					? []
					: [
							{
								id: "auto",
								definition: { governancePolicy: { autoDispatch: true } },
							},
						],
			knowledge_entries: () =>
				leased
					? []
					: [{ tediId: "ops", content: "Audits deployments", sourceCount: 3 }],
			workstation_leases: () =>
				leased ? [{ id: "lease-1", status: "active" }] : [],
			workstation_participants: [
				{ leaseId: "lease-1", tediId: "ops", status: "active" },
			],
		});
		const org2 = stubDb({
			tedis: [tedi("ops", { organizationId: "org-2" })],
			skill_entries: [{ tediId: "ops", slug: "review-invoice" }],
		});

		await getTediCapabilityCards(org1, "org-1", opts);
		leased = true;

		expect(await getTediCapabilityCards(org1, "org-1", opts)).toMatchObject([
			{
				skills: ["deploy-audit"],
				requiresApproval: false,
				learnedCapability: { description: "Audits deployments" },
				hasWarmWorkstationLease: true,
			},
		]);
		expect(await getTediCapabilityCards(org2, "org-2", opts)).toMatchObject([
			{
				skills: ["review-invoice"],
				requiresApproval: true,
				learnedCapability: null,
				hasWarmWorkstationLease: false,
			},
		]);
	});
});

it.each([{ autoApprove: true }, { requiresApproval: false }])(
	"honors the stored approval opt-out %j",
	(governancePolicy) => {
		expect(deriveRequiresApproval({ governancePolicy })).toBe(false);
	},
);

describe("readOrgDispatchPolicyLayer", () => {
	const earnedDelegation = {
		mode: "enforce",
		activityIds: ["activity-cmo"],
		tediIds: ["tedi-cmo"],
		environments: ["production"],
	};

	it.each([
		[{ dispatch: "deny" }, { effect: "deny" }],
		[{ earnedDelegation }, { earnedDelegation }],
	])("sources the organization policy %j", async (gatingPolicy, expected) => {
		const db = stubDb({ policy_packs: [{ definition: { gatingPolicy } }] });
		expect(await readOrgDispatchPolicyLayer(db, "org-1")).toEqual(expected);
	});

	it("asks a person only while the policy cannot be read", async () => {
		const shared = { cache: new KernelContextCache() };
		const unreadable = {
			select: () => {
				throw new Error("database unavailable");
			},
		} as unknown as DbClient;
		expect(
			await readOrgDispatchPolicyLayer(unreadable, "org-1", shared),
		).toMatchObject({ effect: "deny", platformAutonomy: false });
		// The failure is not cached, and no saved policy keeps the default.
		expect(
			await readOrgDispatchPolicyLayer(
				stubDb({ policy_packs: [] }),
				"org-1",
				shared,
			),
		).toBeNull();
	});
});
