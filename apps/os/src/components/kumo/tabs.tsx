"use client";
import { germanCopy } from "@/shared/os-copy-de";

import {
	Tabs as KumoTabsPrimitive,
	type TabsProps as KumoTabsProps,
} from "@cloudflare/kumo/components/tabs";
import { Tabs as TabsPrimitive } from "@cloudflare/kumo/primitives/tabs";
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import {
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

import { cn } from "@/lib/utils";

import { Button } from "./button";

function scrollTabs(
	group: HTMLElement,
	list: HTMLElement,
	direction: -1 | 1,
	keyboard: boolean,
) {
	const distance = Math.max(list.clientWidth * 0.75, 160);
	// At either end the pressed arrow disappears. Keep focus on the named
	// group so Tab reaches the selected tab without activating a different one.
	const position = Math.abs(list.scrollLeft);
	const remaining =
		direction < 0 ? position : list.scrollWidth - list.clientWidth - position;
	if (keyboard && remaining <= distance + 1)
		group.focus({ preventScroll: true });
	const rtl = getComputedStyle(list).direction === "rtl";
	list.scrollBy({
		behavior: "auto",
		left: (rtl ? -direction : direction) * distance,
	});
}

function revealSelectedTab(list: HTMLElement) {
	if (list.scrollWidth <= list.clientWidth) return;
	const tab = list.querySelector('[role="tab"][aria-selected="true"]');
	if (!tab) return;
	const rail = list.getBoundingClientRect();
	const active = tab.getBoundingClientRect();
	const inset = parseFloat(getComputedStyle(list).scrollPaddingLeft) || 0;
	const left = active.left - rail.left - inset;
	const right = active.right - rail.right + inset;
	if (left < 0 || right > 0)
		list.scrollBy({ left: left < 0 ? left : right, behavior: "instant" });
}

// Touch targets are the only sizing the wrapper adds; heights come from
// Kumo's `size` prop (base h-9, sm h-6.5) and underline's own rail. The
// segmented list pads its tabs by 2px, so it grows to 48px for 44px tabs.
const TOUCH_LIST = "max-sm:h-11 coarse:h-11";
const TOUCH_SEGMENTED_LIST = "max-sm:h-12 coarse:h-12";
const TOUCH_TAB = "max-sm:min-w-11 max-sm:px-3 coarse:min-w-11 coarse:px-3";

// Kumo does not forward an accessible name to its tablist, so the wrapper
// names the tablist itself and keeps a labelled group for the items-array API.
function KumoTabs({
	"aria-label": ariaLabel,
	className,
	variant = "segmented",
	listClassName,
	indicatorClassName,
	labels,
	tabs,
	...props
}: KumoTabsProps & { "aria-label": string }) {
	const groupRef = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		groupRef.current
			?.querySelector('[role="tablist"]')
			?.setAttribute("aria-label", ariaLabel);
	}, [ariaLabel]);
	// Counts can arrive after Kumo reveals the selected tab. Recheck on
	// layout changes only so the arrows can still scroll away from it.
	useLayoutEffect(() => {
		const list =
			groupRef.current?.querySelector<HTMLElement>('[role="tablist"]');
		if (!list || variant !== "underline") return;
		const observer = new ResizeObserver(() => revealSelectedTab(list));
		observer.observe(list);
		for (const tab of list.querySelectorAll('[role="tab"]'))
			observer.observe(tab);
		return () => observer.disconnect();
	}, [variant, props.value, tabs?.length]);
	const scroll = (direction: -1 | 1, keyboard: boolean) => {
		const group = groupRef.current;
		const list = group?.querySelector<HTMLElement>('[role="tablist"]');
		if (group && list) scrollTabs(group, list, direction, keyboard);
	};
	const isUnderline = variant === "underline";
	return (
		<div
			ref={groupRef}
			tabIndex={-1}
			role="group"
			aria-label={ariaLabel}
			className={cn(
				"group/routed-tabs focus-visible:ring-2 focus-visible:ring-kumo-brand relative min-w-0 max-w-full [&_[data-kumo-part=overflow-control][aria-hidden=true]]:hidden max-sm:[&_[data-kumo-part=overflow-control]]:min-h-11 max-sm:[&_[data-kumo-part=overflow-control]]:min-w-11 coarse:[&_[data-kumo-part=overflow-control]]:min-h-11 coarse:[&_[data-kumo-part=overflow-control]]:min-w-11",
				className,
			)}
		>
			<KumoTabsPrimitive
				className="max-w-full"
				variant={variant}
				listClassName={cn(
					"max-w-full",
					isUnderline ? TOUCH_LIST : TOUCH_SEGMENTED_LIST,
					isUnderline
						? "box-content h-9 w-full scroll-smooth motion-reduce:scroll-auto gap-0 border-kumo-hairline border-b pb-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
						: "bg-kumo-recessed ring-1 ring-inset ring-kumo-hairline",
					listClassName,
				)}
				indicatorClassName={cn(
					isUnderline
						? "h-0.5 bg-kumo-brand"
						: "bg-kumo-base shadow-none ring-1 ring-inset ring-kumo-line",
					indicatorClassName,
				)}
				labels={labels}
				tabs={tabs?.map((tab) => ({
					...tab,
					className: cn(
						"shrink-0 whitespace-nowrap focus-visible:ring-inset",
						TOUCH_TAB,
						isUnderline
							? "h-full justify-center rounded-none px-3 py-0 type-tedix-control text-kumo-subtle hover:bg-transparent! hover:text-kumo-default aria-selected:text-kumo-default"
							: "py-0 type-tedix-control",
						tab.className,
					),
				}))}
				{...props}
			/>
			{/* Kumo 2.19.1 still renders overflow controls only for segmented tabs. */}
			{isUnderline && (
				<>
					<Button
						type="button"
						data-kumo-part="overflow-control"
						aria-label={
							labels?.scrollStart ??
							germanCopy(
								`Scroll ${ariaLabel} left`,
								`${ariaLabel}: nach links scrollen`,
							)
						}
						className="absolute start-0 top-0 z-10 hidden !rounded-none bg-gradient-to-r from-kumo-canvas from-60% to-transparent rtl:bg-gradient-to-l group-has-[[role=tablist][data-overflow-start]]/routed-tabs:flex"
						size="icon-sm"
						variant="ghost"
						onClick={(event) => scroll(-1, event.detail === 0)}
					>
						<CaretLeft aria-hidden size={14} className="rtl:-scale-x-100" />
					</Button>
					<Button
						type="button"
						data-kumo-part="overflow-control"
						aria-label={
							labels?.scrollEnd ??
							germanCopy(
								`Scroll ${ariaLabel} right`,
								`${ariaLabel}: nach rechts scrollen`,
							)
						}
						className="absolute end-0 top-0 z-10 hidden !rounded-none bg-gradient-to-l from-kumo-canvas from-60% to-transparent rtl:bg-gradient-to-r group-has-[[role=tablist][data-overflow-end]]/routed-tabs:flex"
						size="icon-sm"
						variant="ghost"
						onClick={(event) => scroll(1, event.detail === 0)}
					>
						<CaretRight aria-hidden size={14} className="rtl:-scale-x-100" />
					</Button>
				</>
			)}
		</div>
	);
}

// Panel composition and the quiet Outputs filter still use the compound API.
// Routed bars use KumoTabs variant="underline".
function Tabs({
	className,
	orientation = "horizontal",
	...props
}: TabsPrimitive.Root.Props) {
	return (
		<TabsPrimitive.Root
			data-kumo-component="Tabs"
			data-orientation={orientation}
			className={cn(
				"group/tabs flex min-w-0 gap-2 data-[orientation=horizontal]:flex-col",
				className,
			)}
			orientation={orientation}
			{...props}
		/>
	);
}

function TabsList({
	className,
	variant,
	children,
	...props
}: TabsPrimitive.List.Props & {
	variant: "filter" | "line";
}) {
	const listRef = useRef<HTMLDivElement>(null);
	const overflow = useTabsOverflow(listRef);
	const accessibleName =
		typeof props["aria-label"] === "string" ? props["aria-label"] : "tabs";
	const scroll = (direction: -1 | 1, keyboard: boolean) => {
		const list = listRef.current;
		if (list?.parentElement)
			scrollTabs(list.parentElement, list, direction, keyboard);
	};
	return (
		<div
			role="group"
			aria-label={accessibleName}
			tabIndex={-1}
			className="relative min-w-0 max-w-full focus-visible:ring-2 focus-visible:ring-kumo-brand"
		>
			<TabsPrimitive.List
				ref={listRef}
				data-kumo-part="list"
				data-variant={variant}
				data-overflow-start={overflow.canScrollStart ? "" : undefined}
				data-overflow-end={overflow.canScrollEnd ? "" : undefined}
				// Tabs inherit their weight: an unlayered reset puts
				// `font: inherit` on every button.
				className={cn(
					"group/tabs-list font-medium scroll-smooth motion-reduce:scroll-auto relative isolate flex w-fit max-w-full min-w-0 scroll-px-(--scroll-fade-width) items-stretch overflow-x-auto overflow-y-hidden overscroll-x-contain [--scroll-fade-width:3rem] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
					"data-[variant=filter]:h-8 data-[variant=filter]:gap-1 data-[variant=filter]:bg-transparent max-sm:data-[variant=filter]:h-11 coarse:data-[variant=filter]:h-11",
					"data-[variant=line]:box-content data-[variant=line]:h-9 data-[variant=line]:w-full data-[variant=line]:gap-0 data-[variant=line]:border-kumo-hairline data-[variant=line]:border-b max-sm:data-[variant=line]:h-11 coarse:data-[variant=line]:h-11",
					"group-data-[orientation=vertical]/tabs:h-fit group-data-[orientation=vertical]/tabs:flex-col",
					className,
				)}
				{...props}
			>
				{children}
				<TabsPrimitive.Indicator
					className={cn(
						"absolute left-0 z-0 w-(--active-tab-width) translate-x-(--active-tab-left) transition-[transform,width,height,opacity] duration-tedix-structural ease-tedix-standard motion-reduce:transition-none data-[rendered=false]:scale-90 data-[rendered=false]:opacity-0",
						"group-data-[variant=filter]/tabs-list:top-(--active-tab-top) group-data-[variant=filter]/tabs-list:h-(--active-tab-height) group-data-[variant=filter]/tabs-list:rounded-lg group-data-[variant=filter]/tabs-list:bg-kumo-fill",
						"group-data-[variant=line]/tabs-list:bottom-0 group-data-[variant=line]/tabs-list:h-0.5 group-data-[variant=line]/tabs-list:bg-kumo-brand",
					)}
				/>
			</TabsPrimitive.List>
			{overflow.canScrollStart ? (
				<div className="pointer-events-none absolute top-0 bottom-px left-0 z-10 flex items-center bg-gradient-to-r from-kumo-canvas via-kumo-canvas via-70% to-transparent pr-7">
					<Button
						type="button"
						aria-label={germanCopy(
							`Scroll ${accessibleName} left`,
							`${accessibleName}: nach links scrollen`,
						)}
						className="pointer-events-auto bg-kumo-canvas"
						size="icon-sm"
						variant="ghost"
						onClick={(event) => scroll(-1, event.detail === 0)}
					>
						<CaretLeft aria-hidden size={14} />
					</Button>
				</div>
			) : null}
			{overflow.canScrollEnd ? (
				<div className="pointer-events-none absolute top-0 right-0 bottom-px z-10 flex items-center bg-gradient-to-l from-kumo-canvas via-kumo-canvas via-70% to-transparent pl-7">
					<Button
						type="button"
						aria-label={germanCopy(
							`Scroll ${accessibleName} right`,
							`${accessibleName}: nach rechts scrollen`,
						)}
						className="pointer-events-auto bg-kumo-canvas"
						size="icon-sm"
						variant="ghost"
						onClick={(event) => scroll(1, event.detail === 0)}
					>
						<CaretRight aria-hidden size={14} />
					</Button>
				</div>
			) : null}
		</div>
	);
}

function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props) {
	return (
		<TabsPrimitive.Tab
			data-kumo-part="tab"
			className={cn(
				"relative z-1 flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded bg-transparent px-2.5 type-tedix-control text-kumo-subtle outline-none max-sm:min-w-11 max-sm:px-3 coarse:min-w-11 coarse:px-3",
				"hover:text-kumo-default focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-brand disabled:pointer-events-none disabled:opacity-50 aria-selected:text-kumo-default",
				"group-data-[variant=filter]/tabs-list:h-full group-data-[variant=filter]/tabs-list:rounded-lg group-data-[variant=filter]/tabs-list:px-3 group-data-[variant=filter]/tabs-list:hover:bg-kumo-tint max-sm:group-data-[variant=filter]/tabs-list:px-2",
				"group-data-[variant=line]/tabs-list:h-full group-data-[variant=line]/tabs-list:rounded-none group-data-[variant=line]/tabs-list:px-3 group-data-[variant=line]/tabs-list:py-0",
				className,
			)}
			{...props}
		/>
	);
}

function useTabsOverflow(ref: RefObject<HTMLElement | null>) {
	const [state, setState] = useState({
		isOverflowing: false,
		canScrollStart: false,
		canScrollEnd: false,
	});

	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		setState((current) => nextTabsOverflowState(element, current));
	}, [ref]);

	useEffect(() => {
		const element = ref.current;
		if (!element) return;

		const check = () => {
			setState((current) => nextTabsOverflowState(element, current));
		};
		// Deep links can select a tab beyond the arrows. Reveal it on layout
		// or selection changes, never in response to a manual scroll.
		const resizeObserver = new ResizeObserver(() => {
			revealSelectedTab(element);
			check();
		});
		const mutationObserver = new MutationObserver((records) => {
			if (records.some((record) => record.attributeName === "aria-selected"))
				revealSelectedTab(element);
			check();
		});
		resizeObserver.observe(element);
		mutationObserver.observe(element, {
			childList: true,
			characterData: true,
			subtree: true,
			// The selected-tab highlight takes its tab's size through its style.
			attributes: true,
			attributeFilter: ["style", "aria-selected"],
		});
		element.addEventListener("scroll", check, { passive: true });
		// The highlight follows its tab's new width a moment after the tab
		// changes, and animates there. While it is still the old, wider size
		// it makes the list scrollable; unless the list is read again when it
		// settles, a scroll button stays over a tab's Close on a phone.
		element.addEventListener("transitionend", check);
		element.addEventListener("transitioncancel", check);
		check();

		return () => {
			resizeObserver.disconnect();
			mutationObserver.disconnect();
			element.removeEventListener("scroll", check);
			element.removeEventListener("transitionend", check);
			element.removeEventListener("transitioncancel", check);
		};
	}, [ref]);

	return state;
}

function nextTabsOverflowState(
	element: HTMLElement,
	current: {
		isOverflowing: boolean;
		canScrollStart: boolean;
		canScrollEnd: boolean;
	},
) {
	const maxScrollLeft = Math.max(0, element.scrollWidth - element.clientWidth);
	const scrollLeft = Math.min(Math.max(0, element.scrollLeft), maxScrollLeft);
	const next = {
		isOverflowing: maxScrollLeft > 1,
		canScrollStart: scrollLeft > 1,
		canScrollEnd: maxScrollLeft - scrollLeft > 1,
	};
	return current.isOverflowing === next.isOverflowing &&
		current.canScrollStart === next.canScrollStart &&
		current.canScrollEnd === next.canScrollEnd
		? current
		: next;
}

function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props) {
	return (
		<TabsPrimitive.Panel
			className={cn(
				"min-w-0 flex-1 text-kumo-default type-tedix-body outline-none",
				className,
			)}
			{...props}
		/>
	);
}

export { KumoTabs, Tabs, TabsContent, TabsList, TabsTrigger };
