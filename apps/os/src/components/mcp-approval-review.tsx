import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import type { McpApprovalContext } from "@/lib/mcp-approval-context";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function McpApprovalReview({
	context,
	onNavigate,
}: {
	context: McpApprovalContext;
	onNavigate?: () => void;
}) {
	const {
		requester,
		workItemId,
		targetWorkId,
		commentId,
		operation,
		reason,
		delegationRule,
	} = context;
	const references = [
		["Source Work", workItemId],
		["Target Work", targetWorkId],
	] as const;
	return (
		<div className="grid min-w-0 gap-1">
			<Text as="p" className="m-0 wrap-anywhere" role="label">
				<span className="text-kumo-subtle">Asked by: </span>
				{sanitizeUntrustedText(requester)}
			</Text>
			{references.map(([label, id]) =>
				id ? (
					<Text as="p" className="m-0 wrap-anywhere" key={label} role="label">
						<span className="text-kumo-subtle">{label}: </span>
						<Link
							href={`/work/items/${encodeURIComponent(id)}`}
							onClick={onNavigate}
						>
							{sanitizeUntrustedText(id)}
						</Link>
					</Text>
				) : null,
			)}
			<Text as="p" className="m-0 wrap-anywhere" role="label">
				<span className="text-kumo-subtle">
					{commentId ? "Target: " : "Tool: "}
				</span>
				{commentId
					? `Comment ${sanitizeUntrustedText(commentId)}`
					: operation
						? sanitizeUntrustedText(operation)
						: "No target reference recorded"}
			</Text>
			<Text as="p" className="m-0 wrap-anywhere" role="label">
				<span className="text-kumo-subtle">Why review: </span>
				{sanitizeUntrustedText(reason)}
				{delegationRule && (
					<>
						{" "}
						<span className="text-kumo-subtle">Recorded rule: </span>
						{delegationRule.rule}.{" "}
						<span className="text-kumo-subtle">Source: </span>
						{delegationRule.source}.{" "}
						{delegationRule.eligible
							? "Eligible for standing delegation. Eligibility alone does not grant approval."
							: "Not eligible for standing delegation."}
					</>
				)}{" "}
				Approval covers only this exact call with the submitted inputs.
			</Text>
		</div>
	);
}
