import { useQuery } from "@tanstack/react-query";
import { pendingApprovalsQueryOptions } from "@/lib/query-options/approvals";
import { workRefreshOptions } from "@/lib/work-refresh";
import { Text } from "@/components/kumo/text";
import { BrowserTakeoverLiveView } from "./browser-takeover-live-view";

// Runtime approvals arrive via the Decisions feed, independently of the
// workspace message stream. Never infer control from a tool name in chat.
export function ChatBrowserHandoff({
	conversationId,
}: {
	conversationId: string;
}) {
	const { data: request } = useQuery({
		...pendingApprovalsQueryOptions(),
		...workRefreshOptions,
		select: (result) =>
			result.data.find(
				(row) =>
					row.actionType === "browser.live_view_takeover" &&
					row.payload.conversationId === conversationId &&
					row.payload.personStartedBrowser !== true &&
					row.status === "pending" &&
					!row.review.timeout.expired,
			),
	});
	if (!request) return null;
	return (
		<div className="absolute inset-x-2 bottom-2 z-30 grid max-h-full gap-2 overflow-auto rounded-xl border border-kumo-line bg-kumo-base p-3 shadow-tedix-raised">
			<Text role="body">{request.description}</Text>
			<BrowserTakeoverLiveView
				approvalId={request.id}
				chat
				endsSession={typeof request.payload.workspaceBrowserKey === "string"}
			/>
		</div>
	);
}
