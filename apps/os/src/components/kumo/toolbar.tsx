"use client";

import { InputGroup as KumoInputGroup } from "@cloudflare/kumo/components/input-group";
import {
	Toolbar as KumoToolbar,
	type ToolbarButtonProps as KumoToolbarButtonProps,
	type ToolbarInputGroupProps as KumoToolbarInputGroupProps,
	type ToolbarInputProps as KumoToolbarInputProps,
	type ToolbarLinkProps as KumoToolbarLinkProps,
	type ToolbarProps as KumoToolbarProps,
	type ToolbarSize,
} from "@cloudflare/kumo/components/toolbar";
import {
	cloneElement,
	createContext,
	forwardRef,
	type ReactElement,
	type ReactNode,
	useContext,
	useId,
} from "react";

import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

const ToolbarSizeContext = createContext<ToolbarSize>("base");

/*
 * Keep every item in a grouped toolbar on the same height so icon controls,
 * text actions, and inputs align cleanly inside one card. `sm` uses 32px to
 * match Tedix's `icon-sm` header controls instead of Kumo's 26px `h-6.5`.
 */
const TOOLBAR_TEXT_SIZE_CLASS: Record<ToolbarSize, string> = {
	xs: "!h-6 type-tedix-caption !font-medium",
	sm: "!h-8 type-tedix-control !font-medium",
	base: "!h-9 type-tedix-body !font-medium",
	lg: "!h-10 type-tedix-body !font-medium",
};

const TOOLBAR_ICON_SIZE_CLASS: Record<ToolbarSize, string> = {
	xs: "!size-6 !p-0 !gap-0 !items-center !justify-center [&_svg]:shrink-0",
	sm: "!size-8 !p-0 !gap-0 !items-center !justify-center [&_svg]:shrink-0",
	base: "!size-9 !p-0 !gap-0 !items-center !justify-center [&_svg]:shrink-0",
	lg: "!size-10 !p-0 !gap-0 !items-center !justify-center [&_svg]:shrink-0",
};

const TOOLBAR_INPUT_SIZE_CLASS: Record<ToolbarSize, string> = {
	xs: "!h-6 type-tedix-caption",
	sm: "!h-8 type-tedix-control",
	base: "!h-9 type-tedix-body",
	lg: "!h-10 type-tedix-body",
};

const COARSE_TOUCH_TARGET =
	"max-sm:min-h-11 max-sm:min-w-11 coarse:min-h-11 coarse:min-w-11 motion-reduce:transition-none";
const COARSE_INPUT_TARGET =
	"max-sm:min-h-11 coarse:min-h-11 motion-reduce:transition-none";

function ToolbarTooltip({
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

type ToolbarProps = KumoToolbarProps;
type ToolbarButtonProps = KumoToolbarButtonProps;
type ToolbarLinkProps = KumoToolbarLinkProps;
type ToolbarInputProps = KumoToolbarInputProps;
type ToolbarInputGroupProps = KumoToolbarInputGroupProps;

const ToolbarRoot = forwardRef<HTMLDivElement, ToolbarProps>(function Toolbar(
	{ children, className, size = "base", ...props },
	ref,
) {
	return (
		<ToolbarSizeContext.Provider value={size}>
			<KumoToolbar
				ref={ref}
				size={size}
				className={
					typeof className === "function"
						? (state) => cn("min-w-0", className(state))
						: cn("min-w-0", className)
				}
				{...props}
			>
				{children}
			</KumoToolbar>
		</ToolbarSizeContext.Provider>
	);
});

const ToolbarButton = forwardRef<HTMLButtonElement, ToolbarButtonProps>(
	function ToolbarButton(
		{ children, className, disabled, icon, loading, shape, title, ...props },
		ref,
	) {
		const size = useContext(ToolbarSizeContext);
		const isIconOnly =
			shape === "square" ||
			shape === "circle" ||
			(shape == null && children == null && icon != null);
		const accessibleName =
			props["aria-label"] ??
			(typeof title === "string" || typeof title === "number"
				? String(title)
				: undefined);
		const buttonClassName = cn(
			COARSE_TOUCH_TARGET,
			isIconOnly
				? TOOLBAR_ICON_SIZE_CLASS[size]
				: TOOLBAR_TEXT_SIZE_CLASS[size],
			"focus-visible:bg-kumo-tint not-disabled:active:bg-kumo-tint",
			className,
		);
		const button =
			shape === "square" || shape === "circle" ? (
				<KumoToolbar.Button
					{...props}
					ref={ref}
					aria-label={accessibleName as string}
					className={buttonClassName}
					data-icon-only="true"
					disabled={disabled}
					icon={icon}
					loading={loading}
					shape={shape}
				>
					{children}
				</KumoToolbar.Button>
			) : (
				<KumoToolbar.Button
					{...props}
					ref={ref}
					aria-label={isIconOnly ? accessibleName : props["aria-label"]}
					className={buttonClassName}
					data-icon-only={isIconOnly || undefined}
					disabled={disabled}
					icon={icon}
					loading={loading}
					shape={shape}
				>
					{children}
				</KumoToolbar.Button>
			);

		return (
			<ToolbarTooltip title={title} disabled={Boolean(loading || disabled)}>
				{button}
			</ToolbarTooltip>
		);
	},
);

const ToolbarLink = forwardRef<HTMLAnchorElement, ToolbarLinkProps>(
	function ToolbarLink({ children, className, icon, shape, ...props }, ref) {
		const size = useContext(ToolbarSizeContext);
		const isIconOnly =
			shape === "square" ||
			shape === "circle" ||
			(shape == null && children == null && icon != null);
		const linkClassName = cn(
			COARSE_TOUCH_TARGET,
			isIconOnly
				? TOOLBAR_ICON_SIZE_CLASS[size]
				: TOOLBAR_TEXT_SIZE_CLASS[size],
			"focus-visible:bg-kumo-tint active:bg-kumo-tint",
			className,
		);
		if (shape === "square" || shape === "circle") {
			return (
				<KumoToolbar.Link
					{...props}
					ref={ref}
					aria-label={props["aria-label"] as string}
					className={linkClassName}
					data-icon-only="true"
					icon={icon}
					shape={shape}
				>
					{children}
				</KumoToolbar.Link>
			);
		}
		return (
			<KumoToolbar.Link
				{...props}
				ref={ref}
				className={linkClassName}
				data-icon-only={isIconOnly || undefined}
				icon={icon}
				shape={shape}
			>
				{children}
			</KumoToolbar.Link>
		);
	},
);

const ToolbarInput = forwardRef<HTMLInputElement, ToolbarInputProps>(
	function ToolbarInput({ className, ...props }, ref) {
		const size = useContext(ToolbarSizeContext);
		return (
			<KumoToolbar.Input
				ref={ref}
				className={cn(
					COARSE_INPUT_TARGET,
					TOOLBAR_INPUT_SIZE_CLASS[size],
					className,
				)}
				{...props}
			/>
		);
	},
);

const ToolbarInputGroupRoot = forwardRef<HTMLElement, ToolbarInputGroupProps>(
	function ToolbarInputGroup({ className, ...props }, ref) {
		const size = useContext(ToolbarSizeContext);
		return (
			<KumoToolbar.InputGroup
				ref={ref}
				className={cn(
					COARSE_INPUT_TARGET,
					TOOLBAR_INPUT_SIZE_CLASS[size],
					className,
				)}
				{...props}
			/>
		);
	},
);

const ToolbarInputGroup = Object.assign(ToolbarInputGroupRoot, {
	Addon: KumoInputGroup.Addon,
	Button: KumoInputGroup.Button,
	Input: KumoInputGroup.Input,
	Suffix: KumoInputGroup.Suffix,
});

const Toolbar = Object.assign(ToolbarRoot, {
	Button: ToolbarButton,
	Input: ToolbarInput,
	InputGroup: ToolbarInputGroup,
	Link: ToolbarLink,
});

export {
	Toolbar,
	ToolbarButton,
	ToolbarInput,
	ToolbarInputGroup,
	ToolbarLink,
	type ToolbarButtonProps,
	type ToolbarInputGroupProps,
	type ToolbarInputProps,
	type ToolbarLinkProps,
	type ToolbarProps,
	type ToolbarSize,
};
