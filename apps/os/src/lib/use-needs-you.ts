import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { useDeckCount } from "@/lib/use-deck-count";
import { useWorkApps } from "@/lib/use-work-apps";

/**
 * How many things wait on the signed-in person: decisions, questions and
 * approvals, counted from the Decisions queue. The sidebar badge, the bell and
 * Inbox all show this one number. File-change notices are never part of it.
 */
export function useNeedsYou(): {
	count: number;
	/** The queue has more than it has loaded: show "N+". */
	more: boolean;
	/** The count is known and can be shown. */
	ready: boolean;
} {
	const { apps } = useWorkApps();
	const deck = apps.find((app) => app.role === "deck");
	const config = DecisionDeckConfigSchema.safeParse(deck?.manifest.config);
	const queue = useDeckCount(config.success ? config.data : undefined);
	return {
		count: queue.count,
		more: queue.more,
		ready: config.success && !queue.pending && !queue.failed,
	};
}

export function needsYouLabel(count: number, more: boolean): string {
	return `${count > 99 ? "99+" : count}${more && count <= 99 ? "+" : ""}`;
}
