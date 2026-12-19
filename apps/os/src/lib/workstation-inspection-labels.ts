import type {
	RepositoryInspectionSkipReasonSchema,
	RepositoryInspectionTruncationReasonSchema,
} from "@tedix/api-contract/schemas/workstation-repository-inspection";
import type { z } from "zod";

const TRUNCATION_REASON_LABELS: Record<
	z.infer<typeof RepositoryInspectionTruncationReasonSchema>,
	string
> = {
	byte_limit: "size limit",
	entry_limit: "file count limit",
	hunk_limit: "change section limit",
	line_limit: "line limit",
	timeout: "time limit",
};

const SKIP_REASON_LABELS: Record<
	z.infer<typeof RepositoryInspectionSkipReasonSchema>,
	string
> = {
	binary: "binary file",
	command_failed: "could not read the file",
	invalid_utf8: "not valid text",
	unsupported_content_filter: "content filter not supported",
};

export function truncationReasonsLabel(
	reasons: readonly z.infer<
		typeof RepositoryInspectionTruncationReasonSchema
	>[],
): string {
	return reasons.map((reason) => TRUNCATION_REASON_LABELS[reason]).join(", ");
}

export function skipReasonLabel(
	reason: z.infer<typeof RepositoryInspectionSkipReasonSchema>,
): string {
	return SKIP_REASON_LABELS[reason];
}
