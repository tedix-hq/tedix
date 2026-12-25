import type {
	WorkspaceUsageLimitsInput,
	WorkspaceUsageLimitsResult,
} from "@tedix/api-contract/schemas/billing-usage-limits";
import { BILLING_FIGURES_PATH } from "@tedix/api-contract/utils/billing-figure-tools";
import { CallNotApplied } from "./call-failure";

export const USAGE_UNAVAILABLE =
	"Plan limits can be opened only for a signed-in person with billing access who sent the turn themself. Scheduled turns and turns a tedi, an app or a share link started have none.";

/** What a chat gets instead of figures; a chat can be shared at any time. */
export interface UsageLimitsLink {
	url: string;
	message: string;
}

export interface UsageService {
	readUsageLimits(
		input: WorkspaceUsageLimitsInput,
	): Promise<WorkspaceUsageLimitsResult>;
}

/**
 * The API checks the sender's membership and billing access on every call.
 * The link is written here, so nothing else in its reply can reach the chat.
 */
export async function readUsageLimits(
	api: UsageService,
	input: WorkspaceUsageLimitsInput,
): Promise<UsageLimitsLink> {
	const result = await api.readUsageLimits(input);
	if (result.status === "refused") throw new CallNotApplied(result.message);
	return {
		url: BILLING_FIGURES_PATH,
		message:
			"The person can see the figures on the Limits tab of this page. They are not given to chats, because other people can open a chat.",
	};
}
