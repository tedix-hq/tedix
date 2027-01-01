import { germanCopy } from "@/shared/os-copy-de";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { ListSkeleton } from "@/components/list-skeleton";
import { byArchiveTime } from "@/components/outputs-labels";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { Text } from "@/components/kumo/text";
import {
	groupDeliverables,
	matchesStateFilter,
	type OutputStateFilter,
	outputStateCounts,
} from "@/lib/canvas-deliverables";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import type { CanvasDocSelection } from "@/lib/canvas-search";
import { WorkspaceFileCardMenu } from "@/components/workspace-file-card-menu";
import type { WorkspaceUploadKind } from "@tedix/api-contract/schemas/workspace-files";
import {
	CanvasResourceFileCard,
	canvasFileLabel,
} from "./canvas-resource-file-card";
import type { ResourceListQuery } from "./canvas-resource-list-query";

export function CanvasResourceFilesSection({
	workspaceId,
	canAuthorWorkspace,
	outputs,
	searchedOutputs,
	uploadedFiles,
	pairedEditors,
	selectedDoc,
	hasSearch,
	stateFilter,
	setStateFilter,
	showHistory,
	setShowHistory,
	onUpload,
	openFile,
	onFileGone,
}: {
	workspaceId: string;
	canAuthorWorkspace: boolean;
	outputs: ResourceListQuery<OsOutputLibraryItem>;
	searchedOutputs: OsOutputLibraryItem[];
	uploadedFiles: ReadonlyMap<string, WorkspaceUploadKind>;
	pairedEditors: ReadonlyMap<string, string>;
	selectedDoc: CanvasDocSelection | null;
	hasSearch: boolean;
	stateFilter: OutputStateFilter;
	setStateFilter: (value: OutputStateFilter) => void;
	showHistory: boolean;
	setShowHistory: (update: (value: boolean) => boolean) => void;
	onUpload?: () => void;
	openFile: (outputId: string) => void;
	onFileGone?: (ids: string[]) => void;
}) {
	const stateCounts = outputStateCounts(searchedOutputs);
	const shownOutputs = searchedOutputs.filter((item) =>
		matchesStateFilter(item, stateFilter),
	);
	const {
		approved: approvedDelivery,
		latestCandidate,
		earlierIterations,
		references,
	} = stateFilter === "archived"
		? {
				approved: null,
				latestCandidate: null,
				earlierIterations: [],
				references: shownOutputs.sort(byArchiveTime),
			}
		: groupDeliverables(shownOutputs);
	const visibleHistory = showHistory
		? earlierIterations
		: earlierIterations.slice(0, 5);
	// Archived files keep Open only; they are restored from the Files library.
	const fileMenu = (item: OsOutputLibraryItem) => {
		const outputId = item.output.id;
		if (!workspaceId || item.output.status !== "active") return null;
		const editorId = pairedEditors.get(outputId);
		return (
			<WorkspaceFileCardMenu
				workspaceId={workspaceId}
				outputId={outputId}
				title={item.output.title}
				kindLabel={germanCopy("File", "Datei")}
				kind={item.output.kind}
				canStartPresentation={
					canAuthorWorkspace &&
					item.output.kind === "document" &&
					!uploadedFiles.has(outputId)
				}
				canUploadVersion={Boolean(onUpload) && uploadedFiles.has(outputId)}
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
				selectedDoc.id === pairedEditors.get(outputId);

	return (
		<section className="canvas-resource-section canvas-resource-outputs">
			<SectionEyebrow
				title={germanCopy("Files", "Dateien")}
				count={shownOutputs.length}
				variant="console"
			/>
			{onUpload && (
				<Button size="sm" variant="outline" onClick={onUpload}>
					{germanCopy("Upload file", "Datei hochladen")}
				</Button>
			)}
			{outputs.isPending && <ListSkeleton rows={2} rowClassName="h-9" />}
			{outputs.isError && (
				<LoadError
					title={germanCopy(
						"Files are unavailable",
						"Dateien sind nicht verfügbar",
					)}
					error={outputs.error}
					onRetry={() => {
						void outputs.refetch();
					}}
					retrying={outputs.isFetching}
				/>
			)}
			{outputs.data && stateCounts.all > 0 && (
				<SegmentedControl
					ariaLabel={germanCopy(
						"Filter files by state",
						"Dateien nach Status filtern",
					)}
					compact
					value={stateFilter}
					onValueChange={setStateFilter}
					options={(
						[
							["active", germanCopy("Active", "Aktiv"), stateCounts.active],
							[
								"archived",
								germanCopy("Archived", "Archiviert"),
								stateCounts.archived,
							],
							["all", germanCopy("All", "Alle"), stateCounts.all],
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
					{hasSearch
						? germanCopy(
								"No files match your search.",
								"Keine Dateien entsprechen deiner Suche.",
							)
						: stateFilter === "active" && stateCounts.archived > 0
							? `No active files. ${stateCounts.archived} archived.`
							: germanCopy(
									"No files in this workspace.",
									"Keine Dateien in diesem Arbeitsbereich.",
								)}
				</Text>
			)}
			{outputs.data && !approvedDelivery && latestCandidate && (
				<Alert>
					<AlertTitle>
						{germanCopy(
							"No approved result yet",
							"Noch kein genehmigtes Ergebnis",
						)}
					</AlertTitle>
					<AlertDescription>
						{germanCopy(
							"Drafts still need a separate quality review before approval.",
							"Entwürfe brauchen vor der Freigabe eine gesonderte Qualitätsprüfung.",
						)}
					</AlertDescription>
				</Alert>
			)}
			{outputs.data && approvedDelivery && (
				<>
					<p className="canvas-resource-group-label">
						{germanCopy("Approved result", "Genehmigtes Ergebnis")}
					</p>
					<ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
						{[approvedDelivery].map((item) => (
							<li key={item.output.id}>
								<CanvasResourceFileCard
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
										{germanCopy("Approved", "Genehmigt")}
									</Badge>
								</CanvasResourceFileCard>
							</li>
						))}
					</ul>
				</>
			)}
			{outputs.data && latestCandidate && (
				<>
					<p className="canvas-resource-group-label">
						{germanCopy("Latest draft", "Neuester Entwurf")}
					</p>
					<ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
						<li key={latestCandidate.output.id}>
							<CanvasResourceFileCard
								item={latestCandidate}
								selected={fileSelected(latestCandidate.output.id)}
								onSelect={() => openFile(latestCandidate.output.id)}
								menu={fileMenu(latestCandidate)}
							>
								<span className="min-w-0 flex-1 truncate">
									{latestCandidate.output.title}
								</span>
								<Badge className="shrink-0" variant="secondary">
									{canvasFileLabel(latestCandidate)}
								</Badge>
							</CanvasResourceFileCard>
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
									<CanvasResourceFileCard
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
											{canvasFileLabel(item)}
										</Badge>
									</CanvasResourceFileCard>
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
									? germanCopy("Show fewer drafts", "Weniger Entwürfe anzeigen")
									: `Show ${earlierIterations.length - 5} more drafts`}
							</Button>
						) : null}
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			{outputs.data && references.length > 0 && (
				<>
					<p className="canvas-resource-group-label">
						{germanCopy("Documents and files", "Dokumente und Dateien")}
					</p>
					<ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
						{references.map((item) => (
							<li key={item.output.id}>
								<CanvasResourceFileCard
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
										{canvasFileLabel(item, uploadedFiles.get(item.output.id))}
									</Badge>
								</CanvasResourceFileCard>
							</li>
						))}
					</ul>
				</>
			)}
		</section>
	);
}
