/**
 * Reads whose result is billing figures: spend, credits, usage and plan
 * limits. Their results never enter a transcript other people can open. The
 * API refuses them to every agent; these names let a caller say so first.
 */

/** Where a person with billing access reads the figures. */
export const BILLING_FIGURES_PATH = "/usage";

const FIGURE_ENDPOINT =
	/^(?:billing|orgUsage|mcpPayments|tediUsage)\/|^dispatcherHealth\/(?:list|getRunnerPolicy|listRunnerPolicyRevisions|getProviderKeySpend)$|^osCompute\/posture$|\/(?:conversationCharges|readConversationCharges)$/;
/** The public price list, the same for every organization. */
const PRICE_LIST_ENDPOINTS = ["billing/listPlans", "billing/listTopUpPacks"];

export function endpointReturnsBillingFigures(endpoint: unknown): boolean {
	return (
		typeof endpoint === "string" &&
		FIGURE_ENDPOINT.test(endpoint) &&
		!PRICE_LIST_ENDPOINTS.includes(endpoint)
	);
}

/** Reads behind a wider scope than billing, listed after the first release. */
export const WIDER_SCOPE_FIGURE_TOOLS = [
	"get_call_costs",
	"get_credit_runs",
	"get_my_credits",
	"get_os_compute_posture",
	"get_tedi_credits",
	"get_tedi_usage",
	"get_weekly_usage",
	"get_workspace_conversation_charges",
	"read_conversation_charges",
] as const;

export const BILLING_FIGURE_TOOLS = [
	...WIDER_SCOPE_FIGURE_TOOLS,
	"get_agent_usage",
	"get_billing_ledger",
	"get_billing_overview",
	"get_cloudflare_usage",
	"get_cost_drilldown",
	"get_daily_usage",
	"get_org_usage",
	"get_payment_details",
	"get_provider_key_spend",
	"get_usage_limits",
	"list_historical_exposures",
	"list_invoices",
	"list_top_up_purchases",
	"list_usage_resets",
] as const;

/**
 * `tedix usage` sends this when a person runs it in their own terminal. The
 * gateway drops it unless the request carries that person's CLI sign-in, and
 * passes it on only for the reads below. It never widens what the person may
 * read: the API still checks their billing access.
 */
export const PERSON_TERMINAL_HEADER = "X-Tedix-Person-Terminal";

const TERMINAL_USAGE_ENDPOINTS = new Set([
	"billing/getAgentUsage",
	"billing/getDailyUsage",
	"orgUsage/getBillingLedger",
	"orgUsage/getCostDrilldown",
	"orgUsage/getOrgUsage",
]);

/** The billing reads behind `tedix usage`. */
export function isTerminalUsageEndpoint(endpoint: string): boolean {
	return TERMINAL_USAGE_ENDPOINTS.has(endpoint);
}

/** Matches a tool by its own name, with or without its group's prefix. */
export function toolReturnsBillingFigures(tool: string): boolean {
	const name = tool.split(/\.|__/).at(-1);
	return BILLING_FIGURE_TOOLS.some((candidate) => candidate === name);
}
