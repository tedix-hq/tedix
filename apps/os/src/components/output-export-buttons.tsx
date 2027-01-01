import { useState, type ReactNode } from "react";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { readReportFigures } from "@/lib/app-runtime-report-figures";
import { compareSavedFigures } from "@/lib/report-figures";
import { germanCopy } from "@/shared/os-copy-de";
import { DotsThree, DownloadSimple } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import {
	type OsOutputExportFormat,
	type OsOutputContent,
	type OsOutputKind,
	osOutputExportFormatsForKind,
} from "@tedix/api-contract/schemas/os-output-content";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuTrigger,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import {
	blobToBase64,
	type DriveSaveTarget,
	saveExportToDrive,
	useDriveSaveTargets,
} from "@/components/save-to-drive";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { osApi, OS_API_URL } from "@/lib/api";
import { sheetExportCommentNotice } from "@/lib/sheet-export-comment-notice";
import { wordExportCommentNotice } from "@/lib/word-export-comment-notice";
import { errorMessage } from "@/lib/orpc-error";

/**
 * A format is offered only for the kinds it can actually carry — there is no
 * `.xlsx` of a slide deck. The applicability table lives in the contract
 * package and the router enforces it, so this is presentation, not the gate.
 */
const FORMAT_LABELS: Partial<Record<OsOutputExportFormat, string>> = {
	docx: "Word (.docx)",
	xlsx: "Excel (.xlsx)",
	pptx: "PowerPoint (.pptx)",
	markdown: "Markdown (.md)",
	html: "HTML (.html)",
	csv: "CSV (all sheets)",
};

type ExportRequest = {
	format: OsOutputExportFormat;
	sheetId?: string;
	revisionHeader?: boolean;
	includeComments?: boolean;
	pdfAction?: "recheck" | "continue";
};

type Review =
	| "changed"
	| "unavailable"
	| ReturnType<typeof compareSavedFigures>;

/** The format a file opens in on a drive: its office format. */
const DRIVE_FORMATS: Partial<Record<OsOutputKind, OsOutputExportFormat>> = {
	document: "docx",
	sheet: "xlsx",
	presentation: "pptx",
};

/** Export the file on the server, read it back, and save it to the person's drive. */
async function saveOutputToDrive(
	output: { id: string; title?: string },
	format: OsOutputExportFormat,
	target: DriveSaveTarget,
) {
	const result = await osApi.osWorkspaces.outputs.export({
		outputId: output.id,
		format,
	});
	const exportUrl = new URL(result.url);
	const exportName = exportUrl.pathname.split("/").pop() || `export.${format}`;
	const extension = exportName.slice(exportName.lastIndexOf("."));
	const response = await fetch(
		`${OS_API_URL}${exportUrl.pathname}${exportUrl.search}`,
		{ credentials: "include" },
	);
	if (!response.ok) throw new Error("The exported file could not be read.");
	const blob = await response.blob();
	if (blob.size > OS_OUTPUT_CONTENT_MAX_BYTES)
		throw new Error("This file is too large to save to a drive.");
	await saveExportToDrive(target, {
		fileName: output.title?.trim()
			? `${output.title.trim().slice(0, 200)}${extension}`
			: exportName,
		mimeType: blob.type.split(";")[0] || "application/octet-stream",
		content: { encoding: "base64", data: await blobToBase64(blob) },
	});
}

export function OutputExportButtons({
	outputId,
	workspaceId,
	revision,
	title,
	kind,
	content,
	compact = false,
	phoneOverflow = false,
	phoneActions,
}: {
	outputId: string;
	/** The file's name, used for the copy saved to a drive. */
	title?: string;
	/**
	 * The output's kind. Every call site renders inside its own loaded output
	 * detail, so the kind is always known by the time these buttons exist and
	 * this component never resolves it a second time.
	 */
	kind: OsOutputKind;
	workspaceId: string | null;
	revision: number;
	content: OsOutputContent;
	compact?: boolean;
	phoneOverflow?: boolean;
	phoneActions?: ReactNode;
}) {
	const [review, setReview] = useState<Review | null>(null);
	const exportOutput = useMutation({
		mutationFn: async ({
			format,
			sheetId,
			revisionHeader,
			includeComments,
			pdfAction,
		}: ExportRequest) => {
			const documentPdf = format === "pdf" && content.kind === "document";
			if (documentPdf && content.figureSource && pdfAction !== "continue") {
				const {
					outputId: sourceId,
					sheetId,
					range,
					revisionId,
				} = content.figureSource;
				const result =
					workspaceId &&
					(await readReportFigures(workspaceId, {
						kind: "table",
						outputId: sourceId,
						sheetId,
						range,
					}).catch(() => null));
				if (!result || !result.ok) {
					setReview("unavailable");
					return null;
				}
				if (pdfAction === "recheck") {
					setReview(compareSavedFigures(content.richText, result.value.rows));
					return null;
				}
				if (result.value.revisionId !== revisionId) {
					setReview("changed");
					return null;
				}
			}
			return osApi.osWorkspaces.outputs.export({
				outputId,
				format,
				...(documentPdf
					? {
							expectedRevision: revision,
							expectedWorkspaceId: workspaceId ?? undefined,
						}
					: {}),
				...(sheetId ? { sheetId } : {}),
				...(revisionHeader ? { revisionHeader } : {}),
				...(includeComments ? { includeComments } : {}),
			});
		},
		onSuccess: (result) => {
			if (!result) return;
			const exportUrl = new URL(result.url);
			// Keep downloads on the same authenticated API proxy as the export call.
			const download = document.createElement("a");
			download.href = `${OS_API_URL}${exportUrl.pathname}${exportUrl.search}`;
			download.download = exportUrl.pathname.split("/").pop() ?? "export";
			download.click();
		},
	});
	const driveTargets = useDriveSaveTargets();
	const driveFormat = DRIVE_FORMATS[kind];
	const saveToDrive = useMutation({
		mutationFn: (target: DriveSaveTarget) =>
			saveOutputToDrive({ id: outputId, title }, driveFormat!, target),
	});
	const activeFormat = exportOutput.isPending
		? exportOutput.variables?.format
		: saveToDrive.isPending
			? driveFormat
			: null;
	const formats: OsOutputExportFormat[] = osOutputExportFormatsForKind(kind);
	const sheets =
		content?.kind === "sheet" ? content.workbook?.sheets : undefined;
	return (
		<div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
			<Dialog
				open={review !== null}
				onOpenChange={(open) => {
					if (!open && !exportOutput.isPending) setReview(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{germanCopy("Before PDF export", "Vor dem PDF-Export")}
						</DialogTitle>
					</DialogHeader>
					<DialogBody>
						{review === "unavailable"
							? germanCopy(
									"You can’t access the saved sheet range. No sheet values are shown.",
									"Kein Zugriff auf den gespeicherten Tabellenbereich. Es werden keine Tabellenwerte angezeigt.",
								)
							: review === "changed"
								? germanCopy(
										"The sheet changed since the last check. Recheck the figures before exporting?",
										"Die Tabelle wurde seit dem letzten Abgleich geändert. Zahlen vor dem Export erneut abgleichen?",
									)
								: review && (
										<>
											<p role="status">
												{review.checked
													? germanCopy(
															`Checked: ${review.checked}. Differences to review: ${review.differences.length}.`,
															`Geprüft: ${review.checked}. Abweichungen: ${review.differences.length}.`,
														)
													: germanCopy(
															"No comparable figures found.",
															"Keine vergleichbaren Zahlen gefunden.",
														)}
											</p>
											<ol className="list-decimal pl-5 [overflow-wrap:anywhere]">
												{review.differences.map(
													({ position, phrase, sheetValue, paragraph }) => (
														<li key={position}>
															{germanCopy(
																`Paragraph ${paragraph}`,
																`Absatz ${paragraph}`,
															)}
															: <strong>{phrase}</strong> ·{" "}
															{germanCopy("Sheet", "Tabelle")}: {sheetValue}
														</li>
													),
												)}
											</ol>
										</>
									)}
					</DialogBody>
					<DialogFooter className="flex-wrap">
						<Button
							variant="secondary"
							disabled={exportOutput.isPending}
							onClick={() => setReview(null)}
						>
							{germanCopy("Cancel", "Abbrechen")}
						</Button>
						{review === "changed" && (
							<Button
								disabled={exportOutput.isPending}
								onClick={() =>
									exportOutput.mutate({
										format: "pdf",
										revisionHeader: exportOutput.variables?.revisionHeader,
										pdfAction: "recheck",
									})
								}
							>
								{germanCopy("Recheck figures", "Zahlen erneut abgleichen")}
							</Button>
						)}
						<Button
							variant="secondary"
							disabled={exportOutput.isPending}
							onClick={() => {
								setReview(null);
								exportOutput.mutate({
									format: "pdf",
									revisionHeader: exportOutput.variables?.revisionHeader,
									pdfAction: "continue",
								});
							}}
						>
							{germanCopy("Export as written", "Unverändert exportieren")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							size="sm"
							className={phoneOverflow ? "output-detail-overflow" : undefined}
							variant="secondary"
							disabled={exportOutput.isPending || saveToDrive.isPending}
							aria-label={
								activeFormat
									? `Exporting ${activeFormat.toUpperCase()}`
									: phoneOverflow
										? "Output actions"
										: "Export"
							}
							aria-busy={exportOutput.isPending || undefined}
						/>
					}
				>
					{phoneOverflow ? <DotsThree size={18} className="sm:hidden" /> : null}
					<span
						className={
							phoneOverflow
								? "hidden sm:inline-flex items-center gap-1"
								: "inline-flex items-center gap-1"
						}
					>
						<DownloadSimple size={14} />
						{activeFormat
							? `Exporting ${activeFormat.toUpperCase()}…`
							: "Export"}
					</span>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{phoneActions}
					{formats.map((format) => (
						<DropdownMenuItem
							key={format}
							disabled={exportOutput.isPending}
							onClick={() => exportOutput.mutate({ format })}
						>
							{FORMAT_LABELS[format] ?? format.toUpperCase()}
						</DropdownMenuItem>
					))}
					{(kind === "document" || kind === "sheet") && (
						<DropdownMenuItem
							disabled={exportOutput.isPending}
							onClick={() =>
								exportOutput.mutate({
									format: kind === "sheet" ? "xlsx" : "docx",
									includeComments: true,
								})
							}
						>
							{kind === "sheet"
								? "Excel with comments (.xlsx)"
								: "Word with comments (.docx)"}
						</DropdownMenuItem>
					)}
					{kind === "document" || kind === "sheet" ? (
						<DropdownMenuItem
							disabled={exportOutput.isPending}
							onClick={() =>
								exportOutput.mutate({ format: "pdf", revisionHeader: true })
							}
						>
							PDF with title and revision
						</DropdownMenuItem>
					) : null}
					{sheets && sheets.length > 1
						? sheets.map((sheet) => (
								<DropdownMenuItem
									key={sheet.id}
									disabled={exportOutput.isPending}
									onClick={() =>
										exportOutput.mutate({
											format: "csv",
											sheetId: sheet.id,
										})
									}
								>
									CSV ({sheet.name})
								</DropdownMenuItem>
							))
						: null}
					{driveFormat && driveTargets.length ? (
						<>
							<DropdownMenuSeparator />
							{driveTargets.map((target) => (
								<DropdownMenuItem
									key={target.connectionInstanceId}
									disabled={exportOutput.isPending || saveToDrive.isPending}
									onClick={() => saveToDrive.mutate(target)}
								>
									{target.label} ({FORMAT_LABELS[driveFormat]})
								</DropdownMenuItem>
							))}
						</>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu>
			{activeFormat ? (
				<span className="sr-only" role="status">
					Exporting {activeFormat.toUpperCase()}
				</span>
			) : null}
			{exportOutput.data?.commentCounts && (
				<span role="status">
					{kind === "sheet"
						? sheetExportCommentNotice(exportOutput.data.commentCounts)
						: wordExportCommentNotice(exportOutput.data.commentCounts)}
				</span>
			)}
			{content?.kind === "document" &&
			content.suggested &&
			(saveToDrive.isSuccess || exportOutput.data?.format === "docx") ? (
				<span role="status">
					Open suggestions are in it as tracked changes.
				</span>
			) : null}
			{exportOutput.isError ? (
				<span
					className={
						compact
							? "min-w-0 max-w-48 type-tedix-caption text-kumo-danger [overflow-wrap:anywhere]"
							: "min-w-0 max-w-full type-tedix-body text-kumo-danger [overflow-wrap:anywhere]"
					}
					role="alert"
				>
					{errorMessage(exportOutput.error, "Could not export the output.")}
				</span>
			) : null}
			{saveToDrive.isError ? (
				<span
					className={
						compact
							? "min-w-0 max-w-48 type-tedix-caption text-kumo-danger [overflow-wrap:anywhere]"
							: "min-w-0 max-w-full type-tedix-body text-kumo-danger [overflow-wrap:anywhere]"
					}
					role="alert"
				>
					{errorMessage(saveToDrive.error, "Could not save to the drive.")}
				</span>
			) : null}
		</div>
	);
}
