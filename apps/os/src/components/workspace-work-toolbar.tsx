import { Archive, Plus } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { WorkspacePaneHeader } from "@/components/workspace-pane";
import { WORK_PROGRESS } from "@/lib/workspace-work-progress";
import { Picker } from "./workspace-work-pickers";
import { germanCopy } from "@/shared/os-copy-de";
import { label } from "./workspace-work-timeline";

export const VIEWS = [
	{ value: "list", label: "List" },
	{ value: "board", label: "Board" },
	{ value: "timeline", label: "Timeline" },
] as const;
export type WorkView = (typeof VIEWS)[number]["value"];
const STATUSES = WORK_PROGRESS;
export const WORK_SORT_OPTIONS = [
	{ value: "default", label: "Default order" },
	{ value: "priority", label: "Highest priority first" },
	{ value: "deadline", label: "Earliest due date first" },
];
export const WORK_GROUP_OPTIONS = [
	{ value: "status", label: "Group by status" },
	{ value: "epic", label: "Group by work group" },
	{ value: "owner", label: "Group by owner" },
];

export function WorkspaceWorkToolbar({
	workspaceName,
	archived,
	toggleArchive,
	linked,
	hasTasks,
	projectName,
	effectiveProjectId,
	setProjectId,
	epics,
	effectiveEpicId,
	setEpicId,
	view,
	setView,
	search,
	setSearch,
	status,
	setStatus,
	overdue,
	setOverdue,
	sort,
	setSort,
	blockedOnly,
	setBlockedOnly,
	boardGrouping,
	setBoardGrouping,
	hideEmpty,
	setHideEmpty,
	openNewTask,
	openProjectManager,
	savedViews,
}: {
	workspaceName?: string;
	archived: boolean;
	toggleArchive: () => void;
	linked: readonly { projectId: string }[];
	hasTasks: boolean;
	projectName: (id: string | null) => string;
	effectiveProjectId: string;
	setProjectId: (id: string) => void;
	epics: readonly { id: string; title: string }[];
	effectiveEpicId: string;
	setEpicId: (id: string) => void;
	view: WorkView;
	setView: (view: WorkView) => void;
	search: string;
	setSearch: (search: string) => void;
	status: string;
	setStatus: (status: string) => void;
	overdue: boolean;
	setOverdue: (overdue: boolean) => void;
	sort: string;
	setSort: (sort: string) => void;
	blockedOnly: boolean;
	setBlockedOnly: (blocked: boolean) => void;
	boardGrouping: string;
	setBoardGrouping: (grouping: string) => void;
	hideEmpty: boolean;
	setHideEmpty: (hide: boolean) => void;
	openNewTask: () => void;
	openProjectManager: () => void;
	savedViews: React.ReactNode;
}) {
	return (
		<WorkspacePaneHeader
			title={
				archived
					? germanCopy("Archived tasks", "Archivierte Aufgaben")
					: workspaceName
						? `Work in ${workspaceName}`
						: "Work"
			}
			actions={
				<>
					<Button variant="ghost" size="sm" onClick={toggleArchive}>
						<Archive size={16} aria-hidden />
						{archived
							? germanCopy("Back to work", "Zurück zu Aufgaben")
							: germanCopy("Archived tasks", "Archivierte Aufgaben")}
					</Button>
					{!archived && (linked.length || hasTasks) ? (
						<Button variant="ghost" size="sm" onClick={openNewTask}>
							<Plus size={16} aria-hidden />
							New task
						</Button>
					) : null}
					{!archived ? (
						<Button variant="ghost" size="sm" onClick={openProjectManager}>
							Manage projects
						</Button>
					) : null}
				</>
			}
		>
			<div className="flex flex-wrap items-center gap-2">
				<Picker
					name="Work project"
					value={effectiveProjectId}
					onChange={(id) => {
						setProjectId(id);
						setEpicId("all");
					}}
					options={[
						{ value: "all", label: "All work" },
						...linked.map((link) => ({
							value: link.projectId,
							label: projectName(link.projectId),
						})),
					]}
				/>
				<Picker
					name="Work group"
					value={effectiveEpicId}
					onChange={setEpicId}
					options={[
						{ value: "all", label: "All work groups" },
						...epics.map((epic) => ({ value: epic.id, label: epic.title })),
					]}
				/>
				{!archived ? (
					<SegmentedControl
						ariaLabel="Work view"
						compact
						options={VIEWS}
						value={view}
						onValueChange={setView}
					/>
				) : null}
				<div className="min-w-40 flex-1">
					<Input
						size="sm"
						aria-label="Search work"
						placeholder="Search work…"
						maxLength={200}
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
				</div>
				{!archived ? (
					<>
						<Picker
							name="Work status"
							value={status}
							onChange={setStatus}
							options={[
								{ value: "all", label: "All statuses" },
								...STATUSES.filter(
									(value) =>
										!overdue ||
										(value !== "completed" && value !== "cancelled"),
								).map((value) => ({ value, label: label(value) })),
							]}
						/>
						<Button
							variant={overdue ? "secondary" : "outline"}
							size="sm"
							aria-pressed={overdue}
							onClick={() => {
								if (
									!overdue &&
									(status === "completed" || status === "cancelled")
								)
									setStatus("all");
								setOverdue(!overdue);
							}}
						>
							Overdue
						</Button>
						<Button
							variant={blockedOnly ? "secondary" : "outline"}
							size="sm"
							aria-pressed={blockedOnly}
							onClick={() => setBlockedOnly(!blockedOnly)}
						>
							Blocked by tasks
						</Button>
						{view !== "timeline" && (
							<Picker
								name="Work sort"
								value={sort}
								onChange={setSort}
								options={WORK_SORT_OPTIONS}
							/>
						)}
						{view === "board" ? (
							<>
								<Picker
									name="Board grouping"
									value={boardGrouping}
									onChange={setBoardGrouping}
									options={WORK_GROUP_OPTIONS}
								/>
								{boardGrouping !== "owner" && (
									<Button
										size="sm"
										variant="ghost"
										aria-pressed={hideEmpty}
										onClick={() => setHideEmpty(!hideEmpty)}
									>
										{hideEmpty ? "Show empty groups" : "Hide empty groups"}
									</Button>
								)}
							</>
						) : null}
						{savedViews}
					</>
				) : null}
			</div>
		</WorkspacePaneHeader>
	);
}
