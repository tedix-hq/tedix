import type { WorkItemExecutionPreflight } from "@tedix/api-contract/schemas/work-execution";
import { WorkItemCapabilityBundleSchema } from "@tedix/api-contract/schemas/work-execution";
import { resolveExecutionRequirement } from "@tedix/api-contract/utils/execution-requirement";
import type { DbClient } from "@tedix/db/client";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import {
	getPolicyPackById,
	getRuntimeProfileById,
	getSystemDefaultPolicyPack,
	getSystemDefaultRuntimeProfile,
} from "@tedix/db/queries/control-plane/definitions";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { getToolByAppAndToolIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { getTediCapabilityCards } from "../rpc/routers/kernel/tedi-capabilities";
import { deriveRequiresApproval } from "../rpc/routers/kernel/tedi-delegation-policy";
import { resolveConnectionAvailability } from "./connection-availability";
import {
	blockedResult,
	checkTediExecution,
	checkTool,
} from "./work-item-execution-preflight-checks";

/**
 * The exact Work Item fields the preflight reads. Governed gadget dispatch
 * reuses the machinery with a synthetic subject (its capability bundle derived
 * from the gadget manifest), so the input is this narrow Pick rather than a
 * full row.
 */
export type ExecutionPreflightSubject = Pick<
	WorkItem,
	"id" | "orgId" | "metadata" | "accountableOwnerId" | "accountableOwnerType"
>;

/** Read-only, org-scoped pre-dispatch resolution. It never mints authority. */
export async function resolveWorkItemExecutionPreflight(input: {
	db: DbClient;
	env: CloudflareEnv;
	workItem: ExecutionPreflightSubject;
	now?: string;
}): Promise<WorkItemExecutionPreflight> {
	const resolvedAt = input.now ?? new Date().toISOString();
	const parsed = WorkItemCapabilityBundleSchema.safeParse(
		input.workItem.metadata?.capabilityBundle,
	);
	if (!parsed.success) {
		const configured = input.workItem.metadata?.capabilityBundle !== undefined;
		const reason = configured
			? "capability bundle metadata is invalid"
			: "this Work Item has no capability bundle";
		return blockedResult({
			workItemId: input.workItem.id,
			manifest: null,
			decisions: [
				{
					kind: "assignment",
					subject: "capability_bundle",
					verdict: configured ? "denied" : "not_required",
					reason,
				},
			],
			resolvedAt,
			blockingReasons: configured ? [reason] : [],
			status: configured ? "blocked" : "not_configured",
		});
	}
	const manifest = parsed.data;
	const executionRequirement = resolveExecutionRequirement(manifest);
	const targetTediId =
		manifest.targetTediId ??
		(input.workItem.accountableOwnerType === "tedi"
			? input.workItem.accountableOwnerId
			: null);
	if (!targetTediId) {
		const reason = "capability preflight requires a target or assigned tedi";
		return blockedResult({
			workItemId: input.workItem.id,
			manifest,
			decisions: [
				{
					kind: "assignment",
					subject: "target_tedi",
					verdict: "missing",
					reason,
				},
			],
			resolvedAt,
			blockingReasons: [reason],
		});
	}

	const tedi = await getTediById(input.db, targetTediId);
	if (!tedi || tedi.organizationId !== input.workItem.orgId) {
		const reason = "the selected tedi does not exist in this organization";
		return blockedResult({
			workItemId: input.workItem.id,
			manifest,
			decisions: [
				{
					kind: "assignment",
					subject: targetTediId,
					verdict: "denied",
					reason,
				},
			],
			resolvedAt,
			blockingReasons: [reason],
		});
	}

	// Match the runtime: absent pins select system defaults; dangling pins fail.
	const [runtimeProfile, policyPack, capabilityCards] = await Promise.all([
		tedi.runtimeProfileId
			? getRuntimeProfileById(input.db, tedi.runtimeProfileId)
			: getSystemDefaultRuntimeProfile(input.db),
		tedi.policyPackId
			? getPolicyPackById(input.db, tedi.policyPackId)
			: getSystemDefaultPolicyPack(input.db),
		getTediCapabilityCards(input.db, input.workItem.orgId),
	]);
	const card = capabilityCards.find(
		(candidate) => candidate.tediId === tedi.id,
	);
	const requiresApproval = deriveRequiresApproval(
		policyPack?.definition,
		tedi.governanceOverride,
	);
	const { decisions, blockingReasons } = checkTediExecution({
		tedi,
		card,
		runtimeProfile,
		policyPack,
		requiresApproval,
		manifest,
		executionRequirement,
	});

	for (const requirement of manifest.tools) {
		const subject = `${requirement.appSlug}:${requirement.toolId}`;
		const app = await getAppBySlugForOrg(
			input.db,
			requirement.appSlug,
			input.workItem.orgId,
		);
		if (!app || !card?.apps.includes(requirement.appSlug)) {
			const reason = app
				? `app ${requirement.appSlug} is not in the tedi's config-driven assignment projection`
				: `app ${requirement.appSlug} does not exist in this organization`;
			decisions.push({
				kind: "app_assignment",
				subject: requirement.appSlug,
				verdict: app ? "denied" : "missing",
				reason,
			});
			blockingReasons.push(reason);
			continue;
		}
		decisions.push({
			kind: "app_assignment",
			subject: requirement.appSlug,
			verdict: "allowed",
			reason:
				"the app is present in the tedi's config-driven assignment projection",
		});
		const tool = await getToolByAppAndToolIdForOrganization(input.db, {
			organizationId: input.workItem.orgId,
			appId: app.id,
			toolId: requirement.toolId,
		});
		const decision = checkTool(subject, tool, requiresApproval);
		decisions.push(decision);
		if (decision.verdict === "denied" || decision.verdict === "missing") {
			blockingReasons.push(decision.reason);
		}
	}

	// Any unresolved connection blocks dispatch, including one awaiting consent.
	for (const requirement of manifest.connections) {
		const connection = await resolveConnectionAvailability({
			db: input.db,
			env: input.env,
			organizationId: input.workItem.orgId,
			ownerUserId: tedi.ownerUserId,
			providerId: requirement.providerId,
			tokenScope: requirement.tokenScope,
			scopes: requirement.scopes,
		});
		decisions.push({
			kind: "connection",
			subject: requirement.providerId,
			verdict: connection.connected ? "allowed" : "missing",
			reason: connection.reason,
		});
		if (!connection.connected) blockingReasons.push(connection.reason);
	}

	const uniqueBlockingReasons = [...new Set(blockingReasons)];
	const hasApproval = decisions.some(
		(decision) => decision.verdict === "approval_required",
	);
	const status =
		uniqueBlockingReasons.length > 0
			? "blocked"
			: hasApproval
				? "needs_approval"
				: "ready";
	return {
		workItemId: input.workItem.id,
		status,
		dispatchAllowed: status === "ready",
		manifest,
		targetTedi: {
			id: tedi.id,
			slug: tedi.slug,
			name: tedi.displayName || tedi.name || tedi.slug,
		},
		runtimeProfile: runtimeProfile
			? {
					id: runtimeProfile.id,
					slug: runtimeProfile.slug,
					name: runtimeProfile.name,
					status: runtimeProfile.status,
				}
			: null,
		policyPack: policyPack
			? {
					id: policyPack.id,
					slug: policyPack.slug,
					name: policyPack.name,
					status: policyPack.status,
					requiresApproval,
				}
			: null,
		executionRequirement,
		decisions,
		blockingReasons: uniqueBlockingReasons,
		resolvedAt,
	};
}
