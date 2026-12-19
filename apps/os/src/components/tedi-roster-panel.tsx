import { tediRoleLabel } from "@/lib/tedi-description";
import { MagnifyingGlass, UsersThree } from "@phosphor-icons/react";
import { copyText } from "@/hooks/use-copy-text";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Pagination } from "@/components/kumo/pagination";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	DataTable,
	type DataTableSort,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
import { ListLayout } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { TediAvatar } from "@/components/tedi-avatar";
import { TediLastActive } from "@/components/tedi-last-active";
import { TediStatusBadge } from "@/components/tedi-status-badge";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { type TediRosterSort, tediRosterSortInput } from "@/lib/team-tabs";
import {
	TEDI_ROSTER_LIMIT,
	runtimeEntitlementsQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";

type TediStatusFilter = "all" | NonNullable<TediType["status"]> | "unknown";

const ROSTER_SORT_KEYS: readonly TediRosterSort[] = [
	"name",
	"status",
	"lastActivity",
];

const STATUS_FILTERS: readonly { value: TediStatusFilter; label: string }[] = [
	{ value: "all", label: "All statuses" },
	{ value: "active", label: "Active" },
	{ value: "provisioning", label: "Setting up" },
	{ value: "paused", label: "Paused" },
	{ value: "error", label: "Needs attention" },
	{ value: "unknown", label: "Status not recorded" },
];

/**
 * One roster row on phones: a link into the tedi's page and its '⋯' menu. Everything it shows
 * comes from the roster read, so a page of rows renders at once.
 */
function TediRow({
	tedi,
	selectRow,
}: {
	tedi: TediType;
	selectRow: ReactNode;
}) {
	useOsFormattingPreferences();
	const name = tedi.displayName ?? tedi.name;
	return (
		<li className="flex min-w-0 items-center">
			<span className="flex shrink-0 ps-3">{selectRow}</span>
			<Link
				variant="collection"
				href={`/team/${encodeURIComponent(tedi.id)}`}
				className="flex min-h-16 w-full min-w-0 flex-1 items-start gap-3! py-3 ps-4 pe-2"
			>
				<TediAvatar tedi={tedi} />
				<span className="grid min-w-0 flex-1 gap-1">
					<span className="flex min-w-0 flex-wrap items-center gap-2">
						<Text
							as="strong"
							role="body"
							weight="medium"
							className="min-w-0 truncate"
						>
							{name}
						</Text>
						<TediStatusBadge status={tedi.status} />
						{tedi.scope === "personal" ? (
							<Badge variant="outline">Personal</Badge>
						) : null}
					</span>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="line-clamp-2 break-words"
					>
						{tediRoleLabel(tedi)}
					</Text>
					<Text as="span" role="label" tone="secondary">
						<TediLastActive tedi={tedi} />
					</Text>
				</span>
			</Link>
			<span className="shrink-0 pe-2">
				<RowActionsMenu label={`Actions for ${name}`}>
					<TediRowActions tedi={tedi} />
				</RowActionsMenu>
			</span>
		</li>
	);
}

function tediHref(tedi: TediType) {
	return `/team/${encodeURIComponent(tedi.id)}`;
}

const ROSTER_COLUMNS: TableColumn<TediType>[] = [
	{
		header: "Name",
		sortKey: "name",
		cellClassName: "whitespace-normal",
		accessor: (tedi) => (
			<span className="flex min-w-0 items-center gap-3">
				<TediAvatar tedi={tedi} className="size-8" />
				<span className="grid min-w-0 gap-0.5">
					<Link
						href={tediHref(tedi)}
						className="min-w-0 truncate font-medium text-kumo-strong"
					>
						{tedi.displayName ?? tedi.name}
					</Link>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="line-clamp-1 max-w-md break-words"
					>
						{tediRoleLabel(tedi)}
						{tedi.scope === "personal" ? " · Personal" : ""}
					</Text>
				</span>
			</span>
		),
	},
	{
		header: "Status",
		sortKey: "status",
		width: "10rem",
		accessor: (tedi) => <TediStatusBadge status={tedi.status} />,
	},
	{
		header: "Last activity",
		sortKey: "lastActivity",
		width: "10rem",
		cellClassName: "text-kumo-subtle",
		accessor: (tedi) => <TediLastActive tedi={tedi} />,
	},
];

function TediRowActions({ tedi }: { tedi: TediType }) {
	const params = { tediId: tedi.id };
	return (
		<>
			<DropdownMenuLinkItem
				render={<OsRouterLink to="/team/$tediId" params={params} />}
			>
				Open
			</DropdownMenuLinkItem>
			<DropdownMenuLinkItem
				render={<OsRouterLink to="/team/$tediId/authority" params={params} />}
			>
				Permissions
			</DropdownMenuLinkItem>
			<DropdownMenuLinkItem
				render={<OsRouterLink to="/team/$tediId/settings" params={params} />}
			>
				Settings
			</DropdownMenuLinkItem>
			<DropdownMenuSeparator />
			<DropdownMenuItem
				onClick={async () => {
					if (await copyText(tedi.id)) toast.success("Tedi ID copied");
					else toast.warning("Copy it by hand; the clipboard is blocked");
				}}
			>
				Copy tedi ID
			</DropdownMenuItem>
		</>
	);
}

function TeamEmpty() {
	return (
		<ListEmpty
			icon={<UsersThree size={20} />}
			title="No tedis yet"
			description="A tedi is an agent that works with your team. Choose Add a tedi to set one up for recurring tasks."
		/>
	);
}

/** The tedi roster: one bounded read renders every row on the page. */
export function TediRosterPanel({
	page = 1,
	onPageChange,
	sort,
	onSortChange,
}: {
	page?: number;
	onPageChange?: (page: number) => void;
	sort?: { key: TediRosterSort; direction: "asc" | "desc" };
	onSortChange?: (sort: {
		key: TediRosterSort;
		direction: "asc" | "desc";
	}) => void;
}) {
	useOsFormattingPreferences();
	const [search, setSearch] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const [status, setStatus] = useState<TediStatusFilter>("all");
	useEffect(() => {
		const timeout = setTimeout(() => setDebouncedSearch(search.trim()), 250);
		return () => clearTimeout(timeout);
	}, [search]);

	const tedis = useQuery(
		tediRosterQueryOptions(TEDI_ROSTER_LIMIT, {
			offset: (page - 1) * TEDI_ROSTER_LIMIT,
			...tediRosterSortInput({ sort: sort?.key, order: sort?.direction }),
			...(debouncedSearch ? { search: debouncedSearch } : {}),
			...(status !== "all" ? { status } : {}),
		}),
	);
	const total = tedis.data?.pagination.total ?? 0;
	useEffect(() => {
		if (tedis.data && page > 1 && (page - 1) * TEDI_ROSTER_LIMIT >= total) {
			onPageChange?.(1);
		}
	}, [tedis.data, onPageChange, page, total]);

	const roster = tedis.data?.data ?? [];
	const hasFilters = Boolean(search.trim()) || status !== "all";

	return (
		<div className="grid min-w-0 gap-8">
			<RuntimeGateNotice />

			<ListLayout
				toolbarProps={{
					className:
						"grid grid-cols-[minmax(0,1fr)_9.5rem] items-center gap-2 lg:flex",
				}}
				toolbar={
					<>
						<SearchInput
							aria-label="Search tedis"
							placeholder="Search by name or role"
							maxLength={200}
							containerClassName="w-full lg:max-w-md"
							value={search}
							onChange={(event) => {
								setSearch(event.target.value);
								onPageChange?.(1);
							}}
						/>
						<Select
							value={status}
							onValueChange={(value) => {
								setStatus(value as TediStatusFilter);
								onPageChange?.(1);
							}}
						>
							<SelectTrigger
								aria-label="Filter by status"
								className="w-full lg:w-44"
							>
								<SelectValue>
									{
										STATUS_FILTERS.find((entry) => entry.value === status)
											?.label
									}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{STATUS_FILTERS.map((entry) => (
									<SelectItem key={entry.value} value={entry.value}>
										{entry.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Button
							className="col-span-2 justify-self-start lg:ms-auto"
							render={
								<OsRouterLink
									to="/team/new"
									search={{ channel: "telegram", mode: "basic" }}
								/>
							}
						>
							Add a tedi
						</Button>
					</>
				}
			>
				<ListState
					query={tedis}
					label="tedis"
					rows={4}
					isEmpty={total === 0}
					empty={
						hasFilters ? (
							<ListEmpty
								icon={<MagnifyingGlass size={20} />}
								title="No tedis match"
								description="Try another name, role, or status."
								action={
									<Button
										variant="outline"
										onClick={() => {
											setSearch("");
											setStatus("all");
											onPageChange?.(1);
										}}
									>
										Clear filters
									</Button>
								}
							/>
						) : (
							<TeamEmpty />
						)
					}
				>
					<DataTable
						key={JSON.stringify([page, debouncedSearch, status])}
						data={roster}
						columns={ROSTER_COLUMNS}
						scrollLabel="Tedis"
						sort={sort ?? { key: "name", direction: "asc" }}
						onSortChange={(next: DataTableSort) => {
							const key = ROSTER_SORT_KEYS.find((entry) => entry === next.key);
							if (key) onSortChange?.({ key, direction: next.direction });
						}}
						rowActions={(tedi) => <TediRowActions tedi={tedi} />}
						rowActionsLabel={(tedi) =>
							`Actions for ${tedi.displayName ?? tedi.name}`
						}
						selection={{
							getRowId: (tedi) => tedi.id,
							rowLabel: (tedi) => tedi.displayName ?? tedi.name,
							actions: (selected) => (
								<Button
									size="sm"
									variant="outline"
									onClick={async () => {
										if (
											await copyText(selected.map((tedi) => tedi.id).join("\n"))
										)
											toast.success("Tedi IDs copied");
										else toast.warning("Clipboard access is blocked");
									}}
								>
									Copy tedi IDs
								</Button>
							),
						}}
						collectionItem={(tedi, _index, selectRow) => (
							<TediRow tedi={tedi} selectRow={selectRow} />
						)}
						collectionLabel="Tedis"
					/>
					{total > TEDI_ROSTER_LIMIT ? (
						<div aria-live="polite">
							<Pagination
								className="flex-col items-stretch gap-3 border-kumo-hairline border-t pt-3 sm:flex-row sm:items-center"
								page={page}
								perPage={TEDI_ROSTER_LIMIT}
								totalCount={total}
								setPage={(nextPage) => onPageChange?.(nextPage)}
							>
								<Pagination.Info>
									{() => (
										<>
											Showing {formatCount((page - 1) * TEDI_ROSTER_LIMIT + 1)}–
											{formatCount(
												(page - 1) * TEDI_ROSTER_LIMIT + roster.length,
											)}{" "}
											of {formatCount(total)} tedis
										</>
									)}
								</Pagination.Info>
								<Pagination.Controls controls="simple" />
							</Pagination>
						</div>
					) : null}
				</ListState>
			</ListLayout>
		</div>
	);
}

/** Interrupt only when tedis cannot run. */
function RuntimeGateNotice() {
	const runtime = useQuery({
		...runtimeEntitlementsQueryOptions(),
		staleTime: 60_000,
	});
	if (runtime.isError) {
		return (
			<LoadError
				title={<>Plan status could not be checked</>}
				error={runtime.error}
				onRetry={() => {
					void runtime.refetch();
				}}
				retrying={runtime.isFetching}
				help={
					<>
						We could not confirm that tedis can run.{" "}
						<OsRouterLink to="/$page/{-$section}" params={{ page: "usage" }}>
							View usage
						</OsRouterLink>
					</>
				}
			/>
		);
	}
	const plan = runtime.data?.entitlement;
	if (!runtime.data || plan?.active) return null;

	return (
		<Alert variant="destructive">
			<AlertTitle>Tedis cannot run</AlertTitle>
			<AlertDescription>
				{plan
					? `${plan.planName} is inactive, so tedis cannot use models.`
					: "This organization has no plan, so tedis cannot use models."}{" "}
				<OsRouterLink to="/admin/billing">Review billing</OsRouterLink>
			</AlertDescription>
		</Alert>
	);
}
