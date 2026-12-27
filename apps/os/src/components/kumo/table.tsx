"use client";

import { Table as KumoTable } from "@cloudflare/kumo/components/table";
import type * as React from "react";
import { useEffect, useRef } from "react";
import { cn } from "./cn";

const FOCUS_SCROLL_MARGIN = 8;

const STICKY_STACKED_RESET =
	"group-data-[mobile-layout=stacked]/table:max-sm:static group-data-[mobile-layout=stacked]/table:max-sm:z-auto group-data-[mobile-layout=stacked]/table:max-sm:bg-transparent group-data-[mobile-layout=stacked]/table:max-sm:before:hidden";

function scrollFocusedCellIntoView(
	container: HTMLDivElement,
	target: EventTarget | null,
) {
	if (
		!(target instanceof HTMLElement) ||
		target === container ||
		container.scrollWidth <= container.clientWidth + 1
	)
		return;
	if (target.closest("[data-sticky]")) return;
	const containerRect = container.getBoundingClientRect();
	const targetRect = target.getBoundingClientRect();
	if (targetRect.width === 0 && targetRect.height === 0) return;

	const row = target.closest("tr");
	const stickyLeft = row?.querySelector<HTMLElement>('[data-sticky="left"]');
	const stickyRight = row?.querySelector<HTMLElement>('[data-sticky="right"]');
	const leftInset =
		stickyLeft && getComputedStyle(stickyLeft).position === "sticky"
			? stickyLeft.getBoundingClientRect().width
			: 0;
	const rightInset =
		stickyRight && getComputedStyle(stickyRight).position === "sticky"
			? stickyRight.getBoundingClientRect().width
			: 0;

	const visibleLeft = containerRect.left + leftInset;
	const visibleRight = containerRect.right - rightInset;

	if (targetRect.right > visibleRight - FOCUS_SCROLL_MARGIN) {
		const scrollRightDelta =
			targetRect.right - (visibleRight - FOCUS_SCROLL_MARGIN);
		const maxDelta = Math.max(
			0,
			targetRect.left - (visibleLeft + FOCUS_SCROLL_MARGIN),
		);
		container.scrollLeft += Math.min(scrollRightDelta, maxDelta);
	} else if (targetRect.left < visibleLeft + FOCUS_SCROLL_MARGIN) {
		container.scrollLeft -= visibleLeft + FOCUS_SCROLL_MARGIN - targetRect.left;
	}
}

type TableProps = React.ComponentProps<typeof KumoTable> & {
	containerClassName?: string;
	scrollLabel?: string;
	mobileLayout?: "scroll" | "stacked";
	/** `bounded` frames a table on the page canvas; never use it inside a card. */
	appearance?: "inline" | "bounded";
};

/**
 * Marks which edges of the scroller still hide columns. Overlay scrollbars
 * (macOS, phones) show nothing until someone scrolls, so a table one column
 * wider than its lane otherwise reads as a clipped last column. A side with a
 * sticky column already shows where the table continues, and fading it would
 * hide that column, so it is left unmarked.
 */
function useScrollEdges(ref: React.RefObject<HTMLDivElement | null>) {
	useEffect(() => {
		const scroller = ref.current;
		if (!scroller) return;
		const update = () => {
			const maxScrollLeft = scroller.scrollWidth - scroller.clientWidth;
			const scrollLeft = Math.abs(scroller.scrollLeft);
			const sticky = (side: "left" | "right") => {
				const cell = scroller.querySelector(`[data-sticky="${side}"]`);
				return !!cell && getComputedStyle(cell).position === "sticky";
			};
			scroller.toggleAttribute(
				"data-scroll-start",
				scrollLeft > 1 && !sticky("left"),
			);
			scroller.toggleAttribute(
				"data-scroll-end",
				maxScrollLeft - scrollLeft > 1 && !sticky("right"),
			);
		};
		update();
		scroller.addEventListener("scroll", update, { passive: true });
		if (typeof ResizeObserver === "undefined")
			return () => scroller.removeEventListener("scroll", update);
		const observer = new ResizeObserver(update);
		observer.observe(scroller);
		if (scroller.firstElementChild)
			observer.observe(scroller.firstElementChild);
		return () => {
			scroller.removeEventListener("scroll", update);
			observer.disconnect();
		};
	}, [ref]);
}

/*
 * Fade the content, not the surface, toward a hidden edge: a mask reads the
 * same on any background in light and dark mode.
 */
const SCROLL_EDGE_FADE = [
	"data-[scroll-end]:[mask-image:linear-gradient(to_right,#000_calc(100%-3rem),transparent)]",
	"data-[scroll-start]:[mask-image:linear-gradient(to_left,#000_calc(100%-3rem),transparent)]",
	"data-[scroll-start]:data-[scroll-end]:[mask-image:linear-gradient(to_right,transparent,#000_3rem,#000_calc(100%-3rem),transparent)]",
].join(" ");

function Table({
	className,
	containerClassName,
	scrollLabel,
	mobileLayout = "scroll",
	appearance = "inline",
	...props
}: TableProps) {
	const scrollerRef = useRef<HTMLDivElement>(null);
	useScrollEdges(scrollerRef);
	return (
		<div
			ref={scrollerRef}
			data-slot="table-container"
			data-focus-ring="inset"
			className={cn(
				"relative w-full min-w-0 max-w-full overflow-x-auto overscroll-x-contain",
				SCROLL_EDGE_FADE,
				appearance === "bounded" &&
					"rounded-xl border border-kumo-line bg-kumo-base",
				scrollLabel &&
					"focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-focus",
				containerClassName,
			)}
			aria-label={scrollLabel}
			role={scrollLabel ? "region" : undefined}
			tabIndex={scrollLabel ? 0 : undefined}
			onFocus={(event) =>
				scrollFocusedCellIntoView(event.currentTarget, event.target)
			}
		>
			<KumoTable
				data-slot="table"
				role="table"
				data-mobile-layout={mobileLayout}
				className={cn(
					"group/table caption-bottom",
					mobileLayout === "stacked" &&
						"max-sm:block max-sm:[&>thead]:sr-only max-sm:[&>tbody]:grid",
					className,
				)}
				{...props}
			/>
		</div>
	);
}

function TableHeader({
	className,
	variant = "compact",
	...props
}: React.ComponentProps<typeof KumoTable.Header>) {
	return (
		<KumoTable.Header
			data-slot="table-header"
			className={className}
			variant={variant}
			{...props}
		/>
	);
}

function TableBody({
	className,
	...props
}: React.ComponentProps<typeof KumoTable.Body>) {
	return (
		<KumoTable.Body data-slot="table-body" className={className} {...props} />
	);
}

function TableFooter({
	className,
	...props
}: React.ComponentProps<typeof KumoTable.Footer>) {
	return (
		<KumoTable.Footer
			data-slot="table-footer"
			className={cn("bg-kumo-elevated font-medium", className)}
			{...props}
		/>
	);
}

function TableRow({
	className,
	variant,
	...props
}: React.ComponentProps<typeof KumoTable.Row>) {
	return (
		<KumoTable.Row
			role="row"
			data-slot="table-row"
			variant={variant ?? "default"}
			className={cn(
				"border-kumo-hairline border-b even:bg-transparent even:[--kumo-table-row-bg:var(--color-kumo-base)] last:border-b-0 group-data-[mobile-layout=stacked]/table:max-sm:grid group-data-[mobile-layout=stacked]/table:max-sm:py-3 hover:bg-kumo-tint hover:[--kumo-table-row-bg:var(--color-kumo-tint)] data-[state=selected]:bg-kumo-tint",
				className,
			)}
			{...props}
		/>
	);
}

function TableHead({
	className,
	scope = "col",
	sticky,
	...props
}: React.ComponentProps<typeof KumoTable.Head> &
	Pick<React.ComponentProps<"th">, "scope" | "colSpan" | "rowSpan">) {
	const isRowHeader = scope === "row" || scope === "rowgroup";
	return (
		<KumoTable.Head
			role={isRowHeader ? "rowheader" : "columnheader"}
			data-slot="table-head"
			data-sticky={sticky || undefined}
			sticky={sticky}
			className={cn(
				"h-10 whitespace-nowrap text-left align-middle font-medium text-kumo-subtle type-tedix-body [&:has([role=checkbox])]:pr-0",
				isRowHeader && "text-kumo-default",
				sticky && STICKY_STACKED_RESET,
				className,
			)}
			{...{ scope, ...props }}
		/>
	);
}

function TableCell({
	className,
	label,
	sticky,
	children,
	...props
}: React.ComponentProps<typeof KumoTable.Cell> & { label?: React.ReactNode }) {
	return (
		<KumoTable.Cell
			role="cell"
			data-slot="table-cell"
			data-sticky={sticky || undefined}
			sticky={sticky}
			className={cn(
				// Kumo's table root pins `text-base` (16px) and its cell adds no
				// type class of its own, so an unstyled operational cell renders two
				// tiers above the Console. TableCell owns the body role the way
				// TableHead owns the label role; the role class is `!important`, so
				// call sites style colour and layout and no longer guess at
				// `text-sm`/`text-xs` on the cell itself. A genuinely smaller
				// fragment (a truncated id, secondary metadata) belongs in a child
				// element, which keeps its own size.
				"whitespace-nowrap align-middle type-tedix-body [&:has([role=checkbox])]:pr-0 group-data-[mobile-layout=stacked]/table:max-sm:flex group-data-[mobile-layout=stacked]/table:max-sm:min-w-0 group-data-[mobile-layout=stacked]/table:max-sm:items-start group-data-[mobile-layout=stacked]/table:max-sm:justify-between group-data-[mobile-layout=stacked]/table:max-sm:gap-3 group-data-[mobile-layout=stacked]/table:max-sm:whitespace-normal group-data-[mobile-layout=stacked]/table:max-sm:break-words",
				sticky && STICKY_STACKED_RESET,
				className,
			)}
			{...props}
		>
			{label != null ? (
				<>
					<span
						aria-hidden="true"
						className="hidden shrink-0 text-left text-kumo-subtle group-data-[mobile-layout=stacked]/table:max-sm:block"
					>
						{label}
					</span>
					<span className="min-w-0 group-data-[mobile-layout=stacked]/table:max-sm:wrap-anywhere group-data-[mobile-layout=stacked]/table:max-sm:text-right">
						{children}
					</span>
				</>
			) : (
				children
			)}
		</KumoTable.Cell>
	);
}

function TableCaption({
	className,
	...props
}: React.ComponentProps<"caption">) {
	return (
		<caption
			data-slot="table-caption"
			className={cn("mt-4 text-kumo-subtle type-tedix-body", className)}
			{...props}
		/>
	);
}

export {
	Table,
	TableBody,
	TableCaption,
	TableCell,
	TableFooter,
	TableHead,
	TableHeader,
	TableRow,
};
