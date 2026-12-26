import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillDraftReason } from "@/lib/skill-draft-reason";

export type SkillStatus = {
	label: "Active" | "Off" | "Draft";
	tone: "success" | "neutral" | "warning";
	/** Why, when no notice on the page says it already, as one does for a draft. */
	reason: string | null;
};

/**
 * The state a person sees: on, turned off, or a draft that has not run or passed its test.
 * A draft that has run — and was then turned off, by a person or by failed
 * runs — reads "Off".
 */
export function skillStatus(
	skill: Pick<SkillEntry, "lifecycleState">,
	draft: Pick<SkillDraftReason, "kind"> | null,
): SkillStatus {
	const state = skill.lifecycleState;
	if (state === "archived")
		return { label: "Off", tone: "neutral", reason: "It was archived." };
	if (state !== "draft")
		return { label: "Active", tone: "success", reason: null };
	if (
		draft &&
		(draft.kind === "never_run" ||
			draft.kind === "test_unreported" ||
			draft.kind === "proposal" ||
			draft.kind === "changed")
	)
		return { label: "Draft", tone: "warning", reason: null };
	return { label: "Off", tone: "neutral", reason: null };
}
