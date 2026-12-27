import {
	AREA_BRIEF_KEY,
	type WorkspaceBrief,
} from "@tedix/api-contract/schemas/memory-revision";
import { formatDateTime } from "@/lib/time";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";

function memoryText(value: unknown) {
	if (typeof value === "string") return value;
	if (
		value &&
		typeof value === "object" &&
		"lesson" in value &&
		typeof value.lesson === "string"
	)
		return value.lesson;
	return JSON.stringify(value, null, 2);
}

export function WorkspaceChatBriefRevisions({
	brief,
	onReview,
	reviewPending,
	reviewError,
	onUpdate,
}: {
	brief: WorkspaceBrief;
	onReview?: (input: {
		revisionId: string;
		decision: "approve" | "reject";
	}) => void;
	reviewPending: boolean;
	reviewError: boolean;
	onUpdate?: () => void;
}) {
	const { approvedBrief, approvedKeys, pending, pendingCount } = brief;
	return (
		<>
			<section className="grid gap-1" aria-label="Summary">
				<Text as="h3" role="label">
					Summary
				</Text>
				{approvedBrief ? (
					<>
						<p className="whitespace-pre-wrap break-words">
							{memoryText(approvedBrief.value)}
						</p>
						<Text role="caption" tone="secondary">
							Updated{" "}
							{formatDateTime(
								approvedBrief.reviewedAt ?? approvedBrief.writtenAt,
							)}
						</Text>
					</>
				) : (
					<Text role="caption" tone="secondary">
						No summary yet. It holds the goal, decisions and open questions for
						this workspace.
					</Text>
				)}
				{onUpdate && (
					<div>
						<Button size="sm" variant="outline" onClick={onUpdate}>
							{approvedBrief
								? "Update the summary from this chat"
								: "Write a summary from this chat"}
						</Button>
					</div>
				)}
			</section>
			<section className="grid gap-2" aria-label="Waiting for your review">
				<Text as="h3" role="label">
					Waiting for your review
				</Text>
				<Text role="caption" tone="secondary">
					{pendingCount ? `${pendingCount} to review` : "Nothing to review"} ·{" "}
					{approvedKeys} {approvedKeys === 1 ? "note" : "notes"} in use
				</Text>
				{pending.map((proposal) => {
					const value = proposal.value;
					const workId =
						value &&
						typeof value === "object" &&
						"workItemId" in value &&
						typeof value.workItemId === "string"
							? value.workItemId
							: null;
					return (
						<div
							key={proposal.revisionId}
							className="grid gap-1 rounded-lg bg-kumo-tint p-3"
						>
							<h4 className="type-tedix-label">
								{proposal.key === AREA_BRIEF_KEY
									? "New summary"
									: "Suggested note"}
							</h4>
							<p className="whitespace-pre-wrap break-words">
								{memoryText(value)}
							</p>
							{workId && (
								<Link href={`/work/items/${encodeURIComponent(workId)}`}>
									Open the task this came from
								</Link>
							)}
							{onReview && (
								<div className="flex gap-2">
									<Button
										size="sm"
										disabled={reviewPending}
										onClick={() =>
											onReview({
												revisionId: proposal.revisionId,
												decision: "approve",
											})
										}
									>
										Approve
									</Button>
									<Button
										size="sm"
										variant="outline"
										disabled={reviewPending}
										onClick={() =>
											onReview({
												revisionId: proposal.revisionId,
												decision: "reject",
											})
										}
									>
										Reject
									</Button>
								</div>
							)}
						</div>
					);
				})}
				{pendingCount > pending.length && (
					<Text role="caption" tone="secondary">
						Showing the latest {pending.length}.
					</Text>
				)}
				{reviewError && (
					<p role="alert">Could not save your review. Try again.</p>
				)}
			</section>
		</>
	);
}
