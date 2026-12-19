import {
	AREA_BRIEF_KEY,
	type WorkspaceBrief,
} from "@tedix/api-contract/schemas/memory-revision";
import { formatDateTime } from "@/lib/time";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";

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
}: {
	brief: WorkspaceBrief;
	onReview?: (input: {
		revisionId: string;
		decision: "approve" | "reject";
	}) => void;
	reviewPending: boolean;
	reviewError: boolean;
}) {
	const { approvedBrief, approvedKeys, pending, pendingCount } = brief;
	return (
		<>
			<section className="grid gap-1" aria-label="Approved brief">
				<h3>Approved brief</h3>
				{approvedBrief ? (
					<>
						<p className="whitespace-pre-wrap break-words">
							{memoryText(approvedBrief.value)}
						</p>
						<p className="text-kumo-subtle">
							Revision {approvedBrief.revision} ·{" "}
							{formatDateTime(
								approvedBrief.reviewedAt ?? approvedBrief.writtenAt,
							)}
						</p>
					</>
				) : (
					<p className="text-kumo-subtle">No approved brief yet.</p>
				)}
			</section>
			<section className="grid gap-2" aria-label="Memory health">
				<h3>Memory health</h3>
				<p>
					{approvedKeys} approved notes · {pendingCount} brief or lesson
					revisions awaiting review
				</p>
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
							<h4>
								{proposal.key === AREA_BRIEF_KEY
									? "Proposed brief"
									: "Suggested lesson"}
							</h4>
							<p className="whitespace-pre-wrap break-words">
								{memoryText(value)}
							</p>
							{workId && (
								<Link href={`/work/items/${encodeURIComponent(workId)}`}>
									Source Work Item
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
					<p>Showing the latest {pending.length} revisions.</p>
				)}
				{reviewError && (
					<p role="alert">
						Could not review this revision. The latest revisions are shown
						above.
					</p>
				)}
			</section>
		</>
	);
}
