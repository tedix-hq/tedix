import {
	runnerCapabilitiesSchema,
	runnerCapabilitySchema,
	type RunnerCapability,
} from "../schemas/runner-routing";
import { capabilityKeys } from "./capability-match";
import { isRecord } from "./is-record";

/** Only concrete equipment gaps can trigger automatic placement on another route. */
export function reportedRunnerCapability(name: string) {
	switch (name.trim().toLowerCase()) {
		case "browser-use":
		case "browser":
			return "browser";
		case "computer-use":
		case "desktop-control":
			return "computer-use";
		default:
			return undefined;
	}
}

/** Routing requirements can restrict a choice, never grant a permission. */
export function runnerRequirements(item: {
	title?: string | null;
	version?: number | null;
	metadata?: Record<string, unknown> | null;
	requiredCapabilities?: readonly string[];
}) {
	const metadata = item.metadata ?? {};
	const declared = runnerCapabilitiesSchema.safeParse(
		metadata.requiredCapabilities ?? [],
	);
	if (!declared.success) return null;
	const needs = new Set<RunnerCapability>(declared.data);
	// Native controls and the demo environment must exist on the selected host
	// even when the admission capability is already granted to its principal.
	const admission = capabilityKeys(item.requiredCapabilities ?? []);
	for (const native of ["computer-use", "demo-desktop"] as const)
		if (admission.has(native)) needs.add(native);
	if (Array.isArray(metadata.runnerCapabilities)) {
		for (const value of metadata.runnerCapabilities) {
			const parsed = runnerCapabilitySchema.safeParse(value);
			if (parsed.success) needs.add(parsed.data);
		}
	}
	const tags = Array.isArray(metadata.tags) ? metadata.tags : [];
	// Older end-to-end QA was filed as coding. Only classify explicit QA
	// journeys, not changes to browser or desktop product source.
	const title = item.title ?? "";
	const journey = /\bQA\s*:[^:\n]*\bjourneys?\b/i.test(title);
	if (tags.includes("qa:web") || (journey && /\bweb\b/i.test(title)))
		needs.add("demo-web");
	if (tags.includes("qa:desktop") || (journey && /\bdesktop\b/i.test(title)))
		needs.add("demo-desktop");
	const block = metadata.runBlock;
	if (
		isRecord(block) &&
		block.kind === "capability" &&
		item.version != null &&
		block.version === item.version &&
		typeof block.capability === "string"
	) {
		const reported = reportedRunnerCapability(block.capability);
		if (reported) needs.add(reported);
	}
	if (needs.has("demo-web")) needs.add("browser");
	if (needs.has("demo-desktop")) needs.add("computer-use");
	return [...needs];
}
