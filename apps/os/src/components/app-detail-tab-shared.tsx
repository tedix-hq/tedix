import type { ReactNode } from "react";
import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	PageActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";

export function AppTabHeader({
	id,
	title,
	count,
	description,
	actions,
}: {
	id?: string;
	title: ReactNode;
	/** How many entries the section holds, shown quietly after its title. */
	count?: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
}) {
	return (
		<SectionHeader>
			<SectionHeading>
				{count === undefined ? (
					<SectionTitle id={id}>{title}</SectionTitle>
				) : (
					<div className="flex min-w-0 flex-wrap items-baseline gap-2">
						<SectionTitle id={id}>{title}</SectionTitle>
						<Text as="span" tone="secondary" className="tabular-nums">
							{count}
						</Text>
					</div>
				)}
				{description && <SectionDescription>{description}</SectionDescription>}
			</SectionHeading>
			{actions && (
				<PageActions className="max-sm:ms-0 max-sm:w-full max-sm:justify-start">
					{actions}
				</PageActions>
			)}
		</SectionHeader>
	);
}

export function AppTabLoading({ label }: { label: string }) {
	return <LoadingArea label={label} />;
}

export function AppTabEmpty({
	title,
	description,
	icon,
	children,
}: {
	title: string;
	description: string;
	icon: ReactNode;
	children?: ReactNode;
}) {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">{icon}</EmptyMedia>
				<EmptyTitle>{title}</EmptyTitle>
				<EmptyDescription>{description}</EmptyDescription>
			</EmptyHeader>
			{children && <EmptyContent>{children}</EmptyContent>}
		</Empty>
	);
}

type ReadQuery = {
	error?: unknown;
	isFetching: boolean;
	refetch: () => Promise<unknown>;
};

export function AppTabError({
	title,
	children,
	query,
}: {
	title: string;
	children?: ReactNode;
	query: ReadQuery;
}) {
	return (
		<LoadError
			error={query.error}
			title={title}
			onRetry={() => query.refetch()}
			retrying={query.isFetching}
			details={children}
		/>
	);
}

export function AppTabDate({ value }: { value: string }) {
	useOsFormattingPreferences();
	return (
		<time dateTime={value} title={absoluteTime(value)}>
			{relativeTime(value)}
		</time>
	);
}

export function AppTabTable({
	label,
	headings,
	className,
	children,
}: {
	label: string;
	headings: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	return (
		<Table
			scrollLabel={label}
			aria-label={label}
			className={className}
			mobileLayout="stacked"
		>
			<TableHeader>
				<TableRow>{headings}</TableRow>
			</TableHeader>
			<TableBody>{children}</TableBody>
		</Table>
	);
}
