import { SkeletonLine } from "@cloudflare/kumo/components/loader";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

/*
 * Generic block adapter over Kumo's own skeleton. `SkeletonLine`
 * (`@cloudflare/kumo/components/loader`; a `sketch` variant draws wireframe
 * strokes) renders `.skeleton-line` — the recessed fill plus sliding-shimmer
 * `::after` that Kumo's other loading states (Select, Breadcrumbs,
 * `Sidebar.Loading`) share. The component forwards only `className` and
 * randomizes width (30–100%) and shimmer timing for prose-mimicking rows,
 * while OS callers pass block geometry plus `aria-*`/`role`/`style` props, so
 * the carrier keeps the `ComponentProps<"div">` contract and a pinned
 * full-width SkeletonLine paints the block inside it: `flex-1` stretches it
 * to the caller's `h-*`/`size-*` on the carrier and `rounded-[inherit]` hands
 * it the carrier's radius. `bg-kumo-fill` is a utilities-layer override of
 * `.skeleton-line`'s neutral base fill, keeping the theme-adaptive token
 * without the inline-longhand shim the stylesheet-only adapter needed. The
 * app-wide `prefers-reduced-motion` block in `src/styles.css` still stops the
 * sweep. For nav-shaped placeholders `Sidebar.Loading` composes these rows
 * already — see `chat-sidebar.tsx`.
 */
function Skeleton({ className, style, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="skeleton"
			className={cn("flex flex-col rounded-lg", className)}
			style={style}
			{...props}
		>
			<SkeletonLine
				className="w-full flex-1 rounded-[inherit] bg-kumo-fill"
				minWidth={100}
				maxWidth={100}
			/>
		</div>
	);
}

export { Skeleton };
