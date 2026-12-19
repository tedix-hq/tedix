import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { createContext } from "react";

/**
 * Opens the Run now dialog prefilled with a past run's tedi and parameters.
 * The skill detail layout provides it; without it rows show no action.
 */
export const RunAgainContext = createContext<
	((run: SkillRunSummary) => void) | null
>(null);
