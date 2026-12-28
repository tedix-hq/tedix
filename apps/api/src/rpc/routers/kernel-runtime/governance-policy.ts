import { listOrganizationAutoApproval } from "@tedix/db/queries/mcp-auto-approval";
import { readDelegationAutonomyLessons } from "@tedix/db/queries/work-items/delegation-autonomy";
import { listKernelRuntimeRunMetadata } from "@tedix/db/queries/kernel-run-reads";
import { getActivePolicyPackDefinition } from "@tedix/db/queries/kernel-runtime-support";
import {
	type KernelGovernancePolicy,
	type OrganizationAutoApproval,
	parseKernelGovernancePolicy,
	PLATFORM_DEFAULT_AUTONOMY,
} from "@tedix/api-contract/utils/kernel-write-approval";
import type { BaseContext } from "../../orpc";
import { userHoldsPermission } from "../../orpc-authorization";

/**
 * Read the governance policy for an org from its first active policy pack.
 * Returns null when the organization saved neither a pack nor auto-approval
 * settings; the platform default then applies. A failed read is not "nothing
 * saved": the organization may have turned automatic approval off, so the
 * returned policy asks a person for every action.
 */
export async function readOrgGovernancePolicy(
	context: BaseContext,
	organizationId: string,
): Promise<KernelGovernancePolicy | null> {
	let definition: Awaited<ReturnType<typeof getActivePolicyPackDefinition>>;
	try {
		definition = await getActivePolicyPackDefinition(
			context.db,
			organizationId,
		);
	} catch {
		// The pack may also have switched saved approval rules off.
		return {
			platformAutonomy: false,
			autonomy: { ...PLATFORM_DEFAULT_AUTONOMY, askForClasses: ["*"] },
			writeTier: { autoApproveLowRisk: false },
		};
	}
	const policy = parseKernelGovernancePolicy(definition?.governancePolicy);
	let autoApproval: OrganizationAutoApproval;
	try {
		autoApproval = await listOrganizationAutoApproval(context.db, {
			organizationId,
		});
	} catch {
		policy.platformAutonomy = false;
		policy.autonomy = {
			...(policy.autonomy ?? PLATFORM_DEFAULT_AUTONOMY),
			askForClasses: ["*"],
		};
		return policy;
	}
	const customized =
		autoApproval.disabledGroups.length > 0 ||
		autoApproval.addedTools.length > 0 ||
		autoApproval.removedTools.length > 0;
	if (!definition) return customized ? { autoApproval } : null;
	if (customized) policy.autoApproval = autoApproval;
	if (policy.autonomy) {
		try {
			policy.autonomy.askForClasses = [
				...(policy.autonomy.askForClasses ?? []),
				...(await readDelegationAutonomyLessons(context.db, organizationId)),
			];
		} catch {
			policy.autonomy.askForClasses = ["*"];
		}
	}
	return policy;
}

/**
 * Read the conversation-scoped write pre-authorization allowlist (session
 * pre-auth) for a Home conversation. Source-of-truth is a JSON bag on the
 * conversation's most-recent kernel run metadata (`sessionWriteAllowlist`: an
 * array of `"app:tool"`/`"app:*"` entries) — no new schema, set by an operator
 * action on the conversation. Fail-soft: any read/parse issue yields `[]`, which
 * keeps the gate fail-closed (no session grants ⇒ writes stay human-gated unless
 * policy trusts them). Returns `null` when there is nothing to thread.
 */
export async function readSessionWriteAllowlist(
	context: BaseContext,
	input: {
		organizationId: string;
		conversationId: string;
	},
): Promise<string[] | null> {
	// Conversation access does not transfer an operator's standing write grants.
	if (
		context.authType === "user" &&
		!userHoldsPermission(context, "tedis:update")
	)
		return null;
	try {
		// Scan recent conversation runs (not just the single latest — the current
		// turn's run is inserted persist-first and carries no grant) for the most
		// recent run that pins a `sessionWriteAllowlist`. Most runs lack it, so the
		// scan finds the operator's grant rather than shadowing it.
		const rows = await listKernelRuntimeRunMetadata(context.db, {
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			limit: 20,
		});
		for (const row of rows) {
			const raw = (row.metadata as Record<string, unknown> | null)
				?.sessionWriteAllowlist;
			if (!Array.isArray(raw)) continue;
			const allowlist = raw
				.filter((value): value is string => typeof value === "string")
				.map((value) => value.trim())
				.filter((value) => value.length > 0)
				.slice(0, 50);
			if (allowlist.length > 0) return allowlist;
		}
		return null;
	} catch {
		return null;
	}
}
