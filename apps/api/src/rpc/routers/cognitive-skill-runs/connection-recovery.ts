import { SkillWorkflowConnectionRecoverySchema } from "@tedix/api-contract/schemas/skill-move-schemas";
import { createError, ErrorCodes } from "../../orpc";

export function validateConnectionRecoveryReceipt(
	value: unknown,
	epoch: number,
	eventType: string,
) {
	const parsed = SkillWorkflowConnectionRecoverySchema.safeParse(value);
	if (
		!parsed.success ||
		parsed.data.status !== "waiting" ||
		parsed.data.executionEpoch !== epoch ||
		parsed.data.eventType !== eventType
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Connection recovery receipt is missing, resolved, or stale",
		);
	}
	return parsed.data;
}
