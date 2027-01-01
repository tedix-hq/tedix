import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type {
	OsSheetCell,
	SheetHistoryRange,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookRangeText } from "@tedix/api-contract/utils/os-workbook-pivot";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { toast } from "@/components/kumo/toast";
import { LoadingArea } from "@/components/loading-area";
import { versionSavedBy } from "@/components/output-version-history";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { isConflictError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { cellLabel } from "@/lib/sheet-grid";
import { absoluteTime } from "@/lib/time";

function shownValue(value: OsSheetCell) {
	return value === null ? "Blank" : JSON.stringify(value);
}

export default function SheetRangeHistory({
	outputId,
	workspaceId,
	title,
	tabName,
	range,
	canRestore,
	onClose,
}: {
	outputId: string;
	workspaceId: string;
	title: string;
	tabName?: string;
	range: SheetHistoryRange;
	canRestore: boolean;
	onClose: () => void;
}) {
	const address = workbookRangeText(range);
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(true);
	const [selected, setSelected] = useState<number>();
	const history = useInfiniteQuery(
		osQuery.osWorkspaces.outputs.history.infiniteOptions({
			input: (beforeRevision: number | undefined) => ({
				outputId,
				beforeRevision,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextBeforeRevision ?? undefined,
		}),
	);
	const preview = useMutation({
		mutationFn: async (revision: number) => {
			const { sheetRestore } = await osApi.osWorkspaces.outputs.history({
				outputId,
				previewSheetRestore: { revision, range },
			});
			if (!sheetRestore) throw new Error("The range preview is unavailable.");
			return sheetRestore;
		},
	});
	const restore = useMutation({
		mutationFn: ({
			revision,
			expectedRevision,
		}: {
			revision: number;
			expectedRevision: number;
		}) =>
			osApi.osWorkspaces.outputs.setSheetRange({
				outputId,
				expectedWorkspaceId: workspaceId,
				expectedRevision,
				startRow: 0,
				startColumn: 0,
				cells: [],
				restoreFrom: { revision, range },
			}),
		onSuccess: async () => {
			toast.success(`Restored ${address}`);
			setOpen(false);
			await queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.outputs.key(),
			});
		},
	});
	const review = (revision: number) => {
		restore.reset();
		setSelected(revision);
		preview.mutate(revision);
	};
	const versions =
		history.data?.pages.flatMap((page) => page.revisions).slice(1) ?? [];
	const stale = isConflictError(restore.error);

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && !restore.isPending && setOpen(false)}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent showCloseButton size="base">
				<DialogHeader>
					<DialogTitle>
						{selected === undefined
							? `Range history for ${address}`
							: `Restore ${address} from version ${selected}`}
					</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{[title, tabName].filter(Boolean).join(" · ")}
					</DialogDescription>
				</DialogHeader>
				{selected === undefined ? (
					history.isPending ? (
						<LoadingArea label="Loading range history" />
					) : history.isError && !history.isFetchNextPageError ? (
						<LoadError
							title="Could not load range history"
							onRetry={() => history.refetch()}
							retrying={history.isFetching}
						/>
					) : (
						<>
							{versions.length ? (
								<ol className="m-0 list-none divide-y divide-kumo-hairline p-0">
									{versions.map((version) => (
										<li
											key={version.id}
											className="flex flex-wrap items-center justify-between gap-2 py-2.5"
										>
											<div className="min-w-0">
												<div className="font-medium">
													Version {version.revision}
												</div>
												<div className="wrap-anywhere text-sm text-kumo-subtle">
													{versionSavedBy(version)} ·{" "}
													{absoluteTime(version.createdAt)}
												</div>
											</div>
											<Button
												variant="outline"
												className="min-h-11 sm:min-h-0"
												onClick={() => review(version.revision)}
											>
												Preview version {version.revision}
											</Button>
										</li>
									))}
								</ol>
							) : (
								<p>No earlier versions yet.</p>
							)}
							{history.hasNextPage && (
								<Button
									variant="outline"
									loading={history.isFetchingNextPage}
									disabled={history.isFetchingNextPage}
									onClick={() => void history.fetchNextPage()}
								>
									{history.isFetchNextPageError
										? "Try loading older versions again"
										: "Load older versions"}
								</Button>
							)}
						</>
					)
				) : (
					<>
						{preview.isPending && <LoadingArea label="Loading range preview" />}
						{preview.isError && (
							<Alert variant="destructive">
								<AlertDescription>
									{fileActionRefusal(preview.error, "preview this range")}
								</AlertDescription>
							</Alert>
						)}
						{preview.data &&
							(preview.data.cells.length ? (
								<>
									<p className="text-sm">
										These cells will receive the saved values. Formula results
										are restored as fixed values.
									</p>
									<Table className="w-full table-fixed">
										<TableHeader>
											<TableRow>
												<TableHead className="w-16">Cell</TableHead>
												<TableHead>Current</TableHead>
												<TableHead>Saved value</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{preview.data.cells.map(
												({
													row,
													column,
													currentInput,
													currentValue,
													restoredValue,
												}) => {
													const cell = cellLabel({ row, column });
													return (
														<TableRow key={cell} className="align-top">
															<TableHead scope="row" className="py-2">
																{cell}
															</TableHead>
															<TableCell className="wrap-anywhere whitespace-pre-wrap py-2 align-top pr-2">
																{shownValue(currentValue)}
																{currentInput &&
																	currentInput !==
																		String(currentValue ?? "") && (
																		<div className="text-kumo-subtle">
																			{currentInput}
																		</div>
																	)}
															</TableCell>
															<TableCell className="wrap-anywhere whitespace-pre-wrap py-2 align-top">
																{shownValue(restoredValue)}
															</TableCell>
														</TableRow>
													);
												},
											)}
										</TableBody>
									</Table>
								</>
							) : (
								<p>There are no values to replace in this range.</p>
							))}
						{restore.isError && (
							<Alert variant="destructive">
								<AlertDescription>
									{stale
										? "The sheet changed. Refresh the preview before restoring."
										: fileActionRefusal(restore.error, "restore this range")}
								</AlertDescription>
							</Alert>
						)}
						<div className="flex flex-wrap justify-end gap-2">
							<Button
								variant="outline"
								disabled={restore.isPending}
								onClick={() => setSelected(undefined)}
							>
								Back to versions
							</Button>
							{(stale || preview.isError) && (
								<Button onClick={() => review(selected)}>
									Refresh preview
								</Button>
							)}
							{canRestore && !stale && !!preview.data?.cells.length && (
								<Button
									loading={restore.isPending}
									disabled={restore.isPending}
									onClick={() =>
										restore.mutate({
											revision: selected,
											expectedRevision: preview.data!.expectedRevision,
										})
									}
								>
									Restore range
								</Button>
							)}
						</div>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
