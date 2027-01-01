import type { OsClientShareResponse } from "@tedix/api-contract/schemas/os-share-reviews";
import { Text } from "@/components/kumo/text";
import { absoluteTime } from "@/lib/time";

export function ClientShareAnswer({
	answer,
	current,
}: {
	answer: OsClientShareResponse;
	current: boolean;
}) {
	return (
		<>
			<Text role="body" className="wrap-anywhere">
				{answer.approved ? "Approved" : "Feedback, not approved"} by{" "}
				{answer.email} on{" "}
				<time dateTime={answer.updatedAt}>
					{absoluteTime(answer.updatedAt)}
				</time>
			</Text>
			<Text role="caption" tone="secondary" className="wrap-anywhere">
				{current ? "Shared version" : "Earlier shared version"} ·{" "}
				{answer.revisionId}
			</Text>
			{answer.comment ? (
				<Text
					role="body"
					tone="secondary"
					className="whitespace-pre-wrap wrap-anywhere"
				>
					{answer.comment}
				</Text>
			) : null}
		</>
	);
}
