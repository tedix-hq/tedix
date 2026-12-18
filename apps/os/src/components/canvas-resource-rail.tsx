import { NewResourceMenu } from "@/components/create-document-dialog";
import { OS_COPY } from "@/shared/os-copy";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { isWorkspaceLinkResource } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { isWorkspaceFileMediaKind } from "@tedix/api-contract/schemas/workspace-files";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { SearchInput } from "@/components/kumo/search-input";
import type { OutputStateFilter } from "@/lib/canvas-deliverables";
import type { CanvasDocSelection } from "@/lib/canvas-search";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { WorkspaceRunners } from "@/components/workspace-runners";
import { WorkspaceSchedules } from "@/components/workspace-schedules";
import type { WorkspaceSource } from "@/lib/workspace-sources";
import {
	workspaceUploadedFiles,
	workspaceOutputEditors,
} from "@/lib/workspace-output-editors";
import {
	WorkspacePaneHeader,
	WorkspacePaneSkeleton,
} from "@/components/workspace-pane";
import { CanvasResourceAppsSection } from "./canvas-resource-apps-section";
import { canvasFileLabel } from "./canvas-resource-file-card";
import { CanvasResourceFilesSection } from "./canvas-resource-files-section";
import type { ResourceListQuery } from "./canvas-resource-list-query";
import { CanvasResourceSourcesSection } from "./canvas-resource-sources-section";
import { useWorkspaceFileUploads } from "./workspace-file-upload";

const CanvasIcon = SURFACE_ICONS.workspaces;

export function CanvasResourceRail({
	workspaces,
	workspaceId,
	gadgets,
	outputs,
	resources,
	selectedDoc,
	onSelectGadget,
	onOfficeEditorCreated = onSelectGadget,
	onSelectOutput,
	onAddSource,
	onFileGone,
}: {
	workspaces: ResourceListQuery<{ id: string }>;
	workspaceId: string | null;
	gadgets: ResourceListQuery<Pick<OsGadget, "id" | "name" | "description">>;
	outputs: ResourceListQuery<OsOutputLibraryItem>;
	resources: ResourceListQuery<WorkspaceSource>;
	selectedDoc: CanvasDocSelection | null;
	onSelectGadget: (gadgetId: string) => void;
	onOfficeEditorCreated?: (gadgetId: string) => void;
	onSelectOutput: (outputId: string) => void;
	/** Opens the workspace's Connections view without opening a document. */
	onAddSource?: () => void;
	/** A file was archived or moved away; `ids` are the file and its editor app. */
	onFileGone?: (ids: string[]) => void;
}) {
	const upload = useWorkspaceFileUploads(workspaceId);
	const [query, setQuery] = useState("");
	// Keep the Files filters when the overview temporarily shows a loading state.
	const [showHistory, setShowHistory] = useState(false);
	const [stateFilter, setStateFilter] = useState<OutputStateFilter>("active");
	const editors = workspaceOutputEditors(
		resources.data?.items ?? [],
		gadgets.data?.items ?? [],
	);
	const uploadedFiles = workspaceUploadedFiles(
		resources.data?.items ?? [],
		outputs.data?.items,
	);
	const pairedEditors = new Map<string, string>();
	for (const { output } of outputs.data?.items ?? []) {
		const editorId = editors.get(output.id);
		if (output.status === "active" && editorId !== undefined) {
			pairedEditors.set(output.id, editorId);
		}
	}
	const pairedGadgets = new Set(pairedEditors.values());
	const openFile = (outputId: string) => {
		const gadgetId = isWorkspaceFileMediaKind(uploadedFiles.get(outputId))
			? undefined
			: pairedEditors.get(outputId);
		if (gadgetId) onSelectGadget(gadgetId);
		else onSelectOutput(outputId);
	};
	const normalizedQuery = query.trim().toLocaleLowerCase();
	const matches = (value: string) =>
		normalizedQuery.length === 0 ||
		value.toLocaleLowerCase().includes(normalizedQuery);
	const shownResources =
		resources.data?.items.filter(
			(item) =>
				!isWorkspaceLinkResource(item) &&
				!(
					item.providerId === "tedix" &&
					item.resourceType === "output" &&
					pairedEditors.has(item.providerResourceId)
				) &&
				matches(`${item.name} ${item.providerId} ${item.resourceType}`),
		) ?? [];
	const shownGadgets =
		gadgets.data?.items.filter(
			(item) => !pairedGadgets.has(item.id) && matches(item.name),
		) ?? [];
	// Search first, then state. Chip counts are computed over the search-matched
	// set so each chip honors the search but ignores itself, and active +
	// archived always sums to all.
	const searchedOutputs =
		outputs.data?.items.filter((item) =>
			matches(
				`${item.output.title} ${canvasFileLabel(item, uploadedFiles.get(item.output.id))} ${gadgets.data?.items.find((gadget) => gadget.id === editors.get(item.output.id))?.name ?? ""}`,
			),
		) ?? [];
	const loadingWorkspace =
		workspaceId !== null &&
		(workspaces.isPending || resources.isPending || gadgets.isPending);
	const emptyWorkspace =
		workspaceId !== null &&
		!loadingWorkspace &&
		gadgets.data?.items.length === 0 &&
		outputs.data?.items.length === 0;

	return (
		<aside
			{...upload.dropHandlers}
			aria-label="Workspace library"
			className="canvas-resource-rail relative"
		>
			<WorkspacePaneHeader title={OS_COPY.workspace.overview}>
				{!loadingWorkspace && (
					<SearchInput
						containerClassName="w-full sm:max-w-80"
						aria-label="Search workspace"
						placeholder="Search this workspace"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
				)}
			</WorkspacePaneHeader>
			{upload.picker}
			{upload.progress}
			<div className="canvas-resource-library">
				{loadingWorkspace && (
					<WorkspacePaneSkeleton label="Loading workspace overview" />
				)}
				{!loadingWorkspace && workspaces.isPending && (
					<WorkspacePaneSkeleton label="Loading workspaces" />
				)}
				{workspaces.isError && (
					<LoadError
						title="Workspaces are unavailable"
						error={workspaces.error}
						onRetry={() => {
							void workspaces.refetch();
						}}
						retrying={workspaces.isFetching}
					/>
				)}
				{workspaces.data && workspaces.data.items.length === 0 && (
					<Empty appearance="quiet">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<CanvasIcon size={16} />
							</EmptyMedia>
							<EmptyTitle>No workspaces yet</EmptyTitle>
							<EmptyDescription>
								Create a workspace to keep your files and conversations
								together.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				)}
				{emptyWorkspace && workspaceId && (
					<Empty
						appearance="quiet"
						title="No files or apps yet"
						description="Create a document, a sheet, a slide deck, or an app to get started."
					>
						<div className="flex flex-wrap justify-center gap-2">
							<NewResourceMenu
								workspaceId={workspaceId}
								onUpload={upload.pick}
								onCreated={(output) => onSelectOutput(output.id)}
								onAppCreated={(gadget) => onOfficeEditorCreated(gadget.id)}
							/>
							<Button size="sm" variant="outline" onClick={upload.pick}>
								Upload file
							</Button>
							<Button
								size="sm"
								variant="outline"
								nativeButton={false}
								render={<a href="/blueprints" />}
							>
								Browse templates
							</Button>
						</div>
					</Empty>
				)}
				{!loadingWorkspace && workspaces.data && workspaceId !== null && (
					<div className="canvas-resource-library-sections">
						<CanvasResourceAppsSection
							workspaceId={workspaceId}
							gadgets={gadgets}
							shownGadgets={shownGadgets}
							selectedDoc={selectedDoc}
							onSelectGadget={onSelectGadget}
						/>
						<WorkspaceSchedules workspaceId={workspaceId} />
						<WorkspaceRunners workspaceId={workspaceId} />
						<CanvasResourceFilesSection
							workspaceId={workspaceId}
							outputs={outputs}
							searchedOutputs={searchedOutputs}
							uploadedFiles={uploadedFiles}
							pairedEditors={pairedEditors}
							selectedDoc={selectedDoc}
							hasSearch={normalizedQuery.length > 0}
							stateFilter={stateFilter}
							setStateFilter={setStateFilter}
							showHistory={showHistory}
							setShowHistory={setShowHistory}
							onUpload={emptyWorkspace ? undefined : upload.pick}
							openFile={openFile}
							onFileGone={onFileGone}
						/>
						<CanvasResourceSourcesSection
							workspaceId={workspaceId}
							resources={resources}
							shownResources={shownResources}
							hasSearch={normalizedQuery.length > 0}
							onAddSource={onAddSource}
							onOpenOutput={openFile}
						/>
					</div>
				)}
			</div>
			{upload.dropOverlay}
		</aside>
	);
}
