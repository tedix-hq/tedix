export type EvolutionStrategy = "balanced" | "harden" | "repair-only";

export interface PolicyPackCronTemplate {
	name: string;
	schedule: string;
	staggerMs?: number;
	event: string;
	message: string;
	tools?: string[];
}

export interface PolicyPackDefinition {
	cronPolicy?: unknown;
}

export function readCronTemplates(
	cronPolicy: unknown,
): PolicyPackCronTemplate[] | undefined {
	let policy = cronPolicy;
	if (typeof cronPolicy === "string") {
		try {
			policy = JSON.parse(cronPolicy);
		} catch {
			return undefined;
		}
	}

	if (!policy || typeof policy !== "object" || !("cronTemplates" in policy)) {
		return undefined;
	}

	const { cronTemplates } = policy;
	if (!Array.isArray(cronTemplates)) return undefined;

	for (const template of cronTemplates) {
		if (!template || typeof template !== "object") return undefined;

		const { name, schedule, event, message } = template as Record<
			string,
			unknown
		>;
		if (
			typeof name !== "string" ||
			typeof schedule !== "string" ||
			typeof event !== "string" ||
			typeof message !== "string"
		) {
			return undefined;
		}
	}
	return cronTemplates;
}
