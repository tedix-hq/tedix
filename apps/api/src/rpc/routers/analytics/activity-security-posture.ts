import type { ActivityItem } from "@tedix/api-contract/schemas/execution-drilldown-schemas";
import type { ActivityReviewGroup } from "@tedix/api-contract/schemas/tedi-observability-schemas";

export function buildSecurityPosture(
	items: ActivityItem[],
): ActivityReviewGroup["securityPosture"] {
	const deniedEvents = items.filter(
		(item) => item.securityDecision.disposition === "denied",
	).length;
	const executedEvents = items.length - deniedEvents;
	return {
		disposition:
			deniedEvents === 0
				? "executed"
				: executedEvents === 0
					? "denied"
					: "mixed",
		executedEvents,
		deniedEvents,
		denialReasons: [
			...new Set(
				items.flatMap((item) =>
					item.securityDecision.denialReason
						? [item.securityDecision.denialReason]
						: [],
				),
			),
		].sort(),
		mcpMethods: [
			...new Set(
				items.flatMap((item) =>
					item.securityDecision.mcpMethod
						? [item.securityDecision.mcpMethod]
						: [],
				),
			),
		].sort(),
		riskTiers: [
			...new Set(
				items.flatMap((item) =>
					item.securityDecision.riskTier
						? [item.securityDecision.riskTier]
						: [],
				),
			),
		].sort(),
		unknownRiskEvents: items.filter(
			(item) => item.securityDecision.riskTier === null,
		).length,
	};
}
