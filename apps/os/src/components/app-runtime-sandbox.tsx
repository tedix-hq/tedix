import { CanvasPresence } from "@/components/canvas-presence";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { isKnownOfficeEditorClient } from "@tedix/api-contract/assets/office-editor-versions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	OutputCommentsPanel,
	useOutputComments,
} from "@/components/output-comments";
import { parseCommentPassage, parseOutputPassage } from "@/lib/output-passage";
import type {
	OsGadget,
	OsGadgetManifest,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	APP_CLIENT_ERRORS_PER_REPORT,
	type AppRuntimeExportFormat,
	type AppRuntimeFiles,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	SheetHistoryCellSchema,
	SheetHistoryRangeSchema,
	type SheetHistoryRange,
	type SheetHistoryCell,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { isWorkspaceFileMediaKind } from "@tedix/api-contract/schemas/workspace-files";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { z } from "zod";
import {
	OsDocumentAppearanceSchema,
	OsRichTextDocumentSchema,
} from "@tedix/api-contract/schemas/os-output-document";
import { OsPresentationDeckSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { useQueryClient } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	lazy,
	Suspense,
	type ReactNode,
} from "react";
import { Button } from "@/components/kumo/button";
import { cn } from "@/components/kumo/cn";
import { AppLoading, EditorOpening } from "@/components/app-loading";
import { DocumentPrint } from "@/components/document-print";
import {
	DocumentRowTask,
	DocumentSourceTasks,
	useDocumentRowTasks,
} from "@/components/document-source-tasks";
import { DraftNextAgenda } from "@/components/draft-next-agenda";
import { exportAppRuntimeOutput } from "@/lib/app-runtime-export";
import { PresentationPrint } from "@/components/presentation-print";
import { SheetPrint, sheetPrintContent } from "@/components/sheet-print";
import { AppRuntimeExportActions } from "@/components/app-runtime-export-actions";
import {
	docFileLayout,
	EditorFileOverlay,
	EditorFilePicker,
	EditorFileUnavailable,
	outputIdFromEditorSlot,
	RuntimeFilePreview,
} from "@/components/app-runtime-file-slots";
import {
	AppRuntimeSurfaces,
	useAppRuntimeSurfaces,
} from "@/components/app-runtime-surfaces";
import {
	type SharedFile,
	useAppRuntimeHost,
} from "@/components/use-app-runtime-host";
import { osApi } from "@/lib/api";
import { appClientErrorStatusQueryOptions } from "@/lib/query-options/workspace-apps";
import { osQueryKeys } from "@/lib/os-query-options";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";
import { workspaceUploadedFiles } from "@/lib/workspace-output-editors";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { SavedFileOpening } from "@/components/saved-file-opening";
import { OS_COPY } from "@/shared/os-copy";
import { useReportWorkspaceChatFocus } from "@/lib/workspace-chat-focus";
import { type OsThemeMode, useWorkspaceGadgetTheme } from "@/lib/theme";
import {
	AppRuntimeErrorBar,
	appErrorsMessage,
} from "@/components/app-runtime-errors";
import {
	addAppRuntimeError,
	EMPTY_APP_RUNTIME_ERROR_LOG,
	type AppRuntimeError,
} from "@/lib/app-runtime-protocol";
import {
	offerWorkspaceChatDraft,
	useWorkspaceChatDraftHost,
} from "@/lib/workspace-chat-draft-handoff";
import type { AppRuntimeTranslationChannel } from "@/lib/app-runtime-translation";
import { useAppRuntimeDocument } from "@/components/use-app-runtime-document";

import { DOC_TASK_DRAFT_MAX, type DocTaskDraft } from "@/lib/doc-task-draft";

const SheetCellHistory = lazy(() => import("@/components/sheet-cell-history"));
const SheetRangeHistory = lazy(
	() => import("@/components/sheet-range-history"),
);

const DocumentPdfPreview = lazy(() =>
	import("./document-pdf-preview").then((module) => ({
		default: module.DocumentPdfPreview,
	})),
);
const docPdfRequest = z.object({
	slot: z.string(),
	format: z.literal("pdf"),
	expectedRevision: z.number().int().positive(),
	revisionHeader: z.boolean().optional(),
});

const docTaskDraftInput = z.union([
	z.strictObject({ title: z.string().trim().min(1).max(500) }),
	z.strictObject({
		rows: z
			.array(
				z.strictObject({
					title: z.string().trim().max(500),
					owner: z.string().max(500).optional(),
					due: z.string().max(500).optional(),
				}),
			)
			.min(1)
			.max(DOC_TASK_DRAFT_MAX),
	}),
]);

const docPrintContent = z.object({
	richText: OsRichTextDocumentSchema,
	appearance: OsDocumentAppearanceSchema.optional(),
});
const DocTaskDialog = lazy(() =>
	import("./new-task-dialog").then(({ DocTaskDialog }) => ({
		default: DocTaskDialog,
	})),
);

/**
 * Runs one set of app files in the sandbox. The live app passes a server call
 * pinned to its revision; a draft passes a call pinned to its proposal and
 * isolated server storage.
 * Reads still go through the role matrix with the signed-in person's role.
 */
export function AppRuntimeSandbox({
	workspaceId,
	gadget,
	manifest,
	revision,
	revisionId,
	liveRevisionId,
	passage,
	draftScopeId,
	files,
	callServer,
	exportFormats,
	title = gadget.name,
	layout = "fill",
	translation,
	colorMode,
	renderWork,
	sharedFile,
	visitorLocale,
}: {
	workspaceId: string;
	gadget: Pick<OsGadget, "id" | "name">;
	manifest: OsGadgetManifest;
	revision: number;
	revisionId?: string;
	/** The gadget's live revision; when `revisionId` names it, drafts share the live scope. */
	liveRevisionId?: string;
	passage?: string;
	/** Pins in-memory file drafts to a scope other than the live app (code previews). */
	draftScopeId?: string;
	files: AppRuntimeFiles;
	exportFormats?: readonly AppRuntimeExportFormat[];
	callServer?: (method: string, args: JsonValue[]) => Promise<JsonValue>;
	title?: string;
	layout?: "content" | "fill";
	translation?: AppRuntimeTranslationChannel;
	colorMode?: OsThemeMode;
	renderWork?: (manifest: OsGadgetManifest) => ReactNode;
	/** The file is open on its own, outside its workspace. */
	sharedFile?: SharedFile;
	visitorLocale?: string;
}) {
	const { mode: workspaceGadgetMode } = useWorkspaceGadgetTheme(workspaceId);
	const effectiveColorMode = colorMode ?? workspaceGadgetMode;
	const queryClient = useQueryClient();
	const {
		resources,
		resourcesUnavailable,
		missingSlotResources,
		resourceRows,
		appDrafts,
		opened,
		role,
		context,
		boundOutputs,
		outputReads,
		passingOutputs,
		outputRevisions,
		liveChannelKey,
		fileParticipants,
		onCall,
	} = useAppRuntimeHost({
		workspaceId,
		gadgetId: gadget.id,
		gadgetName: gadget.name,
		manifest,
		revision,
		revisionId,
		liveRevisionId,
		draftScopeId,
		callServer,
		sharedFile,
	});
	const surfaces = useAppRuntimeSurfaces(manifest);
	const { setCatalogSurface } = surfaces;
	const html = useAppRuntimeDocument(files);
	// What the running app reported. New files are a new page: start over.
	const [fileLayout, setFileLayout] = useState<z.infer<typeof docFileLayout>>();
	const [printContent, setPrintContent] = useState<{
		outputId: string;
		content: z.infer<typeof docPrintContent>;
	}>();
	const [pdfPreview, setPdfPreview] = useState<{
		outputId: string;
		file: File;
	}>();
	const pdfRequest = useRef<AbortController | undefined>(undefined);
	const [printDeck, setPrintDeck] = useState<{
		outputId: string;
		deck: z.infer<typeof OsPresentationDeckSchema>;
	}>();
	const [sheetHistory, setSheetHistory] = useState<{
		outputId: string;
		selection: SheetHistoryCell | SheetHistoryRange;
	}>();
	const [sheetPrint, setSheetPrint] =
		useState<z.infer<typeof sheetPrintContent>>();
	const [filePickerOpen, setFilePickerOpen] = useState(false);
	const [sourceTasksOutputId, setSourceTasksOutputId] = useState<string>();
	const [watchedTaskOutput, setWatchedTaskOutput] = useState<string>();
	const [rowTask, setRowTask] = useState<{
		outputId: string;
		taskId: string;
		open: boolean;
	}>();
	const [taskDraft, setTaskDraft] = useState<{
		draft: DocTaskDraft;
		outputId: string;
	}>();
	const filePick = useRef<
		Parameters<typeof EditorFilePicker>[0]["onPick"] | null
	>(null);
	const finishFilePick: Parameters<typeof EditorFilePicker>[0]["onPick"] = (
		file,
	) => {
		filePick.current?.(file);
		filePick.current = null;
		setFilePickerOpen(false);
	};
	useEffect(() => {
		setFileLayout(undefined);
		setPrintContent(undefined);
		setPdfPreview(undefined);
		setPrintDeck(undefined);
		setSheetPrint(undefined);
		setSheetHistory(undefined);
		setFilePickerOpen(false);
		setCatalogSurface(null);
		setTaskDraft(undefined);
		return () => {
			pdfRequest.current?.abort();
			filePick.current?.(null);
			filePick.current = null;
		};
	}, [html, role, setCatalogSurface, workspaceId]);
	const [errors, setErrors] = useState(EMPTY_APP_RUNTIME_ERROR_LOG);
	useEffect(() => setErrors(EMPTY_APP_RUNTIME_ERROR_LOG), [html]);
	// Only the live revision reports: drafts and older revisions are not what
	// people run. Reports go out in small batches; a failure is dropped.
	const reportsErrors =
		role !== "viewer" && (!liveRevisionId || revisionId === liveRevisionId);
	const unreported = useRef<AppRuntimeError[]>([]);
	const reportTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	useEffect(
		() => () => {
			clearTimeout(reportTimer.current);
			reportTimer.current = undefined;
			unreported.current = [];
		},
		[html],
	);
	const onAppError = useCallback(
		(error: AppRuntimeError) => {
			setErrors((log) => addAppRuntimeError(log, error));
			if (!reportsErrors) return;
			unreported.current = [...unreported.current, error].slice(
				-APP_CLIENT_ERRORS_PER_REPORT,
			);
			if (reportTimer.current) return;
			reportTimer.current = setTimeout(() => {
				reportTimer.current = undefined;
				const batch = unreported.current;
				unreported.current = [];
				if (batch.length === 0) return;
				void osApi.osAppRuntime
					.open({ workspaceId, gadgetId: gadget.id })
					.then((opened) =>
						osApi.osAppRuntime.reportClientErrors({
							workspaceId,
							gadgetId: gadget.id,
							session: opened.session,
							errors: batch.map(({ kind, message, line }) => ({
								kind,
								message,
								...(line ? { line } : {}),
							})),
						}),
					)
					.then(() =>
						queryClient.invalidateQueries({
							queryKey: appClientErrorStatusQueryOptions(workspaceId, gadget.id)
								.queryKey,
						}),
					)
					.catch(() => undefined);
			}, 2000);
		},
		[reportsErrors, workspaceId, gadget.id, queryClient],
	);
	const chatTakesDrafts = useWorkspaceChatDraftHost(workspaceId);
	const reportChatFocus = useReportWorkspaceChatFocus(gadget.id);
	const docResourceAvailable = boundOutputs.some(
		(row) => row.slot === context.settings.slot,
	);
	const portableDoc =
		typeof context.settings.editor === "string" &&
		/^document-v(?:[3-9]|\d{2,})$/.test(context.settings.editor);
	const officeEditor =
		portableDoc ||
		(typeof context.settings.slot === "string" &&
			manifest.operations?.some(
				(operation) =>
					["readDocument", "readSheet", "readPresentation"].includes(
						operation.name,
					) && operation.outputSlot === context.settings.slot,
			));
	const movedSource = outputReads.some(
		(read) => read.isSuccess && read.data.output.workspaceId !== workspaceId,
	);
	const sourceUnavailable =
		movedSource ||
		outputReads.some(
			(read, index) =>
				read.isError &&
				!passingOutputs.has(boundOutputs[index]!.providerResourceId),
		);
	const sourceDenied =
		movedSource ||
		outputReads.some(
			(read) => read.isError && isWorkspaceAccessDenied(read.error),
		);
	useEffect(() => {
		if (!sourceDenied) return;
		pdfRequest.current?.abort();
		setPdfPreview(undefined);
	}, [sourceDenied]);
	const couldEdit = useRef(false);
	useEffect(() => {
		if (
			(role === "viewer" &&
				(!opened.isError || isWorkspaceAccessDenied(opened.error))) ||
			// What someone who may only suggest has suggested stays; what they
			// wrote while they could still edit does not.
			(role === "use" && (!officeEditor || couldEdit.current)) ||
			sourceDenied ||
			(resources.isError && isWorkspaceAccessDenied(resources.error)) ||
			(officeEditor && resources.isSuccess && !docResourceAvailable)
		) {
			for (const key of appDrafts?.keys() ?? [])
				if (key.startsWith(`${workspaceId}:${gadget.id}:`))
					appDrafts?.delete(key);
		}
		if (role === "build" || role === "owner") couldEdit.current = true;
		else if (role === "use") couldEdit.current = false;
	}, [
		role,
		resources.isError,
		resources.isSuccess,
		resources.error,
		opened.isError,
		opened.error,
		officeEditor,
		docResourceAvailable,
		appDrafts,
		workspaceId,
		sourceDenied,
		gadget.id,
	]);
	const commentedFile = boundOutputs.find(
		(row) => row.slot === context.settings.slot,
	);
	const commentedRevision =
		commentedFile &&
		outputReads[boundOutputs.indexOf(commentedFile)]?.data?.currentRevision;
	const commentedContent = commentedRevision?.content;
	const commentedKind =
		commentedContent && commentedContent.kind !== "video"
			? commentedContent.kind
			: undefined;
	const comments = useOutputComments({
		workspaceId,
		currentRevisionId: commentedRevision?.id,
		outputId:
			officeEditor &&
			!draftScopeId &&
			!sourceDenied &&
			role !== "viewer" &&
			commentedKind &&
			commentedContent &&
			!("file" in commentedContent && commentedContent.file)
				? commentedFile?.providerResourceId
				: undefined,
		kind: commentedKind ?? "document",
		linkedCommentId: parseCommentPassage(passage),
		alone: sharedFile !== undefined,
	});
	const sourceTasksOutput =
		portableDoc &&
		commentedContent?.kind === "document" &&
		!commentedContent.file &&
		!sourceDenied &&
		!draftScopeId &&
		!sharedFile &&
		role !== "viewer"
			? commentedFile?.providerResourceId
			: undefined;
	const rowTasks = useDocumentRowTasks(
		watchedTaskOutput === sourceTasksOutput ? sourceTasksOutput : undefined,
	);
	const waitsForEditor = context.settings.readySignal === true;
	if (
		html === null ||
		// One shared file reads no workspace list, so that read stays pending.
		(!sharedFile && resources.isPending) ||
		role === null ||
		(officeEditor && missingSlotResources.isLoading)
	)
		return waitsForEditor ? (
			<EditorOpening workspaceId={workspaceId} colorMode={effectiveColorMode} />
		) : (
			<AppLoading />
		);
	const legacyResource = boundOutputs.find(
		(row) => row.slot === context.settings.slot,
	);
	const boundFile = legacyResource
		? outputReads[boundOutputs.indexOf(legacyResource)]?.data
		: undefined;
	const boundContent = boundFile?.currentRevision.content;
	const historySlot =
		!sourceDenied &&
		!sharedFile &&
		!draftScopeId &&
		legacyResource?.slot &&
		manifest.operations?.some(
			(operation) =>
				operation.name === "readSheet" &&
				operation.outputSlot === legacyResource.slot,
		) &&
		appRuntimePermission({
			role,
			grants: context.grants,
			slot: legacyResource.slot,
			operation: "outputs.read",
		}).allowed
			? legacyResource.slot
			: undefined;
	const historyOutput =
		historySlot && legacyResource && boundContent?.kind === "sheet"
			? {
					id: legacyResource.providerResourceId,
					content: boundContent,
					title: boundFile?.output.title ?? "",
					slot: historySlot,
				}
			: undefined;
	const attachedFile =
		portableDoc && boundContent?.kind === "document"
			? boundContent.file
			: undefined;
	const canCompareFigures =
		!!sourceTasksOutput && (role === "build" || role === "owner");
	const figureSource =
		canCompareFigures && boundContent?.kind === "document"
			? boundContent.figureSource
			: undefined;
	const canCompareSlideFigures =
		officeEditor &&
		!!legacyResource &&
		boundContent?.kind === "presentation" &&
		!sourceDenied &&
		!draftScopeId &&
		!sharedFile &&
		(role === "build" || role === "owner");
	const canEditNativeDoc =
		portableDoc &&
		legacyResource &&
		boundContent?.kind === "document" &&
		!attachedFile &&
		!sourceDenied &&
		!draftScopeId &&
		!sharedFile &&
		(role === "build" || role === "owner") &&
		context.grants.some(
			(grant) =>
				grant.slot === legacyResource.slot &&
				grant.operations.includes("outputs.write"),
		);
	const canTranslateCopy =
		canEditNativeDoc &&
		!boundFile?.output.savedAs &&
		(!liveRevisionId || revisionId === liveRevisionId);
	const agendaSource = canEditNativeDoc ? sourceTasksOutput : undefined;
	// Old links can still point at the Doc gadget. Open the authorized file
	// even if its editor binding is missing from the bounded resource list.
	if (portableDoc) {
		const slot = context.settings.slot;
		const mediaId =
			legacyResource?.providerResourceId ??
			(typeof slot === "string" && slot.startsWith("doc_")
				? outputIdFromEditorSlot(slot)
				: undefined);
		if (
			mediaId &&
			isWorkspaceFileMediaKind(
				workspaceUploadedFiles(resourceRows ?? []).get(mediaId),
			)
		) {
			return (
				<section className="mx-auto w-full max-w-5xl p-4">
					<RuntimeFilePreview workspaceId={workspaceId} resourceId={mediaId} />
				</section>
			);
		}
	}
	if (
		officeEditor &&
		(resourcesUnavailable ||
			role === "viewer" ||
			!legacyResource ||
			sourceUnavailable)
	)
		return (
			<EditorFileUnavailable
				workspaceId={workspaceId}
				slot={
					legacyResource || typeof context.settings.slot !== "string"
						? undefined
						: context.settings.slot
				}
				canRestore={!sharedFile && (role === "build" || role === "owner")}
				onRetry={() => {
					if (!sharedFile) {
						void resources.refetch();
						if (missingSlotResources.isEnabled)
							void missingSlotResources.refetch();
						void opened.refetch();
					}
					for (const read of outputReads) void read.refetch();
				}}
			/>
		);
	const frame = (
		<AppRuntimeFrame
			key={
				officeEditor
					? `${workspaceId}:${gadget.id}:${revisionId ?? revision}:${role}`
					: undefined
			}
			html={html}
			title={title}
			visitorLocale={visitorLocale}
			speaker={
				officeEditor &&
				boundContent?.kind === "presentation" &&
				!sourceDenied &&
				typeof context.settings.slot === "string"
					? { slot: context.settings.slot, appearance: context.appearance }
					: undefined
			}
			navigationAnchor={
				officeEditor &&
				legacyResource &&
				parseOutputPassage(passage)?.outputId ===
					legacyResource.providerResourceId
					? passage
					: undefined
			}
			docSourceTasks={sourceTasksOutput ? rowTasks : undefined}
			onFocusChange={
				!draftScopeId && revisionId && revisionId === liveRevisionId
					? reportChatFocus
					: undefined
			}
			onCall={async (method, args) => {
				if (method === "context" && historySlot)
					return { ok: true, value: { ...context, canOpenCellHistory: true } };
				if (
					method === "context" &&
					portableDoc &&
					!sourceDenied &&
					legacyResource
				) {
					const documentUrl = new URL(
						`/outputs/${legacyResource.providerResourceId}?view=read`,
						window.location.origin,
					).href;
					return {
						ok: true,
						value: {
							...context,
							documentUrl,
							canReadSourceTasks: !!sourceTasksOutput,
							canCompareFigures,
							canTranslateCopy,
						},
					};
				}
				if (method === "context" && canCompareSlideFigures)
					return { ok: true, value: { ...context, canCompareFigures: true } };
				if (
					method === "doc.translation.draft" ||
					method === "doc.translation.save"
				) {
					const client = files["client.js"];
					if (
						!canTranslateCopy ||
						!legacyResource ||
						!navigator.userActivation?.isActive ||
						!client ||
						!isKnownOfficeEditorClient("document", await sha256Hex(client))
					)
						return { ok: false, error: "not_permitted" };
					const { callDocTranslation } =
						await import("@/lib/app-runtime-doc-translation");
					return callDocTranslation(
						workspaceId,
						legacyResource.providerResourceId,
						method,
						args,
						() =>
							void queryClient.invalidateQueries({
								queryKey: osQueryKeys.outputs(),
							}),
					);
				}
				if (method === "doc.watchSourceTasks") {
					if (!sourceTasksOutput) return { ok: false, error: "not_permitted" };
					setWatchedTaskOutput(sourceTasksOutput);
					return { ok: true, value: null };
				}
				if (method === "doc.openRowTask") {
					if (
						!sourceTasksOutput ||
						navigator.userActivation?.isActive === false ||
						typeof args !== "string" ||
						!rowTasks.some((task) => task.id === args)
					)
						return { ok: false, error: "not_permitted" };
					setRowTask({ outputId: sourceTasksOutput, taskId: args, open: true });
					return { ok: true, value: null };
				}
				if (method === "doc.openSourceTasks") {
					if (
						!sourceTasksOutput ||
						navigator.userActivation?.isActive === false
					)
						return { ok: false, error: "not_permitted" };
					setSourceTasksOutputId(sourceTasksOutput);
					return { ok: true, value: null };
				}
				if (
					typeof method === "string" &&
					(method.startsWith("doc.figures.") ||
						method.startsWith("slides.figures."))
				) {
					const slides = method.startsWith("slides.");
					const client = files["client.js"];
					if (
						!(slides ? canCompareSlideFigures : canCompareFigures) ||
						!client ||
						!isKnownOfficeEditorClient(
							slides ? "presentation" : "document",
							await sha256Hex(client),
						)
					)
						return { ok: false, error: "not_permitted" };
					const { callReportFigures } =
						await import("@/lib/app-runtime-report-figures");
					return callReportFigures(
						workspaceId,
						method.replace(/^slides\./, "doc."),
						args,
					);
				}
				if (method === "slides.printContent") {
					if (
						!officeEditor ||
						!legacyResource ||
						boundContent?.kind !== "presentation" ||
						sourceDenied
					)
						return { ok: false, error: "not_permitted" };
					if (args === null) {
						setPrintDeck(undefined);
					} else {
						const parsed = OsPresentationDeckSchema.safeParse(args);
						if (!parsed.success) return { ok: false, error: "bad_arguments" };
						setPrintDeck({
							outputId: legacyResource.providerResourceId,
							deck: parsed.data,
						});
					}
					return { ok: true, value: null };
				}
				if (
					typeof method === "string" &&
					method.startsWith("slides.sheetChart.")
				) {
					const refreshesSheetValues =
						method === "slides.sheetChart.values" &&
						typeof (args as { proof?: unknown } | null)?.proof === "string";
					if (
						!officeEditor ||
						!legacyResource ||
						boundContent?.kind !== "presentation" ||
						sourceDenied ||
						draftScopeId ||
						(!refreshesSheetValues && role !== "build" && role !== "owner")
					)
						return { ok: false, error: "not_permitted" };
					const client = files["client.js"];
					if (
						!client ||
						!isKnownOfficeEditorClient("presentation", await sha256Hex(client))
					)
						return { ok: false, error: "not_permitted" };
					const { callSlidesSheetChart } =
						await import("@/lib/app-runtime-slides-sheet-chart");
					return callSlidesSheetChart(
						workspaceId,
						legacyResource.providerResourceId,
						method,
						args,
					);
				}
				if (
					(typeof method === "string" && method.startsWith("sheet.monthly.")) ||
					method === "sheet.yearCopy.preview" ||
					method === "sheet.yearCopy.save"
				) {
					const client = files["client.js"];
					if (
						!historySlot ||
						!historyOutput ||
						boundContent?.kind !== "sheet" ||
						!appRuntimePermission({
							role,
							grants: context.grants,
							slot: historySlot,
							operation: "outputs.patch",
						}).allowed ||
						!client ||
						!isKnownOfficeEditorClient("sheet", await sha256Hex(client))
					)
						return { ok: false, error: "not_permitted" };
					if (
						method === "sheet.yearCopy.preview" ||
						method === "sheet.yearCopy.save"
					) {
						const { callSheetYearCopy } =
							await import("@/lib/app-runtime-sheet-year-copy");
						const result = await callSheetYearCopy(
							workspaceId,
							historyOutput.id,
							method,
							args,
						);
						if (method === "sheet.yearCopy.save" && result.ok)
							void queryClient.invalidateQueries({
								queryKey: osQueryKeys.outputs(),
							});
						return result;
					}
					const { callMonthlySheets } =
						await import("@/lib/app-runtime-monthly-sheets");
					const result = await callMonthlySheets(workspaceId, method, args);
					if (method === "sheet.monthly.save" && result.ok)
						void queryClient.invalidateQueries({
							queryKey: osQueryKeys.outputs(),
						});
					return result;
				}
				if (
					method === "sheet.openCellHistory" ||
					method === "sheet.openRangeHistory"
				) {
					const schema =
						method === "sheet.openCellHistory"
							? SheetHistoryCellSchema
							: SheetHistoryRangeSchema;
					const selection = schema.safeParse(args);
					if (!selection.success) return { ok: false, error: "bad_arguments" };
					if (
						!historyOutput ||
						navigator.userActivation?.isActive === false ||
						!historyOutput.content.workbook.sheets.some(
							({ id }) => id === selection.data.sheetId,
						)
					)
						return { ok: false, error: "not_permitted" };
					setSheetHistory({
						outputId: historyOutput.id,
						selection: selection.data,
					});
					return { ok: true, value: null };
				}
				if (method === "sheet.printContent") {
					if (
						!officeEditor ||
						boundContent?.kind !== "sheet" ||
						!legacyResource ||
						sourceDenied
					)
						return { ok: false, error: "not_permitted" };
					const parsed = sheetPrintContent.nullable().safeParse(args);
					if (
						!parsed.success ||
						(parsed.data &&
							parsed.data.outputId !== legacyResource.providerResourceId)
					)
						return { ok: false, error: "bad_arguments" };
					setSheetPrint(parsed.data ?? undefined);
					return { ok: true, value: null };
				}
				if (method === "doc.comments") return comments.onCall(args);
				if (
					method === "app.exportOutput" &&
					portableDoc &&
					isRecord(args) &&
					args.format === "pdf"
				) {
					const parsed = docPdfRequest.safeParse(args);
					if (!parsed.success) return { ok: false, error: "bad_arguments" };
					const { slot, ...request } = parsed.data;
					if (
						!legacyResource ||
						slot !== legacyResource.slot ||
						boundContent?.kind !== "document" ||
						attachedFile ||
						sourceDenied ||
						!appRuntimePermission({
							role,
							grants: context.grants,
							slot,
							operation: "outputs.read",
						}).allowed
					)
						return { ok: false, error: "not_permitted" };
					const outputId = legacyResource.providerResourceId;
					pdfRequest.current?.abort();
					const controller = new AbortController();
					pdfRequest.current = controller;
					const value = await exportAppRuntimeOutput(
						{ ...request, workspaceId, outputId },
						{
							signal: controller.signal,
							show: (file) => setPdfPreview({ outputId, file }),
						},
					);
					return { ok: true, value };
				}
				if (method === "doc.printContent") {
					if (
						!portableDoc ||
						!legacyResource ||
						boundContent?.kind !== "document"
					)
						return { ok: false, error: "not_permitted" };
					if (args === null) {
						setPrintContent(undefined);
					} else {
						const parsed = docPrintContent.safeParse(args);
						if (!parsed.success) return { ok: false, error: "bad_arguments" };
						setPrintContent({
							outputId: legacyResource.providerResourceId,
							content: parsed.data,
						});
					}
					return { ok: true, value: null };
				}
				if (method === "doc.pickWorkspaceFile" || method === "doc.fileSlots") {
					if (
						!portableDoc ||
						!legacyResource ||
						boundContent?.kind !== "document" ||
						attachedFile ||
						(sharedFile && method === "doc.pickWorkspaceFile")
					)
						return { ok: false, error: "not_permitted" };
					if (method === "doc.pickWorkspaceFile") {
						if (
							(role !== "build" && role !== "owner") ||
							navigator.userActivation?.isActive === false ||
							filePick.current
						)
							return { ok: false, error: "not_permitted" };
						const picked = new Promise<Parameters<typeof finishFilePick>[0]>(
							(resolve) => {
								filePick.current = resolve;
							},
						);
						setFilePickerOpen(true);
						const file = await picked;
						return {
							ok: true,
							value:
								isRecord(args) && args.includeName === true
									? file
									: (file?.resourceId ?? null),
						};
					}
					const parsed = docFileLayout.safeParse(args);
					if (!parsed.success) return { ok: false, error: "bad_arguments" };
					setFileLayout(parsed.data);
					return { ok: true, value: null };
				}
				if (method === "doc.openTaskDraft") {
					if (
						!canEditNativeDoc ||
						!legacyResource ||
						navigator.userActivation?.isActive === false ||
						taskDraft
					)
						return { ok: false, error: "not_permitted" };
					const parsed = docTaskDraftInput.safeParse(args);
					if (!parsed.success) return { ok: false, error: "bad_arguments" };
					setTaskDraft({
						draft: parsed.data,
						outputId: legacyResource.providerResourceId,
					});
					return { ok: true, value: null };
				}
				if (method === "catalog.display")
					return surfaces.displayCatalog(args, role);
				if (method === "work.display") return surfaces.displayWork(args);
				return onCall(method, args);
			}}
			layout={surfaces.usesContentLayout ? "content" : layout}
			hostDrawsView={surfaces.hostDrawsView}
			emptyError={
				surfaces.workRole === "feed"
					? OS_COPY.feed.timeline.updatesFailed
					: undefined
			}
			overlay={
				fileLayout &&
				fileLayout.slots.length > 0 && (
					<EditorFileOverlay
						workspaceId={workspaceId}
						fileLayout={fileLayout}
					/>
				)
			}
			loadingContent={
				waitsForEditor &&
				(officeEditor && legacyResource && boundContent && !attachedFile ? (
					<SavedFileOpening
						workspaceId={workspaceId}
						outputId={legacyResource.providerResourceId}
						content={boundContent}
						colorMode={effectiveColorMode}
					/>
				) : (
					<EditorOpening
						workspaceId={workspaceId}
						colorMode={effectiveColorMode}
						label="Starting the editor…"
					/>
				))
			}
			translation={translation}
			colorMode={effectiveColorMode}
			outputRevisions={outputRevisions}
			figureSources={
				figureSource && {
					workspaceId,
					outputIds: [
						figureSource.outputId,
						...(figureSource.additional ?? []).map(({ outputId }) => outputId),
					],
				}
			}
			comments={comments.message}
			liveWorkspaceId={liveChannelKey}
			liveAppId={draftScopeId ? undefined : gadget.id}
			onError={officeEditor ? undefined : onAppError}
		/>
	);
	const historyProps =
		sheetHistory && historyOutput?.id === sheetHistory.outputId
			? {
					outputId: sheetHistory.outputId,
					workspaceId,
					title: historyOutput.title,
					tabName: historyOutput.content.workbook.sheets.find(
						({ id }) => id === sheetHistory.selection.sheetId,
					)?.name,
					canRestore: appRuntimePermission({
						role,
						grants: context.grants,
						slot: historyOutput.slot,
						operation: "outputs.patch",
					}).allowed,
					onClose: () => setSheetHistory(undefined),
				}
			: undefined;
	return (
		<>
			{sheetHistory && historyProps && (
				<Suspense fallback={null}>
					{"row" in sheetHistory.selection ? (
						<SheetCellHistory {...historyProps} cell={sheetHistory.selection} />
					) : (
						<SheetRangeHistory
							{...historyProps}
							range={sheetHistory.selection}
						/>
					)}
				</Suspense>
			)}
			{rowTask && rowTask.outputId === sourceTasksOutput && (
				<DocumentRowTask
					key={rowTask.taskId}
					taskId={rowTask.taskId}
					open={rowTask.open}
					onClose={() => setRowTask({ ...rowTask, open: false })}
				/>
			)}
			{sourceTasksOutput && (
				<DocumentSourceTasks
					key={sourceTasksOutput}
					outputId={sourceTasksOutput}
					open={sourceTasksOutput === sourceTasksOutputId}
					onClose={() => setSourceTasksOutputId(undefined)}
				/>
			)}
			<EditorFilePicker
				workspaceId={workspaceId}
				resources={resourceRows}
				open={filePickerOpen}
				onPick={finishFilePick}
			/>
			{canEditNativeDoc &&
				taskDraft &&
				taskDraft.outputId === legacyResource?.providerResourceId && (
					<Suspense fallback={null}>
						<DocTaskDialog
							workspaceId={workspaceId}
							{...taskDraft}
							onClose={() => setTaskDraft(undefined)}
						/>
					</Suspense>
				)}
			<AppRuntimeSurfaces
				manifest={manifest}
				files={files}
				workspaceId={workspaceId}
				colorMode={effectiveColorMode}
				renderWork={renderWork}
				surfaces={surfaces}
			/>
			{attachedFile && (
				<div className="p-4">
					<RuntimeFilePreview {...attachedFile} />
				</div>
			)}
			{!sourceDenied &&
				boundContent?.kind === "presentation" &&
				printDeck &&
				printDeck.outputId === legacyResource?.providerResourceId && (
					<PresentationPrint workspaceId={workspaceId} {...printDeck} />
				)}
			{!sourceDenied &&
				officeEditor &&
				boundContent?.kind === "sheet" &&
				sheetPrint &&
				sheetPrint.outputId === legacyResource?.providerResourceId && (
					<SheetPrint content={sheetPrint} />
				)}
			{portableDoc &&
				printContent &&
				printContent.outputId === legacyResource?.providerResourceId && (
					<DocumentPrint
						workspaceId={workspaceId}
						outputId={printContent.outputId}
						{...printContent.content}
					/>
				)}
			{portableDoc &&
				!sourceDenied &&
				pdfPreview &&
				pdfPreview.outputId === legacyResource?.providerResourceId && (
					<Suspense fallback={null}>
						<DocumentPdfPreview
							file={pdfPreview.file}
							onClose={() => setPdfPreview(undefined)}
						/>
					</Suspense>
				)}
			{/* The Doc, Sheet and Slides editors are not apps the agent fixes. */}
			{!officeEditor && (
				<AppRuntimeErrorBar
					log={errors}
					onDismiss={() => setErrors(EMPTY_APP_RUNTIME_ERROR_LOG)}
					onSend={
						chatTakesDrafts
							? () => {
									if (
										offerWorkspaceChatDraft(
											workspaceId,
											appErrorsMessage(gadget.name, errors),
										)
									)
										setErrors(EMPTY_APP_RUNTIME_ERROR_LOG);
								}
							: undefined
					}
				/>
			)}
			{exportFormats?.length ? (
				<AppRuntimeExportActions
					key={role}
					appName={gadget.name}
					formats={exportFormats}
				>
					{frame}
				</AppRuntimeExportActions>
			) : officeEditor ? (
				<div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
					<div className="flex min-h-0 min-w-0 flex-1 flex-col @min-[860px]:flex-row">
						{/* Keep the editor frame inside the space left by the
						    keyboard or comments so it can scroll its own caret. */}
						<div
							className={cn(
								"flex min-h-0 min-w-0 flex-1 flex-col",
								(portableDoc || comments.panel) && "[&_iframe]:min-h-0!",
							)}
						>
							{(agendaSource ||
								fileParticipants.length > 0 ||
								comments.clientAnswerCount > 0) && (
								<div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-3 py-1">
									{comments.clientAnswerCount > 0 ? (
										<Button
											size="sm"
											variant="secondary"
											onClick={comments.openPanel}
										>
											Client answers ({comments.clientAnswerCount})
										</Button>
									) : null}
									{agendaSource && (
										<DraftNextAgenda
											key={agendaSource}
											outputId={agendaSource}
											workspaceId={workspaceId}
										/>
									)}
									<CanvasPresence participants={fileParticipants} />
								</div>
							)}
							{frame}
						</div>
						{comments.panel && <OutputCommentsPanel {...comments.panel} />}
					</div>
				</div>
			) : (
				frame
			)}
		</>
	);
}
