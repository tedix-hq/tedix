import { useNeedsYouList } from "@/components/use-needs-you-list";
import { germanCopy } from "@/shared/os-copy-de";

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
	if (count === 0)
		return more
			? germanCopy(
					"some may need you",
					"möglicherweise warten Anfragen auf dich",
				)
			: germanCopy("nothing needs you", "nichts wartet auf dich");
	const label = needsYouLabel(count, more);
	return count === 1 && !more
		? germanCopy(`${label} needs you`, `${label} Anfrage wartet auf dich`)
		: germanCopy(`${label} need you`, `${label} Anfragen warten auf dich`);
}
