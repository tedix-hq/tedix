import { useRef } from "react";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { buildConnectionsWebMcpTools } from "@/components/connections-webmcp-tools";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";

type OpenReview = (
	action: "connect" | "disconnect",
	row: ConnectionInventoryRow,
) => boolean;

export function useConnectionsWebMcp(
	scope: "organization" | "personal",
	openReview: OpenReview,
) {
	const openReviewRef = useRef<OpenReview>(() => false);
	openReviewRef.current = openReview;
	useWebMcpTools(
		"connections",
		() =>
			buildConnectionsWebMcpTools({
				scope,
				prepare: (action, row) => openReviewRef.current(action, row),
			}),
		[scope],
	);
}
