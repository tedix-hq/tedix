import { Button as KumoButton } from "@cloudflare/kumo/components/button";
import { ButtonGroup as KumoButtonGroup } from "@cloudflare/kumo/components/button-group";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Button as ButtonPrimitive } from "@cloudflare/kumo/primitives/button";
import {
	type ButtonHTMLAttributes,
	type CSSProperties,
	cloneElement,
	forwardRef,
	isValidElement,
	useId,
	type ReactElement,
	type ReactNode,
	type Ref,
} from "react";
import { cn } from "../../lib/utils";
import {
	buttonStyleClasses,
	buttonVariants,
	isIconSize,
	SIZE_MAP,
	tedixEmphasisStyle,
	VARIANT_MAP,
	type ButtonVariant,
	type IconButtonSize,
	type TextButtonSize,
} from "./button-styles";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

type RenderElement = ReactElement<{
	children?: ReactNode;
	className?: string;
	"data-kumo-component"?: string;
	"data-slot"?: string;
	style?: CSSProperties;
	title?: string;
	href?: unknown;
	to?: unknown;
}>;

interface ButtonBaseProps extends Omit<
	ButtonHTMLAttributes<HTMLButtonElement>,
	"title"
> {
	icon?: ReactNode;
	loading?: boolean;
	nativeButton?: boolean;
	render?: RenderElement;
	title?: ReactNode;
	variant?: ButtonVariant;
}

type IconButtonAccessibleName =
	| { "aria-label": string; "aria-labelledby"?: string }
	| { "aria-label"?: string; "aria-labelledby": string }
	| {
			"aria-label"?: string;
			"aria-labelledby"?: string;
			title: string | number;
	  };

/*
 * `multiline` is only meaningful for text sizes: icon sizes are square
 * (`size-*` on both axes), so releasing their height would just deform them.
 */
type ButtonProps =
	| (ButtonBaseProps & { multiline?: boolean; size?: TextButtonSize })
	| (ButtonBaseProps &
			IconButtonAccessibleName & { multiline?: never; size: IconButtonSize });

function ButtonTooltip({
	children,
	disabled,
	title,
}: {
	children: ReactElement<{ "aria-describedby"?: string }>;
	disabled?: boolean;
	title?: ReactNode;
}) {
	const tooltipId = useId();
	if (title == null || title === false || title === "") return children;
	const description = [children.props["aria-describedby"], tooltipId]
		.filter(Boolean)
		.join(" ");
	return (
		<Tooltip>
			<TooltipTrigger
				aria-describedby={description}
				render={
					disabled ? (
						<span className="inline-flex" />
					) : (
						cloneElement(children, { "aria-describedby": description })
					)
				}
			>
				{disabled ? children : undefined}
			</TooltipTrigger>
			<TooltipContent id={tooltipId}>{title}</TooltipContent>
		</Tooltip>
	);
}

const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
	{
		children,
		className,
		icon,
		loading,
		multiline,
		nativeButton: _nativeButton,
		render,
		size = "default",
		style,
		title,
		variant = "default",
		...props
	},
	ref,
) {
	// A named control containing only decorative content is an icon action,
	// even when its caller supplies a text-size alias (as Feed reactions do).
	if (
		!multiline &&
		!isIconSize(size) &&
		(props["aria-label"] || props["aria-labelledby"] || title) &&
		isValidElement<{ "aria-hidden"?: boolean | "true" | "false" }>(children) &&
		(children.props["aria-hidden"] === true ||
			children.props["aria-hidden"] === "true")
	) {
		size = "icon";
	}
	const accessibleName =
		props["aria-label"] ??
		(typeof title === "string" || typeof title === "number"
			? String(title)
			: undefined) ??
		(isIconSize(size) && typeof children === "string" ? children : undefined);
	if (render) {
		const disabled = loading || props.disabled;
		const renderElement = disabled
			? cloneElement(render, { href: undefined, to: undefined })
			: render;

		return (
			<ButtonTooltip title={title} disabled={disabled}>
				<ButtonPrimitive
					data-slot="button"
					{...props}
					ref={ref as Ref<HTMLElement>}
					render={renderElement}
					nativeButton={_nativeButton ?? render.type === "button"}
					disabled={disabled}
					aria-disabled={disabled || undefined}
					aria-label={isIconSize(size) ? accessibleName : props["aria-label"]}
					aria-busy={loading || undefined}
					className={buttonVariants({
						className: cn(render.props.className, className),
						multiline,
						size,
						variant,
					})}
					data-icon-only={isIconSize(size) || undefined}
					data-kumo-component="LinkButton"
					style={tedixEmphasisStyle(variant, style)}
				>
					{loading ? <Loader aria-label="Loading" size={14} /> : icon}
					{children ?? render.props.children}
				</ButtonPrimitive>
			</ButtonTooltip>
		);
	}

	const shape = isIconSize(size) ? "square" : "base";
	const nativeClassName = cn(
		buttonStyleClasses(size, variant, multiline),
		className,
	);
	if (
		import.meta.env.DEV &&
		shape === "square" &&
		!accessibleName &&
		!props["aria-labelledby"]
	) {
		console.warn(
			"[Tedix Kumo Button]: icon buttons need an aria-label, aria-labelledby, or string title.",
		);
	}

	if (shape === "square") {
		return (
			<ButtonTooltip title={title} disabled={loading || props.disabled}>
				<KumoButton
					data-slot="button"
					{...props}
					ref={ref}
					aria-label={accessibleName as string}
					className={nativeClassName}
					data-icon-only="true"
					icon={icon}
					loading={loading}
					shape="square"
					size={SIZE_MAP[size]}
					style={tedixEmphasisStyle(variant, style)}
					variant={VARIANT_MAP[variant]}
				>
					{children}
				</KumoButton>
			</ButtonTooltip>
		);
	}

	return (
		<ButtonTooltip title={title} disabled={loading || props.disabled}>
			<KumoButton
				data-slot="button"
				{...props}
				ref={ref}
				aria-label={accessibleName}
				className={nativeClassName}
				icon={icon}
				loading={loading}
				shape="base"
				size={SIZE_MAP[size]}
				style={tedixEmphasisStyle(variant, style)}
				variant={VARIANT_MAP[variant]}
			>
				{children}
			</KumoButton>
		</ButtonTooltip>
	);
});

const ButtonGroup = KumoButtonGroup;

export { Button, ButtonGroup, type ButtonProps, buttonVariants };
