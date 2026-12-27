import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type MouseEvent,
	type ReactNode,
} from "react";
import { Button } from "@/components/kumo/button";
import { Grid, GridItem } from "@/components/kumo/grid";
import { Link } from "@/components/kumo/link";
import {
	TableOfContents,
	useTableOfContentsActiveId,
} from "@/components/kumo/table-of-contents";

export type SettingsSectionItem = readonly [label: string, id: string];

export function SettingsSectionLayout({
	ariaLabel,
	items,
	children,
}: {
	ariaLabel: string;
	items: readonly SettingsSectionItem[];
	children: ReactNode;
}) {
	return (
		<div className="@container/settings min-w-0">
			<Grid
				gap="none"
				className="grid-cols-1 @min-[52rem]/settings:grid-cols-[minmax(0,1fr)_11rem] @min-[52rem]/settings:gap-8"
			>
				<SettingsSectionNavigation ariaLabel={ariaLabel} items={items} />
				<GridItem className="grid gap-tedix-section pt-5 [&>[id]]:scroll-mt-[calc(6rem+var(--section-rail-inset,0px))] @min-[52rem]/settings:col-start-1 @min-[52rem]/settings:row-start-1 @min-[52rem]/settings:pt-0 @min-[52rem]/settings:[&>[id]]:scroll-mt-[calc(2.25rem+var(--section-rail-inset,0px))]">
					{children}
				</GridItem>
			</Grid>
		</div>
	);
}

const EDGE_TOLERANCE = 12;
const ACTIVE_OFFSET = 40;
const HASH_RESTORE_WINDOW_MS = 3000;

function readKnownHash(knownIds: ReadonlySet<string>) {
	let hash = window.location.hash.slice(1);
	try {
		hash = decodeURIComponent(hash);
	} catch {}
	return hash && knownIds.has(hash) ? hash : null;
}

function scrollToSection(scrollRoot: HTMLElement, id: string) {
	const target = document.getElementById(id);
	if (!target || !scrollRoot.contains(target)) return false;
	const margin = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
	const delta =
		target.getBoundingClientRect().top -
		scrollRoot.getBoundingClientRect().top -
		margin;
	if (Math.abs(delta) <= 0.5) return false;
	scrollRoot.scrollTop += delta;
	return true;
}

function overflowState(viewport: HTMLDivElement) {
	return {
		canScrollBack: viewport.scrollLeft > EDGE_TOLERANCE,
		canScrollForward:
			viewport.scrollLeft + viewport.clientWidth <
			viewport.scrollWidth - EDGE_TOLERANCE,
	};
}

/**
 * Sticky anchor rail for long settings pages.
 *
 * Uses Kumo `TableOfContents` for the desktop side rail and
 * `useTableOfContentsActiveId` for scroll and hash tracking against the
 * nearest Page scroll root, while keeping the horizontal overflow rail on
 * narrow viewports.
 */
function SettingsSectionNavigation({
	ariaLabel,
	items,
}: {
	ariaLabel: string;
	items: readonly SettingsSectionItem[];
}) {
	const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
	const viewportRef = useRef<HTMLDivElement>(null);
	const keyboardFocusTarget = useRef<HTMLAnchorElement | null>(null);
	const navigationRef = useCallback((node: HTMLElement | null) => {
		setScrollRoot(node?.closest<HTMLElement>('[data-slot="page"]') ?? null);
	}, []);
	const ids = useMemo(() => items.map(([, id]) => id), [items]);
	const idsKey = ids.join("\0");
	const firstSection = ids[0] ?? "";
	const { activeId, selectSection } = useTableOfContentsActiveId({
		ids,
		offset: ACTIVE_OFFSET,
		root: scrollRoot,
		trackHash: true,
	});
	const activeSection = activeId ?? firstSection;
	const activeSectionRef = useRef(activeSection);
	activeSectionRef.current = activeSection;
	const [overflow, setOverflow] = useState({
		canScrollBack: false,
		canScrollForward: false,
	});

	const updateOverflow = useCallback(() => {
		const viewport = viewportRef.current;
		if (viewport) setOverflow(overflowState(viewport));
	}, []);

	useEffect(() => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		viewport.addEventListener("scroll", updateOverflow, { passive: true });
		const resizeObserver =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(updateOverflow);
		resizeObserver?.observe(viewport);
		updateOverflow();
		return () => {
			viewport.removeEventListener("scroll", updateOverflow);
			resizeObserver?.disconnect();
		};
	}, [updateOverflow]);

	useEffect(() => {
		if (!scrollRoot) return;
		const sectionIds = idsKey ? idsKey.split("\0") : [];
		const knownIds = new Set(sectionIds);
		let restoreHashUntil = 0;
		const stopHashRestoration = () => {
			restoreHashUntil = 0;
		};
		const restoreHashTarget = () => {
			if (Date.now() > restoreHashUntil) return;
			const hash = readKnownHash(knownIds);
			if (!hash) return;
			if (scrollToSection(scrollRoot, hash)) {
				selectSection(hash);
			}
		};
		const alignToHash = () => {
			const hash = readKnownHash(knownIds);
			const focusTarget = keyboardFocusTarget.current;
			keyboardFocusTarget.current = null;
			if (!hash) return;
			restoreHashUntil = Date.now() + HASH_RESTORE_WINDOW_MS;
			selectSection(hash);
			scrollToSection(scrollRoot, hash);
			if (
				focusTarget &&
				focusTarget.isConnected &&
				focusTarget.getAttribute("href") === `#${hash}` &&
				(!document.activeElement || document.activeElement === document.body)
			) {
				focusTarget.focus({ preventScroll: true });
			}
		};
		const handleScroll = () => {
			if (Date.now() <= restoreHashUntil) return;
			const first = sectionIds[0];
			const last = sectionIds.at(-1);
			if (scrollRoot.scrollTop <= EDGE_TOLERANCE) {
				if (first && activeSectionRef.current !== first) {
					selectSection(first);
				}
				return;
			}
			if (
				scrollRoot.scrollTop + scrollRoot.clientHeight >=
				scrollRoot.scrollHeight - EDGE_TOLERANCE
			) {
				if (last && activeSectionRef.current !== last) {
					selectSection(last);
				}
			}
		};
		const mutationObserver =
			typeof MutationObserver === "undefined"
				? null
				: new MutationObserver(restoreHashTarget);

		scrollRoot.addEventListener("scroll", handleScroll, { passive: true });
		for (const eventName of ["wheel", "touchstart", "pointerdown", "keydown"]) {
			scrollRoot.addEventListener(eventName, stopHashRestoration, {
				passive: true,
			});
		}
		window.addEventListener("hashchange", alignToHash);
		mutationObserver?.observe(scrollRoot, { childList: true, subtree: true });
		alignToHash();

		return () => {
			scrollRoot.removeEventListener("scroll", handleScroll);
			for (const eventName of [
				"wheel",
				"touchstart",
				"pointerdown",
				"keydown",
			]) {
				scrollRoot.removeEventListener(eventName, stopHashRestoration);
			}
			window.removeEventListener("hashchange", alignToHash);
			mutationObserver?.disconnect();
		};
	}, [idsKey, scrollRoot, selectSection]);

	const handleSelect = (id: string, event: MouseEvent<HTMLAnchorElement>) => {
		keyboardFocusTarget.current =
			event.detail === 0 ? event.currentTarget : null;
		selectSection(id);
		if (scrollRoot && window.location.hash === `#${id}`) {
			scrollToSection(scrollRoot, id);
		}
	};

	/*
	 * A focused link scrolls fully into the rail, clear of the scroll buttons.
	 * WebKit's own focus scroll ignores scroll-padding and can leave the link
	 * under a button or a pixel past the edge. Only the rail scrolls
	 * sideways; the page keeps its place.
	 */
	const revealInRail = (link: HTMLElement) => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		const style = getComputedStyle(viewport);
		const box = viewport.getBoundingClientRect();
		const start = box.left + (parseFloat(style.scrollPaddingLeft) || 0);
		const end = box.right - (parseFloat(style.scrollPaddingRight) || 0);
		const target = link.getBoundingClientRect();
		if (target.left < start) viewport.scrollLeft -= start - target.left;
		else if (target.right > end) viewport.scrollLeft += target.right - end;
	};

	const scrollRail = (direction: -1 | 1) => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		viewport.scrollBy({
			behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
				? "instant"
				: "smooth",
			left: direction * Math.max(viewport.clientWidth * 0.75, 160),
		});
	};

	return (
		<TableOfContents
			ref={navigationRef}
			aria-label={ariaLabel}
			className="sticky top-[var(--section-rail-inset,0px)] z-10 -mx-tedix-gutter border-kumo-line border-b bg-kumo-base @min-[52rem]/settings:top-[calc(1.25rem+var(--section-rail-inset,0px))] @min-[52rem]/settings:col-start-2 @min-[52rem]/settings:row-start-1 @min-[52rem]/settings:mx-0 @min-[52rem]/settings:self-start @min-[52rem]/settings:border-b-0 @min-[52rem]/settings:bg-transparent"
		>
			<div
				ref={viewportRef}
				className="min-w-0 max-w-full scroll-px-12 overflow-x-auto overscroll-x-contain @min-[52rem]/settings:hidden"
			>
				<div className="flex w-max min-w-full items-center gap-1 px-tedix-gutter py-2">
					{items.map(([label, id]) => (
						<Link
							key={id}
							aria-current={activeSection === id ? "location" : undefined}
							data-section-current={activeSection === id || undefined}
							data-section-target={id}
							href={`#${id}`}
							onClick={(event) => handleSelect(id, event)}
							onFocus={(event) => revealInRail(event.currentTarget)}
							variant="section"
						>
							{label}
						</Link>
					))}
				</div>
			</div>
			<div className="hidden @min-[52rem]/settings:block @min-[52rem]/settings:max-h-[calc(var(--viewport-tedix-height)-8rem-var(--section-rail-inset,0px))] @min-[52rem]/settings:overflow-y-auto @min-[52rem]/settings:overscroll-y-contain">
				<TableOfContents.Title className="normal-case tracking-normal type-tedix-label">
					On this page
				</TableOfContents.Title>
				<TableOfContents.List>
					{items.map(([label, id]) => (
						<TableOfContents.Item
							key={id}
							href={`#${id}`}
							active={activeSection === id}
							onClick={(event) => handleSelect(id, event)}
						>
							{label}
						</TableOfContents.Item>
					))}
				</TableOfContents.List>
			</div>
			{overflow.canScrollBack ? (
				<Button
					aria-label={`Scroll ${ariaLabel} left`}
					className="absolute top-2 left-0 !rounded-none bg-gradient-to-r from-kumo-base from-60% to-transparent @min-[52rem]/settings:hidden"
					size="icon-sm"
					variant="ghost"
					onClick={() => scrollRail(-1)}
				>
					<CaretLeft aria-hidden size={14} />
				</Button>
			) : null}
			{overflow.canScrollForward ? (
				<Button
					aria-label={`Scroll ${ariaLabel} right`}
					className="absolute top-2 right-0 !rounded-none bg-gradient-to-l from-kumo-base from-60% to-transparent @min-[52rem]/settings:hidden"
					size="icon-sm"
					variant="ghost"
					onClick={() => scrollRail(1)}
				>
					<CaretRight aria-hidden size={14} />
				</Button>
			) : null}
		</TableOfContents>
	);
}
