import type { WorkAttemptRepositoryLifecycle } from "@tedix/api-contract/schemas/work-attempts";
import { Text } from "@/components/kumo/text";
import { absoluteTime } from "@/lib/time";

const reviewLabels = {
	not_reviewed: "Not reviewed",
	approved: "Approved",
	changes_requested: "Changes requested",
};

function ReceiptTime({ timestamp }: { timestamp: string | null }) {
	return timestamp ? (
		<>
			{" · "}
			<time dateTime={timestamp}>{absoluteTime(timestamp)}</time>
		</>
	) : null;
}

export function WorkRepositoryReceipts({
	lifecycle,
	currentHeadRevision,
}: {
	lifecycle: WorkAttemptRepositoryLifecycle;
	currentHeadRevision: string | null | undefined;
}) {
	const stale =
		currentHeadRevision !== null &&
		currentHeadRevision !== undefined &&
		currentHeadRevision !== lifecycle.headRevision;
	return (
		<section aria-label="Run records" className="grid gap-1">
			<Text role="label" tone="secondary">
				Review: {reviewLabels[lifecycle.review.status]}
				<ReceiptTime timestamp={lifecycle.review.reviewedAt} />
				{lifecycle.review.evidenceRef
					? ` · ${lifecycle.review.evidenceRef}`
					: ""}
			</Text>
			<Text role="label" tone="mono-secondary" className="break-all">
				{lifecycle.merge.status === "merged"
					? `Pushed to ${lifecycle.merge.repository} (GitHub main) · ${lifecycle.merge.commitSha}`
					: "Not pushed to a canonical branch"}
				<ReceiptTime timestamp={lifecycle.merge.mergedAt} />
			</Text>
			<Text role="label" tone="mono-secondary" className="break-all">
				{lifecycle.deployment.status === "not_deployed"
					? "Not deployed"
					: `${lifecycle.deployment.status === "deployed" ? "Deployed" : "Deployment failed"} · ${lifecycle.deployment.surface} · ${lifecycle.deployment.revision}`}
				<ReceiptTime timestamp={lifecycle.deployment.observedAt} />
				{lifecycle.deployment.evidenceRef
					? ` · ${lifecycle.deployment.evidenceRef}`
					: ""}
			</Text>
			{stale ? (
				<Text role="label" tone="warning" className="break-all">
					The repository head moved past this reviewed result:{" "}
					{currentHeadRevision}
				</Text>
			) : null}
		</section>
	);
}
