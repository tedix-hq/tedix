import { Banner } from "@cloudflare/kumo/components/banner";
import { Info, Warning, WarningCircle } from "@phosphor-icons/react";
import {
	Children,
	isValidElement,
	type ComponentProps,
	type ReactNode,
} from "react";
import {
	errorMessage,
	isNoAnswerError,
	orpcErrorCode,
} from "../../lib/orpc-error";
import { Button } from "./button";
import { cn } from "../../lib/utils";
import { germanCopy } from "../../shared/os-copy-de";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "./collapsible";

type AlertVariant = "default" | "destructive" | "info" | "warning";

/*
 * The tint and the icon carry the variant; the words stay in the normal text
 * colours. A neutral note has no icon of its own.
 */
const ALERT_VARIANTS = {
	default: {
		banner: "secondary",
		className: "bg-kumo-contrast/3",
		iconClassName: "text-kumo-subtle",
		icon: null,
	},
	destructive: {
		banner: "error",
		className: "bg-kumo-danger-tint/50",
		iconClassName: "text-kumo-danger",
		icon: <WarningCircle aria-hidden />,
	},
	info: {
		banner: "default",
		className: "bg-kumo-info-tint/50",
		iconClassName: "text-kumo-info",
		icon: <Info aria-hidden />,
	},
	warning: {
		banner: "alert",
		className: "bg-kumo-warning-tint/50",
		iconClassName: "text-kumo-warning",
		icon: <Warning aria-hidden />,
	},
} as const;

type AlertProps = Omit<
	ComponentProps<typeof Banner>,
	"size" | "text" | "title" | "variant"
> & {
	title?: ReactNode;
	variant?: AlertVariant;
};

/**
 * One layout for every inline notice: icon, title over description, action.
 * The action sits beside the text and drops below it when there is no room.
 */
function Alert({
	action,
	children,
	className,
	description,
	icon,
	title,
	variant = "default",
	...props
}: AlertProps) {
	const style = ALERT_VARIANTS[variant];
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
	const mark = icon === undefined ? style.icon : icon;

	return (
		<Banner
			data-slot="alert"
			data-variant={variant}
			role={variant === "destructive" ? "alert" : undefined}
			variant={style.banner}
			className={cn(
				"min-w-0 border border-kumo-hairline px-3 py-2.5 text-left text-kumo-default type-tedix-control [overflow-wrap:anywhere]",
				style.className,
				className,
			)}
			{...props}
		>
			<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
				<div className="flex min-w-0 flex-[1_1_11rem] items-start gap-2">
					{mark && (
						<span
							className={cn(
								"flex h-lh shrink-0 items-center [&>svg]:size-4",
								style.iconClassName,
							)}
						>
							{mark}
						</span>
					)}
					<div className="min-w-0 flex-1">
						{title && <AlertTitle>{title}</AlertTitle>}
						{description && <AlertDescription>{description}</AlertDescription>}
						{body}
					</div>
				</div>
				{action && (
					<div className="flex max-w-full shrink-0 items-center gap-2">
						{action}
					</div>
				)}
			</div>
		</Banner>
	);
}

function AlertTitle({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="alert-title"
			className={cn(
				"font-medium text-kumo-strong type-tedix-control",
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
				// Alone, the description is the message; under a title it steps back.
				"text-pretty text-kumo-subtle type-tedix-control first:text-kumo-default not-first:mt-0.5",
				className,
			)}
			{...props}
		/>
	);
}

const LOAD_ERROR_HELP: Record<string, string> = {
	SERVICE_UNAVAILABLE:
		"Tedix is busy right now. Nothing you saved is lost. Try again in a moment.",
	TIMEOUT: "This is taking longer than usual. Try again in a moment.",
	GATEWAY_TIMEOUT: "This is taking longer than usual. Try again in a moment.",
	TOO_MANY_REQUESTS:
		"There are too many requests right now. Try again in a moment.",
	INTERNAL_SERVER_ERROR:
		"Something went wrong while loading. Try again in a moment.",
	UNAUTHORIZED: "Your session may have ended. Sign in again to continue.",
	FORBIDDEN: "Ask an organization admin for access, then check again.",
	NOT_FOUND: "This may have been removed, or the link may have changed.",
};

const NO_ANSWER_HELP =
	"Tedix is not answering right now. Nothing you saved is lost. Try again in a moment.";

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
	title = germanCopy("This couldn't be loaded", "Konnte nicht geladen werden"),
	help,
	error,
	details,
	traceId,
	onRetry,
	retryLabel,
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
		<Alert
			data-slot="load-error"
			variant="destructive"
			className={className}
			title={title}
			action={
				onRetry && (
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => void onRetry()}
						disabled={retrying || retryDisabled}
						aria-busy={retrying}
					>
						{retrying
							? germanCopy("Trying again…", "Erneuter Versuch …")
							: (retryLabel ??
								(code === "FORBIDDEN"
									? germanCopy("Check access", "Zugriff prüfen")
									: germanCopy("Try again", "Erneut versuchen")))}
					</Button>
				)
			}
			{...props}
		>
			{help !== null && (
				<AlertDescription data-slot="load-error-help">
					{help ||
						(isNoAnswerError(error) && NO_ANSWER_HELP) ||
						(code && LOAD_ERROR_HELP[code]) ||
						germanCopy(
							"Try again in a moment.",
							"Versuche es gleich noch einmal.",
						)}
				</AlertDescription>
			)}
			{(message || details || typeof trace === "string") && (
				<Collapsible className="mt-1 text-kumo-subtle type-tedix-caption">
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
