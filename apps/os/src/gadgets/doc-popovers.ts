type DocPopover = {
	pop: HTMLElement;
	owner?: HTMLElement;
	kind: "menu" | "dialog" | "slash";
	content?: HTMLElement;
	onClose?: (restoreFocus: boolean) => void;
	reposition?: () => void;
};
export type DocPopovers = {
	showPop: (
		popover: DocPopover,
		position?: { left: number; top: number; alignRight?: boolean },
	) => void;
	closePop: (pop: HTMLElement, restoreFocus?: boolean) => void;
	isPopOpen: (pop: HTMLElement) => boolean;
};

export function createDocPopovers() {
	let openPop: DocPopover | undefined;
	const isPopOpen: DocPopovers["isPopOpen"] = (pop) => openPop?.pop === pop;
	const closePop: DocPopovers["closePop"] = (pop, restoreFocus = false) => {
		if (openPop?.pop !== pop) return;
		const { onClose } = openPop;
		openPop = undefined;
		pop.hidden = true;
		onClose?.(restoreFocus);
	};
	const showPop: DocPopovers["showPop"] = (popover, position) => {
		const { pop } = popover;
		if (openPop && openPop.pop !== pop) closePop(openPop.pop);
		openPop = popover;
		pop.hidden = false;
		if (!position) return;
		const left = position.left - (position.alignRight ? pop.offsetWidth : 0);
		pop.style.left = `${Math.max(8, Math.min(left, innerWidth - pop.offsetWidth - 8))}px`;
		pop.style.top = `${Math.max(8, Math.min(position.top, innerHeight - pop.offsetHeight - 8))}px`;
	};

	const pointerdown = (event: Event) => {
		if (!openPop) return;
		const { pop, owner, content = pop } = openPop;
		const target = event.target as Node;
		if (content.contains(target) || owner?.contains(target)) return;
		// The shortcuts backdrop is outside its card, but restores editor focus.
		closePop(pop, pop.contains(target));
	};

	return {
		showPop,
		closePop,
		isPopOpen,
		pointerdown,
		get openPop() {
			return openPop;
		},
	};
}
