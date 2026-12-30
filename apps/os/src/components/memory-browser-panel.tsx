import type { UseQueryResult } from "@tanstack/react-query";
import { formatPercent, useOsFormattingPreferences } from "@/lib/format";
import {
	MEMORY_PAGE_SIZE,
	memoryText,
	type MemorySearch,
} from "@/lib/memory-browser";
import { absoluteTime, relativeTime } from "@/lib/time";
import { LoadError } from "./kumo/alert";
import { Button } from "./kumo/button";
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from "./kumo/empty";
import { Pagination } from "./kumo/pagination";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
	SheetDescription,
} from "./kumo/sheet";
import {
	Table,
	TableHeader,
	TableHead,
	TableBody,
	TableRow,
	TableCell,
} from "./kumo/table";
import { Text } from "./kumo/text";
import { ListSkeleton } from "./list-skeleton";
import { memorySourceLabel, memorySourceText } from "./memory-browser-filters";
import type { MemoryBrowserRow } from "./memory-browser-rows";

/** The title, unless the text below already opens with it. */
function detailHeading(title: string | null | undefined, body: string) {
	const heading = memoryText(title, body).title;
	return heading && !body.trim().startsWith(heading)
		? heading
		: "Full text, where it came from and history";
}

export function MemoryBrowserPanel({
	search,
	label,
	onSearch,
	hasFilters,
	elsewhere,
	onOpenTab,
	pageRows,
	totalCount,
	countedAs,
	hasNext,
	activeQuery,
	selected,
	linkedDetail,
}: {
	search: MemorySearch;
	label: string;
	onSearch: (patch: Partial<MemorySearch>) => void;
	hasFilters: boolean;
	/** Other sections that have the searched words. */
	elsewhere: { tab: MemorySearch["tab"]; label: string }[];
	onOpenTab: (tab: MemorySearch["tab"]) => void;
	pageRows: MemoryBrowserRow[];
	totalCount?: number;
	/** The total covers only the rows loaded so far. */
	countedAs?: "loaded";
	hasNext: boolean;
	activeQuery: Pick<
		UseQueryResult,
		"data" | "error" | "isError" | "isFetching" | "isPending" | "refetch"
	>;
	selected: MemoryBrowserRow | null;
	linkedDetail: Pick<
		UseQueryResult,
		"error" | "isError" | "isPending" | "isSuccess" | "refetch"
	> | null;
}) {
	useOsFormattingPreferences();
	const isRules = search.tab === "rules";
	const sourceLabel = memorySourceLabel(search.tab);
	const sourceText = (value: string) => memorySourceText(search.tab, value);
	return (
		<>
			{activeQuery.isError && (
				<LoadError
					title={`${label} is unavailable`}
					error={activeQuery.error}
					onRetry={() => void activeQuery.refetch()}
					retrying={activeQuery.isFetching}
				/>
			)}
			{activeQuery.isPending ? (
				<ListSkeleton rows={10} />
			) : activeQuery.isError &&
			  activeQuery.data === undefined ? null : pageRows.length === 0 ? (
				<Empty appearance="quiet">
					<EmptyHeader>
						<EmptyTitle>
							{search.q ? `Nothing found in ${label}` : "No memories to show"}
						</EmptyTitle>
						<EmptyDescription>
							{elsewhere.length
								? `Found elsewhere for “${search.q}”:`
								: hasFilters
									? "Try another search or clear the filters."
									: search.tab === "stale"
										? "Every memory you can access was used in the last 60 days."
										: "Memories appear here as your agents learn."}
						</EmptyDescription>
					</EmptyHeader>
					{elsewhere.length > 0 && (
						<div className="flex flex-wrap justify-center gap-2">
							{elsewhere.map(({ tab, label }) => (
								<Button
									key={tab}
									variant="outline"
									onClick={() => onOpenTab(tab)}
								>
									{label}
								</Button>
							))}
						</div>
					)}
				</Empty>
			) : (
				<Table className="w-full table-fixed" aria-label={label}>
					<TableHeader>
						<TableRow>
							<TableHead className={isRules ? "sm:w-1/2" : "w-full sm:w-1/2"}>
								{isRules ? "Rule" : "Memory"}
							</TableHead>
							<TableHead className="hidden sm:table-cell">
								{sourceLabel}
							</TableHead>
							<TableHead className="hidden sm:table-cell">Updated</TableHead>
							<TableHead
								className={
									isRules
										? "w-36 text-right"
										: "hidden text-right sm:table-cell"
								}
							>
								{isRules ? "Actions" : "Confidence"}
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{pageRows.map((row) => {
							const line = memoryText(row.title, row.body).line;
							return (
								<TableRow key={row.id}>
									<TableCell className="!whitespace-normal">
										<Button
											variant="ghost"
											multiline
											aria-label={`Open details: ${line}`}
											className="w-full min-w-0 justify-start !p-0 text-left font-normal"
											onClick={() => onSearch({ detail: row.id })}
										>
											<span className="min-w-0">
												<span className="my-2 block line-clamp-2 wrap-anywhere">
													{line}
												</span>
												<span className="block pb-2 wrap-anywhere text-kumo-subtle type-tedix-caption sm:hidden">
													{sourceText(row.source)} ·{" "}
													{row.updated
														? relativeTime(row.updated)
														: "Date unknown"}{" "}
													{!isRules && (
														<>
															{" "}
															·{" "}
															{row.confidence === null
																? "Confidence not recorded"
																: formatPercent(row.confidence)}
														</>
													)}
												</span>
											</span>
										</Button>
									</TableCell>
									<TableCell className="hidden !whitespace-normal text-kumo-subtle wrap-anywhere sm:table-cell">
										{sourceText(row.source)}
									</TableCell>
									<TableCell className="hidden text-kumo-subtle sm:table-cell">
										{row.updated ? (
											<time
												dateTime={row.updated}
												title={absoluteTime(row.updated)}
											>
												{relativeTime(row.updated)}
											</time>
										) : (
											"—"
										)}
									</TableCell>
									{row.ruleAction ? (
										<TableCell className="text-right">
											<Button
												variant={
													row.ruleAction === "Manage rule"
														? "outline"
														: "default"
												}
												aria-label={`${row.ruleAction}: ${line}`}
												onClick={() => onSearch({ detail: row.id })}
											>
												{row.ruleAction}
											</Button>
										</TableCell>
									) : (
										<TableCell className="hidden text-right tabular-nums sm:table-cell">
											{row.confidence === null
												? "—"
												: formatPercent(row.confidence)}
										</TableCell>
									)}
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			)}
			<Pagination
				className="flex-wrap items-center justify-between gap-2"
				page={search.page + 1}
				perPage={MEMORY_PAGE_SIZE}
				totalCount={totalCount}
				hasNextPage={hasNext && !activeQuery.isFetching}
				setPage={(page) => onSearch({ page: page - 1, detail: "" })}
				labels={{ navigation: "Memory pages" }}
			>
				<Pagination.Info>
					{() =>
						countedAs
							? `Page ${search.page + 1} · ${pageRows.length} rules of ${totalCount} loaded`
							: `Page ${search.page + 1} · ${pageRows.length} ${pageRows.length === 1 ? "memory" : "memories"}${totalCount === undefined ? "" : ` of ${totalCount} in this recent window`}`
					}
				</Pagination.Info>
				<Pagination.Controls controls="simple" />
			</Pagination>
			<Sheet
				open={selected !== null || linkedDetail !== null}
				onOpenChange={(open) => {
					if (!open) onSearch({ detail: "" });
				}}
			>
				<SheetContent size="lg">
					<SheetHeader>
						<SheetTitle>
							{isRules
								? (selected?.ruleAction ?? "Rule details")
								: "Memory details"}
						</SheetTitle>
						<SheetDescription className="pr-8 wrap-anywhere">
							{isRules
								? "Actions appear below the rule text. Only owners and admins can approve or retire team rules."
								: selected
									? detailHeading(selected.title, selected.body)
									: ""}
						</SheetDescription>
					</SheetHeader>
					<div className="grid gap-4 px-4 pb-6 sm:px-6">
						{selected && (
							<Text tone="secondary" className="wrap-anywhere">
								{sourceText(selected.source)} ·{" "}
								{selected.updated
									? `Updated ${absoluteTime(selected.updated)}`
									: "Date not recorded"}
								{selected.confidence !== null
									? ` · ${formatPercent(selected.confidence)} confidence`
									: ""}
							</Text>
						)}
						{selected?.details}
						{!selected && linkedDetail?.isPending && (
							<div
								role="status"
								aria-label={
									isRules ? "Loading rule details" : "Loading memory details"
								}
							>
								<ListSkeleton rows={2} />
							</div>
						)}
						{!selected && linkedDetail?.isError && (
							<LoadError
								title={
									isRules
										? "Rule details are unavailable"
										: "Memory details are unavailable"
								}
								error={linkedDetail.error}
								onRetry={() => void linkedDetail.refetch()}
							/>
						)}
						{!selected && linkedDetail?.isSuccess && (
							<Text tone="secondary">This memory is unavailable.</Text>
						)}
					</div>
				</SheetContent>
			</Sheet>
		</>
	);
}
