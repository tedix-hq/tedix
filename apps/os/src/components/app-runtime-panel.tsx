import { fileActionRefusal } from "@/lib/file-action-refusal";
import { readWorkLayout } from "@tedix/api-contract/blueprints/work-layout";
import { WorkLayoutContext, WorkLayoutRegion } from "./work-layout";
import { WorkHomeOverview } from "./work-home-overview";
import { z } from "zod";
import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { WorkspaceAppRenderer } from "./workspace-app-renderer";
import { workDashboardSettings } from "@tedix/api-contract/schemas/os-work-dashboard";
import type { CatalogSurfaceConfig } from "@tedix/api-contract/schemas/os-catalog-surface";
import { normalizeA2uiToCatalogSurface } from "@tedix/api-contract/utils/catalog-surface";
import type {
	OsGadget,
	OsGadgetManifest,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { osApi, osAppRuntimeCall } from "@/lib/api";
import { APP_CLIENT_ERRORS_PER_REPORT } from "@tedix/api-contract/schemas/os-app-runtime";
import { createAppRuntimeServerCall } from "@/lib/app-runtime-session";
import { exportAppRuntimeOutput } from "@/lib/app-runtime-export";
import { replaceAppRuntimeOutput } from "@/lib/app-runtime-output";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";
import { subscribeOutputRevisionNotices } from "@/lib/output-revision-notices";
import { usePresentationAppearance } from "@/lib/presentation-appearance";
import { CanvasWorkpieceExportMenu } from "@/components/canvas-workpiece-tabs";
import {
	type DriveSaveTarget,
	saveExportToDrive,
	useDriveSaveTargets,
} from "@/components/save-to-drive";
import {
	WorkspaceFileReferenceSchema,
	isWorkspaceFileMediaKind,
} from "@tedix/api-contract/schemas/workspace-files";
import { workspaceUploadedFiles } from "@/lib/workspace-output-editors";
import { toast } from "@/components/kumo/toast";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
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
	askedTurnStatus,
	askWorkspaceChat,
	offerWorkspaceChatDraft,
	useWorkspaceChatDraftHost,
} from "@/lib/workspace-chat-draft-handoff";
import { useAppRuntimeDrafts } from "@/components/app-runtime-draft-store";
import type { AppRuntimeTranslationChannel } from "@/lib/app-runtime-translation";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { AppLoading, EditorOpening } from "@/components/app-loading";
import {
	appRuntimeContextFromManifest,
	appRuntimeSettings,
} from "@/lib/app-runtime-context";
import { buildAppRuntimeDocument } from "@/lib/app-runtime-document";
import { handleAppRuntimeCall } from "@/lib/app-runtime-host";
import { requestAppRuntimeExport } from "@/lib/app-runtime-download";
import {
	appRuntimeCodeQueryOptions,
	appClientErrorStatusQueryOptions,
	workspaceOpenQueryOptions,
} from "@/lib/query-options/workspace-apps";
import {
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	outputImageQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	AppRuntimeConfigSchema,
	type AppRuntimeExportFormat,
	type AppRuntimeFiles,
	type AppRuntimeRole,
} from "@tedix/api-contract/schemas/os-app-runtime";

const feedDisplay = z.strictObject({
	postsPerPage: z.number().int().min(1).max(50).optional(),
});
const deckDisplay = z.strictObject({
	cardLayout: z.enum(["compact", "full"]).optional(),
});

const docFileLayout = z.strictObject({
	top: z.number().int().min(0).max(160),
	hidden: z.boolean(),
	slots: z
		.array(
			z.strictObject({
				id: z.number().int().positive(),
				resourceId: WorkspaceFileReferenceSchema.shape.resourceId,
				x: z.number().int().min(0).max(8_000),
				y: z.number().int().min(-400).max(8_000),
				width: z.number().int().min(1).max(1_200),
				height: z.number().int().min(1).max(400),
			}),
		)
		.max(24),
});

const WorkDashboardApp = lazy(() =>
	import("./work-dashboard-app").then((m) => ({
		default: m.WorkDashboardApp,
	})),
);
const CatalogSurfaceApp = lazy(() =>
	import("./catalog-surface-app").then((m) => ({
		default: m.CatalogSurfaceApp,
	})),
);
const FileOutputView = lazy(async () => ({
	default: (await import("./output-content")).FileOutputView,
}));

/**
 * A runtime app in the workspace panel: loads the current revision's files
 * and the workspace's resource bindings, then runs `client.js` in the sandbox
 * with this signed-in person's role. Reads the app asks for go through the
 * host module, which applies the shared role matrix and the manifest grants.
 *
 * The role comes from `osCollaborators.open()`: the collaborator graph
 * recomputes it on every open, the owner is `owner`, and a person the graph
 * cannot place gets `viewer`, which the matrix maps to nothing.
 */
function roleFromOpen(
	opened: { role: "use" | "build"; isOwner: boolean } | undefined,
	failed: boolean,
): AppRuntimeRole | null {
	if (failed) return "viewer";
	if (!opened) return null;
	return opened.isOwner ? "owner" : opened.role;
}

/**
 * After a changed-only save, the workspace's file lists are refreshed at most
 * this often. An editor saves several times a second while someone types;
 * the lists only show that the file changed.
 */
const LIST_REFRESH_AFTER_SAVE_MS = 5_000;

/** The newest saved revision of a file this tab has heard of. */
type KnownRevision = { revisionId: string; revision: number };
export function AppRuntimePreview({
	workspaceId,
	gadget,
	revision,
	layout = "fill",
	translation,
	colorMode,
	renderWork,
}: {
	workspaceId: string;
	gadget: OsGadget;
	revision: OsGadgetRevision;
	layout?: "content" | "fill";
	translation?: AppRuntimeTranslationChannel;
	colorMode?: OsThemeMode;
	renderWork?: (manifest: OsGadgetManifest) => ReactNode;
}) {
	const code = useQuery(
		appRuntimeCodeQueryOptions(workspaceId, gadget.id, revision.id),
	);
	// The sandbox needs these as soon as the code arrives; ask for all of them
	// at once instead of one after the other.
	useQuery(workspaceResourcesQueryOptions(workspaceId));
	useQuery(workspaceOpenQueryOptions(workspaceId, gadget.id));
	const callServer = useMemo(
		() =>
			createAppRuntimeServerCall(
				{ open: osApi.osAppRuntime.open, call: osAppRuntimeCall },
				{
					workspaceId,
					gadgetId: gadget.id,
					revisionId: revision.id,
				},
			),
		[workspaceId, gadget.id, revision.id],
	);
	// The built-in editors read their file through the host, so only apps with
	// their own server methods gain from an early session.
	const readsFileThroughHost = revision.manifest.operations?.some((operation) =>
		["readDocument", "readSheet", "readPresentation"].includes(operation.name),
	);
	const callsServer =
		!readsFileThroughHost && revision.manifest.operations?.length
			? callServer
			: null;
	useEffect(() => callsServer?.prime(), [callsServer]);
	if (code.isPending)
		return appRuntimeSettings(revision.manifest).readySignal === true ? (
			<EditorOpening workspaceId={workspaceId} colorMode={colorMode} />
		) : (
			<AppLoading />
		);
	if (!code.data?.code && renderWork && workViewRole(revision.manifest))
		return <>{renderWork(workSourceManifest(revision.manifest))}</>;
	if (code.isError && !code.data)
		return (
			<Alert variant="warning">
				<AlertTitle>Couldn’t load {gadget.name}</AlertTitle>
				<Button variant="outline" onClick={() => void code.refetch()}>
					Try again
				</Button>
			</Alert>
		);
	if (!code.data?.code)
		return (
			<Alert variant="warning">
				<AlertTitle>{gadget.name} has no code yet</AlertTitle>
				<AlertDescription>
					Revision {revision.revision} carries no files. Record a revision with
					server.js and client.js to run this app.
				</AlertDescription>
			</Alert>
		);
	return (
		<AppRuntimeSandbox
			key={revision.id}
			workspaceId={workspaceId}
			gadget={gadget}
			manifest={revision.manifest}
			revision={revision.revision}
			revisionId={revision.id}
			liveRevisionId={gadget.currentRevisionId ?? undefined}
			exportFormats={
				AppRuntimeConfigSchema.shape.exports.safeParse(
					revision.manifest.config?.exports,
				).data
			}
			files={code.data.code.files}
			renderWork={renderWork}
			callServer={callServer}
			layout={layout}
			translation={translation}
			colorMode={colorMode}
		/>
	);
}

/** A file editor names its slot after its file: `doc_<file id without dashes>`. */
function outputIdFromEditorSlot(slot: string | undefined): string | undefined {
	const hex = slot?.match(/^(?:doc|sheet|slides)_([0-9a-f]{32})$/)?.[1];
	return hex
		? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
		: undefined;
}

/**
 * The editor cannot reach its file. When the file was archived, say so and
 * let someone who can build restore it; the workspace brings the file's
 * binding back shortly after, and the editor opens it.
 */
function EditorFileUnavailable({
	workspaceId,
	slot,
	canRestore,
	onRetry,
}: {
	workspaceId: string;
	/** Set only when the editor's file binding is missing. */
	slot: string | undefined;
	canRestore: boolean;
	onRetry: () => void;
}) {
	const queryClient = useQueryClient();
	const outputId = outputIdFromEditorSlot(slot);
	const file = useQuery({
		...outputDetailQueryOptions(outputId ?? ""),
		enabled: Boolean(outputId),
		retry: false,
	});
	const restore = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.outputs.restore({ outputId: outputId ?? "" }),
		onError: (error) =>
			toast.error("Could not restore file", {
				description: fileActionRefusal(error, "restore this file"),
			}),
		onSuccess: ({ output }) => {
			toast.success(`Restored ${output.title}`);
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
			if (outputId)
				void queryClient.invalidateQueries({
					queryKey: outputDetailQueryOptions(outputId).queryKey,
				});
		},
	});
	// The binding returns once the workspace index sees the restored file.
	useQuery({
		...workspaceResourcesQueryOptions(workspaceId),
		enabled: restore.isSuccess,
		refetchInterval: restore.isSuccess ? 2_000 : false,
	});
	if (restore.isSuccess)
		return <AppLoading className="h-80" label="Opening the restored file" />;
	if (file.data?.output.status === "archived")
		return (
			<Alert variant="warning">
				<AlertTitle>This file is archived</AlertTitle>
				<AlertDescription>
					{canRestore
						? `“${file.data.output.title}” was archived. Restore it to open it here again.`
						: `“${file.data.output.title}” was archived. Ask someone who can build in this workspace to restore it.`}
				</AlertDescription>
				{canRestore ? (
					<Button
						size="sm"
						variant="secondary"
						loading={restore.isPending}
						onClick={() => restore.mutate()}
					>
						Restore file
					</Button>
				) : null}
			</Alert>
		);
	return (
		<Alert variant="warning">
			<AlertTitle>File unavailable</AlertTitle>
			<AlertDescription>
				This app could not open its file. The file may have been removed, or
				your access to it may have changed.
			</AlertDescription>
			<Button size="sm" variant="secondary" onClick={onRetry}>
				Try again
			</Button>
		</Alert>
	);
}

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
	draftScopeId,
	files,
	callServer,
	exportFormats,
	title = gadget.name,
	layout = "fill",
	translation,
	colorMode,
	renderWork,
}: {
	workspaceId: string;
	gadget: Pick<OsGadget, "id" | "name">;
	manifest: OsGadgetManifest;
	revision: number;
	revisionId?: string;
	/** The gadget's live revision; when `revisionId` names it, drafts share the live scope. */
	liveRevisionId?: string;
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
}) {
	const { mode: workspaceGadgetMode } = useWorkspaceGadgetTheme(workspaceId);
	const effectiveColorMode = colorMode ?? workspaceGadgetMode;
	const queryClient = useQueryClient();
	const resources = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const appDrafts = useAppRuntimeDrafts();
	const opened = useQuery(workspaceOpenQueryOptions(workspaceId, gadget.id));
	const role = roleFromOpen(opened.data, opened.isError);
	const appearance = usePresentationAppearance();
	const context = useMemo(
		() =>
			appRuntimeContextFromManifest(manifest, {
				workspaceId,
				gadget: { id: gadget.id, name: gadget.name, revision },
				role: role ?? "viewer",
				appearance,
			}),
		[appearance, gadget.id, gadget.name, manifest, revision, role, workspaceId],
	);
	const resourceRows = resources.data?.items;
	const boundOutputs = useMemo(
		() =>
			(resourceRows ?? []).filter(
				(resource) =>
					resource.workspaceId === workspaceId &&
					resource.status === "active" &&
					resource.providerId === "tedix" &&
					resource.resourceType === "output" &&
					context.grants.some(
						(grant) =>
							grant.slot === resource.slot &&
							grant.operations.includes("outputs.read"),
					),
			),
		[resourceRows, context.grants, workspaceId],
	);
	const outputReads = useQueries({
		queries: boundOutputs.map((resource) => ({
			...outputDetailQueryOptions(resource.providerResourceId),
			enabled: role !== null && role !== "viewer",
		})),
	});
	// The newest revision of each bound file this tab has heard of: from a
	// change notice, from its own save, or from a re-check after reconnecting.
	// The file's content is not read again for any of them; the app fetches
	// only what changed.
	const [noticed, setNoticed] = useState<Record<string, KnownRevision>>({});
	// When each was heard, so an older copy of the file list is not mistaken
	// for news.
	const noticedAt = useRef<Record<string, number>>({});
	const savedRevisions = useRef<Record<string, KnownRevision>>({});
	const pendingSaves = useRef<Record<string, number>>({});
	const queuedNotices = useRef<Record<string, KnownRevision>>({});
	const notice = useCallback((outputId: string, next: KnownRevision) => {
		// The room can announce a save before its HTTP reply arrives.
		if (pendingSaves.current[outputId]) {
			if ((queuedNotices.current[outputId]?.revision ?? 0) < next.revision)
				queuedNotices.current[outputId] = next;
			return;
		}
		noticedAt.current[outputId] = Date.now();
		if ((savedRevisions.current[outputId]?.revision ?? 0) >= next.revision)
			return;
		setNoticed((current) =>
			(current[outputId]?.revision ?? 0) >= next.revision
				? current
				: { ...current, [outputId]: next },
		);
	}, []);
	const boundIds = boundOutputs
		.map((resource) => resource.providerResourceId)
		.join(",");
	const outputRevisions = outputReads.flatMap((read, index) => {
		const resource = boundOutputs[index];
		const current = read.data?.currentRevision;
		const heard = resource ? noticed[resource.providerResourceId] : undefined;
		return role !== null &&
			role !== "viewer" &&
			resource?.slot &&
			read.isSuccess &&
			read.data.output.workspaceId === workspaceId &&
			current
			? [
					{
						slot: resource.slot,
						outputId: resource.providerResourceId,
						...(heard && heard.revision > current.revision
							? heard
							: { revisionId: current.id, revision: current.revision }),
					},
				]
			: [];
	});
	const knownRevisions = useRef<Record<string, KnownRevision>>({});
	knownRevisions.current = Object.fromEntries(
		outputRevisions.map((row) => [
			row.outputId,
			(savedRevisions.current[row.outputId]?.revision ?? 0) > row.revision
				? savedRevisions.current[row.outputId]!
				: { revisionId: row.revisionId, revision: row.revision },
		]),
	);
	// Someone else's save is pushed to this tab through the workspace's live
	// room. The list of files (revision ids, no bodies) is read again only when
	// that connection comes back, because notices sent meanwhile are gone.
	const outputList = useQuery({
		...canvasOutputsQueryOptions(workspaceId),
		enabled: boundOutputs.length > 0 && role !== null && role !== "viewer",
	});
	const refetchOutputList = outputList.refetch;
	useEffect(() => {
		if (!boundIds || role === null || role === "viewer") return;
		const bound = new Set(boundIds.split(","));
		return subscribeOutputRevisionNotices(workspaceId, (event) => {
			if (event.type === "resync") void refetchOutputList();
			else if (bound.has(event.outputId))
				notice(event.outputId, {
					revisionId: event.revisionId,
					revision: event.revision,
				});
		});
	}, [boundIds, notice, refetchOutputList, role, workspaceId]);
	// A re-read list that names a revision this tab has not heard of: ask
	// which revision that is. The answer is a few bytes, not the file.
	const listReadAt = outputList.dataUpdatedAt;
	const movedOutputIds = (outputList.data?.items ?? [])
		.filter((item) => {
			const known = knownRevisions.current[item.id];
			return (
				known &&
				item.currentRevisionId &&
				item.currentRevisionId !== known.revisionId &&
				listReadAt > (noticedAt.current[item.id] ?? 0)
			);
		})
		.map((item) => `${item.id}:${item.currentRevisionId}`)
		.join(",");
	useEffect(() => {
		let active = true;
		for (const entry of movedOutputIds.split(",").filter(Boolean)) {
			const [outputId, revisionId] = entry.split(":") as [string, string];
			const known = knownRevisions.current[outputId];
			if (!known || known.revisionId === revisionId) continue;
			void osApi.osWorkspaces.outputs
				.changes({ outputId, sinceRevision: known.revision })
				.then(({ revision }) => {
					if (active)
						notice(outputId, {
							revisionId: revision.id,
							revision: revision.revision,
						});
				})
				.catch(() => undefined);
		}
		return () => {
			active = false;
		};
	}, [movedOutputIds, notice]);
	const listRefresh = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	useEffect(() => () => clearTimeout(listRefresh.current), []);

	const [workOptions, setWorkOptions] = useState<{
		postsPerPage?: number;
		cardLayout?: "compact" | "full";
	} | null>(null);
	const [catalogSurface, setCatalogSurface] =
		useState<CatalogSurfaceConfig | null>(null);
	const workRole = workViewRole(manifest);
	const dashboard = useMemo(() => workDashboardSettings(manifest), [manifest]);
	const onCall = useCallback(
		(method: unknown, args: unknown) =>
			handleAppRuntimeCall(
				{
					context,
					callServer,
					readPlatformCostMargin: (input) =>
						osApi.billing.getPlatformCostMargin(input),
					exportOutput: exportAppRuntimeOutput,
					replaceOutput: replaceAppRuntimeOutput,
					patchOutput: async (input) => {
						const id = input.outputId;
						pendingSaves.current[id] = (pendingSaves.current[id] ?? 0) + 1;
						try {
							const saved = await osApi.osWorkspaces.outputs.patch({
								outputId: input.outputId,
								expectedWorkspaceId: input.workspaceId,
								baseRevision: input.baseRevision,
								patch: input.patch,
								// The editor's own saves are grouped into one activity
								// entry per burst and thinned later; a save someone
								// asked for is a version of its own.
								...(input.explicit
									? { note: "Saved from workspace app" }
									: { autosave: true }),
							});
							// This tab's own save is not news to it.
							if (
								(savedRevisions.current[id]?.revision ?? 0) <
								saved.revision.revision
							)
								savedRevisions.current[id] = {
									revisionId: saved.revision.id,
									revision: saved.revision.revision,
								};
							noticedAt.current[id] = Date.now();
							return saved;
						} finally {
							pendingSaves.current[id]!--;
							if (!pendingSaves.current[id]) {
								const queued = queuedNotices.current[id];
								delete queuedNotices.current[id];
								if (queued) notice(id, queued);
							}
						}
					},
					readOutputChanges: async (input) => {
						const changes = await osApi.osWorkspaces.outputs.changes({
							outputId: input.outputId,
							sinceRevision: input.sinceRevision,
						});
						if (changes.output.workspaceId !== input.workspaceId)
							throw new Error(
								"This file moved to another workspace. Reopen it before continuing.",
							);
						notice(input.outputId, {
							revisionId: changes.revision.id,
							revision: changes.revision.revision,
						});
						return changes;
					},
					askAgent: (input) =>
						askWorkspaceChat(workspaceId, { ...input, fromAppId: gadget.id }),
					agentStatus: (turnId) => askedTurnStatus(gadget.id, turnId),
					uploadOutputImage: async (input) =>
						(await osApi.osWorkspaces.outputs.uploadImage(input)).reference,
					readOutputImage: async (input) =>
						(await queryClient.fetchQuery(outputImageQueryOptions(input)))
							.dataUrl,
					operations: manifest.operations,
					appRevisionId:
						draftScopeId ??
						(revisionId === liveRevisionId ? undefined : revisionId),
					drafts: appDrafts ?? undefined,
					onWrite: (patchedOutputId) => {
						if (!patchedOutputId)
							return void queryClient.invalidateQueries({
								queryKey: osQueryKeys.outputs(),
							});
						// A changed-only save: the open file is not read again. Its
						// cached copy is marked old for whoever opens it next, and the
						// lists that show files catch up shortly, not on every save.
						const detailKey = JSON.stringify(
							outputDetailQueryOptions(patchedOutputId).queryKey,
						);
						void queryClient.invalidateQueries({
							queryKey: outputDetailQueryOptions(patchedOutputId).queryKey,
							refetchType: "none",
						});
						listRefresh.current ??= setTimeout(() => {
							listRefresh.current = undefined;
							void queryClient.invalidateQueries({
								queryKey: osQueryKeys.outputs(),
								predicate: (query) =>
									JSON.stringify(query.queryKey) !== detailKey,
							});
						}, LIST_REFRESH_AFTER_SAVE_MS);
					},
					resources: resourceRows ?? [],
					refreshResources: async () =>
						(
							await queryClient.fetchQuery({
								...workspaceResourcesQueryOptions(workspaceId),
								staleTime: 0,
							})
						).items,
					readOutput: async (outputId) => {
						const detail = await queryClient.fetchQuery({
							...outputDetailQueryOptions(outputId),
							staleTime: 0,
						});
						if (detail.output.workspaceId !== workspaceId)
							throw new Error(
								"This file moved to another workspace. Reopen it before continuing.",
							);
						return detail.currentRevision.content;
					},
					readOutputRevision: async (outputId, revision) => {
						const options = outputDetailQueryOptions(outputId);
						const cached = queryClient.getQueryData(options.queryKey);
						const detail = await queryClient.fetchQuery({
							...options,
							// Reuse the host's read on open. A local patch invalidates
							// it; a newer remote notice can also make it out of date.
							...(revision === undefined &&
							cached &&
							(knownRevisions.current[outputId]?.revision ?? 0) >
								cached.currentRevision.revision
								? { staleTime: 0 }
								: {}),
						});
						if (detail.output.workspaceId !== workspaceId)
							throw new Error(
								"This file moved to another workspace. Reopen it before continuing.",
							);
						if (revision === undefined)
							return {
								output: detail.output,
								revision: detail.currentRevision,
							};
						const earlier = (
							await osApi.osWorkspaces.outputs.history({ outputId, revision })
						).revisions.find((row) => row.revision === revision);
						if (!earlier?.content)
							throw new Error(
								"The version your unsaved changes were made from is no longer available.",
							);
						return {
							output: detail.output,
							revision: earlier,
						};
					},
				},
				method,
				args,
			),
		[
			context,
			callServer,
			queryClient,
			resourceRows,
			manifest.operations,
			revisionId,
			liveRevisionId,
			draftScopeId,
			appDrafts,
			workspaceId,
			notice,
			gadget.id,
		],
	);
	const html = useMemo(() => buildAppRuntimeDocument(files), [files]);
	// What the running app reported. New files are a new page: start over.
	const [fileLayout, setFileLayout] = useState<z.infer<typeof docFileLayout>>();
	const [filePickerOpen, setFilePickerOpen] = useState(false);
	const filePick = useRef<((resourceId: string | null) => void) | null>(null);
	const finishFilePick = (resourceId: string | null) => {
		filePick.current?.(resourceId);
		filePick.current = null;
		setFilePickerOpen(false);
	};
	useEffect(() => {
		setFileLayout(undefined);
		setFilePickerOpen(false);
		setCatalogSurface(null);
		return () => {
			filePick.current?.(null);
			filePick.current = null;
		};
	}, [html, role, workspaceId]);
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
		movedSource || outputReads.some((read) => read.isError);
	const sourceDenied =
		movedSource ||
		outputReads.some(
			(read) => read.isError && isWorkspaceAccessDenied(read.error),
		);
	useEffect(() => {
		if (
			(role === "viewer" &&
				(!opened.isError || isWorkspaceAccessDenied(opened.error))) ||
			role === "use" ||
			sourceDenied ||
			(resources.isError && isWorkspaceAccessDenied(resources.error)) ||
			(officeEditor && resources.isSuccess && !docResourceAvailable)
		) {
			for (const key of appDrafts?.keys() ?? [])
				if (key.startsWith(`${workspaceId}:${gadget.id}:`))
					appDrafts?.delete(key);
		}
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
	const editorOpening =
		context.settings.readySignal === true ? (
			<EditorOpening workspaceId={workspaceId} colorMode={effectiveColorMode} />
		) : undefined;
	if (resources.isPending || role === null)
		return editorOpening ?? <AppLoading />;
	const legacyResource = boundOutputs.find(
		(row) => row.slot === context.settings.slot,
	);
	const boundContent = legacyResource
		? outputReads[boundOutputs.indexOf(legacyResource)]?.data?.currentRevision
				.content
		: undefined;
	const attachedFile =
		portableDoc && boundContent?.kind === "document"
			? boundContent.file
			: undefined;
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
					<Suspense fallback={<AppLoading />}>
						<FileOutputView workspaceId={workspaceId} resourceId={mediaId} />
					</Suspense>
				</section>
			);
		}
	}
	if (
		officeEditor &&
		(resources.isError ||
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
				canRestore={role === "build" || role === "owner"}
				onRetry={() => {
					void resources.refetch();
					void opened.refetch();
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
			onFocusChange={
				!draftScopeId && revisionId && revisionId === liveRevisionId
					? reportChatFocus
					: undefined
			}
			onCall={async (method, args) => {
				if (method === "doc.pickWorkspaceFile" || method === "doc.fileSlots") {
					if (
						!portableDoc ||
						!legacyResource ||
						boundContent?.kind !== "document" ||
						attachedFile
					)
						return { ok: false, error: "not_permitted" };
					if (method === "doc.pickWorkspaceFile") {
						if (
							(role !== "build" && role !== "owner") ||
							navigator.userActivation?.isActive === false ||
							filePick.current
						)
							return { ok: false, error: "not_permitted" };
						const picked = new Promise<string | null>((resolve) => {
							filePick.current = resolve;
						});
						setFilePickerOpen(true);
						return { ok: true, value: await picked };
					}
					const parsed = docFileLayout.safeParse(args);
					if (!parsed.success) return { ok: false, error: "bad_arguments" };
					setFileLayout(parsed.data);
					return { ok: true, value: null };
				}
				if (method === "catalog.display") {
					if (role === "viewer") return { ok: false, error: "not_permitted" };
					try {
						const surface = normalizeA2uiToCatalogSurface(args);
						setCatalogSurface(surface);
						return { ok: true, value: null };
					} catch (error) {
						return {
							ok: false,
							error: "bad_arguments",
							detail:
								error instanceof Error
									? error.message
									: "Invalid catalog surface",
						};
					}
				}
				if (method !== "work.display") return onCall(method, args);
				if (dashboard) {
					if (!z.strictObject({}).safeParse(args).success)
						return { ok: false, error: "bad_arguments" };
					setWorkOptions({});
					return { ok: true, value: null };
				}
				if (!workRole) return { ok: false, error: "not_permitted" };
				const parsed = (
					workRole === "feed" ? feedDisplay : deckDisplay
				).safeParse(args);
				if (!parsed.success) return { ok: false, error: "bad_arguments" };
				setWorkOptions(parsed.data);
				return { ok: true, value: null };
			}}
			layout={workRole || dashboard || catalogSurface ? "content" : layout}
			overlay={
				fileLayout &&
				fileLayout.slots.length > 0 && (
					<div
						className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
						style={{
							clipPath: `inset(${fileLayout.top}px 0 0)`,
							visibility: fileLayout.hidden ? "hidden" : undefined,
						}}
					>
						{fileLayout.slots.map((slot) => (
							<div
								key={slot.id}
								className="pointer-events-auto absolute grid content-center overflow-auto rounded-lg bg-kumo-base p-3 [&_img]:max-h-(--embed-media-height) [&_video]:max-h-(--embed-media-height) [&_iframe]:max-h-(--embed-media-height)"
								style={
									{
										left: slot.x,
										top: slot.y,
										width: slot.width,
										height: slot.height,
										"--embed-media-height": `${Math.max(64, slot.height - 76)}px`,
									} as React.CSSProperties
								}
							>
								<Suspense fallback={<AppLoading />}>
									<FileOutputView
										workspaceId={workspaceId}
										resourceId={slot.resourceId}
										embedded
									/>
								</Suspense>
							</div>
						))}
					</div>
				)
			}
			loadingContent={editorOpening}
			translation={translation}
			colorMode={effectiveColorMode}
			outputRevisions={outputRevisions}
			onError={officeEditor ? undefined : onAppError}
		/>
	);
	const workManifest =
		workOptions && workRole ? workSourceManifest(manifest) : null;
	let layoutError: string | undefined;
	let workLayout;
	try {
		if (workRole) workLayout = readWorkLayout(workRole, files["layout.json"]);
	} catch (error) {
		layoutError = error instanceof Error ? error.message : "Check layout.json.";
	}
	const resolvedWork = workManifest && {
		...workManifest,
		config: {
			...workManifest.config,
			...workOptions,
			...(workManifest.config?.cardLayout
				? { cardLayout: workManifest.config.cardLayout }
				: {}),
		},
	};
	const workView = catalogSurface ? (
		<Suspense fallback={<AppLoading />}>
			<CatalogSurfaceApp
				config={catalogSurface}
				workspaceId={workspaceId}
				colorMode={effectiveColorMode}
			/>
		</Suspense>
	) : dashboard ? (
		workOptions && (
			<Suspense fallback={<AppLoading />}>
				<WorkDashboardApp config={dashboard} workspaceId={workspaceId} />
			</Suspense>
		)
	) : (
		resolvedWork &&
		(renderWork ? (
			renderWork(resolvedWork)
		) : (
			<WorkspaceAppRenderer
				workspaceId={workspaceId}
				activityFeed={{ showRunningNow: false }}
				manifest={resolvedWork}
			/>
		))
	);

	const pickableFiles = (resourceRows ?? []).filter(
		(resource) =>
			resource.workspaceId === workspaceId &&
			resource.providerId === "tedix" &&
			resource.resourceType === "file" &&
			resource.status === "active",
	);
	return (
		<>
			<Dialog
				open={filePickerOpen}
				onOpenChange={(open) => {
					if (!open) finishFilePick(null);
				}}
			>
				<DialogContent size="sm" showCloseButton>
					<DialogHeader>
						<DialogTitle>Insert workspace file</DialogTitle>
					</DialogHeader>
					{pickableFiles.length ? (
						<ul className="m-0 grid list-none gap-1 p-0">
							{pickableFiles.map((resource) => (
								<li key={resource.id}>
									<Button
										variant="ghost"
										className="w-full justify-start"
										onClick={() => finishFilePick(resource.providerResourceId)}
									>
										<span className="truncate">{resource.name}</span>
									</Button>
								</li>
							))}
						</ul>
					) : (
						<p className="text-kumo-subtle">
							There are no uploaded files in this workspace.
						</p>
					)}
				</DialogContent>
			</Dialog>
			{layoutError ? (
				<Alert variant="warning">
					<AlertTitle>Check the gadget layout</AlertTitle>
					<AlertDescription>{layoutError}</AlertDescription>
				</Alert>
			) : (
				<WorkLayoutContext.Provider value={workLayout ?? {}}>
					{!renderWork && workRole === "feed" && workView ? (
						<WorkHomeOverview>{workView}</WorkHomeOverview>
					) : workRole === "deck" && workView ? (
						<WorkLayoutRegion region="desk" slots={{ queue: workView }} />
					) : (
						workView
					)}
				</WorkLayoutContext.Provider>
			)}
			{attachedFile && (
				<Suspense fallback={<AppLoading />}>
					<FileOutputView {...attachedFile} />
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
			) : (
				frame
			)}
		</>
	);
}

function AppRuntimeExportActions({
	appName,
	formats,
	children,
}: {
	appName: string;
	formats: readonly AppRuntimeExportFormat[];
	children: ReactNode;
}) {
	const frameHolder = useRef<HTMLDivElement>(null);
	const active = useRef<AbortController | null>(null);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const driveTargets = useDriveSaveTargets();
	useLayoutEffect(() => () => active.current?.abort(), []);

	async function exportFile(
		format: AppRuntimeExportFormat,
		drive?: DriveSaveTarget,
	) {
		if (active.current) return;
		const proxy = frameHolder.current?.querySelector<HTMLIFrameElement>(
			':scope > [data-app-runtime-frame][data-state="ready"] iframe',
		)?.contentWindow;
		if (!proxy) {
			setFailed(true);
			return;
		}
		const request = new AbortController();
		active.current = request;
		setBusy(true);
		setFailed(false);
		try {
			await requestAppRuntimeExport(
				proxy,
				format,
				appName,
				request.signal,
				drive
					? ({ text, ...file }) =>
							saveExportToDrive(drive, {
								...file,
								content: { encoding: "text", text },
							})
					: undefined,
			);
		} catch {
			if (!request.signal.aborted) setFailed(true);
		} finally {
			active.current = null;
			if (!request.signal.aborted) setBusy(false);
		}
	}

	return (
		<div ref={frameHolder} className="flex min-h-0 min-w-0 flex-1 flex-col">
			<div className="flex items-center justify-end gap-2 px-4 py-2">
				{busy && <span role="status">Preparing file…</span>}
				{failed && (
					<span role="alert">Could not export the file. Try again.</span>
				)}
				<CanvasWorkpieceExportMenu
					formats={formats}
					busy={busy}
					onExport={exportFile}
					driveTargets={driveTargets}
					onSaveToDrive={exportFile}
				/>
			</div>
			{children}
		</div>
	);
}
