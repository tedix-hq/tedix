import { FileUnreadDot } from "@/components/unread-badge";
import { NewResourceMenu } from "@/components/create-document-dialog";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { OS_COPY } from "@/shared/os-copy";
import {
	FileText,
	MonitorPlay,
	PresentationChart,
	Table as TableIcon,
} from "@phosphor-icons/react";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { isWorkspaceLinkResource } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import {
	isWorkspaceFileMediaKind,
	type WorkspaceUploadKind,
} from "@tedix/api-contract/schemas/workspace-files";
import { imageRenditionUrl } from "@tedix/api-contract/utils/image-renditions";
import { ResourceCard } from "@/components/resource-card";
import { WORKSPACE_UPLOAD_TYPES } from "@/components/output-workshop";
import { OutputPreview } from "@/components/output-preview";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { ListSkeleton } from "@/components/list-skeleton";
import { SearchInput } from "@/components/kumo/search-input";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { Text } from "@/components/kumo/text";
import {
	deliveryBadgeLabel,
	groupDeliverables,
	matchesStateFilter,
	type OutputStateFilter,
	outputStateCounts,
} from "@/lib/canvas-deliverables";
import type { CanvasDocSelection } from "@/lib/canvas-search";
import { relativeTime } from "@/lib/time";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { WorkspaceAppCards } from "@/components/workspace-app-cards";
import { WorkspaceRunners } from "@/components/workspace-runners";
import { WorkspaceSchedules } from "@/components/workspace-schedules";
import { WorkspaceSourceCards } from "@/components/workspace-source-cards";
import type { WorkspaceSource } from "@/lib/workspace-sources";
import {
	workspaceUploadedFiles,
	workspaceOutputEditors,
} from "@/lib/workspace-output-editors";
import { WorkspaceFileCardMenu } from "@/components/workspace-file-card-menu";
import {
	WorkspacePaneHeader,
	WorkspacePaneSkeleton,
} from "@/components/workspace-pane";
import {
	WorkspaceFileUpload,
	useWorkspaceFileUploads,
} from "./workspace-file-upload";

/**
 * The Canvas resource rail: workspace apps (gadgets) first, then the skills
 * that run on a schedule, then files, over the shell's
 * canonical list queries. Purely presentational — the queries, selection
 * state, and URL writes stay in canvas-page.tsx, so the rail renders whatever
 * cache entries the shell already owns.
 */

/** The slice of a TanStack list query the rail renders; structural on purpose. */
type ResourceListQuery<TItem> = {
	refetch: () => Promise<unknown>;
	isFetching: boolean;
	isPending: boolean;
	isError: boolean;
	error: unknown;
	data: { items: TItem[] } | undefined;
};

const CanvasIcon = SURFACE_ICONS.workspaces;

function fileLabel(
	item: OsOutputLibraryItem,
	uploadKind?: WorkspaceUploadKind,
) {
	if (uploadKind) return WORKSPACE_UPLOAD_TYPES[uploadKind].label;
	const label = deliveryBadgeLabel(item);
	return label
		.replace(/^revise/, "Needs changes")
		.replace(/^pass/, "Passed review")
		.replace(/^reject/, "Rejected")
		.replace(/^candidate/, "Draft")
		.replace(/^approved/, "Approved")
		.replace(/^document$/, "Document")
		.replace(/^sheet$/, "Spreadsheet")
		.replace(/^presentation$/, "Slides")
		.replace(/^video$/, "Video");
}

const OUTPUT_KIND_ICONS: Record<OsOutputKind, typeof FileText> = {
	document: FileText,
	sheet: TableIcon,
	presentation: PresentationChart,
	video: MonitorPlay,
};

const OUTPUT_KIND_LABELS: Record<OsOutputKind, string> = {
	document: "Document",
	sheet: "Spreadsheet",
	presentation: "Slides",
	video: "Video",
};

function FileThumbnail({
	workspaceId,
	resourceId,
	kind,
}: {
	workspaceId: string;
	resourceId: string;
	kind: "image" | "video";
}) {
	const region = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		if (!region.current || typeof IntersectionObserver === "undefined") {
			setVisible(true);
			return;
		}
		const observer = new IntersectionObserver(([entry]) =>
			setVisible(entry?.isIntersecting === true),
		);
		observer.observe(region.current);
		return () => observer.disconnect();
	}, []);
	const { data, isError } = useQuery({
		...osQuery.osWorkspaces.resources.getFile.queryOptions({
			input: { workspaceId, resourceId },
		}),
		enabled: visible,
		refetchInterval: visible ? 240_000 : false,
		retry: false,
	});
	const url = !isError && data?.url;
	return (
		<div
			ref={region}
			className="pointer-events-none absolute inset-0"
			aria-hidden="true"
		>
			{url &&
				(kind === "image" ? (
					<img
						key={url}
						src={imageRenditionUrl(url, 320)}
						alt=""
						loading="lazy"
						className="h-full w-full object-cover"
						onError={(event) => {
							event.currentTarget.hidden = true;
						}}
					/>
				) : (
					<video
						key={url}
						src={`${url}#t=0.001`}
						muted
						playsInline
						preload="metadata"
						tabIndex={-1}
						className="h-full w-full object-cover"
						onError={(event) => {
							event.currentTarget.hidden = true;
						}}
					>
						<track kind="captions" />
					</video>
				))}
		</div>
	);
}

function FileSummaryPreview({
	item,
	uploadKind,
}: {
	item: OsOutputLibraryItem;
	uploadKind?: WorkspaceUploadKind;
}) {
	const Icon = uploadKind
		? WORKSPACE_UPLOAD_TYPES[uploadKind].icon
		: OUTPUT_KIND_ICONS[item.output.kind];
	const updated = relativeTime(item.output.updatedAt);
	return (
		<div className="relative grid h-full content-center justify-items-center gap-2 bg-kumo-tint px-4 text-center">
			<Icon
				aria-hidden
				className="text-kumo-subtle"
				size={32}
				weight="duotone"
			/>
			<Text as="span" role="label" tone="secondary">
				{uploadKind
					? WORKSPACE_UPLOAD_TYPES[uploadKind].label
					: OUTPUT_KIND_LABELS[item.output.kind]}
				{updated ? ` · Updated ${updated}` : ""}
			</Text>
			{item.output.workspaceId &&
				item.output.status === "active" &&
				(uploadKind === "image" || uploadKind === "video") && (
					<FileThumbnail
						workspaceId={item.output.workspaceId}
						resourceId={item.output.id}
						kind={uploadKind}
					/>
				)}
		</div>
	);
}

function DocButton({
	selected,
	onSelect,
	children,
	item,
	uploadKind,
	menu,
}: {
	selected: boolean;
	onSelect: () => void;
	children: ReactNode;
	item: OsOutputLibraryItem;
	uploadKind?: WorkspaceUploadKind;
	/** The file's "…" menu, beside Open. */
	menu: ReactNode;
}) {
	const label = `Open ${item.output.title}`;
	const disabled = item.preview.kind === "unavailable";
	const UploadIcon = uploadKind && WORKSPACE_UPLOAD_TYPES[uploadKind].icon;
	return (
		<ResourceCard
			label={label}
			selected={selected}
			disabled={disabled}
			// Open covers the whole card; only the "…" button sits above it.
			actions={
				<div className="output-card-actions workspace-app-footer flex items-center justify-between gap-1">
					<Button
						disabled={disabled}
						variant="ghost"
						size="sm"
						aria-label={label}
						onClick={onSelect}
						className="output-card-open static after:absolute after:inset-px after:content-['']"
					>
						Open
					</Button>
					{menu}
				</div>
			}
			preview={
				<div data-workspace-output-preview className="h-full">
					{item.preview.kind === "metadata" ? (
						<FileSummaryPreview item={item} uploadKind={uploadKind} />
					) : (
						<OutputPreview preview={item.preview} />
					)}
				</div>
			}
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<FileUnreadDot outputId={item.output.id} />
				{UploadIcon && (
					<UploadIcon
						size={16}
						aria-hidden
						className="shrink-0 text-kumo-subtle"
					/>
				)}
				{children}
			</div>
		</ResourceCard>
	);
}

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
	const pairedOutputs = new Set(
		outputs.data?.items
			.filter(
				(item) =>
					item.output.status === "active" && editors.has(item.output.id),
			)
			.map((item) => item.output.id),
	);
	const pairedGadgets = new Set(
		[...pairedOutputs].map((id) => editors.get(id)),
	);
	const openFile = (outputId: string) => {
		const gadgetId =
			!isWorkspaceFileMediaKind(uploadedFiles.get(outputId)) &&
			pairedOutputs.has(outputId)
				? editors.get(outputId)
				: undefined;
		if (gadgetId) onSelectGadget(gadgetId);
		else onSelectOutput(outputId);
	};
	// Archived files keep Open only; they are restored from the Files library.
	const fileMenu = (item: OsOutputLibraryItem) => {
		const outputId = item.output.id;
		if (!workspaceId || item.output.status !== "active") return null;
		const editorId = pairedOutputs.has(outputId)
			? editors.get(outputId)
			: undefined;
		return (
			<WorkspaceFileCardMenu
				workspaceId={workspaceId}
				outputId={outputId}
				title={item.output.title}
				kindLabel="File"
				onOpen={() => openFile(outputId)}
				onGone={() =>
					onFileGone?.(editorId ? [outputId, editorId] : [outputId])
				}
			/>
		);
	};
	const fileSelected = (outputId: string) =>
		selectedDoc?.type === "output"
			? selectedDoc.id === outputId
			: selectedDoc?.type === "gadget" &&
				pairedOutputs.has(outputId) &&
				selectedDoc.id === editors.get(outputId);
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
					pairedOutputs.has(item.providerResourceId)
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
				`${item.output.title} ${fileLabel(item, uploadedFiles.get(item.output.id))} ${gadgets.data?.items.find((gadget) => gadget.id === editors.get(item.output.id))?.name ?? ""}`,
			),
		) ?? [];
	const stateCounts = outputStateCounts(searchedOutputs);
	const shownOutputs = searchedOutputs.filter((item) =>
		matchesStateFilter(item, stateFilter),
	);
	const {
		approved: approvedDelivery,
		latestCandidate,
		earlierIterations,
		references,
	} = groupDeliverables(shownOutputs);
	const visibleHistory = showHistory
		? earlierIterations
		: earlierIterations.slice(0, 5);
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
						{(gadgets.isError || shownGadgets.length > 0) && (
							<section className="canvas-resource-section canvas-resource-apps">
								<SectionEyebrow
									title="Apps"
									count={shownGadgets.length}
									variant="console"
								/>
								{gadgets.isError && (
									<LoadError
										title="Apps are unavailable"
										error={gadgets.error}
										onRetry={() => {
											void gadgets.refetch();
										}}
										retrying={gadgets.isFetching}
									/>
								)}
								{shownGadgets.length > 0 && (
									<WorkspaceAppCards
										workspaceId={workspaceId}
										gadgets={shownGadgets}
										selectedGadgetId={
											selectedDoc?.type === "gadget"
												? selectedDoc.id
												: selectedDoc?.type === "output"
													? (selectedDoc.linkedGadgetId ?? null)
													: null
										}
										onOpen={onSelectGadget}
									/>
								)}
							</section>
						)}
						<WorkspaceSchedules workspaceId={workspaceId} />
						<WorkspaceRunners workspaceId={workspaceId} />
						<section className="canvas-resource-section canvas-resource-outputs">
							<SectionEyebrow
								title="Files"
								count={shownOutputs.length}
								variant="console"
							/>
							{!emptyWorkspace && (
								<Button size="sm" variant="outline" onClick={upload.pick}>
									Upload file
								</Button>
							)}
							{outputs.isPending && (
								<ListSkeleton rows={2} rowClassName="h-9" />
							)}
							{outputs.isError && (
								<LoadError
									title="Files are unavailable"
									error={outputs.error}
									onRetry={() => {
										void outputs.refetch();
									}}
									retrying={outputs.isFetching}
								/>
							)}
							{outputs.data && stateCounts.all > 0 && (
								<SegmentedControl
									ariaLabel="Filter files by state"
									compact
									value={stateFilter}
									onValueChange={setStateFilter}
									options={(
										[
											["active", "Active", stateCounts.active],
											["archived", "Archived", stateCounts.archived],
											["all", "All", stateCounts.all],
										] as const
									).map(([value, label, count]) => ({
										value,
										label: (
											<>
												{label}
												<span className="text-kumo-subtle">{count}</span>
											</>
										),
									}))}
								/>
							)}
							{outputs.data && shownOutputs.length === 0 && (
								<Text as="p" role="label" tone="secondary" className="m-0">
									{normalizedQuery
										? "No files match your search."
										: stateFilter === "active" && stateCounts.archived > 0
											? `No active files. ${stateCounts.archived} archived.`
											: "No files in this workspace."}
								</Text>
							)}
							{outputs.data && !approvedDelivery && latestCandidate && (
								<Alert>
									<AlertTitle>No approved result yet</AlertTitle>
									<AlertDescription>
										Drafts still need a separate quality review before approval.
									</AlertDescription>
								</Alert>
							)}
							{outputs.data && approvedDelivery && (
								<>
									<p className="canvas-resource-group-label">Approved result</p>
									<ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
										{[approvedDelivery].map((item) => (
											<li key={item.output.id}>
												<DocButton
													item={item}
													selected={fileSelected(item.output.id)}
													onSelect={() => openFile(item.output.id)}
													menu={fileMenu(item)}
												>
													<span className="min-w-0 flex-1 truncate">
														{item.output.title}
													</span>
													<Badge
														className="shrink-0"
														variant="secondary"
														data-kind={item.output.kind}
													>
														Approved
													</Badge>
												</DocButton>
											</li>
										))}
									</ul>
								</>
							)}
							{outputs.data && latestCandidate && (
								<>
									<p className="canvas-resource-group-label">Latest draft</p>
									<ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
										<li key={latestCandidate.output.id}>
											<DocButton
												item={latestCandidate}
												selected={fileSelected(latestCandidate.output.id)}
												onSelect={() => openFile(latestCandidate.output.id)}
												menu={fileMenu(latestCandidate)}
											>
												<span className="min-w-0 flex-1 truncate">
													{latestCandidate.output.title}
												</span>
												<Badge className="shrink-0" variant="secondary">
													{fileLabel(latestCandidate)}
												</Badge>
											</DocButton>
										</li>
									</ul>
								</>
							)}
							{outputs.data && earlierIterations.length > 0 && (
								<Collapsible className="grid gap-3">
									<CollapsibleDefaultTrigger>
										Previous drafts ({earlierIterations.length})
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent keepMounted>
										<ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
											{visibleHistory.map((item) => (
												<li key={item.output.id}>
													<DocButton
														item={item}
														selected={fileSelected(item.output.id)}
														onSelect={() => openFile(item.output.id)}
														menu={fileMenu(item)}
													>
														<span className="min-w-0 flex-1 truncate">
															{item.output.title}
														</span>
														<Badge
															className="shrink-0"
															data-kind={item.output.kind}
															variant="secondary"
														>
															{fileLabel(item)}
														</Badge>
													</DocButton>
												</li>
											))}
										</ul>
										{earlierIterations.length > 5 ? (
											<Button
												className="justify-start"
												size="sm"
												variant="ghost"
												onClick={() => setShowHistory((value) => !value)}
											>
												{showHistory
													? "Show fewer drafts"
													: `Show ${earlierIterations.length - 5} more drafts`}
											</Button>
										) : null}
									</CollapsibleDefaultContent>
								</Collapsible>
							)}
							{outputs.data && references.length > 0 && (
								<>
									<p className="canvas-resource-group-label">
										Documents and files
									</p>
									<ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
										{references.map((item) => (
											<li key={item.output.id}>
												<DocButton
													item={item}
													uploadKind={uploadedFiles.get(item.output.id)}
													selected={fileSelected(item.output.id)}
													onSelect={() => openFile(item.output.id)}
													menu={fileMenu(item)}
												>
													<span className="min-w-0 flex-1 truncate">
														{item.output.title}
													</span>
													<Badge
														className="shrink-0"
														data-kind={item.output.kind}
														variant="secondary"
													>
														{fileLabel(item, uploadedFiles.get(item.output.id))}
													</Badge>
												</DocButton>
											</li>
										))}
									</ul>
								</>
							)}
						</section>
						<section
							aria-label="Connected sources"
							className="canvas-resource-section canvas-resource-sources"
						>
							<SectionEyebrow
								title="Connected sources"
								count={shownResources.length}
								variant="console"
								actions={
									onAddSource && workspaceId ? (
										<Button size="sm" variant="secondary" onClick={onAddSource}>
											Add source
										</Button>
									) : undefined
								}
							/>
							<Text as="p" role="label" tone="secondary" className="m-0">
								Accounts and files that tedis in this workspace may use, with
								your permission.
							</Text>
							{resources.isError && (
								<LoadError
									title="Connected sources are unavailable"
									error={resources.error}
									onRetry={() => void resources.refetch()}
									retrying={resources.isFetching}
								/>
							)}
							{resources.data && shownResources.length === 0 && (
								<div
									data-workspace-sources-empty
									className="grid justify-items-start gap-3 rounded-xl border border-dashed border-kumo-line p-4"
								>
									<Text as="p" role="body" tone="secondary" className="m-0">
										{normalizedQuery
											? "No sources match your search."
											: "No sources yet. Add an account, page or sheet that tedis in this workspace should be able to use."}
									</Text>
									{!normalizedQuery && onAddSource ? (
										<Button size="sm" variant="secondary" onClick={onAddSource}>
											Add source
										</Button>
									) : null}
								</div>
							)}
							{workspaceId && (
								<WorkspaceFileUpload
									workspaceId={workspaceId}
									document={false}
									label="Attach file"
								/>
							)}
							{resources.data && shownResources.length > 0 && (
								<WorkspaceSourceCards
									sources={shownResources}
									onOpenOutput={openFile}
									workspaceId={workspaceId!}
								/>
							)}
						</section>
					</div>
				)}
			</div>
			{upload.dropOverlay}
		</aside>
	);
}
