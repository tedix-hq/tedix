import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { useDeckCount } from "@/lib/use-deck-count";
import { useWorkApps } from "@/lib/use-work-apps";

/**
 * How many things wait on the signed-in person: decisions, questions and
 * approvals, counted from the Decisions queue. The sidebar badge, the bell and
 * Inbox all show this one number. File-change notices are never part of it.
 */
export function useNeedsYou() {
	const workApps = useWorkApps();
	const deck = workApps.apps.find((app) => app.role === "deck");
	const config = DecisionDeckConfigSchema.safeParse(deck?.manifest.config).data;
	const queue = useDeckCount(config);
	return {
		config,
		queue,
		count: queue.count,
		more: queue.more,
		ready: !!config && !queue.pending && !queue.failed,
		pending: workApps.pending || (!!config && queue.pending),
		failed: workApps.failed || (!!config && queue.failed),
		retry: () => {
			if (workApps.failed) workApps.retry();
			if (config && queue.failed) void queue.refetch();
		},
	};
}

export function needsYouLabel(count: number, more: boolean): string {
	return `${count > 99 ? "99+" : count}${more && count <= 99 ? "+" : ""}`;
}
