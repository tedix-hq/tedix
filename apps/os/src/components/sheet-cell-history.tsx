import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type { SheetHistoryCell } from "@tedix/api-contract/schemas/os-output-workbook";
import { allowsSheetInput } from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	isFormulaCell,
	literalCellValue,
} from "@tedix/api-contract/utils/workbook-literals";
import { diffOutputContent } from "@tedix/api-contract/utils/output-patch";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { toast } from "@/components/kumo/toast";
import { LoadingArea } from "@/components/loading-area";
import { versionSavedBy } from "@/components/output-version-history";
import { VersionView } from "@/components/output-version-view";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { isConflictError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { cellLabel } from "@/lib/sheet-grid";
import { absoluteTime } from "@/lib/time";

type Version = Awaited<
	ReturnType<typeof osApi.osWorkspaces.outputs.history>
>["revisions"][number];
type SavedCell = NonNullable<Version["cell"]>;
const valueKey = (cell: Version["cell"]) =>
	cell && JSON.stringify([cell.input, cell.value, cell.formula]);

const changedBeforeRestore =
	"The sheet changed while you were viewing its history. Review the latest saved value and try again.";

async function restoreCell(
	outputId: string,
	workspaceId: string,
	{ sheetId, row, column }: SheetHistoryCell,
	baseRevision: number,
	version: Version,
) {
	const { currentRevision, output } = await osApi.osWorkspaces.outputs.get({
		outputId,
	});
	const before = currentRevision.content;
	if (
		output.workspaceId !== workspaceId ||
		currentRevision.revision !== baseRevision
	)
		throw new Error(changedBeforeRestore);
	if (before.kind !== "sheet" || !version.cell)
		throw new Error("This saved value is unavailable.");
	const workbook = structuredClone(before.workbook);
	const tab = workbook.sheets.find(({ id }) => id === sheetId);
	if (!tab || tab.pivot) throw new Error("This cell can no longer be edited.");
	const { value } = version.cell;
	const line = tab.rows[row];
	const previous = line?.[column];
	if (!line && value === null) return;

	while (tab.rows.length <= row) tab.rows.push([]);
	const target = tab.rows[row]!;
	while (target.length <= column) target.push(null);
	const restored = {
		...previous,
		value,
		input: String(value ?? ""),
	};
	if (!restored.input) delete restored.source;
	delete restored.formulaLink;
	delete restored.valueFormat;
	if (
		typeof value === "string" &&
		(isFormulaCell(restored) || literalCellValue(restored) !== value)
	)
		restored.format = { ...restored.format, numberFormat: "text" };
	else if (
		typeof value !== "string" &&
		restored.format?.numberFormat === "text"
	)
		restored.format = { ...restored.format, numberFormat: "automatic" };
	if (
		restored.input !== previous?.input &&
		!allowsSheetInput(tab, row, column, restored.input)
	)
		throw new Error(
			"This value is no longer allowed by the cell’s list of choices.",
		);
	target[column] = restored;

	const { evaluateWorkbook } =
		await import("@tedix/api-contract/utils/workbook-formulas");
	const patch = diffOutputContent(before, {
		...before,
		workbook: evaluateWorkbook(workbook),
	});
	if (patch)
		await osApi.osWorkspaces.outputs.patch({
			outputId,
			expectedWorkspaceId: workspaceId,
			baseRevision,
			patch,
			note: `Restored ${cellLabel({ row, column })} from version ${version.revision}`,
		});
}

export default function SheetCellHistory({
	outputId,
	workspaceId,
	title,
	tabName,
	cell,
	canRestore,
	onClose,
}: {
	outputId: string;
	workspaceId: string;
	title: string;
	tabName?: string;
	cell: SheetHistoryCell;
	canRestore: boolean;
	onClose: () => void;
}) {
	const address = cellLabel(cell);
	const client = useQueryClient();
	const [open, setOpen] = useState(true);
	const [viewing, setViewing] = useState<number>();
	const [asked, setAsked] = useState<{ version: Version; base: number }>();
	const history = useInfiniteQuery(
		osQuery.osWorkspaces.outputs.history.infiniteOptions({
			input: (beforeRevision: number | undefined) => ({
				outputId,
				cell,
				beforeRevision,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextBeforeRevision ?? undefined,
		}),
	);
	const versions = history.data?.pages.flatMap((page) => page.revisions) ?? [];
	const viewIndex = versions.findIndex(({ revision }) => revision === viewing);
	const viewed = versions[viewIndex];
	const entries = versions.flatMap((version, index) => {
		const older = versions[index + 1];
		const value = version.cell;
		if (!value || (!older && history.hasNextPage)) return [];
		const earlier = older?.cell;
		if (
			earlier
				? valueKey(value) === valueKey(earlier)
				: !value.input && value.value === null
		)
			return [];
		return [
			{
				version,
				value,
				recalculated:
					value.formula && earlier?.formula && value.input === earlier.input,
			},
		];
	});
	const restore = useMutation({
		mutationFn: ({ version, base }: NonNullable<typeof asked>) =>
			restoreCell(outputId, workspaceId, cell, base, version),
		onSuccess: async () => {
			setAsked(undefined);
			toast.success(`Restored ${address}`);
			await client.invalidateQueries({
				queryKey: osQuery.osWorkspaces.outputs.key(),
			});
		},
	});
	const stale =
		isConflictError(restore.error) ||
		restore.error?.message === changedBeforeRestore;
	const openOlder = () => void history.fetchNextPage();
	const view = (revision: number) => {
		setViewing(revision);
		if (revision === versions.at(-1)?.revision && history.hasNextPage)
			openOlder();
	};
	const shownValue = (value: SavedCell) => value.display || "Blank";
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && setOpen(false)}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent
				showCloseButton
				size={viewing === undefined ? "base" : "xl"}
			>
				<DialogHeader>
					<DialogTitle>
						{viewing === undefined
							? `Cell history for ${address}`
							: `Version ${viewing}`}
					</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{[title, tabName].filter(Boolean).join(" · ")}
					</DialogDescription>
				</DialogHeader>
				{viewing !== undefined ? (
					<VersionView
						outputId={outputId}
						revision={viewing}
						isCurrent={viewIndex === 0}
						note={viewed?.note}
						saved={
							viewed && { by: versionSavedBy(viewed), at: viewed.createdAt }
						}
						older={versions[viewIndex + 1]?.revision}
						newer={versions[viewIndex - 1]?.revision}
						onView={view}
						onBack={() => setViewing(undefined)}
						backLabel="Cell history"
					/>
				) : history.isPending ? (
					<LoadingArea label="Loading cell history" />
				) : history.isError && !history.isFetchNextPageError ? (
					<LoadError
						title="Could not load cell history"
						onRetry={() => history.refetch()}
						retrying={history.isFetching}
					/>
				) : (
					<>
						{entries.length ? (
							<ol
								className="m-0 list-none divide-y divide-kumo-hairline p-0"
								aria-label="Saved cell values"
							>
								{entries.map(({ version, value, recalculated }, index) => (
									<li key={version.id} className="grid min-w-0 gap-1 py-2.5">
										<span className="wrap-anywhere whitespace-pre-wrap font-medium">
											{shownValue(value)}
										</span>
										{value.formula && (
											<span className="wrap-anywhere text-sm text-kumo-subtle">
												{recalculated
													? "Recalculated by formula"
													: "Formula result"}{" "}
												· {value.input}
											</span>
										)}
										<span className="wrap-anywhere text-sm text-kumo-subtle">
											{versionSavedBy(version)} ·{" "}
											<time dateTime={version.createdAt}>
												{absoluteTime(version.createdAt)}
											</time>
										</span>
										<div className="flex flex-wrap items-center gap-2">
											<Button
												variant="outline"
												size="sm"
												className="min-h-11 sm:min-h-0"
												onClick={() => view(version.revision)}
											>
												View version {version.revision}
											</Button>
											{canRestore && index > 0 && versions[0] && (
												<Button
													variant="outline"
													size="sm"
													className="min-h-11 sm:min-h-0"
													aria-label={`Restore value from version ${version.revision}`}
													onClick={() => {
														restore.reset();
														setAsked({ version, base: versions[0]!.revision });
													}}
												>
													Restore value
												</Button>
											)}
										</div>
									</li>
								))}
							</ol>
						) : (
							<p>
								{history.hasNextPage
									? "No changes to this cell in the versions checked so far."
									: "No saved values for this cell yet."}
							</p>
						)}
						{history.hasNextPage && (
							<Button
								variant="outline"
								className="min-h-11 sm:min-h-0"
								loading={history.isFetchingNextPage}
								disabled={history.isFetchingNextPage}
								onClick={openOlder}
							>
								{history.isFetchNextPageError
									? "Try loading older versions again"
									: "Search older versions"}
							</Button>
						)}
					</>
				)}
				<ConfirmDialog
					open={!!asked}
					onOpenChange={(next) => {
						if (next) return;
						setAsked(undefined);
						if (stale) void history.refetch();
					}}
					title={`Restore ${address} from version ${asked?.version.revision}?`}
					description={
						asked?.version.cell?.formula
							? "This replaces the cell with the saved result as a fixed value."
							: "This puts the saved value back in this cell."
					}
					confirmLabel="Restore"
					pendingLabel="Restoring…"
					isPending={restore.isPending}
					confirmDisabled={stale}
					error={
						restore.error &&
						(stale
							? changedBeforeRestore
							: fileActionRefusal(restore.error, "restore this cell"))
					}
					onConfirm={() => asked && restore.mutate(asked)}
				/>
			</DialogContent>
		</Dialog>
	);
}
