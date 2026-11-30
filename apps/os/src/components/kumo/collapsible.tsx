import { Collapsible as KumoCollapsible } from "@cloudflare/kumo/components/collapsible";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

const Collapsible = KumoCollapsible.Root;

/*
 * The padded hit area sits outside the text: `-ms-2` cancels `px-2` on the
 * inline-start side (logical, so RTL works) and the label stays on the content
 * line. A full-width (`w-full`) trigger is a row, not inline text: it keeps no
 * shift, so its hover background matches the column edges instead of sticking
 * out on one side and stopping short on the other. `flush` is for inline text
 * triggers with no hit-area padding or fill.
 */
function CollapsibleTrigger({
	className,
	flush = false,
	...props
}: ComponentProps<typeof KumoCollapsible.Trigger> & { flush?: boolean }) {
	return (
		<KumoCollapsible.Trigger
			data-kumo-component="CollapsibleTrigger"
			className={cn(
				"inline-flex min-h-9 items-center gap-2 rounded-md px-2 py-1 text-left text-kumo-subtle type-tedix-control transition-colors hover:bg-kumo-tint hover:text-kumo-default aria-expanded:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-focus motion-reduce:transition-none disabled:pointer-events-none disabled:opacity-50 max-sm:min-h-11 coarse:min-h-11",
				flush ? "px-0 py-0 hover:bg-transparent" : "-ms-2 [&.w-full]:ms-0",
				className,
			)}
			{...props}
		/>
	);
}

/*
 * Kumo's raw panel snaps. Base UI publishes the collapsed/expanded extremes as
 * `data-starting-style`/`data-ending-style` plus a measured
 * `--collapsible-panel-height`, so the disclosure motion the design contract
 * allows is a height/opacity transition between those two states — the same
 * shape Kumo uses for its own `Collapsible.DefaultPanel`, on Tedix tokens.
 * The clip is what keeps the content hidden while the height runs. It is
 * `overflow: clip` with a ring-wide margin rather than `overflow: hidden`, so a
 * full-width field or button inside an open panel keeps its border and focus
 * ring instead of losing the edge that touches the panel.
 */
function CollapsibleContent({
	className,
	...props
}: ComponentProps<typeof KumoCollapsible.Panel>) {
	return (
		<KumoCollapsible.Panel
			className={cn(
				"h-[var(--collapsible-panel-height)] overflow-clip [overflow-clip-margin:0.25rem] transition-[height,opacity] duration-tedix-standard ease-tedix-standard motion-reduce:transition-none data-ending-style:h-0 data-starting-style:h-0 data-ending-style:opacity-0 data-starting-style:opacity-0",
				className,
			)}
			{...props}
		/>
	);
}

function CollapsibleDefaultTrigger({
	className,
	...props
}: ComponentProps<typeof KumoCollapsible.DefaultTrigger>) {
	return (
		<KumoCollapsible.DefaultTrigger
			className={cn(
				"-ms-2 min-h-9 max-w-full [&.w-full]:ms-0 rounded-md px-2 py-1 text-left type-tedix-control hover:bg-kumo-tint aria-expanded:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-focus max-sm:min-h-11 coarse:min-h-11 [&>span:first-child]:min-w-0 [&>span:first-child]:wrap-anywhere motion-reduce:[&_svg]:transition-none",
				className,
			)}
			{...props}
		/>
	);
}

function CollapsibleDefaultContent({
	className,
	...props
}: ComponentProps<typeof KumoCollapsible.DefaultPanel>) {
	return (
		<KumoCollapsible.DefaultPanel
			className={cn(
				"min-w-0 overflow-clip [overflow-clip-margin:0.25rem] duration-tedix-standard ease-tedix-standard motion-reduce:transition-none [&>div]:min-w-0",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
};
