import {
	type PendingWorkReview,
	PendingWorkReviewSchema,
} from "@tedix/api-contract/schemas/work-item-verification";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";

/** The review recorded with a delegated reply, or null. */
export function pendingWorkReviewOfMessage(
	value: unknown,
): PendingWorkReview | null {
	return PendingWorkReviewSchema.safeParse(value).data ?? null;
}

/**
 * Under a delegated reply whose task was still waiting for its review. The
 * message is saved once, so the words date the state and the link shows today's.
 */
export function PendingWorkReviewNotice({
	review,
}: {
	review: PendingWorkReview;
}) {
	return (
		<Text role="caption" tone="secondary" className="[overflow-wrap:anywhere]">
			{review.kind === "approval"
				? "Approval was pending when this answer arrived. The task is done once the person responsible approves it."
				: "A Check was pending when this answer arrived. The task is done once the Check passes."}{" "}
			<Link href={`/work/items/${encodeURIComponent(review.workItemId)}`}>
				Open task
			</Link>
		</Text>
	);
}
