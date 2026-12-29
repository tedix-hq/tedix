import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { useQuery } from "@tanstack/react-query";
import { workItemsAwaitingMyApprovalQueryOptions } from "@/lib/query-options/work-detail";
import { useDeckCount } from "@/lib/use-deck-count";
import { useWorkApps } from "@/lib/use-work-apps";

/**
 * The sidebar and Activity count decisions and results awaiting this person's
 * approval. Ordinary unread notices have their own count.
 */
export function useNeedsYou() {
	const workApps = useWorkApps();
	const deck = workApps.apps.find((app) => app.role === "deck");
	const config = DecisionDeckConfigSchema.safeParse(deck?.manifest.config).data;
	const queue = useDeckCount(config);
	const handIns = useQuery(workItemsAwaitingMyApprovalQueryOptions());
	const deckReady = !!config && !queue.pending && !queue.failed;
	return {
		handIns,
		count:
			(deckReady ? queue.count : 0) + (handIns.data?.pagination.total ?? 0),
		more: deckReady && queue.more,
	};
}

export function needsYouLabel(count: number, more: boolean): string {
	return `${count > 99 ? "99+" : count}${more && count <= 99 ? "+" : ""}`;
}
