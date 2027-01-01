import type { OsClientShareResponse } from "@tedix/api-contract/schemas/os-share-reviews";
import { Text } from "@/components/kumo/text";
import { absoluteTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";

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
				{answer.approved
					? germanCopy("Approved by", "Freigegeben von")
					: germanCopy(
							"Feedback, not approved, from",
							"Rückmeldung, nicht freigegeben, von",
						)}{" "}
				{answer.email} ·{" "}
				<time dateTime={answer.updatedAt}>
					{absoluteTime(answer.updatedAt)}
				</time>
			</Text>
			<Text role="caption" tone="secondary" className="wrap-anywhere">
				{current
					? germanCopy("Shared version", "Geteilte Version")
					: germanCopy("Earlier shared version", "Frühere geteilte Version")}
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
