import { buttonVariants as kumoButtonVariants } from "@cloudflare/kumo/components/button";
import type { CSSProperties } from "react";
import { cn } from "../../lib/utils";

export type ButtonVariant =
	| "default"
	| "outline"
	| "secondary"
	| "ghost"
	| "destructive"
	| "link";

export type TextButtonSize = "default" | "xs" | "sm" | "lg";
export type IconButtonSize = "icon" | "icon-xs" | "icon-sm" | "icon-lg";
type ButtonSize = TextButtonSize | IconButtonSize;

export const VARIANT_MAP = {
	default: "primary",
	outline: "outline",
	secondary: "secondary",
	ghost: "ghost",
	destructive: "destructive",
	link: "ghost",
} as const;

export const SIZE_MAP = {
	default: "base",
	xs: "xs",
	sm: "sm",
	lg: "lg",
	icon: "base",
	"icon-xs": "xs",
	"icon-sm": "sm",
	"icon-lg": "lg",
} as const;

/*
 * Kumo supplies its size classes from the package build, but a product shell's
 * button reset can resolve after those utilities. Without an
 * explicit adapter-owned role, compact text buttons inherit the document size
 * even though their markup still says `text-xs`. Keep geometry with Kumo and
 * make typography a Tedix semantic contract.
 */
const TEXT_SIZE_CLASS: Record<TextButtonSize, string> = {
	default: "type-tedix-body !font-medium",
	xs: "type-tedix-caption !font-medium",
	sm: "type-tedix-control !font-medium",
	lg: "type-tedix-body !font-medium",
};

function textSizeClass(size: ButtonSize) {
	return isIconSize(size) ? undefined : TEXT_SIZE_CLASS[size as TextButtonSize];
}

/*
 * Keep icon geometry independent of Kumo's text-size padding and gaps.
 */
const ICON_BUTTON_CLASS =
	"!p-0 !gap-0 !items-center !justify-center [&_svg]:shrink-0";

const PRODUCT_SIZE_CLASS: Partial<Record<ButtonSize, string>> = {
	xs: "!h-6",
	sm: "!h-7",
	icon: "!size-9",
	"icon-xs": "!size-6",
	"icon-sm": "!size-8",
	"icon-lg": "!size-10",
};

/*
 * Console sizes controls below the comfortable touch target for a finger, so
 * Tedix keeps a 44px floor on narrow product layouts and wherever the pointer
 * is coarse. The viewport rule makes the documented 390px contract predictable
 * even when browser device emulation reports a fine pointer; the capability
 * rule still covers tablets and touch laptops above `sm`. Radius stays with
 * Kumo's size variant (`xs` rounded-sm, `sm` rounded-md, `base`/`lg` rounded-lg)
 * — forcing `rounded-lg` on every size breaks concentric radii on compact controls.
 */
const COARSE_TOUCH_TARGET =
	"max-sm:min-h-11 max-sm:min-w-11 coarse:min-h-11 coarse:min-w-11 motion-reduce:transition-none";

/*
 * Every Kumo text size is a FIXED height (`xs` h-5, `sm` h-6.5, `base` h-9,
 * `lg` h-10) sized for one line, so a button whose child stacks two lines — a
 * name over a subtitle in a picker row — overflows its own box and paints over
 * whatever follows it. `multiline` hands the height back to the content and
 * pins the 44px floor for every pointer, not just coarse ones: a two-line row
 * needs the room regardless of input device. Single-line buttons never opt in,
 * so their metrics stay exactly Kumo's.
 */
const MULTILINE_HEIGHT = "h-auto min-h-11";

/*
 * Kumo's text buttons set no main-axis alignment, so a stretched button
 * (`w-full`, `flex-1`) shows its label at the left edge. Center it, as other
 * apps do; a row meant to read left passes `justify-start`.
 */
const CENTERED_LABEL = "justify-center";

/*
 * Kumo dims an unavailable primary action to 50% opacity. In dark mode the
 * accent then sinks into the canvas and the dark label on it, faded the same
 * way, can hardly be read. Dark mode shows it as a solid neutral control.
 * Kumo paints the fill from these variables, which the button sets inline,
 * so the overrides need `!important`.
 */
const DARK_UNAVAILABLE_PRIMARY = [
	"in-data-[mode=dark]:disabled:!opacity-100",
	"in-data-[mode=dark]:disabled:!text-kumo-subtle",
	"in-data-[mode=dark]:disabled:![--kumo-button-emphasis-bg:var(--color-kumo-tint)]",
	"in-data-[mode=dark]:disabled:![--kumo-button-emphasis-gradient-start:var(--color-kumo-tint)]",
	"in-data-[mode=dark]:disabled:![--kumo-button-emphasis-gradient-end:var(--color-kumo-tint)]",
	"in-data-[mode=dark]:disabled:![--kumo-button-emphasis-ring:var(--color-kumo-line)]",
	"in-data-[mode=dark]:aria-disabled:!opacity-100",
	"in-data-[mode=dark]:aria-disabled:!text-kumo-subtle",
	"in-data-[mode=dark]:aria-disabled:![--kumo-button-emphasis-bg:var(--color-kumo-tint)]",
	"in-data-[mode=dark]:aria-disabled:![--kumo-button-emphasis-gradient-start:var(--color-kumo-tint)]",
	"in-data-[mode=dark]:aria-disabled:![--kumo-button-emphasis-gradient-end:var(--color-kumo-tint)]",
	"in-data-[mode=dark]:aria-disabled:![--kumo-button-emphasis-ring:var(--color-kumo-line)]",
].join(" ");

/*
 * Kumo has no link variant. A link-styled action reads as text, so it drops
 * the ghost fill and the pill padding: it lines up with the words around it
 * without call-site `px-0` overrides.
 */
const LINK_CLASS =
	"bg-transparent !px-0 text-kumo-link underline-offset-4 shadow-none hover:bg-transparent hover:underline";

export function isIconSize(size: ButtonSize) {
	return size.startsWith("icon");
}

/*
 * Kumo's emphasis buttons are glossy; Tedix action fills are flat. Kumo paints
 * that gloss from four custom properties and nothing else, so the flattening
 * belongs here rather than in a CSS rule that reaches into its render tree:
 *
 *   root span  background: bg-(--kumo-button-emphasis-bg)
 *   overlay    background: linear-gradient(to bottom, -gradient-start, -gradient-end)
 *              box-shadow: inset 0 1px 0 0 var(--kumo-button-emphasis-bg)
 *              hover:     gradient-start := var(--kumo-button-emphasis-bg)
 *   ring       ring-(--kumo-button-emphasis-ring)
 *
 * Setting start === end flattens the gradient; setting `-bg` to the same value
 * makes the derived inset highlight invisible instead of reintroducing a sheen
 * one pixel tall, and keeps the hover swap flat too. Only the ring keeps its
 * darker mix, which is the button's edge rather than its fill. Kumo merges
 * `style: {...emphasisStyle, ...style}`, so a caller can still override any of
 * these per instance.
 */
export function tedixEmphasisStyle(
	variant: ButtonVariant,
	style?: CSSProperties,
): CSSProperties | undefined {
	const token =
		variant === "default"
			? "var(--tedix-action-primary)"
			: variant === "destructive"
				? "var(--tedix-action-danger)"
				: null;
	if (!token) return style;
	return {
		// Kumo's emphasis variant resolves its forced `!text-white` through this
		// palette token. Default actions pair the tenant accent with the theme
		// compiler's validated foreground; destructive actions retain true white.
		...(variant === "default"
			? { "--color-white": "var(--primary-foreground)" }
			: {}),
		"--kumo-button-emphasis-ring": `color-mix(in oklch, ${token}, black 10%)`,
		"--kumo-button-emphasis-bg": token,
		"--kumo-button-emphasis-gradient-start": token,
		"--kumo-button-emphasis-gradient-end": token,
		...style,
	} as CSSProperties;
}

export function buttonStyleClasses(
	size: ButtonSize,
	variant: ButtonVariant,
	multiline?: boolean,
) {
	const iconSize = isIconSize(size);
	return [
		COARSE_TOUCH_TARGET,
		(!multiline || iconSize) && PRODUCT_SIZE_CLASS[size],
		iconSize && ICON_BUTTON_CLASS,
		iconSize &&
			variant === "ghost" &&
			"!rounded-full focus-visible:bg-kumo-tint not-disabled:active:bg-kumo-tint",
		textSizeClass(size),
		variant === "link" && !iconSize && LINK_CLASS,
		multiline && !iconSize && MULTILINE_HEIGHT,
		!multiline && !iconSize && CENTERED_LABEL,
		variant === "default" && DARK_UNAVAILABLE_PRIMARY,
	];
}

interface ButtonVariantsProps {
	className?: string;
	multiline?: boolean;
	size?: ButtonSize;
	variant?: ButtonVariant;
}

export function buttonVariants({
	className,
	multiline,
	size = "default",
	variant = "default",
}: ButtonVariantsProps = {}) {
	return cn(
		kumoButtonVariants({
			shape: isIconSize(size) ? "square" : "base",
			size: SIZE_MAP[size],
			variant: VARIANT_MAP[variant],
		}),
		buttonStyleClasses(size, variant, multiline),
		className,
	);
}
