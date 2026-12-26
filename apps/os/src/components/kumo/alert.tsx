import { Banner } from "@cloudflare/kumo/components/banner";
import { WarningCircle } from "@phosphor-icons/react";
import {
	Children,
	isValidElement,
	type ComponentProps,
	type ReactNode,
} from "react";
import { errorMessage, orpcErrorCode } from "../../lib/orpc-error";
import { Button } from "./button";
import { cn } from "../../lib/utils";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "./collapsible";

type AlertVariant = "default" | "destructive" | "info" | "warning";

const ALERT_VARIANTS = {
	default: "secondary",
	destructive: "error",
	info: "default",
	warning: "alert",
} as const;

type AlertProps = Omit<ComponentProps<typeof Banner>, "variant"> & {
	variant?: AlertVariant;
};

function Alert({
	action,
	children,
	className,
	description,
	icon,
	size,
	text,
	title,
	variant = "default",
	...props
}: AlertProps) {
	const body = Children.toArray(children);
	const first = body[0];
	// Older alerts put a decorative icon before their title or description.
	if (
		icon === undefined &&
		isValidElement<{ "aria-hidden"?: boolean | string }>(first) &&
		(first.props["aria-hidden"] === true ||
			first.props["aria-hidden"] === "true")
	) {
		icon = body.shift();
	}
	const heading = plainSlotText(body[0], AlertTitle);
	if (title === undefined && heading !== undefined) {
		title = heading;
		body.shift();
	}
	let content = description ?? text;
	if (body.length) {
		const message =
			body.length === 1
				? (plainSlotText(body[0], AlertDescription) ??
					(typeof body[0] === "string" ? body[0] : undefined))
				: undefined;
		content =
			description == null && message !== undefined ? (
				message
			) : (
				<>
					{description}
					{body}
				</>
			);
	}
	if (typeof content === "number") content = String(content);

	return (
		<Banner
			data-slot="alert"
			data-variant={variant}
			role={variant === "destructive" ? "alert" : undefined}
			variant={ALERT_VARIANTS[variant]}
			// Compact Banner uses spans for text; legacy rich bodies need flow content.
			size={size ?? (isValidElement(content) ? "base" : "sm")}
			title={title}
			description={content || (title ? undefined : <></>)}
			icon={icon}
			action={action}
			className={cn(
				"group/alert min-w-0 text-left [overflow-wrap:anywhere] [&>span>svg:not([class*='size-'])]:size-4 [&>div>div:first-child]:min-w-0 [&>div>div:first-child]:flex-1",
				variant === "destructive" && "text-kumo-danger",
				className,
			)}
			{...props}
		/>
	);
}

function plainSlotText(child: ReactNode, slot: typeof AlertTitle) {
	if (
		isValidElement<{ children?: ReactNode }>(child) &&
		child.type === slot &&
		Object.keys(child.props).every((prop) => prop === "children") &&
		typeof child.props.children === "string"
	) {
		return child.props.children;
	}
}

function AlertTitle({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="alert-title"
			className={cn(
				"font-medium type-tedix-control [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-kumo-strong",
				className,
			)}
			{...props}
		/>
	);
}

function AlertDescription({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="alert-description"
			className={cn(
				"text-balance text-kumo-subtle type-tedix-body group-data-[variant=destructive]/alert:text-kumo-danger [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-kumo-strong [&_p:not(:last-child)]:mb-4",
				className,
			)}
			{...props}
		/>
	);
}

const LOAD_ERROR_HELP: Record<string, string> = {
	SERVICE_UNAVAILABLE:
		"This is taking longer than usual. Try again in a moment.",
	TIMEOUT: "This is taking longer than usual. Try again in a moment.",
	GATEWAY_TIMEOUT: "This is taking longer than usual. Try again in a moment.",
	TOO_MANY_REQUESTS:
		"There are too many requests right now. Try again in a moment.",
	INTERNAL_SERVER_ERROR:
		"Something went wrong while loading. Try again in a moment.",
	UNAUTHORIZED: "Your session may have ended. Sign in again to continue.",
	FORBIDDEN:
		"You don't have access to this. Ask an organization admin for help.",
	NOT_FOUND: "This may have been removed, or the link may have changed.",
};

type LoadErrorProps = Omit<ComponentProps<"div">, "title"> & {
	title?: ReactNode;
	help?: ReactNode;
	error?: unknown;
	details?: ReactNode;
	traceId?: string;
	onRetry?: () => unknown;
	retryLabel?: string;
	retrying?: boolean;
	retryDisabled?: boolean;
};

/** One load-failure composition; retry callbacks must only repeat reads. */
function LoadError({
	title = "This couldn't be loaded",
	help,
	error,
	details,
	traceId,
	onRetry,
	retryLabel = "Retry",
	retrying = false,
	retryDisabled = false,
	className,
	...props
}: LoadErrorProps) {
	const code = orpcErrorCode(error);
	const message = errorMessage(error, "");
	const record =
		error && typeof error === "object"
			? (error as { traceId?: unknown; data?: { traceId?: unknown } })
			: undefined;
	const trace = traceId ?? record?.traceId ?? record?.data?.traceId;
	return (
		<Alert variant="destructive" className={className} {...props}>
			<div
				data-slot="load-error"
				className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-3 text-kumo-default sm:grid-cols-[auto_minmax(0,1fr)_auto]"
			>
				<WarningCircle aria-hidden className="mt-0.5 size-5 text-kumo-danger" />
				<div className="min-w-0 [overflow-wrap:anywhere]">
					<AlertTitle>{title}</AlertTitle>
					{help !== null && (
						<div
							data-slot="load-error-help"
							className="text-kumo-subtle type-tedix-body"
						>
							{help ||
								(code && LOAD_ERROR_HELP[code]) ||
								"Try again in a moment."}
						</div>
					)}
					{(message || details || typeof trace === "string") && (
						<Collapsible className="mt-2 text-kumo-subtle type-tedix-caption">
							<CollapsibleDefaultTrigger>Details</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent keepMounted>
								<div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
									{message && <div>{message}</div>}
									{details}
									{typeof trace === "string" && <div>Trace ID: {trace}</div>}
								</div>
							</CollapsibleDefaultContent>
						</Collapsible>
					)}
				</div>
				{onRetry && (
					<Button
						type="button"
						variant="outline"
						onClick={() => void onRetry()}
						disabled={retrying || retryDisabled}
						aria-busy={retrying}
						className="col-span-2 w-full sm:col-span-1 sm:w-auto"
					>
						{retrying ? "Trying again…" : retryLabel}
					</Button>
				)}
			</div>
		</Alert>
	);
}

export {
	Alert,
	AlertDescription,
	type AlertProps,
	AlertTitle,
	LoadError,
	type LoadErrorProps,
};
