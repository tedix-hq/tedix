import { MagnifyingGlass, UsersThree } from "@phosphor-icons/react";
import { useCanCreateTedis } from "@/lib/tedi-permissions";
import { isLocalSession } from "@/lib/local-inference";
import { Text } from "@/components/kumo/text";
import { copyText } from "@/hooks/use-copy-text";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Pagination } from "@/components/kumo/pagination";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { DataTable, type DataTableSort } from "@/components/kumo/data-table";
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
import { ListEmpty, ListState } from "@/components/list-state";
import { TediLimitNotice, useTediLimit } from "@/components/tedi-limit-notice";
import {
	ROSTER_COLUMNS,
	RuntimeGateNotice,
	TediRow,
	TediRowActions,
} from "@/components/tedi-roster-rows";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { type TediRosterSort, tediRosterSortInput } from "@/lib/team-tabs";
import {
	TEDI_ROSTER_LIMIT,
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

function TeamEmpty({ canCreate }: { canCreate: boolean }) {
	return (
		<ListEmpty
			icon={<UsersThree size={20} />}
			title="No tedis yet"
			description={
				canCreate
					? "A tedi is an agent that works with your team. Choose Add a tedi to set one up for recurring tasks."
					: "A tedi is an agent that works with your team."
			}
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
	const canCreate = useCanCreateTedis();
	const { pending, limit } = useTediLimit(canCreate);
	const showAddTedi = canCreate && !pending && !limit;
	const [search, setSearch] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const [status, setStatus] = useState<TediStatusFilter>("all");
	const [hasTedis, setHasTedis] = useState(false);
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
	// The debounced term counts too: until it clears, the rows still answer it.
	const hasFilters =
		Boolean(search.trim() || debouncedSearch) || status !== "all";
	// Only an unfiltered answer says whether there is anything to filter. Keep the
	// last one while another page or sort order loads, so the controls stay put.
	if (tedis.isSuccess && !hasFilters && hasTedis !== total > 0) {
		setHasTedis(total > 0);
	}

	return (
		<div className="grid min-w-0 gap-8">
			{!isLocalSession() && <RuntimeGateNotice />}
			{limit && <TediLimitNotice {...limit} />}

			<ListLayout
				toolbarProps={{
					className:
						"grid grid-cols-[minmax(0,1fr)_9.5rem] items-center gap-2 lg:flex",
				}}
				toolbar={
					<>
						{hasTedis || hasFilters ? (
							<>
								<SearchInput
									aria-label="Search tedis"
									placeholder="Search by name or role"
									maxLength={200}
									containerClassName="w-full max-sm:col-span-2 lg:max-w-md"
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
							</>
						) : null}
						{showAddTedi && (
							<Button
								className="justify-self-start max-sm:justify-self-stretch sm:col-span-2 lg:ms-auto"
								render={
									<OsRouterLink
										to="/team/new"
										search={{ channel: "telegram", mode: "basic" }}
									/>
								}
							>
								Add a tedi
							</Button>
						)}
						{!canCreate && (
							<Text className="col-span-2" tone="secondary">
								To add a tedi, ask an organization owner or admin.
							</Text>
						)}
					</>
				}
			>
				<ListState
					query={tedis}
					label="tedis"
					loadingLabel="Loading your team…"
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
							<TeamEmpty canCreate={showAddTedi} />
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
