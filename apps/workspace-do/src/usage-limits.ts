import type {
	UsageLimits,
	WorkspaceUsageLimitsInput,
	WorkspaceUsageLimitsResult,
} from "@tedix/api-contract/schemas/billing-usage-limits";
import { CallNotApplied } from "./call-failure";

export const USAGE_UNAVAILABLE =
	"Plan limits can be read only in a turn a signed-in person with billing access sent themself. They are not available to scheduled turns or to turns a tedi, an app or a share link started. Nothing was read.";

export interface UsageService {
	readUsageLimits(
		input: WorkspaceUsageLimitsInput,
	): Promise<WorkspaceUsageLimitsResult>;
}

/** The API checks the sender's membership and billing access on every call. */
export async function readUsageLimits(
	api: UsageService,
	input: WorkspaceUsageLimitsInput,
): Promise<UsageLimits> {
	const result = await api.readUsageLimits(input);
	if (result.status === "refused") throw new CallNotApplied(result.message);
	return result.limits;
}
