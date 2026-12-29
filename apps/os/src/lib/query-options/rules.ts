import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";

const PAGE = 20;

/** Team rules an owner or admin still has to approve. */
export const pendingRuleApprovalsQueryOptions = () => ({
	...osQuery.rules.listPendingApprovals.infiniteOptions({
		input: (offset: number) => ({ limit: PAGE, offset }),
		initialPageParam: 0,
		getNextPageParam: (page) => page.nextOffset ?? undefined,
	}),
	meta: LIVE_QUERY_META,
});
