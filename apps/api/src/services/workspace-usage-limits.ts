import {
	WorkspaceUsageLimitsInputSchema,
	type WorkspaceUsageLimitsResult,
} from "@tedix/api-contract/schemas/billing-usage-limits";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { userHoldsPermission } from "../rpc/orpc-authorization";
import { workspaceSenderContext } from "./workspace-sender";

const refused = (message: string): WorkspaceUsageLimitsResult => ({
	status: "refused",
	message,
});

/**
 * Whether the person who sent a workspace chat turn may open Usage > Limits.
 * Called only by the dedicated WorkerEntrypoint. The store asserts who sent
 * the turn; their membership and billing access in the workspace's
 * organization are read live here. The figures themselves are never read: a
 * chat keeps what it is given, and people without billing access may open it.
 */
export async function readWorkspaceUsageLimits(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceUsageLimitsResult> {
	const parsed = WorkspaceUsageLimitsInputSchema.safeParse(input);
	if (!parsed.success) return refused("The plan limits request is invalid.");
	const sender = await workspaceSenderContext(
		env,
		parsed.data,
		"workspace-usage-limits",
	).catch((error: unknown) => {
		console.warn({
			component: "workspace_usage_limits",
			exception: safeExceptionTopology(error),
		});
		return null;
	});
	if (!sender)
		return refused(
			"Plan limits need an active member of this workspace's organization. Nothing was read.",
		);
	return userHoldsPermission(sender.context, "billing:read")
		? { status: "available" }
		: refused(
				"The person who sent this message does not have billing access (billing:read) in this organization. An organization owner can open Usage > Limits or give them access.",
			);
}
