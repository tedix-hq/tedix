import {
	Empty as KumoEmpty,
	emptyVariants,
} from "@cloudflare/kumo/components/empty";
import {
	type ComponentProps,
	type ReactNode,
	createContext,
	useContext,
} from "react";
import { cn } from "../../lib/utils";

type EmptyAppearance = "default" | "quiet" | "inline";

// An empty state inside a card or panel uses body-sized titles.
const AppearanceContext = createContext<EmptyAppearance>("default");

const TITLE_TIER: Record<EmptyAppearance, string> = {
	default: "type-tedix-dialog",
	quiet: "type-tedix-body",
	inline: "type-tedix-body",
};

const DESCRIPTION_TIER: Record<EmptyAppearance, string> = {
	default: "type-tedix-body",
	quiet: "type-tedix-label",
	inline: "type-tedix-label",
};

type EmptyProps = Omit<ComponentProps<"div">, "title"> & {
	appearance?: EmptyAppearance;
	contents?: ReactNode;
	description?: string;
	icon?: ReactNode;
} & (
		| { title: string; commandLine?: string }
		| { title?: undefined; commandLine?: never }
	);

const APPEARANCE_CLASSES = {
	default: "",
	quiet:
		"rounded-lg border-kumo-hairline border-dashed bg-transparent px-tedix-card!",
	inline:
		"items-start rounded-none border-0 bg-transparent px-0 text-left [&_[data-slot=empty-header]]:items-start [&_[data-slot=empty-content]]:items-start [&_[data-slot=empty-description]]:text-left",
} as const;

/**
 * Kumo's Empty is prop-driven; this adapter retains Tedix's compositional API
 * while using Kumo's surface, spacing, and semantic tokens.
 */
function Empty({
	appearance = "default",
	children,
	className,
	commandLine,
	contents,
	description,
	icon,
	title,
	...props
}: EmptyProps) {
	const size = appearance === "default" ? "base" : "sm";
	const attributes = {
		"data-slot": "empty",
		"data-appearance": appearance,
		...props,
	};

	return (
		<AppearanceContext.Provider value={appearance}>
			{title !== undefined ? (
				// Kumo Empty does not forward DOM attributes.
				<div className="contents" {...attributes}>
					<KumoEmpty
						size={size}
						title={title}
						description={description}
						icon={icon}
						commandLine={commandLine}
						contents={contents ?? children}
						className={cn(
							APPEARANCE_CLASSES[appearance],
							appearance !== "default" &&
								"[&>div>h2]:text-(length:--text-tedix-body) [&>div>p]:text-(length:--text-tedix-label)",
							appearance === "inline" &&
								"[&>div:has(>h2)]:items-start [&>div:has(>h2)>p]:text-left",
							className,
						)}
					/>
				</div>
			) : (
				<div
					{...attributes}
					className={cn(
						emptyVariants({ size }),
						"min-w-0 flex-1 justify-center text-balance text-center",
						APPEARANCE_CLASSES[appearance],
						className,
					)}
				>
					{children}
				</div>
			)}
		</AppearanceContext.Provider>
	);
}

function EmptyHeader({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="empty-header"
			className={cn("flex max-w-sm flex-col items-center gap-2", className)}
			{...props}
		/>
	);
}

function EmptyMedia({
	className,
	variant = "default",
	...props
}: ComponentProps<"div"> & { variant?: "default" | "icon" }) {
	return (
		<div
			data-slot="empty-icon"
			data-variant={variant}
			className={cn(
				"mb-2 flex shrink-0 items-center justify-center",
				variant === "icon" &&
					"size-10 rounded-lg bg-kumo-fill text-kumo-default [&_svg:not([class*='size-'])]:size-6",
				className,
			)}
			{...props}
		/>
	);
}

function EmptyTitle({ className, ...props }: ComponentProps<"h2">) {
	const appearance = useContext(AppearanceContext);
	return (
		<h2
			data-slot="empty-title"
			className={cn(
				"font-medium text-kumo-strong",
				TITLE_TIER[appearance],
				className,
			)}
			{...props}
		/>
	);
}

function EmptyDescription({ className, ...props }: ComponentProps<"div">) {
	const appearance = useContext(AppearanceContext);
	return (
		<div
			data-slot="empty-description"
			className={cn(
				"text-kumo-subtle [&>a:hover]:text-kumo-link [&>a]:underline [&>a]:underline-offset-4",
				DESCRIPTION_TIER[appearance],
				className,
			)}
			{...props}
		/>
	);
}

function EmptyContent({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="empty-content"
			className={cn(
				"flex w-full min-w-0 max-w-sm flex-col items-center gap-4 text-balance type-tedix-body",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
};
