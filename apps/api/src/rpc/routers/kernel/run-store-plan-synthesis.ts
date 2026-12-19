import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { childRunStatusKeyForAssignment } from "./runtime-shared";

function oneLinePreview(value: unknown, max = 240): string {
	if (typeof value !== "string") return "No result summary was published.";
	const uuidSource =
		"[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
	const uuid = new RegExp(uuidSource, "gi");
	const compact = value
		// Child completions often include the internal Work Item UUID as proof.
		// Keep that correlation in traces/audit, not in the calm operator summary.
		.replace(
			new RegExp(`(?:Home )?Work Item \`${uuidSource}\``, "gi"),
			"the delegated work item",
		)
		.replace(new RegExp(`\`${uuidSource}\``, "gi"), "the delegated work item")
		.replace(uuid, "the delegated work item")
		.replace(/\s+/g, " ")
		.trim()
		.replaceAll("|", "\\|");
	if (!compact) return "No result summary was published.";
	return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`;
}

/** Deterministic, exactly-once operator synthesis for a settled Home plan. */
export function homePlanFinalSynthesisContent(
	plan: HomePlan,
	childRunStatuses: Map<string, Record<string, unknown>>,
): string {
	const failed = plan.assignments.filter((assignment) =>
		["failed", "canceled"].includes(assignment.status),
	).length;
	const heading =
		failed > 0
			? `Coordinated work finished with ${failed} issue${failed === 1 ? "" : "s"}.`
			: `Coordinated work completed across ${plan.assignments.length} tedis.`;
	const rows = plan.assignments.map((assignment) => {
		const key = childRunStatusKeyForAssignment(assignment);
		const child = key ? childRunStatuses.get(key) : undefined;
		const preview =
			child?.childRunPreview ??
			assignment.error ??
			"No result summary was published.";
		return `| ${assignment.ownerLabel.replaceAll("|", "\\|")} | ${assignment.status} | ${oneLinePreview(preview)} |`;
	});
	return [
		heading,
		"",
		"| Tedi | Outcome | Result |",
		"| --- | --- | --- |",
		...rows,
	].join("\n");
}
