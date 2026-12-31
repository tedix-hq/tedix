import type { WordExportCommentCounts } from "@tedix/api-contract/schemas/os-output-comments";

export function sheetExportCommentNotice({
	included,
	skipped,
}: WordExportCommentCounts) {
	const count = (n: number) => `${n} comment thread${n === 1 ? "" : "s"}`;
	return `Included ${count(included)}.${skipped ? ` Skipped ${count(skipped)} without a separate cell in Excel.` : ""}`;
}
