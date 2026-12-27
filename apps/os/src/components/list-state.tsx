import { MagnifyingGlass } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { orpcErrorCode } from "@/lib/orpc-error";
import type { ReactNode } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Empty } from "@/components/kumo/empty";
import { ListSkeleton } from "@/components/list-skeleton";

/**
 * The read fields a list screen needs. A TanStack `useQuery` or
 * `useInfiniteQuery` result fits as it is; a list built from several reads
 * passes one combined object.
 */
type ListQuery = {
	isPending: boolean;
	isError: boolean;
	isFetching?: boolean;
	error: unknown;
	data?: unknown;
	refetch?: () => unknown;
};

function sentenceStart(label: string): string {
	return label.charAt(0).toUpperCase() + label.slice(1);
}

/**
 * The empty state for a list: what is missing and, in plain words, what to
 * do next. `action` is an optional button or link for that next step.
 */
export function ListEmpty({
	icon,
	title,
	description,
	action,
}: {
	icon?: ReactNode;
	title: string;
	description: string;
	action?: ReactNode;
}) {
	return (
		<Empty
			appearance="quiet"
			icon={icon}
			title={title}
			description={description}
		>
			{action}
		</Empty>
	);
}

export function ListNoMatches({
	title,
	description,
	onClear,
	clearLabel = "Clear filters",
}: {
	title: string;
	description: string;
	onClear: () => void;
	clearLabel?: "Clear filters" | "Clear search";
}) {
	return (
		<ListEmpty
			icon={<MagnifyingGlass size={20} />}
			title={title}
			description={description}
			action={
				<Button type="button" variant="outline" onClick={onClear}>
					{clearLabel}
				</Button>
			}
		/>
	);
}

/**
 * The one loading, empty and error pattern for list screens, built from Kumo
 * parts:
 *
 * - loading: skeleton rows in the list's geometry (`ListSkeleton`);
 * - failed first read: `LoadError` with Retry, and nothing else;
 * - failed refresh: `LoadError` above the rows that loaded before, and no
 *   empty state, since an old empty answer may no longer be true;
 * - no rows: `empty`, usually a `ListEmpty` that says what to do next;
 * - otherwise: `children`.
 *
 * `label` names what the list holds as a person reads it ("workspaces",
 * "Work Items"). `errorHelp` replaces the default next step after a failed
 * first read. Pass `children` as a function when building the rows reads
 * data that exists only after the first read.
 */
export function ListState({
	query,
	label,
	isEmpty,
	empty,
	errorHelp,
	loadingLabel,
	rows = 3,
	rowClassName,
	children,
}: {
	query: ListQuery;
	label: string;
	isEmpty: boolean;
	empty: ReactNode;
	errorHelp?: string;
	loadingLabel?: string;
	rows?: number;
	rowClassName?: string;
	children?: ReactNode | (() => ReactNode);
}) {
	if (query.isPending) {
		return (
			<div
				role="status"
				aria-busy="true"
				aria-label={`Loading ${label}`}
				data-list-state="loading"
			>
				{loadingLabel && (
					<Text as="p" tone="secondary">
						{loadingLabel}
					</Text>
				)}
				<ListSkeleton rows={rows} rowClassName={rowClassName} />
			</div>
		);
	}
	// A denied refresh must not keep showing rows the person can no longer read.
	const loaded =
		query.data !== undefined &&
		!(query.isError && orpcErrorCode(query.error) === "FORBIDDEN");
	const failure = query.isError ? (
		<LoadError
			data-list-state="error"
			title={`${sentenceStart(label)} ${loaded ? "could not refresh" : "could not be loaded"}`}
			help={loaded ? "Showing what loaded before." : errorHelp}
			error={query.error}
			onRetry={query.refetch}
			retrying={query.isFetching}
		/>
	) : null;
	if (!loaded) return failure;
	return (
		<>
			{failure}
			{isEmpty
				? failure
					? null
					: empty
				: typeof children === "function"
					? children()
					: children}
		</>
	);
}
