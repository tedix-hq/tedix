import type { StagedOutputState, StagedRow } from "./staged-change-store";
import type { WireControlFrame } from "./wire-control-frames";

type StagedOutputFrame = Extract<WireControlFrame, { type: "staged.output" }>;
export type StagedOutputPreview = StagedOutputFrame["preview"];

export function selectPendingOutputRow(
	row: StagedRow | undefined,
	conversationId: string | null,
	now: string,
): StagedRow | null {
	return row?.kind === "output" &&
		row.conversation_id === conversationId &&
		row.status === "pending" &&
		row.expires_at > now
		? row
		: null;
}

export function formatStagedOutputPreview(
	staged: Pick<StagedRow, "state" | "base_revision">,
	baseContent: NonNullable<StagedOutputPreview>["baseContent"],
): StagedOutputPreview {
	const { output } = JSON.parse(staged.state) as StagedOutputState;
	if (!output.content || output.kind === "video") return null;
	return { output, baseRevision: staged.base_revision, baseContent };
}

export function formatStagedOutputFrame(
	approvalId: string,
	requestId: string | undefined,
	preview: StagedOutputPreview,
): StagedOutputFrame {
	return {
		type: "staged.output",
		approvalId,
		...(typeof requestId === "string" ? { requestId } : {}),
		preview,
	};
}
