import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import {
	APP_DRAFT_STATUSES,
	type AppDraft,
	appDraftsFrom,
} from "@/lib/app-runtime-drafts";
import { collaborationProposalsQueryOptions } from "@/lib/query-options/workspaces";
import {
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";

const DRAFT_LIST_LIMIT = 20;
/**
 * Drafts arrive from chat and agents while the panel is open. The workspace
 * event stream announces them; this poll is the fast path only until it opens.
 */
const DRAFT_POLL_MS = 15_000;

/** Open and approved drafts of one runtime app, in the order the API lists them. */
export function useAppDrafts(
	workspaceId: string,
	gadgetId: string,
	enabled: boolean,
): AppDraft[] {
	const streamOpen = useWorkspaceEventStreamOpen();
	const proposals = useQuery({
		...collaborationProposalsQueryOptions({
			workspaceId,
			documentType: "gadget",
			documentId: gadgetId,
			statuses: APP_DRAFT_STATUSES,
			limit: DRAFT_LIST_LIMIT,
		}),
		enabled,
		refetchInterval: enabled
			? workspacePollMs(streamOpen, DRAFT_POLL_MS)
			: false,
	});
	return useMemo(
		() => appDraftsFrom(proposals.data?.items ?? []),
		[proposals.data],
	);
}
