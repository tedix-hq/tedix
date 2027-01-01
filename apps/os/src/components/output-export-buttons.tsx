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
import { docFigureStatus, docFigureSummary } from "@/lib/doc-figure-copy";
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
import { OS_API_URL } from "@/lib/api";
import {
	downloadInlineOutputExport,
	inlineOutputExportFile,
	requestOutputExport,
} from "@/lib/app-runtime-export";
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
	includeSuggestions?: boolean;
	pdfAction?: "recheck" | "continue";
};

type WordExport = { includeComments?: boolean; target?: DriveSaveTarget };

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
	title: string | undefined,
	request: Parameters<typeof requestOutputExport>[0],
	target: DriveSaveTarget,
) {
	const result = await requestOutputExport(request);
	const exportUrl = new URL(result.url);
	const exportName =
		exportUrl.pathname.split("/").pop() || `export.${request.format}`;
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
		fileName: title?.trim()
			? `${title.trim().slice(0, 200)}${extension}`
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
	const [wordExport, setWordExport] = useState<WordExport | null>(null);
	const savedRevision = {
		expectedRevision: revision,
		expectedWorkspaceId: workspaceId ?? undefined,
	};
	const exportOutput = useMutation({
		mutationFn: async ({
			format,
			sheetId,
			revisionHeader,
			includeComments,
			includeSuggestions,
			pdfAction,
		}: ExportRequest) => {
			const documentPdf = format === "pdf" && content.kind === "document";
			if (documentPdf && content.figureSource && pdfAction !== "continue") {
				const selections = [
					content.figureSource,
					...(content.figureSource.additional ?? []),
				];
				const reads =
					workspaceId &&
					(await Promise.all(
						selections.map(({ outputId, sheetId, range }) =>
							readReportFigures(
								workspaceId,
								{ kind: "table", outputId, sheetId, range },
								pdfAction === "recheck",
							)
								.then((result) => (result.ok ? result.value : null))
								.catch(() => null),
						),
					));
				if (!reads || reads.some((read) => !read)) {
					setReview("unavailable");
					return null;
				}
				if (pdfAction === "recheck") {
					setReview(
						compareSavedFigures(
							content.richText,
							reads.flatMap((read) => read?.detail ?? []),
						),
					);
					return null;
				}
				if (
					reads.some(
						(read, index) => read?.revisionId !== selections[index]!.revisionId,
					)
				) {
					setReview("changed");
					return null;
				}
			}
			return requestOutputExport({
				outputId,
				format,
				...(documentPdf || format === "docx" ? savedRevision : {}),
				...(sheetId ? { sheetId } : {}),
				...(revisionHeader ? { revisionHeader } : {}),
				...(includeComments ? { includeComments } : {}),
				...(format === "docx" ? { includeSuggestions } : {}),
			});
		},
		onSuccess: (result) => {
			if (!result) return;
			if (result.inline) {
				downloadInlineOutputExport(inlineOutputExportFile(result.inline));
				return;
			}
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
		mutationFn: ({
			target,
			includeSuggestions,
		}: {
			target: DriveSaveTarget;
			includeSuggestions?: boolean;
		}) =>
			saveOutputToDrive(
				title,
				{
					outputId,
					format: driveFormat!,
					...(driveFormat === "docx"
						? { ...savedRevision, includeSuggestions }
						: {}),
				},
				target,
			),
	});
	function exportWord(
		{ target, includeComments }: WordExport,
		includeSuggestions: boolean,
	) {
		setWordExport(null);
		if (target) saveToDrive.mutate({ target, includeSuggestions });
		else
			exportOutput.mutate({
				format: "docx",
				includeComments,
				includeSuggestions,
			});
	}
	function chooseWordExport(request: WordExport) {
		if (content.kind === "document" && content.suggested)
			setWordExport(request);
		else exportWord(request, false);
	}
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
				open={wordExport !== null}
				onOpenChange={(open) => {
					if (!open) setWordExport(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{germanCopy("Before Word export", "Vor dem Word-Export")}
						</DialogTitle>
					</DialogHeader>
					<DialogBody>
						{germanCopy(
							"This document has open suggestions. Tracked changes include the suggested edits and reviewer names.",
							"Dieses Dokument enthält offene Vorschläge. Nachverfolgte Änderungen enthalten die vorgeschlagenen Änderungen und die Namen der Prüfenden.",
						)}
					</DialogBody>
					<DialogFooter className="flex-wrap">
						<Button variant="secondary" onClick={() => setWordExport(null)}>
							{germanCopy("Cancel", "Abbrechen")}
						</Button>
						<Button onClick={() => wordExport && exportWord(wordExport, false)}>
							{germanCopy("Without suggestions", "Ohne Vorschläge")}
						</Button>
						<Button
							variant="secondary"
							onClick={() => wordExport && exportWord(wordExport, true)}
						>
							{germanCopy(
								"With tracked changes",
								"Mit nachverfolgten Änderungen",
							)}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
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
											<p role="status">{docFigureSummary(review)}</p>
											<ol className="list-decimal pl-5 [overflow-wrap:anywhere]">
												{review.map((claim) => (
													<li key={claim.position}>
														<strong>{claim.phrase}</strong> ·{" "}
														{docFigureStatus(claim)}
														{claim.status === "checked" && (
															<>
																{" · "}
																{claim.sheetValue} ·{" "}
																<a
																	className="underline"
																	href={claim.cell.href}
																	target="_blank"
																	rel="noreferrer"
																>
																	{claim.cell.label}
																</a>
																{claim.cell.contributors.length > 0 && (
																	<details>
																		<summary>
																			{germanCopy(
																				"Contributors and original sources",
																				"Beiträge und Originalquellen",
																			)}
																		</summary>
																		<ul>
																			{claim.cell.contributors.map(
																				({ href, label }) => (
																					<li key={href}>
																						<a
																							className="underline"
																							href={href}
																							target="_blank"
																							rel="noreferrer"
																						>
																							{label}
																						</a>
																					</li>
																				),
																			)}
																		</ul>
																	</details>
																)}
															</>
														)}
													</li>
												))}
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
							onClick={() =>
								format === "docx"
									? chooseWordExport({})
									: exportOutput.mutate({ format })
							}
						>
							{FORMAT_LABELS[format] ?? format.toUpperCase()}
						</DropdownMenuItem>
					))}
					{(kind === "document" || kind === "sheet") && (
						<DropdownMenuItem
							disabled={exportOutput.isPending}
							onClick={() =>
								kind === "document"
									? chooseWordExport({ includeComments: true })
									: exportOutput.mutate({
											format: "xlsx",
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
									onClick={() =>
										driveFormat === "docx"
											? chooseWordExport({ target })
											: saveToDrive.mutate({ target })
									}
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
