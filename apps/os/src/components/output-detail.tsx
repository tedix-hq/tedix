import "./output-views.css";
import "./output-detail.css";
import { SquaresFour } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type {
	OsOutput,
	OsOutputRevision,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	Link,
	useNavigate,
	useParams,
	useSearch,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { Empty } from "@/components/kumo/empty";
import {
	OutputDetailBack,
	OutputDetailPending,
} from "@/components/output-detail-pending";
import {
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { SavedOutputContentView } from "@/components/saved-output-content";
import { OutputExportButtons } from "@/components/output-export-buttons";
import {
	OutputFileMenuButton,
	useOutputArchiveAction,
	useOutputFileActions,
} from "@/components/output-file-actions";
import { useOutputsWebMcpTools } from "@/components/outputs-webmcp-tools";
import { outputWorkshopKindLabel } from "@/components/output-workshop";
import { ShareControls } from "@/components/share-controls";
import {
	outputDetailQueryOptions,
	workspaceDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { useOsFormattingPreferences } from "@/lib/format";
import { canEditOutputs, READ_ONLY_OUTPUT_VIEW } from "@/lib/output-navigation";
import { outputPassageIndex } from "@/lib/output-passage";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useWorkspaceViewOnly } from "@/lib/workspace-view-only";
import { relativeTime } from "@/lib/time";
import { isNotFoundError } from "@/lib/orpc-error";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";
import { SheetSourceFileView } from "@/components/sheet-source-file-view";
import { sheetSourceSearch } from "@/lib/sheet-source-link";

export function OutputDetailPage() {
	useOsFormattingPreferences();
	useOutputsWebMcpTools();
	const { outputId } = useParams({
		from: "/_session/_tenant/outputs_/$outputId",
	});
	const search = useSearch({
		from: "/_session/_tenant/outputs_/$outputId",
	});
	if (search.sourceVersion !== undefined)
		return (
			<SheetSourceFileView
				outputId={outputId}
				source={sheetSourceSearch(search)}
				cellLocation={
					search.cell?.startsWith(`${search.sourceVersion}:`)
						? search.cell.slice(search.cell.indexOf(":") + 1)
						: undefined
				}
			/>
		);
	const { view, passage, cell, heading, page } = search;
	return (
		<OutputDetail
			outputId={outputId}
			readOnly={view === READ_ONLY_OUTPUT_VIEW}
			passage={passage}
			cell={cell}
			heading={heading}
			page={page}
			key={outputId}
		/>
	);
}

/**
 * The saved version of an output. Doc, Sheet and Slides are edited only in
 * their workspace gadget, so an output in an active workspace opens there:
 * old `/outputs/<id>` links land in the editor. Outputs outside a workspace,
 * and any output asked for with `?view=read`, stay readable here.
 */
function OutputDetail({
	outputId,
	readOnly,
	passage,
	cell,
	heading,
	page,
}: {
	outputId: string;
	readOnly: boolean;
	passage?: string;
	cell?: string;
	heading?: string;
	page?: number;
}) {
	const detail = useQuery({
		...outputDetailQueryOptions(outputId),
		throwOnError: (error, query) =>
			query.state.data === undefined && !isWorkspaceAccessDenied(error),
	});
	const accessDenied = isWorkspaceAccessDenied(detail.error);
	const data = accessDenied ? undefined : detail.data;
	const workspaceId = data?.output.workspaceId ?? "";
	const workspace = useQuery({
		...workspaceDetailQueryOptions(workspaceId),
		enabled: workspaceId.length > 0,
	});
	const activeWorkspace =
		workspace.data?.workspace.status === "active"
			? workspace.data.workspace
			: null;
	const navigate = useNavigate();
	const openInWorkspace =
		!readOnly && activeWorkspace !== null && data?.output.status === "active";
	useEffect(() => {
		if (!openInWorkspace || !activeWorkspace) return;
		void navigate({
			to: "/workspace/$workspaceId",
			params: { workspaceId: activeWorkspace.id },
			search: {
				workpiece: `output:${outputId}`,
				pane: "workpiece",
				passage,
				page,
			},
			replace: true,
		});
	}, [activeWorkspace, navigate, openInWorkspace, outputId, page, passage]);

	if (detail.isPending) return <OutputDetailPending />;

	const error = detail.isError ? (
		<DetailUnavailable
			resource="File"
			error={detail.error}
			onRetry={() => detail.refetch()}
			retrying={detail.isFetching}
		/>
	) : null;
	const revision = data?.currentRevision;

	return (
		<DetailLayout
			className="output-detail-reading"
			back={<OutputDetailBack />}
			title={data?.output.title}
			error={
				data ? null : isNotFoundError(detail.error) ? (
					<Empty
						appearance="quiet"
						title="File not found"
						description="The file may have been removed, or the link may no longer be accessible to you. Ask the person who sent it to check the link."
					/>
				) : accessDenied ? (
					<Empty
						appearance="quiet"
						title="You don’t have access to this file"
						description="Ask the person who sent the link to check your access."
					/>
				) : (
					error
				)
			}
			actions={
				data && (
					<OutputDetailActions
						output={data.output}
						currentRevision={data.currentRevision}
						activeWorkspaceId={activeWorkspace?.id ?? null}
					/>
				)
			}
			summary={
				data &&
				revision && (
					<DetailFacts>
						<DetailFact label="Type">
							{outputWorkshopKindLabel(data.output.kind)}
						</DetailFact>
						{data.output.status === "archived" && (
							<DetailFact label="Status">Archived · Read-only</DetailFact>
						)}
						<DetailFact label="Version">{revision.revision}</DetailFact>
						<DetailFact label="Updated">
							{relativeTime(revision.createdAt)}
						</DetailFact>
						{revision.note && (
							<DetailFact label="Note on this version">
								{revision.note}
							</DetailFact>
						)}
						{revision.producedBy && (
							<DetailFact label="Made by">
								{revision.producedBy.skillId ?? "a skill"}
							</DetailFact>
						)}
						{data.authoringHomeRun && (
							<DetailFact label="Source">
								<Link
									to="/work/executions/$runId"
									search={{ branch: undefined }}
									params={{ runId: data.authoringHomeRun.runId }}
								>
									See how it was made
								</Link>
							</DetailFact>
						)}
					</DetailFacts>
				)
			}
		>
			{revision && (
				<>
					{error}
					<SavedOutputContentView
						outputId={outputId}
						heading={heading}
						page={page}
						cellLocation={
							cell?.startsWith(`${revision.revision}:`) &&
							data?.output.status === "active"
								? cell.slice(cell.indexOf(":") + 1)
								: undefined
						}
						content={revision.content}
						passageIndex={outputPassageIndex(
							passage,
							outputId,
							revision.revision,
						)}
					/>
				</>
			)}
		</DetailLayout>
	);
}

/**
 * Share, open in the workspace, export, and the file's housekeeping (version
 * history, duplicate, move). Phones keep one overflow button for everything
 * but Share, so the housekeeping entries join that menu there.
 */
function OutputDetailActions({
	output,
	currentRevision,
	activeWorkspaceId,
}: {
	output: OsOutput;
	currentRevision: OsOutputRevision;
	activeWorkspaceId: string | null;
}) {
	const navigate = useNavigate();
	const operationalContext = useOsOperationalContext();
	const viewOnly = useWorkspaceViewOnly(output.workspaceId);
	const canArchive =
		output.status === "active" &&
		!viewOnly &&
		canEditOutputs(operationalContext.data?.authority.permissions);
	const fileContent =
		currentRevision.content.kind === "document" && currentRevision.content.file;
	const resources = useQuery({
		...workspaceResourcesQueryOptions(output.workspaceId ?? ""),
		enabled: Boolean(fileContent && output.workspaceId && canArchive),
	});
	const archiveEntry = useOutputArchiveAction(
		canArchive
			? {
					outputId: output.id,
					title: output.title,
					workspaceId: activeWorkspaceId,
				}
			: null,
		() => void navigate({ to: "/outputs", replace: true }),
	);
	const file = useOutputFileActions(
		{
			outputId: output.id,
			title: output.title,
			workspaceId: output.workspaceId,
			kind: output.kind,
			canUploadVersion:
				canArchive &&
				resources.data?.items.some(
					(resource) =>
						resource.id === output.id &&
						resource.providerId === "tedix" &&
						resource.resourceType === "file",
				),
		},
		{
			onDuplicated: (copy) =>
				void navigate({
					to: "/outputs/$outputId",
					params: { outputId: copy.id },
				}),
		},
	);
	const entries = archiveEntry ? [...file.entries, archiveEntry] : file.entries;
	const workspaceLink =
		activeWorkspaceId && output.status === "active" ? (
			<Link
				to="/workspace/$workspaceId"
				params={{ workspaceId: activeWorkspaceId }}
				search={{ workpiece: `output:${output.id}`, pane: "workpiece" }}
			/>
		) : null;
	return (
		<>
			{output.status === "active" && (
				<ShareControls
					outputId={output.id}
					outputKind={output.kind}
					currentRevisionId={currentRevision.id}
					resourceName={output.title}
				/>
			)}
			{workspaceLink ? (
				<Button
					render={workspaceLink}
					variant="outline"
					size="sm"
					className="hidden sm:inline-flex"
				>
					<SquaresFour size={14} /> Open in workspace
				</Button>
			) : null}
			<OutputExportButtons
				key={currentRevision.id}
				workspaceId={output.workspaceId}
				revision={currentRevision.revision}
				outputId={output.id}
				title={output.title}
				kind={output.kind}
				content={currentRevision.content}
				phoneOverflow
				phoneActions={
					<>
						{workspaceLink ? (
							<DropdownMenuLinkItem
								className="sm:hidden"
								render={workspaceLink}
							>
								<SquaresFour size={14} /> Open in workspace
							</DropdownMenuLinkItem>
						) : null}
						{entries.map((entry) => (
							<DropdownMenuItem
								key={entry.key}
								className="sm:hidden"
								onClick={entry.onSelect}
								disabled={entry.disabled}
							>
								{entry.icon} {entry.label}
							</DropdownMenuItem>
						))}
						<DropdownMenuSeparator className="sm:hidden" />
					</>
				}
			/>
			<OutputFileMenuButton
				title={output.title}
				entries={entries}
				className="hidden sm:inline-flex"
			/>
			{file.dialogs}
		</>
	);
}
