import { useInfiniteQuery } from "@tanstack/react-query";
import type { OsWorkspaceChangeRecordsExport } from "@tedix/api-contract/schemas/os-workspace-change-records";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { workspaceChangeRecordsInfiniteOptions } from "@/lib/query-options/workspaces";
import { absoluteTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

const PAGE_SIZE = 50;
const EXPORT_PAGE_SIZE = 200;

type Range = { from: string; until: string };

function dayInput(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Both days are inclusive: `until` is the start of the day after `to`. */
function changeRecordRange(fromDay: string, toDay: string): Range | null {
	const from = new Date(`${fromDay}T00:00:00`);
	const until = new Date(`${toDay}T00:00:00`);
	if (Number.isNaN(from.getTime()) || Number.isNaN(until.getTime()))
		return null;
	until.setDate(until.getDate() + 1);
	return from < until
		? { from: from.toISOString(), until: until.toISOString() }
		: null;
}

/** Reads every page of a range by following `nextAfterSequence` to the end. */
export async function collectChangeRecords(
	fetchPage: (
		afterSequence: number | undefined,
	) => Promise<OsWorkspaceChangeRecordsExport>,
): Promise<OsWorkspaceChangeRecordsExport> {
	const records: OsWorkspaceChangeRecordsExport["records"] = [];
	let after: number | undefined;
	let first: OsWorkspaceChangeRecordsExport | undefined;
	for (;;) {
		const page = await fetchPage(after);
		first ??= page;
		records.push(...page.records);
		const next = page.nextAfterSequence;
		if (next === null) break;
		if (after !== undefined && next <= after)
			throw new Error("Change records paging did not advance");
		after = next;
	}
	return {
		...first,
		exportedAt: new Date().toISOString(),
		records,
		nextAfterSequence: null,
	};
}

export function WorkspaceChangeRecordsPanel({
	workspaceId,
}: {
	workspaceId: string;
}) {
	const [fromDay, setFromDay] = useState(() => {
		const date = new Date();
		date.setDate(date.getDate() - 7);
		return dayInput(date);
	});
	const [toDay, setToDay] = useState(() => dayInput(new Date()));
	const [exporting, setExporting] = useState(false);
	const [exportError, setExportError] = useState<string | null>(null);
	const range = changeRecordRange(fromDay, toDay);
	const query = useInfiniteQuery({
		...workspaceChangeRecordsInfiniteOptions(
			workspaceId,
			range ?? { from: "", until: "" },
			PAGE_SIZE,
		),
		enabled: range !== null,
	});
	const records = query.data?.pages.flatMap((page) => page.records) ?? [];
	const total = query.data?.pages[0]?.count;

	const download = async () => {
		if (!range) return;
		setExporting(true);
		setExportError(null);
		try {
			const data = await collectChangeRecords((afterSequence) =>
				osApi.osWorkspaces.workspaces.changeRecords({
					workspaceId,
					...range,
					limit: EXPORT_PAGE_SIZE,
					...(afterSequence === undefined ? {} : { afterSequence }),
				}),
			);
			const url = URL.createObjectURL(
				new Blob([JSON.stringify(data, null, 2)], {
					type: "application/json",
				}),
			);
			const link = document.createElement("a");
			link.href = url;
			link.download = `change-records-${fromDay}-to-${toDay}.json`;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (error) {
			setExportError(
				error instanceof Error ? error.message : "The export failed",
			);
		} finally {
			setExporting(false);
		}
	};

	return (
		<section aria-label="Change records" className="grid gap-4">
			<div className="flex flex-wrap items-end gap-3">
				<div className="grid gap-1">
					<Text role="label" tone="secondary">
						From
					</Text>
					<DateOnlyPicker
						aria-label="From"
						value={fromDay}
						max={toDay || undefined}
						onChange={setFromDay}
					/>
				</div>
				<div className="grid gap-1">
					<Text role="label" tone="secondary">
						To
					</Text>
					<DateOnlyPicker
						aria-label="To"
						value={toDay}
						min={fromDay || undefined}
						onChange={setToDay}
					/>
				</div>
				<Button
					variant="outline"
					disabled={!range || exporting}
					onClick={() => void download()}
				>
					{exporting ? "Preparing…" : "Download JSON"}
				</Button>
			</div>
			{exportError ? (
				<Text role="label" tone="secondary" data-change-records-export-error>
					The export could not be completed: {exportError}
				</Text>
			) : null}
			{!range ? (
				<Text tone="secondary">
					Choose a start day that is not after the end day.
				</Text>
			) : query.isPending ? (
				<ListSkeleton />
			) : query.isError ? (
				<LoadError
					title="Change records could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : (
				<>
					<Text data-change-records-count>
						{total} {total === 1 ? "record" : "records"} in this range
					</Text>
					<ol className="m-0 grid list-none gap-1 p-0">
						{records.map((record) => (
							<li
								key={record.id}
								data-change-record
								className="border-b border-kumo-hairline py-2"
							>
								<Text as="p" role="label" className="m-0 wrap-anywhere">
									{sanitizeUntrustedText(record.resource)} ·{" "}
									{sanitizeUntrustedText(record.operation)}
								</Text>
								<Text as="span" role="caption" tone="secondary">
									<time dateTime={record.recordedAt}>
										{absoluteTime(record.recordedAt)}
									</time>
								</Text>
							</li>
						))}
					</ol>
					{query.hasNextPage ? (
						<Button
							variant="outline"
							disabled={query.isFetchingNextPage}
							onClick={() => void query.fetchNextPage()}
						>
							{query.isFetchingNextPage ? "Loading…" : "Load more"}
						</Button>
					) : null}
				</>
			)}
		</section>
	);
}
