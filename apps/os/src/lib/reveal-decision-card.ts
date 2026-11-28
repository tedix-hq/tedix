const SCROLLABLE_OVERFLOW = new Set(["auto", "scroll"]);

function findScrollContainer(node: HTMLElement): HTMLElement | null {
	let parent = node.parentElement;
	while (
		parent &&
		parent !== document.body &&
		parent !== document.documentElement
	) {
		const overflowY = getComputedStyle(parent).overflowY;
		if (
			SCROLLABLE_OVERFLOW.has(overflowY) &&
			parent.scrollHeight > parent.clientHeight
		) {
			return parent;
		}
		parent = parent.parentElement;
	}
	return null;
}

function stickyToolbarBottom(deckRoot: HTMLElement): number {
	const candidates = [
		document.querySelector<HTMLElement>(".fd-work-toolbar-slot"),
		document.querySelector<HTMLElement>(".fd-work-bar"),
		deckRoot.querySelector<HTMLElement>(".fd-app-toolbar"),
	];
	let bottom = 0;
	for (const candidate of candidates) {
		if (!candidate) continue;
		const rect = candidate.getBoundingClientRect();
		if (rect.height > 0 && rect.bottom > bottom) bottom = rect.bottom;
	}
	return bottom;
}

/**
 * Scroll the deck's scroll container back up after paging so the next card's
 * top and heading sit cleanly below any sticky toolbar.
 */
export function revealDecisionCard(deckRoot: HTMLElement | null): void {
	if (!deckRoot) return;
	const current = deckRoot.querySelector<HTMLElement>(".fd-deck-current");
	const card = current?.querySelector<HTMLElement>(".fd-card") ?? current;
	if (!card) return;

	const header = card.querySelector<HTMLElement>('[data-slot="card-header"]');
	if (header && header.scrollTop !== 0) header.scrollTop = 0;
	const content = card.querySelector<HTMLElement>('[data-slot="card-content"]');
	if (content && content.scrollTop !== 0) content.scrollTop = 0;

	const title = card.querySelector<HTMLElement>('[data-slot="card-title"]');
	const toolbarBottom = stickyToolbarBottom(deckRoot);
	const scroller = findScrollContainer(deckRoot);

	const clearance = 8;
	const needsReveal = (safeTop: number) => {
		const minTop = safeTop + clearance;
		const cardTop = card.getBoundingClientRect().top;
		const titleTop = title?.getBoundingClientRect().top ?? cardTop;
		return cardTop < minTop || titleTop < minTop;
	};
	if (scroller) {
		const safeTop = Math.max(
			scroller.getBoundingClientRect().top,
			toolbarBottom,
		);
		if (!needsReveal(safeTop)) return;
		const deckTop = deckRoot.getBoundingClientRect().top;
		if (deckTop < safeTop + clearance) {
			scroller.scrollTop = Math.max(
				0,
				scroller.scrollTop + deckTop - (safeTop + clearance),
			);
		}
		if (needsReveal(safeTop)) {
			const cardTop = card.getBoundingClientRect().top;
			scroller.scrollTop = Math.max(
				0,
				scroller.scrollTop + cardTop - (safeTop + clearance),
			);
		}
		return;
	}

	const safeTop = toolbarBottom;
	if (!needsReveal(safeTop)) return;
	const scrollWindow = (top: number) => {
		try {
			window.scrollTo({ top, behavior: "instant" as ScrollBehavior });
		} catch {
			window.scrollTo(0, top);
		}
	};
	const deckTop = deckRoot.getBoundingClientRect().top;
	if (deckTop < safeTop + clearance) {
		scrollWindow(Math.max(0, window.scrollY + deckTop - (safeTop + clearance)));
	}
	if (needsReveal(safeTop)) {
		const cardTop = card.getBoundingClientRect().top;
		scrollWindow(Math.max(0, window.scrollY + cardTop - (safeTop + clearance)));
	}
}
