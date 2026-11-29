import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import { useRouter } from "@tanstack/react-router";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";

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
			<div className="@min-[52rem]/settings:grid @min-[52rem]/settings:grid-cols-[minmax(0,1fr)_11rem] @min-[52rem]/settings:gap-8">
				<SettingsSectionNavigation ariaLabel={ariaLabel} items={items} />
				<div className="min-w-0 space-y-8 pt-5 [&>[id]]:scroll-mt-[calc(6rem+var(--section-rail-inset,0px))] @min-[52rem]/settings:col-start-1 @min-[52rem]/settings:row-start-1 @min-[52rem]/settings:pt-0 @min-[52rem]/settings:[&>[id]]:scroll-mt-[calc(2.25rem+var(--section-rail-inset,0px))]">
					{children}
				</div>
			</div>
		</div>
	);
}

const EDGE_TOLERANCE = 12;
const ACTIVE_OFFSET = 40;

function scrollToSection(scrollRoot: HTMLElement, id: string) {
	const target = document.getElementById(id);
	if (!target || !scrollRoot.contains(target)) return;
	const margin = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
	scrollRoot.scrollTop +=
		target.getBoundingClientRect().top -
		scrollRoot.getBoundingClientRect().top -
		margin;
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
 * The page owns section labels and ids; this shared composition owns genuine
 * link semantics, current-section feedback, responsive overflow, and the Kumo
 * focus/touch contract. It observes the nearest Page scroll root because OS
 * pages scroll inside the application shell rather than the document.
 */
export function SettingsSectionNavigation({
	ariaLabel,
	items,
}: {
	ariaLabel: string;
	items: readonly SettingsSectionItem[];
}) {
	const router = useRouter();
	const navigationRef = useRef<HTMLElement>(null);
	const viewportRef = useRef<HTMLDivElement>(null);
	const keyboardFocusTarget = useRef<string | null>(null);
	const firstSection = items[0]?.[1] ?? "";
	const [activeSection, setActiveSection] = useState(() => {
		if (typeof window === "undefined") return firstSection;
		const hash = window.location.hash.slice(1);
		return items.some(([, id]) => id === hash) ? hash : firstSection;
	});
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
		const navigation = navigationRef.current;
		const scrollRoot = navigation?.closest<HTMLElement>('[data-slot="page"]');
		if (!navigation || !scrollRoot) return;
		let restoreHashUntil = 0;
		const stopHashRestoration = () => {
			restoreHashUntil = 0;
		};
		const restoreHashTarget = () => {
			if (Date.now() > restoreHashUntil) return;
			const hash = window.location.hash.slice(1);
			if (!items.some(([, id]) => id === hash)) return;
			scrollToSection(scrollRoot, hash);
		};

		const updateActiveSection = () => {
			const atScrollEnd =
				scrollRoot.scrollTop + scrollRoot.clientHeight >=
				scrollRoot.scrollHeight - EDGE_TOLERANCE;
			if (atScrollEnd) {
				setActiveSection(items.at(-1)?.[1] ?? firstSection);
				return;
			}
			const sideRail =
				getComputedStyle(navigation)
					.getPropertyValue("--settings-rail")
					.trim() === "side";
			const activationLine =
				(sideRail
					? navigation.getBoundingClientRect().top
					: navigation.getBoundingClientRect().bottom) + ACTIVE_OFFSET;
			let current = firstSection;
			for (const [, id] of items) {
				const section = document.getElementById(id);
				if (!section || section.getBoundingClientRect().top > activationLine)
					break;
				current = id;
			}
			setActiveSection(current);
		};
		const updateFromHash = () => {
			const hash = window.location.hash.slice(1);
			const focusTarget = keyboardFocusTarget.current;
			keyboardFocusTarget.current = null;
			if (items.some(([, id]) => id === hash)) {
				restoreHashUntil = Date.now() + 3000;
				setActiveSection(hash);
				restoreHashTarget();
				if (
					focusTarget === hash &&
					(!document.activeElement || document.activeElement === document.body)
				) {
					Array.from(
						navigation.querySelectorAll<HTMLElement>("[data-section-target]"),
					)
						.find((link) => link.dataset.sectionTarget === hash)
						?.focus({ preventScroll: true });
				}
			} else updateActiveSection();
		};
		const mutationObserver =
			typeof MutationObserver === "undefined"
				? null
				: new MutationObserver(restoreHashTarget);

		scrollRoot.addEventListener("scroll", updateActiveSection, {
			passive: true,
		});
		for (const eventName of ["wheel", "touchstart", "pointerdown", "keydown"]) {
			scrollRoot.addEventListener(eventName, stopHashRestoration, {
				passive: true,
			});
		}
		window.addEventListener("hashchange", updateFromHash);
		const unsubscribe = router.subscribe(
			"onRendered",
			({ fromLocation, toLocation }) => {
				if (fromLocation?.hash !== toLocation.hash) updateFromHash();
			},
		);
		const resizeObserver =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(updateActiveSection);
		resizeObserver?.observe(scrollRoot);
		mutationObserver?.observe(scrollRoot, { childList: true, subtree: true });
		updateFromHash();

		return () => {
			scrollRoot.removeEventListener("scroll", updateActiveSection);
			for (const eventName of [
				"wheel",
				"touchstart",
				"pointerdown",
				"keydown",
			]) {
				scrollRoot.removeEventListener(eventName, stopHashRestoration);
			}
			window.removeEventListener("hashchange", updateFromHash);
			unsubscribe();
			resizeObserver?.disconnect();
			mutationObserver?.disconnect();
		};
	}, [firstSection, items, router]);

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
		<nav
			ref={navigationRef}
			aria-label={ariaLabel}
			className="sticky top-[var(--section-rail-inset,0px)] z-10 -mx-tedix-gutter border-kumo-line border-b bg-kumo-base @min-[52rem]/settings:top-[calc(1.25rem+var(--section-rail-inset,0px))] @min-[52rem]/settings:col-start-2 @min-[52rem]/settings:row-start-1 @min-[52rem]/settings:mx-0 @min-[52rem]/settings:self-start @min-[52rem]/settings:border-b-0 @min-[52rem]/settings:bg-transparent @min-[52rem]/settings:[--settings-rail:side]"
		>
			<div
				ref={viewportRef}
				className="min-w-0 max-w-full scroll-px-12 overflow-x-auto overscroll-x-contain @min-[52rem]/settings:max-h-[calc(var(--viewport-tedix-height)-8rem-var(--section-rail-inset,0px))] @min-[52rem]/settings:overflow-x-hidden @min-[52rem]/settings:overflow-y-auto @min-[52rem]/settings:overscroll-y-contain"
			>
				<Text
					as="p"
					tone="secondary"
					role="label"
					weight="medium"
					className="mb-2 hidden @min-[52rem]/settings:block"
				>
					On this page
				</Text>
				<div className="flex w-max min-w-full items-center gap-1 px-tedix-gutter py-2 @min-[52rem]/settings:w-full @min-[52rem]/settings:flex-col @min-[52rem]/settings:items-stretch @min-[52rem]/settings:gap-0 @min-[52rem]/settings:border-kumo-line @min-[52rem]/settings:border-s @min-[52rem]/settings:p-0">
					{items.map(([label, id]) => (
						<Link
							key={id}
							aria-current={activeSection === id ? "location" : undefined}
							data-section-current={activeSection === id || undefined}
							data-section-target={id}
							className="@min-[52rem]/settings:-ms-px @min-[52rem]/settings:min-h-8 @min-[52rem]/settings:justify-start @min-[52rem]/settings:rounded-none @min-[52rem]/settings:border-s @min-[52rem]/settings:border-transparent @min-[52rem]/settings:bg-transparent @min-[52rem]/settings:whitespace-normal @min-[52rem]/settings:data-[section-current=true]:border-kumo-brand @min-[52rem]/settings:data-[section-current=true]:bg-kumo-recessed"
							href={`#${id}`}
							onClick={(event) => {
								if (
									event.defaultPrevented ||
									event.button !== 0 ||
									event.metaKey ||
									event.ctrlKey ||
									event.shiftKey ||
									event.altKey
								)
									return;
								event.preventDefault();
								keyboardFocusTarget.current = event.detail === 0 ? id : null;
								const { pathname, search, hash } = window.location;
								if (hash === `#${id}`) {
									const root =
										navigationRef.current?.closest<HTMLElement>(
											'[data-slot="page"]',
										);
									if (root) scrollToSection(root, id);
									setActiveSection(id);
									return;
								}
								void router.navigate({
									href: `${pathname}${search}#${id}`,
									resetScroll: false,
									hashScrollIntoView: false,
								});
							}}
							onFocus={(event) => revealInRail(event.currentTarget)}
							variant="section"
						>
							{label}
						</Link>
					))}
				</div>
			</div>
			{overflow.canScrollBack ? (
				<Button
					aria-label={`Scroll ${ariaLabel} left`}
					className="absolute top-2 left-2 bg-kumo-base @min-[52rem]/settings:hidden"
					size="icon-sm"
					variant="outline"
					onClick={() => scrollRail(-1)}
				>
					<CaretLeft aria-hidden size={14} />
				</Button>
			) : null}
			{overflow.canScrollForward ? (
				<Button
					aria-label={`Scroll ${ariaLabel} right`}
					className="absolute top-2 right-2 bg-kumo-base @min-[52rem]/settings:hidden"
					size="icon-sm"
					variant="outline"
					onClick={() => scrollRail(1)}
				>
					<CaretRight aria-hidden size={14} />
				</Button>
			) : null}
		</nav>
	);
}
