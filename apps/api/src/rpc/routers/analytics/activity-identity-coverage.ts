import type {
	ActivityItem,
	IdentityCoverage,
} from "@tedix/api-contract/schemas/execution-drilldown-schemas";

export function mergeCoverage(items: ActivityItem[]): IdentityCoverage {
	const warnings = Array.from(
		new Set(items.flatMap((item) => item.identityCoverage.warnings)),
	);
	return {
		actorResolved: items.every((item) => item.identityCoverage.actorResolved),
		subjectPresent: items.some((item) => item.identityCoverage.subjectPresent),
		subjectResolved: items
			.filter((item) => item.identityCoverage.subjectPresent)
			.every((item) => item.identityCoverage.subjectResolved),
		agentPresent: items.some((item) => item.identityCoverage.agentPresent),
		agentResolved: items
			.filter((item) => item.identityCoverage.agentPresent)
			.every((item) => item.identityCoverage.agentResolved),
		appResolved: items.every((item) => item.identityCoverage.appResolved),
		toolResolved: items.every((item) => item.identityCoverage.toolResolved),
		clientPresent: items.some((item) => item.identityCoverage.clientPresent),
		warnings,
		warningDetails: Array.from(
			new Map(
				items
					.flatMap((item) => item.identityCoverage.warningDetails)
					.map((detail) => [detail.code, detail]),
			).values(),
		),
	};
}
