import type { SkillWorkflowStepTediActivitySchema } from "@tedix/api-contract/schemas/skill-move-schemas";
import type { z } from "zod";

export type Activity = z.infer<typeof SkillWorkflowStepTediActivitySchema>;

export function unavailableTediActivity(
	reason: string,
	redacted = false,
): Activity {
	return {
		status: redacted ? "redacted" : "unavailable",
		reason,
		actions: [],
		finalResult: { status: redacted ? "redacted" : "unavailable" },
		truncated: false,
	};
}

export function redacted(value: unknown, depth = 0): boolean {
	if (depth > 20) return true;
	if (!value || typeof value !== "object") return false;
	if (Array.isArray(value))
		return value.some((item) => redacted(item, depth + 1));
	const record = value as Record<string, unknown>;
	if (
		record.redacted === true ||
		record.sensitiveOutput === true ||
		record.sensitive === "output"
	)
		return true;
	return Object.values(record).some((item) => redacted(item, depth + 1));
}

export function boundedId(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 512
		? value
		: undefined;
}
