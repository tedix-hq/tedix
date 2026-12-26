import { Badge } from "@/components/kumo/badge";
import { Text } from "@/components/kumo/text";
import type { AppDraft } from "@/lib/app-runtime-drafts";
import { normalizeD1Timestamp, relativeTime } from "@/lib/time";

/** Where a suggested change came from, as a person would say it. */
const DRAFT_ORIGIN: Record<AppDraft["proposal"]["sourceKind"], string> = {
	user: "Edited in Code",
	chat: "Made in a chat",
	run: "Made by a skill run",
	agent_session: "Made by a coding agent",
};

export function AppDraftStatus({
	title,
	proposal,
	takenOver,
	baseMoved,
	needsCombine,
}: {
	title: string;
	proposal: AppDraft["proposal"];
	takenOver: AppDraft["content"]["takenOver"];
	baseMoved: boolean;
	needsCombine: boolean;
}) {
	const approved = proposal.status === "accepted";
	const made = relativeTime(normalizeD1Timestamp(proposal.updatedAt));
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
			<Text as="h3" role="body" weight="semibold" className="m-0">
				{title}
			</Text>
			<Badge variant={needsCombine ? "error" : approved ? "info" : "secondary"}>
				{needsCombine
					? approved
						? "Approved · conflicting changes"
						: "Conflicting changes"
					: approved
						? baseMoved
							? "Approved · out of date"
							: "Approved · not published yet"
						: baseMoved
							? "Out of date"
							: "Waiting for you"}
			</Badge>
			<Text as="span" role="label" tone="secondary">
				{takenOver
					? `${DRAFT_ORIGIN[takenOver.fromSourceKind]} · taken over in a chat`
					: DRAFT_ORIGIN[proposal.sourceKind]}
				{made ? ` · ${made}` : ""}
			</Text>
		</div>
	);
}

export function AppDraftWarnings({
	overlappingNumbers,
	baseMoved,
	needsCombine,
	baseUnavailable,
	baseRevision,
	currentRevision,
	liveOverlap,
	publishLabel,
	combineLabel,
}: {
	overlappingNumbers: readonly number[];
	baseMoved: boolean;
	needsCombine: boolean;
	baseUnavailable: boolean;
	baseRevision: number;
	currentRevision: number;
	liveOverlap: readonly string[];
	publishLabel: string;
	combineLabel: string;
}) {
	return (
		<>
			{overlappingNumbers.length > 0 && (
				<Text as="p" role="label" tone="warning" className="m-0">
					{overlappingNumbers
						.map((other) => `Overlaps with change ${other}.`)
						.join(" ")}{" "}
					{!baseMoved &&
						!needsCombine &&
						`Click ${publishLabel} to publish this one first, or review it again after publishing the other change.`}
				</Text>
			)}
			{(baseMoved || needsCombine) && (
				<Text as="p" role="label" tone="warning" className="m-0">
					{baseUnavailable
						? `Version ${baseRevision}, where this change started, is unavailable. Open Code to make a new change on version ${currentRevision}, or click Discard to remove this one.`
						: needsCombine
							? `${
									liveOverlap.length
										? `This change and versions published since version ${baseRevision} both edited ${liveOverlap.join(", ")}.`
										: "Tedix couldn’t bring this change up to date automatically."
								} Click ${combineLabel} to prepare it for review.`
							: `The app moved to version ${currentRevision} after this change was suggested. Click ${publishLabel} to check it against that version and publish if the files can be combined.`}
				</Text>
			)}
		</>
	);
}
