import { WorkOnboardingSchema } from "@tedix/api-contract/schemas/work-onboarding";
import type { DbQueryClient } from "../query-client";
import { getActiveSystemPolicyDefinition } from "./control-plane/system-policy";

export async function getWorkOnboarding(db: DbQueryClient) {
	const definition = await getActiveSystemPolicyDefinition(
		db,
		"work-onboarding",
	);
	const result = WorkOnboardingSchema.safeParse(definition?.workOnboarding);
	if (!result.success) {
		throw new Error("Work onboarding is not configured", {
			cause: result.error,
		});
	}
	return result.data;
}
