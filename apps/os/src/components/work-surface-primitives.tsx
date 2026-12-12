import { type ComponentProps, type ReactNode, useRef, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import {
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
	PageToolbar,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { ListSkeleton } from "@/components/list-skeleton";

import { errorMessage } from "@/lib/orpc-error";
import { useDocumentTitle } from "@/lib/use-document-title";

export function WorkPageHeader({
	title,
	description,
	action,
}: {
	title: string;
	description: ReactNode;
	action?: ReactNode;
}) {
	useDocumentTitle(`${title} · Work`);
	return (
		<PageHeader>
			<PageHeading>
				<PageTitle>{title}</PageTitle>
				<PageDescription>{description}</PageDescription>
			</PageHeading>
			{action ? <PageActions>{action}</PageActions> : null}
		</PageHeader>
	);
}

/**
 * The first line of a Work tab's content. The Work page owns the one page
 * header; a tab says what its list shows and offers its own action here.
 */
export function WorkSectionIntro({
	description,
	action,
}: {
	description: ReactNode;
	action?: ReactNode;
}) {
	return (
		<PageToolbar appearance="inline">
			<Text tone="secondary">{description}</Text>
			{action}
		</PageToolbar>
	);
}

export function WorkListSkeleton({
	rows = 3,
	label = "Loading",
}: {
	rows?: number;
	label?: string;
}) {
	return (
		<div role="status" aria-busy="true" aria-label={label}>
			<ListSkeleton rows={rows} rowClassName="h-11" />
		</div>
	);
}

export const PROJECTION_FAILURE_FALLBACK =
	"This list could not be loaded. Try again; if it keeps failing, ask an administrator to check the service status.";

export function WorkReadFailure({
	title,
	error,
	fallback = "This could not be loaded. Try again in a moment.",
	onRetry,
	retrying,
}: {
	title: string;
	error?: unknown;
	fallback?: string;
	onRetry?: () => unknown;
	retrying?: boolean;
}) {
	return (
		<LoadError
			title={title}
			error={error}
			help={errorMessage(error, "") ? undefined : fallback}
			onRetry={onRetry}
			retrying={retrying}
		/>
	);
}

export function WorkEmpty({
	title,
	description,
	appearance = "quiet",
}: {
	title: string;
	description: ReactNode;
	appearance?: ComponentProps<typeof Empty>["appearance"];
}) {
	return (
		<Empty appearance={appearance}>
			<EmptyHeader>
				<EmptyTitle>{title}</EmptyTitle>
				<EmptyDescription>{description}</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

/**
 * A table-cell link that truncates to its column width while revealing its full
 * label in a Kumo Tooltip on keyboard focus or hover whenever the text overflows.
 */
export function TruncatedWorkLink({
	children,
	className,
	href,
}: {
	children: string;
	className?: string;
	href: string;
}) {
	const linkRef = useRef<HTMLAnchorElement>(null);
	const [open, setOpen] = useState(false);

	return (
		<Tooltip
			open={open}
			onOpenChange={(nextOpen) => {
				if (!nextOpen) {
					setOpen(false);
					return;
				}
				const el = linkRef.current;
				setOpen(Boolean(el && el.scrollWidth > el.clientWidth + 1));
			}}
		>
			<TooltipTrigger
				render={
					<Link ref={linkRef} href={href} className={className}>
						{children}
					</Link>
				}
			/>
			<TooltipContent>{children}</TooltipContent>
		</Tooltip>
	);
}
