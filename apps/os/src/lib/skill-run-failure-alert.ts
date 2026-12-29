import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { summarizeRunError } from "@tedix/api-contract/utils/run-error";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

const FAILURE_SOURCE = "skills.reconcile.skillRunFailed";
const FAILURE_INTENT_PREFIX = "skill-run-failed:";

export const SKILL_FAILURE_DECISION =
	"Decide whether to investigate: Accept adds the task to Accepted work; Decline closes the alert. Neither reruns the skill.";
export const SKILL_FAILURE_RECOMMENDATION =
	"Review the failed run before deciding.";

export function skillRunFailureAlert(
	item: Pick<
		WorkItem,
		"metadata" | "provenance" | "description" | "sourceIntentId"
	>,
) {
	const { metadata, provenance, description, sourceIntentId } = item;
	const skillFromIntent = sourceIntentId?.startsWith(FAILURE_INTENT_PREFIX)
		? sourceIntentId.slice(FAILURE_INTENT_PREFIX.length)
		: null;
	if (
		metadata?.source !== FAILURE_SOURCE &&
		provenance?.source !== FAILURE_SOURCE &&
		!skillFromIntent
	)
		return null;

	const skillId = metadata?.skillId ?? provenance?.skillId ?? skillFromIntent;
	const runId = metadata?.skillRunId ?? provenance?.skillRunId;
	const error =
		typeof metadata?.errorPreview === "string"
			? metadata.errorPreview
			: description?.match(/^Error:[ \t]*(.*)$/m)?.[1];
	const reason = sanitizeUntrustedText(
		summarizeRunError(error ?? null, 160) ??
			"No reason was recorded for this failure.",
	);
	return {
		reason,
		summary: `${reason}${/[.!?…]$/.test(reason) ? "" : "."} ${SKILL_FAILURE_DECISION} Recommended: ${SKILL_FAILURE_RECOMMENDATION}`,
		details: sanitizeUntrustedText(description || error || ""),
		skillHref:
			typeof skillId === "string" && skillId
				? `/skills/${encodeURIComponent(skillId)}`
				: null,
		runHref:
			typeof runId === "string" && runId
				? `/work/runs/${encodeURIComponent(runId)}`
				: null,
	};
}
