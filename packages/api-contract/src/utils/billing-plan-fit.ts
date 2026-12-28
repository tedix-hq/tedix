import type { BillingCatalogPlan } from "../schemas/billing";

export function billingPlanFitReasons(
	{
		name,
		pricing,
	}: {
		name: string;
		pricing: Pick<
			BillingCatalogPlan["pricing"],
			"maxBuilderSeats" | "maxActiveAgents"
		>;
	},
	{
		builders,
		activeAgents,
	}: { builders: number | undefined; activeAgents: number },
): string[] {
	const reasons: string[] = [];
	const { maxBuilderSeats, maxActiveAgents } = pricing;
	if (
		builders !== undefined &&
		maxBuilderSeats !== null &&
		builders > maxBuilderSeats
	) {
		reasons.push(
			`Your organization has ${builders} ${builders === 1 ? "builder" : "builders"}; ${name} allows up to ${maxBuilderSeats}.`,
		);
	}
	if (maxActiveAgents !== null && activeAgents > maxActiveAgents) {
		reasons.push(
			`Your organization has ${activeAgents} active ${activeAgents === 1 ? "agent" : "agents"} this billing period; ${name} allows up to ${maxActiveAgents}.`,
		);
	}
	return reasons;
}
