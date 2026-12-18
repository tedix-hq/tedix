import { LaneExecutionPolicySchema } from "@tedix/api-contract/schemas/lane-execution";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { requireOwnerAdminWorkItemAuthor } from "./access-guards";

/**
 * `metadata.laneExecution` sets a Work Item's attempt, delegation and budget
 * limits, which admission trusts. Only a directly signed-in owner or admin may
 * supply it, and only as a valid policy; an agent acting through an owner's
 * session is refused too.
 */
export async function assertOwnerSetLaneExecution(
	context: BaseContext,
	orgId: string,
	metadata: Record<string, unknown> | null | undefined,
	controls?: {
		delegationDepth?: number | null;
		maxAttempts?: number | null;
		budgetShareMicros?: number | null;
	},
): Promise<void> {
	if (metadata?.childDelegation !== undefined)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Child delegation authority is set by the server",
		);
	if (
		metadata?.laneExecution === undefined &&
		controls?.delegationDepth === undefined &&
		controls?.maxAttempts === undefined &&
		controls?.budgetShareMicros === undefined
	)
		return;
	const action = "Setting a Work Item's lane execution policy";
	if (
		context.authType !== "user" ||
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.externalAgentSessionId ||
		context.ownerHostSessionId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			`${action} requires a signed-in organization owner or admin, not an agent session`,
		);
	await requireOwnerAdminWorkItemAuthor(context, orgId, action);
	if (
		metadata?.laneExecution !== undefined &&
		!LaneExecutionPolicySchema.safeParse(metadata.laneExecution).success
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"metadata.laneExecution is not a valid lane execution policy",
		);
}

/**
 * Auth types that affirmatively prove a human operator or an operator-issued
 * key, mirroring `CAPABILITY_MUTATION_TRUSTED_AUTH_TYPES` in `tedis/crud.ts`.
 * Every other value — including `undefined` — is untrusted for this class of
 * decision regardless of the caller's own granted scopes.
 */
const RISK_LEVEL_TRUSTED_AUTH_TYPES = new Set(["user", "apikey"]);

/**
 * A Work Item's `riskLevel` decides whether admission needs an approval at all:
 * `requiredWorkAdmissionAuthorities` returns nothing below high/critical. The
 * schema defaults the field to `medium`, and creation used to forward whatever
 * the caller sent — so a scoped harness could declare its own work `low` and
 * admit it with no proposer/disposer pair ever existing. Lowering risk AFTER
 * creation was already human-only; setting it low AT creation was not, which
 * made "never lower risk to avoid admission" an honour system.
 *
 * Risk is therefore owner-held on the same terms as `budgets`: an untrusted
 * principal's value is discarded and the server default applies. This does not
 * make every agent-created item require an approval — medium-risk work still
 * self-admits by design — it removes the ability to DODGE one. Whenever an
 * approval is required, `'self approval is forbidden'` remains a D1 trigger.
 *
 * Returns `undefined` for an untrusted caller so the single default in
 * `createWorkItem` stays the one source of truth.
 */
export function ownerHeldRiskLevel<T>(
	authType: string | undefined,
	requested: T,
): T | undefined {
	return RISK_LEVEL_TRUSTED_AUTH_TYPES.has(String(authType ?? ""))
		? requested
		: undefined;
}
