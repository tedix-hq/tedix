import {
	Badge as KumoBadge,
	type BadgeVariant as KumoBadgeVariant,
} from "@cloudflare/kumo/components/badge";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

type BadgeVariant = Exclude<KumoBadgeVariant, "destructive">;

/*
 * Kumo's Badge owns the pill: variant classes, the icon prop, dot appearance
 * and linked-badge hover all come from the package now, so a Kumo bump no
 * longer needs a class-table re-diff. It forwards no DOM props, so this
 * adapter keeps a plain outer span as the `data-slot` and attribute carrier —
 * title, aria-* and data-* land there while `className` stays on the pill.
 * The carrier is `display: contents`, so the pill itself is the flex/grid
 * item: it centres with its row, rows keep the pill's height, and layout
 * classes callers pass (`ml-auto`, `self-start`, `truncate`) still apply.
 *
 * Tedix additions on top of Kumo:
 * - `type-tedix-label` — the OS semantic type role other adapters also pin.
 * - `bg-transparent` on `outline` — Kumo fills outline badges with
 *   `bg-kumo-base`; shaded Apps table surfaces need the transparent pill.
 */
type BadgeProps = Omit<ComponentProps<"span">, "children"> &
	ComponentProps<typeof KumoBadge> & { variant?: BadgeVariant };

/** The states Kumo has a dot colour for; it warns about any other. */
const DOT_VARIANTS: Partial<Record<BadgeVariant, BadgeVariant>> = {
	success: "success",
	warning: "warning",
	error: "error",
};

function Badge({
	children,
	className,
	variant = "primary",
	appearance,
	icon,
	...props
}: BadgeProps) {
	const pillClass = cn(
		"type-tedix-label",
		variant === "outline" && "bg-transparent",
		className,
	);
	return (
		<span data-slot="badge" className="contents" {...props}>
			{appearance === "dot" ? (
				<KumoBadge
					appearance="dot"
					variant={DOT_VARIANTS[variant] ?? "neutral"}
					className={pillClass}
				>
					{children}
				</KumoBadge>
			) : (
				<KumoBadge
					appearance="filled"
					variant={variant}
					icon={icon}
					className={pillClass}
				>
					{children}
				</KumoBadge>
			)}
		</span>
	);
}

export { Badge, type BadgeProps, type BadgeVariant };
