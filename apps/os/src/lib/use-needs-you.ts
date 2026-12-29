import { useNeedsYouList } from "@/components/use-needs-you-list";

/** The "Needs you" number for the sidebar and the shield, as Work lists it. */
export function useNeedsYou() {
	const list = useNeedsYouList({}, { badge: true });
	return {
		count: list.loading || list.settling ? 0 : list.total,
		more: list.more || list.failed || list.partial,
	};
}

export function needsYouLabel(count: number, more: boolean): string {
	return `${count > 99 ? "99+" : count}${more && count <= 99 ? "+" : ""}`;
}

/** The same number as a sentence, such as "2 need you". */
export function needsYouText(count: number, more: boolean): string {
	if (count === 0) return more ? "some may need you" : "nothing needs you";
	return `${needsYouLabel(count, more)} ${count === 1 && !more ? "needs" : "need"} you`;
}
