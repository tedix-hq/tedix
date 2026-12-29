import { Plus } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { WorkspacePaneHeader } from "@/components/workspace-pane";
import { WORK_PROGRESS, workProgress } from "@/lib/workspace-work-progress";
import { Picker } from "./workspace-work-pickers";
import { label } from "./workspace-work-timeline";

const VIEWS = [
	{ value: "list", label: "List" },
	{ value: "board", label: "Board" },
	{ value: "timeline", label: "Timeline" },
] as const;
export type WorkView = (typeof VIEWS)[number]["value"];
const STATUSES = WORK_PROGRESS;

export function WorkspaceWorkToolbar({
	linked,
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
	boardGrouping,
	setBoardGrouping,
	hideEmpty,
	setHideEmpty,
	openNewTask,
	openProjectManager,
}: {
	linked: readonly { projectId: string }[];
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
	boardGrouping: string;
	setBoardGrouping: (grouping: string) => void;
	hideEmpty: boolean;
	setHideEmpty: (hide: boolean) => void;
	openNewTask: () => void;
	openProjectManager: () => void;
}) {
	return (
		<WorkspacePaneHeader
			title="Work"
			actions={
				<>
					{linked.length ? (
						<Button variant="ghost" size="sm" onClick={openNewTask}>
							<Plus size={16} aria-hidden />
							New task
						</Button>
					) : null}
					<Button variant="ghost" size="sm" onClick={openProjectManager}>
						Manage projects
					</Button>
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
						{ value: "all", label: "All projects" },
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
				<SegmentedControl
					ariaLabel="Work view"
					compact
					options={VIEWS}
					value={view}
					onValueChange={setView}
				/>
				<div className="min-w-40 flex-1">
					<Input
						size="sm"
						aria-label="Search work"
						placeholder="Search work…"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
				</div>
				<Picker
					name="Work status"
					value={status}
					onChange={setStatus}
					options={[
						{ value: "all", label: "All statuses" },
						...STATUSES.filter(
							(value) =>
								!overdue || (value !== "completed" && value !== "cancelled"),
						).map((value) => ({ value, label: label(value) })),
					]}
				/>
				<Button
					variant={overdue ? "secondary" : "outline"}
					size="sm"
					aria-pressed={overdue}
					onClick={() => {
						if (!overdue && (status === "completed" || status === "cancelled"))
							setStatus("all");
						setOverdue(!overdue);
					}}
				>
					Overdue
				</Button>
				{view === "board" ? (
					<>
						<Picker
							name="Board grouping"
							value={boardGrouping}
							onChange={setBoardGrouping}
							options={[
								{ value: "status", label: "Group by status" },
								{ value: "epic", label: "Group by work group" },
							]}
						/>
						<Button
							size="sm"
							variant="ghost"
							aria-pressed={hideEmpty}
							onClick={() => setHideEmpty(!hideEmpty)}
						>
							{hideEmpty ? "Show empty groups" : "Hide empty groups"}
						</Button>
					</>
				) : null}
			</div>
		</WorkspacePaneHeader>
	);
}
