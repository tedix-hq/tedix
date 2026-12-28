import type { DecisionCardPreferences } from "../schemas/user-settings";

export type DecideForMeMode = "ask" | "suggest" | "auto";

export function decideForMeMode(
	preferences: DecisionCardPreferences | undefined,
	cardType: string,
): DecideForMeMode {
	return preferences?.decideForMe?.[cardType] ?? "ask";
}
