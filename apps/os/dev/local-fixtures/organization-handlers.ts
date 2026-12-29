/**
 * Local fixture handlers: Organization, member, user setting, web push and
 * MCP governance procedures.
 */

import type { Organization } from "@tedix/api-contract/schemas/organization";
import type { OsUserPreferences } from "@tedix/api-contract/schemas/user-settings";
import {
	localApiKeys,
	localSuspendedAgentSeats,
	ORG_MEMBERSHIP,
	TEAM_MEMBERS,
} from "./apps";
import {
	DEFAULT_LOCAL_PREFERENCES,
	fid,
	now,
	ORG_ID,
	RpcError,
	T0,
	T1,
	T3,
	T4,
} from "./core";
import { paginate, type Pagination } from "./lookups";
import {
	LOCAL_POLICY_DIGEST,
	LOCAL_POLICY_UUID,
	localAutoApproval,
	localPolicy,
	localPolicyExpiry,
	localPolicyRows,
	localPolicySet,
	localPreparation,
	localProbe,
	localProfile,
	localProfileMount,
	localProfileRows,
	localRawMount,
	setLocalPolicyRows,
	setLocalProfileRows,
} from "./policies";
import { localCustomDomain, setLocalCustomDomain } from "./sharing";
import { state } from "./state";
import type { z } from "zod";
import type {
	GetRoutingModeResult,
	RoutingHistoryResult,
	RoutingHistoryInputSchema,
	SetRoutingModeInput,
} from "@tedix/api-contract/schemas/routing-mode";
import type {
	RoutingProfilePatch,
	RoutingProfileState,
	RoutingProfileTarget,
	SetRoutingProfileInput,
} from "@tedix/api-contract/schemas/routing-profile";
import {
	applyRoutingProfilePatch,
	DEFAULT_ROUTING_PROFILE,
} from "@tedix/api-contract/utils/routing-profile";

const sampleRouting: GetRoutingModeResult = {
	organization: {
		mode: "adaptive",
		source: "default",
		economySuccessFloor: 0.8,
	},
	canEdit: true,
	pins: [
		{
			scope: "project",
			scopeId: "project-sample",
			label: "Sample project",
			mode: "quality",
			updatedAt: "2026-11-28T09:00:00.000Z",
			updatedBy: "sample-owner",
		},
	],
	recentPicks: [
		{
			id: "pick-1",
			at: "2026-11-30T08:40:00.000Z",
			workItemId: "00000070-0000-4000-8000-000000000001",
			workTitle: "Fix the sample export button",
			mode: "adaptive",
			modeSource: "default",
			status: "ok",
			executor: "opencode",
			likelihood: 0.64,
			offered: ["codex", "opencode"],
			model: "@cf/cloudflare/clef-flash",
			reason:
				"Activity scorecard: 7d 8/10 succeeded; 30d 20/25 succeeded; $0.40 per landed item.",
		},
		{
			id: "pick-2",
			at: "2026-11-30T07:10:00.000Z",
			workItemId: "work-sample-2",
			workTitle: "Migrate the sample billing tables",
			mode: "quality",
			modeSource: "project",
			status: "ok",
			executor: "codex",
			likelihood: 0.81,
			offered: ["codex", "claude-code", "opencode"],
			model: "@cf/cloudflare/clef-flash",
			reason: "Activity scorecard: 30d 18/19 succeeded; $2.10 per landed item.",
		},
	],
	outcomes: {
		windows: [
			{
				days: 7,
				attempts: 24,
				succeeded: 20,
				landedItems: 19,
				successRate: 0.83,
				costPerSuccessUsd: 0.92,
			},
			{
				days: 30,
				attempts: 96,
				succeeded: 77,
				landedItems: 74,
				successRate: 0.8,
				costPerSuccessUsd: 1.18,
			},
		],
		trend: { costPerSuccess: "lower", successRate: "steady" },
		agents: [
			{
				executor: "codex",
				model: "gpt-5-codex",
				attempts: 51,
				successRate: 0.86,
				costPerSuccessUsd: 1.6,
			},
			{
				executor: "opencode",
				model: "example-model",
				attempts: 45,
				successRate: 0.73,
				costPerSuccessUsd: 0.45,
			},
		],
		byKind: [
			{
				workKind: "coding",
				tool: "codex",
				model: "gpt-5-codex",
				effort: "high",
				thisWeek: {
					attempts: 14,
					verifiedRate: 0.79,
					costPerSuccessUsd: 1.4,
					roundsPerSuccess: 1.2,
					timePerSuccessMs: 2_400_000,
					personAskRate: 0.14,
				},
				previousWeek: {
					attempts: 11,
					verifiedRate: 0.73,
					costPerSuccessUsd: 1.7,
					roundsPerSuccess: 1.4,
					timePerSuccessMs: 3_000_000,
					personAskRate: 0.18,
				},
			},
			{
				workKind: "coding",
				tool: "opencode",
				model: "example-model",
				effort: "medium",
				thisWeek: {
					attempts: 6,
					verifiedRate: 0.67,
					costPerSuccessUsd: 0.38,
					roundsPerSuccess: 1.5,
					timePerSuccessMs: 1_800_000,
					personAskRate: 0,
				},
				previousWeek: {
					attempts: 0,
					verifiedRate: null,
					costPerSuccessUsd: null,
					roundsPerSuccess: null,
					timePerSuccessMs: null,
					personAskRate: null,
				},
			},
		],
	},
};

function setSampleRouting(input: SetRoutingModeInput) {
	if (input.scope === "organization")
		sampleRouting.organization = {
			mode: input.mode,
			source: "organization",
			economySuccessFloor:
				input.economySuccessFloor ??
				sampleRouting.organization.economySuccessFloor,
		};
	else {
		sampleRouting.pins = sampleRouting.pins.filter(
			(pin) => pin.scope !== input.scope || pin.scopeId !== input.scopeId,
		);
		if (input.mode)
			sampleRouting.pins.unshift({
				scope: input.scope,
				scopeId: input.scopeId,
				label: null,
				mode: input.mode,
				updatedAt: new Date().toISOString(),
				updatedBy: "sample-owner",
			});
	}
	return sampleRouting;
}

const sampleProfilePatches = new Map<string, RoutingProfilePatch | null>();
const sampleProfileKey = (target: RoutingProfileTarget) =>
	target.scope === "organization"
		? target.scope
		: `${target.scope}:${target.scopeId}`;

function sampleProfile(target: RoutingProfileTarget): RoutingProfileState {
	const patch = sampleProfilePatches.get(sampleProfileKey(target)) ?? null;
	const inherited = applyRoutingProfilePatch(
		DEFAULT_ROUTING_PROFILE,
		target.scope === "organization"
			? {}
			: (sampleProfilePatches.get("organization") ?? {}),
	);
	return {
		canEdit: true,
		inherited,
		patch,
		effective: applyRoutingProfilePatch(inherited, patch ?? {}),
	};
}

export const organizationHandlers: Record<string, (input: never) => unknown> = {
	"sites/list": () => ({
		sites: [],
		cmsCustomDomainsEnabled: false,
		cmsSiteQuota: { used: 0, limit: 5 },
	}),
	"sites/getReconciliation": () => null,
	"userProfile/getMine": () => ({
		id: "local-owner",
		name: "Local Owner",
		email: "owner@localhost.invalid",
		avatarUrl: null,
		revision: 1,
		updatedAt: T0,
		welcomeCompleted: true,
	}),
	"userProfile/completeWelcome": () => ({ completed: true }),
	"mcpGovernance/listTenantToolPolicies": () => ({ items: localPolicyRows }),
	"mcpGovernance/listDeletedTenantPolicyFences": () => ({ items: [] }),
	"mcpGovernance/getOrganizationAutoApproval": () => localAutoApproval(),
	"governance/overview": () => ({
		organizationId: ORG_ID,
		generatedAt: T0,
		doctrine:
			"Each enforced cell names the code that checks it; gaps are named plainly.",
		decisionRights: [
			{
				domain: "architecture",
				title: "Architecture",
				question: "Who changes how tedis work?",
				controls: [
					{
						surface: "Skill revisions",
						decide: ["owner", "admin"],
						propose: ["tedi"],
						enforcedBy: "skill write permission check",
						status: "enforced",
						notes: null,
					},
				],
			},
			{
				domain: "investment",
				title: "Investment",
				question: "Who decides where AI spend goes?",
				controls: [
					{
						surface: "Model spend",
						decide: ["owner"],
						propose: [],
						enforcedBy: null,
						status: "ungoverned",
						notes: "No spend gate yet.",
					},
				],
			},
		],
		tedis: [],
		tediTotal: 0,
		tedisTruncated: false,
		orgSkillPortfolio: {
			totalSkills: 0,
			layers: {},
			healthyEnvelope: {},
			stagnation: false,
			stagnationKind: null,
		},
		orgScopedReviewFlaggedSkills: 0,
		pendingApprovalsTotal: 0,
		recentEvents: [],
		eventCoverage: { auditedActions: [], derived: [], notRecorded: [] },
	}),
	"mcpGovernance/setOrganizationAutoApproval": () => localAutoApproval(),
	"mcpGovernance/listMachinePolicyInventory": () => ({ items: [] }),
	"mcpGovernance/listMachineProviderProbes": () => ({ items: [] }),
	"mcpGovernance/listProviderIdentityProfiles": () => ({
		items: localProfileRows,
	}),
	"mcpGovernance/prepareTenantToolPolicy": () =>
		localPreparation({
			...localRawMount,
			accountRevisionDigest: LOCAL_POLICY_DIGEST,
		}),
	"mcpGovernance/prepareHybridTenantToolPolicy": () =>
		localPreparation({
			kind: "profile",
			mount: localProfileMount,
			profileId: LOCAL_POLICY_UUID,
			profileDigest: LOCAL_POLICY_DIGEST,
			actorUserId: "local-owner",
			accountRevisionDigest: LOCAL_POLICY_DIGEST,
		}),
	"mcpGovernance/prepareMachineTenantToolPolicy": () =>
		localPreparation({
			kind: "machine",
			mount: localProfileMount,
			profileId: LOCAL_POLICY_UUID,
			profileDigest: LOCAL_POLICY_DIGEST,
			ownerUserId: "local-owner",
			subject: {
				scope: "principal",
				principalId: "local-agent",
				mcpServerId: "local-server",
			},
			credentialScope: "tenant",
			accountRevisionDigest: LOCAL_POLICY_DIGEST,
		}),
	"mcpGovernance/prepareNativeRpcPolicy": () =>
		localPreparation({
			kind: "native_rpc",
			mount: {
				version: 1,
				organizationId: "local-org",
				rootAppId: "local-app",
				mountAppIds: ["local-app"],
				sourceAppId: "local-app",
				sourceToolRowId: "local-tool",
				sourceToolId: "edit",
				mountedToolId: "edit",
				transport: "rpc",
				endpoint: "local/edit",
				effectiveToolDigest: LOCAL_POLICY_DIGEST,
			},
			ownerUserId: "local-owner",
			subject: {
				scope: "principal",
				principalId: "local-agent",
				mcpServerId: "local-server",
			},
			reviewSessionId: "local-session",
			reviewClientRecordId: "local-client",
		}),
	"mcpGovernance/createTenantToolPolicy": (input: {
		policySet: typeof localPolicySet;
	}) => {
		const policy = {
			...localPolicy,
			policySet: input.policySet,
			predicate: input.policySet.rules[0]!.predicate,
			effect: input.policySet.rules[0]!.effect,
		};
		setLocalPolicyRows([policy]);
		return { policy };
	},
	"mcpGovernance/revokeTenantToolPolicy": () => {
		const policy = { ...localPolicy, revokedAt: T0 };
		setLocalPolicyRows([policy]);
		return { policy };
	},
	"mcpGovernance/prepareProviderIdentityProfile": () => ({
		preparationId: LOCAL_POLICY_UUID,
		mount: localProfile.mount,
		probeMount: localProfile.probeMount,
		profile: localProbe,
		profileDigest: LOCAL_POLICY_DIGEST,
		expiresAt: localPolicyExpiry,
	}),
	"mcpGovernance/createProviderIdentityProfile": () => {
		setLocalProfileRows([localProfile]);
		return { profile: localProfile };
	},
	"mcpGovernance/revokeProviderIdentityProfile": () => {
		const profile = { ...localProfile, revokedAt: T0 };
		setLocalProfileRows([profile]);
		return { profile };
	},
	"mcpGovernance/probeProviderIdentityProfile": () => ({
		resultReceiptId: LOCAL_POLICY_UUID,
	}),
	"mcpGovernance/setActionTypeOptIn": (input: {
		actionType: string;
		enabled: boolean;
	}) => ({ actionType: input.actionType, enabled: input.enabled, optIn: null }),
	"support/mine": () => ({ items: [], canReview: false }),

	// --- team ---
	"members/listMembers": (input: Pagination | undefined) =>
		paginate(
			TEAM_MEMBERS.map((member) =>
				localSuspendedAgentSeats.has(member.id)
					? { ...member, status: "deactivated" as const }
					: member,
			),
			input,
		),
	"members/getMember": (input: {
		organizationId: string;
		memberId: string;
	}) => {
		const member = TEAM_MEMBERS.find(
			(row) =>
				row.id === input.memberId &&
				row.organizationId === input.organizationId,
		);
		if (!member) throw new RpcError("NOT_FOUND", "Member not found");
		return { data: member };
	},
	// A sample of the real catalog; the Vite config loads these fixtures in
	// Node, which cannot import the shared scope catalog.
	"members/listCapabilityScopes": () => ({
		data: [
			["mcp:tedis.read", "See your tedis."],
			["mcp:tedis.write", "Create and update tedis."],
			["mcp:apps.read", "See apps and their tools."],
			["mcp:apps.write", "Add and set up apps."],
			["mcp:work.read", "See tasks and their history."],
			["mcp:work.write", "Create and change tasks."],
			["mcp:work.admin", "Accept, cancel and finish tasks."],
			["mcp:settings.admin", "Manage organization settings and members."],
		].map(([scope = "", description = ""]) => ({
			scope,
			label: scope.replace("mcp:", "").replace(".", " "),
			description,
			humanOnly: scope.startsWith("mcp:settings."),
		})),
	}),
	"members/suspendAgentSeat": (input: {
		organizationId: string;
		memberId: string;
	}) => {
		const member = TEAM_MEMBERS.find(
			(row) =>
				row.id === input.memberId &&
				row.organizationId === input.organizationId,
		);
		if (
			!member ||
			!("kind" in member) ||
			member.kind !== "browser_agent" ||
			member.role !== "member"
		)
			throw new RpcError(
				"FORBIDDEN",
				"No browser agent seat managed by this person",
			);
		localSuspendedAgentSeats.add(member.id);
		return { data: { ...member, status: "deactivated" as const } };
	},
	// The admission gate the budget-pause surface reads: an active entitlement
	// with a daily token/spend policy, which is exactly what makes a background
	// schedule's fire get denied without any run ever failing.
	"runtimeEntitlements/get": () => ({
		entitlement: {
			planKey: "growth",
			planName: "Growth",
			maxTedis: 5,
			status: "active" as const,
			periodStart: "2026-08-01T00:00:00.000Z",
			periodEnd: "2026-09-01T00:00:00.000Z",
			active: true,
			settlementMode: "managed" as const,
			source: "managed-plan" as const,
			version: 4,
		},
		modelPolicy: {
			allowedModelTiers: ["economy" as const, "balanced" as const],
		},
	}),

	// --- launcher / apps ---
	// Fixture mode never provisions a real browser subscription.
	"browserSignIns/list": () => [],
	"webPush/getStatus": () => ({
		enabled: false,
		publicKey: null,
		preferences: {
			mutedProjectIds: state.pushMutedProjectIds,
			mutedWorkspaceIds: state.pushMutedWorkspaceIds,
			mutedWorkspaceUntil: state.pushMutedWorkspaceUntil,
		},
	}),
	"webPush/subscribe": () => ({ enabled: false }),
	"webPush/unsubscribe": () => ({ ok: true }),
	"webPush/sendTest": () => ({ delivered: 0 }),
	"webPush/setVisibility": () => ({ ok: true }),
	"webPush/setPreferences": (input: {
		mutedProjectIds: string[];
		mutedWorkspaceIds?: string[];
		mutedWorkspaceUntil?: Record<string, string>;
	}) => {
		state.pushMutedProjectIds = input.mutedProjectIds;
		if (input.mutedWorkspaceIds !== undefined)
			state.pushMutedWorkspaceIds = input.mutedWorkspaceIds;
		if (input.mutedWorkspaceUntil !== undefined)
			state.pushMutedWorkspaceUntil = input.mutedWorkspaceUntil;
		return {
			mutedProjectIds: state.pushMutedProjectIds,
			mutedWorkspaceIds: state.pushMutedWorkspaceIds,
			mutedWorkspaceUntil: state.pushMutedWorkspaceUntil,
		};
	},
	// --- per-user OS settings ---
	// Unset reads report the platform defaults at revision 0 so the surface can
	// tell "never saved" from "saved with default values"; the write is a real
	// compare-and-swap, so a stale revision 409s here exactly as it does in D1.
	"userSettings/getPreferences": () =>
		state.userPreferences
			? {
					preferences: state.userPreferences.value,
					source: "stored" as const,
					revision: state.userPreferences.revision,
					updatedAt: state.userPreferences.updatedAt,
				}
			: {
					preferences: DEFAULT_LOCAL_PREFERENCES,
					source: "default" as const,
					revision: 0,
					updatedAt: null,
				},
	"userSettings/getPriorities": () => ({
		text: "Finish the pilot with the first three customers\nHire a support lead",
		confirmedAt: "2026-07-10T09:00:00.000Z",
		revision: 1,
	}),
	"userSettings/savePriorities": (input: { text: string }) => ({
		text: input.text,
		confirmedAt: input.text ? new Date().toISOString() : null,
		revision: 2,
	}),
	"userSettings/updatePreferences": (input: {
		preferences: OsUserPreferences;
		expectedRevision: number;
	}) => {
		const current = state.userPreferences?.revision ?? 0;
		if (input.expectedRevision !== current) {
			throw new RpcError(
				"CONFLICT",
				"Preference revision compare-and-swap lost against a concurrent write",
				{
					expectedRevision: input.expectedRevision,
					currentRevision: state.userPreferences?.revision ?? null,
				},
			);
		}
		state.userPreferences = {
			value: input.preferences,
			revision: current + 1,
			updatedAt: now(),
		};
		return {
			preferences: state.userPreferences.value,
			source: "stored" as const,
			revision: state.userPreferences.revision,
			updatedAt: state.userPreferences.updatedAt,
		};
	},
	"userSettings/getContext": () => ({
		organization: {
			id: ORG_ID,
			name: ORG_MEMBERSHIP.organizationName,
			slug: ORG_MEMBERSHIP.organizationSlug,
			type: ORG_MEMBERSHIP.organizationType,
			descopeTenantId: state.organization.descopeTenantId,
			logoUrl: ORG_MEMBERSHIP.organizationLogoUrl,
			appearance: state.organization.metadata?.osTheme ?? null,
		},
		authority: {
			authType: "user" as const,
			role: ORG_MEMBERSHIP.member.role,
			// The owner grant from ROLE_PERMISSION_GRANTS, so the local lane shows
			// the same authority the real projection computes for an owner.
			permissions: [
				"apps:read",
				"tedis:read",
				"team:read",
				"analytics:read",
				"apps:create",
				"apps:update",
				"apps:delete",
				"tedis:create",
				"tedis:update",
				"tedis:delete",
				"secrets:manage",
				"integrations:manage",
				"api_keys:manage",
				"team:manage",
				"billing:read",
				"settings:manage",
				"os:read",
				"os:author",
				"os:run",
				"os:publish",
				"os:approve",
				"os:admin",
				"billing:manage",
			] as const,
			machineScopes: [],
			crossTenantOverrideActive: false,
		},
		purpose: {
			access: "granted" as const,
			charter: {
				id: fid("95", 1),
				version: 3,
				status: "active" as const,
				activatedAt: T1,
				reviewCadenceDays: 30,
				reviewDueAt: new Date(Date.parse(T1) + 30 * 86_400_000).toISOString(),
			},
		},
	}),
	"userSettings/getBrowserMcpAuthorization": () => ({
		policyVersion: 1 as const,
		scopes: [
			"mcp:tedis.read",
			"mcp:tedis.write",
			"mcp:apps.read",
			"mcp:apps.write",
			"mcp:memory.read",
			"mcp:memory.write",
			"mcp:memory.admin",
			"mcp:skills.read",
			"mcp:skills.write",
			"mcp:content.read",
			"mcp:content.write",
			"mcp:catalog.read",
			"mcp:catalog.write",
			"mcp:observe.read",
			"mcp:messaging.read",
			"mcp:messaging.write",
			"mcp:settings.read",
			"mcp:settings.write",
			"mcp:settings.admin",
			"mcp:work.read",
			"mcp:work.write",
			"mcp:work.admin",
		],
	}),
	"organizations/list": (input: Pagination) =>
		paginate(
			[
				{
					id: ORG_ID,
					name: ORG_MEMBERSHIP.organizationName,
					slug: ORG_MEMBERSHIP.organizationSlug,
				},
				{ id: fid("0a", 2), name: "Harbor Bakery", slug: "harbor-bakery" },
				{ id: fid("0a", 3), name: "Northwind Legal", slug: "northwind-legal" },
			].map((organization) => ({
				...organization,
				type: "organization" as const,
				logoUrl: null,
				appsCount: 0,
				createdAt: T0,
			})),
			input,
		),
	"organizations/listAllMine": () => paginate([ORG_MEMBERSHIP]),
	"organizations/listOsMine": () =>
		paginate([
			{
				organizationId: ORG_MEMBERSHIP.organizationId,
				organizationName: ORG_MEMBERSHIP.organizationName,
				organizationSlug: ORG_MEMBERSHIP.organizationSlug,
				organizationLogoUrl: ORG_MEMBERSHIP.organizationLogoUrl,
			},
		]),
	"organizations/getMyOrganization": () => ({
		organization: state.organization,
		member: ORG_MEMBERSHIP.member,
		created: { organization: false, member: false },
	}),
	"organizations/getCustomDomain": () => localCustomDomain,
	"routingMode/get": () => sampleRouting,
	"routingMode/history": (
		input: z.input<typeof RoutingHistoryInputSchema>,
	): RoutingHistoryResult => {
		const rows = sampleRouting.recentPicks.flatMap((pick, index) => {
			const decider = index === 0 ? "Clef" : "Jev";
			if (
				(input.workItemId && input.workItemId !== pick.workItemId) ||
				(input.decider && input.decider !== decider) ||
				(input.status && input.status !== pick.status) ||
				(input.since && pick.at < input.since) ||
				(input.until && pick.at >= input.until) ||
				(input.cursor && pick.at >= input.cursor.at)
			)
				return [];
			const row = {
				...pick,
				decider,
				workVersion: 1,
				// The Jev sample shows a shortlist narrower than the runner's menu.
				detail:
					decider === "Jev"
						? {
								selectedModel: "codex/sample-frontier",
								effort: "high",
								chosenKey: "codex.0",
								afterAttemptId: null,
								scoring: null,
								probabilities: { "codex.0": 0.81 },
								jev: {
									called: true,
									shortlist: [
										{
											key: "codex.0",
											executor: "codex",
											model: "codex/sample-frontier",
											effort: "high",
										},
									],
								},
								menu: pick.offered.map((executor) => ({
									executor,
									routes: [],
								})),
							}
						: null,
				attempts: [],
			} satisfies Omit<RoutingHistoryResult["data"][number], "repeatCount">;
			return index === 0 && !input.collapse
				? [
						{ ...row, repeatCount: 1 },
						{
							...row,
							id: "pick-1-before",
							at: "2026-11-30T08:39:00.000Z",
							repeatCount: 1,
						},
					]
				: [{ ...row, repeatCount: index === 0 ? 2 : 1 }];
		});
		const limit = input.limit ?? 20;
		const last = rows.length > limit ? rows[limit - 1] : undefined;
		return {
			data: rows.slice(0, limit),
			nextCursor: last ? { at: last.at, id: last.id } : null,
		};
	},
	"routingMode/set": (input: SetRoutingModeInput) => setSampleRouting(input),
	"routingMode/resolve": () => sampleRouting.organization,
	"routingMode/getProfile": (input: RoutingProfileTarget) =>
		sampleProfile(input),
	"routingMode/setProfile": (input: SetRoutingProfileInput) => {
		sampleProfilePatches.set(sampleProfileKey(input), input.patch);
		return sampleProfile(input);
	},
	// Sample data never checks DNS: a domain stays pending until it is removed.
	"organizations/beginCustomDomain": (input: { hostname: string }) => {
		const hostname = input.hostname.trim().toLowerCase();
		const txtName = `_tedix-challenge.${hostname}`;
		const txtValue = "tedix-verify-sample";
		const cnameTarget = "sites.tedix.example";
		setLocalCustomDomain({
			claimId: crypto.randomUUID(),
			hostname,
			status: "pending",
			txtName,
			txtValue,
			cnameTarget,
			expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
			validationRecords: [
				{ type: "TXT", name: txtName, value: txtValue },
				{ type: "CNAME", name: hostname, value: cnameTarget },
			],
		});
		return localCustomDomain;
	},
	"organizations/verifyCustomDomain": (input: { claimId: string }) => {
		if (localCustomDomain?.claimId !== input.claimId)
			throw new RpcError("NOT_FOUND", "Domain not found");
		return localCustomDomain;
	},
	"organizations/removeCustomDomain": (input: { claimId: string }) => {
		if (localCustomDomain?.claimId === input.claimId)
			setLocalCustomDomain(null);
		return { success: true };
	},
	"organizations/get": (input: { organizationId: string }) => {
		if (input.organizationId !== ORG_ID)
			throw new RpcError("NOT_FOUND", "Organization not found");
		return state.organization;
	},
	"organizations/getFeatures": (input: { organizationId: string }) => {
		if (input.organizationId !== ORG_ID)
			throw new RpcError("NOT_FOUND", "Organization not found");
		return state.organization.features ?? {};
	},
	// Two fictional outside apps: a CIMD client people connected and an
	// unlisted dynamically registered one the policy recorded.
	"organizations/listInboundClientInventory": (input: {
		organizationId: string;
	}) => {
		if (input.organizationId !== ORG_ID)
			throw new RpcError("NOT_FOUND", "Organization not found");
		const policy = state.organization.metadata?.mcpInboundClientPolicy ?? null;
		const judge = (mcpServerId: string, clientId: string) => {
			const listed = (policy?.entries ?? []).some(
				(entry) =>
					entry.mcpServerId === mcpServerId &&
					entry.clientId === clientId &&
					(!entry.expiresAt || Date.parse(entry.expiresAt) > Date.now()),
			);
			return {
				listed,
				allowedNow: !policy || policy.mode === "audit" || listed,
			};
		};
		return {
			policy,
			policyInvalid: false,
			items: [
				{
					mcpServerId: "fixture-mcp-server",
					serverSlug: "solstice",
					clientId: "https://agent-host.example/oauth/client.json",
					clientName: "Agent Host",
					clientKind: "cimd" as const,
					connectedPeople: 3,
					lastGrantedAt: T4,
					lastAttempt: {
						stage: "consent" as const,
						mode: "none" as const,
						allowed: true,
						at: T4,
						attempts: 4,
						denied: 0,
					},
					...judge(
						"fixture-mcp-server",
						"https://agent-host.example/oauth/client.json",
					),
				},
				{
					mcpServerId: "fixture-mcp-server",
					serverSlug: "solstice",
					clientId: "dcr-fixture-client-7",
					clientName: "Notes Helper",
					clientKind: "opaque" as const,
					connectedPeople: 0,
					lastGrantedAt: null,
					lastAttempt: {
						stage: "grant" as const,
						mode: "audit" as const,
						allowed: true,
						at: T3,
						attempts: 2,
						denied: 0,
					},
					...judge("fixture-mcp-server", "dcr-fixture-client-7"),
				},
			],
		};
	},
	"organizations/update": (input: {
		organizationId: string;
		name?: string;
		slug?: string;
		logoUrl?: string | null;
		description?: string | null;
		metadata?: Organization["metadata"];
	}) => {
		if (input.organizationId !== ORG_ID)
			throw new RpcError("NOT_FOUND", "Organization not found");
		state.organization = {
			...state.organization,
			...(input.name !== undefined ? { name: input.name } : {}),
			...(input.slug !== undefined ? { slug: input.slug } : {}),
			...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl } : {}),
			...(input.description !== undefined
				? { description: input.description }
				: {}),
			...(input.metadata !== undefined
				? {
						metadata: {
							...state.organization.metadata,
							...input.metadata,
						},
					}
				: {}),
			updatedAt: now(),
		};
		return state.organization;
	},
	"organizations/listApiKeys": (
		input: Pagination & { organizationId: string },
	) => paginate(localApiKeys, input),
	"organizations/deleteApiKey": (input: {
		organizationId: string;
		keyId: string;
	}) => {
		const index = localApiKeys.findIndex((key) => key.id === input.keyId);
		if (input.organizationId !== ORG_ID || index < 0)
			throw new RpcError("NOT_FOUND", "API key not found");
		localApiKeys.splice(index, 1);
		return { success: true as const };
	},
	// One key overdue for rotation so the admin banner has something to say.
	"organizations/getExpiringKeys": () => ({
		data:
			localApiKeys.length === 0
				? []
				: [
						{
							...localApiKeys[0]!,
							warningType: "rotation_overdue" as const,
						},
					],
	}),
};
