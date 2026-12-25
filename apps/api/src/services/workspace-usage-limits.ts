import { call, ORPCError } from "@orpc/server";
import {
	WorkspaceUsageLimitsInputSchema,
	type WorkspaceUsageLimitsResult,
} from "@tedix/api-contract/schemas/billing-usage-limits";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { workspaceSenderContext } from "./workspace-sender";

const refused = (message: string): WorkspaceUsageLimitsResult => ({
	status: "refused",
	message,
});

/**
 * Usage > Limits for the person who sent a workspace chat turn. Called only by
 * the dedicated WorkerEntrypoint. The store asserts who sent the turn; their
 * membership and billing access in the workspace's organization are read live
 * here, by the same procedure and guard the Usage page's readers pass.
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
	try {
		const { getUsageLimitsContract } =
			await import("../rpc/routers/billing/usage-limits");
		return {
			status: "limits",
			limits: await call(getUsageLimitsContract, undefined, {
				context: sender.context,
			}),
		};
	} catch (error) {
		if (error instanceof ORPCError && error.code === "FORBIDDEN")
			return refused(
				"The person who sent this message does not have billing access (billing:read) in this organization, so plan limits were not read. An organization owner can open Usage > Limits or give them access.",
			);
		console.warn({
			component: "workspace_usage_limits",
			exception: safeExceptionTopology(error),
		});
		return refused("Plan limits could not be read right now. Try again.");
	}
}
