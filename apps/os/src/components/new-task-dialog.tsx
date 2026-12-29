import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import { Label } from "@/components/kumo/label";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { projectKey } from "@/components/work-home-project-picker";
import { OperationPicker } from "@/components/operation-picker";
import { activeMemberOptions } from "@/components/work-form-pickers";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { isLocalSession } from "@/lib/local-inference";
import {
	executorReference,
	localTediGap,
	tediDoesTasks,
} from "@/lib/work-executor-reference";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { TaskRepeatField } from "@/components/task-repeat-field";
import { chosenRepeat, NO_REPEAT } from "@/lib/task-repeat-words";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useWorkspaceWorkProjects } from "./workspace-work-projects";

const lastUsedKey = (workspaceId: string) =>
	`tedix-workspace-task-project:${workspaceId}`;
const tediAssignee = "executor:tedi";

/** The linked project this browser last added a task to, while still linked. */
function lastUsedProject(workspace?: {
	id: string;
	projects: { id: string }[];
}): string | undefined {
	if (!workspace) return undefined;
	try {
		const saved = localStorage.getItem(lastUsedKey(workspace.id));
		return workspace.projects.find((project) => project.id === saved)?.id;
	} catch {
		return undefined;
	}
}

function rememberProject(workspaceId: string, projectId: string) {
	try {
		localStorage.setItem(lastUsedKey(workspaceId), projectId);
	} catch {}
}

/**
 * A person's own way to add a task. It is proposed like any other, and its
 * page opens next, where an owner or admin accepts it. From a workspace, the
 * task appears in the Work tab instead.
 */
export function NewTaskDialog({
	projectId: initialProjectId,
	workspace,
	initialTitle = "",
	initialDescription = "",
	sourceDocumentId,
	openTask = !workspace,
	onClose,
}: {
	/** Open the new task's page; a workspace shows it in its Work tab instead. */
	openTask?: boolean;
	/** The project the Work page is filtered to. */
	projectId?: string;
	/** The workspace whose Work tab the task should appear in, and its projects. */
	workspace?: { id: string; projects: { id: string; name: string }[] };
	initialTitle?: string;
	initialDescription?: string;
	sourceDocumentId?: string;
	onClose: () => void;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const canCreateProject = useCanManageTedis();
	const { authority, organization } = useOsOperationalContext().data ?? {};
	const canAssign =
		!!organization?.id &&
		authority?.authType === "user" &&
		(authority.role === "owner" || authority.role === "admin");
	const members = useInfiniteQuery({
		...memberDirectoryQueryOptions(organization?.id ?? "", "active"),
		enabled: canAssign,
	});
	useLoadRemainingPages({
		...members,
		hasNextPage: canAssign && members.hasNextPage,
	});
	const people = useMemo(
		() =>
			activeMemberOptions(
				members.data?.pages.flatMap((page) =>
					page.data.filter((member) => !member.kind || member.kind === "human"),
				) ?? [],
			),
		[members.data],
	);
	const [assignee, setAssignee] = useState("");
	const assignedToTedi = assignee === tediAssignee;
	const unavailable =
		!!assignee &&
		(!canAssign ||
			(!assignedToTedi && !people.some((person) => person.value === assignee)));
	const [title, setTitle] = useState(initialTitle);
	const [description, setDescription] = useState(initialDescription);
	const [dueDate, setDueDate] = useState("");
	const [repeat, setRepeat] = useState(NO_REPEAT);
	const repeats = assignedToTedi ? null : chosenRepeat(repeat, dueDate);
	const [projectName, setProjectName] = useState("");
	// Fixed when the form opens: linking a first project must not change it.
	const [inWorkspaceProjects] = useState(!!workspace?.projects.length);
	const linked = inWorkspaceProjects ? workspace?.projects : undefined;
	const canFileInWorkspace = !!workspace && !inWorkspaceProjects;
	const [picked, setPicked] = useState(
		() => initialProjectId ?? lastUsedProject(workspace),
	);
	const [search, setSearch] = useState("");
	const [pickedLabel, setPickedLabel] = useState<string>();
	const listInput = { limit: 100, status: "active" as const };
	const projects = useQuery(
		osQuery.projects.list.queryOptions({ input: listInput, enabled: !linked }),
	);
	const found = useQuery({
		...osQuery.projects.list.queryOptions({
			input: { ...listInput, search: search.trim() },
		}),
		enabled: search.trim() !== "",
	});
	const listed = linked ?? projects.data?.data ?? [];
	const shown = search.trim() ? (found.data?.data ?? []) : listed;
	const first = !workspace && projects.isSuccess && listed.length === 0;
	const projectId = picked ?? (canFileInWorkspace ? undefined : listed[0]?.id);
	const ready =
		title.trim() !== "" &&
		!unavailable &&
		repeats !== undefined &&
		(first
			? canCreateProject && projectName.trim() !== ""
			: !!projectId || canFileInWorkspace);
	const create = useMutation({
		mutationFn: async () => {
			let target = projectId;
			if (first) {
				const name = projectName.trim();
				target = (await osApi.projects.create({ name, key: projectKey(name) }))
					.id;
				// A second try after a failed task files it here.
				setPicked(target);
				await queryClient.invalidateQueries({
					queryKey: osQueryKeys.projects(),
				});
			}
			// Linked first, so a refused link leaves no task behind.
			if (workspace && target && !linked) {
				await osApi.osWorkspaces.work.attachProject({
					workspaceId: workspace.id,
					projectId: target,
				});
				void queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.work.key(),
				});
			}
			return osApi.workItems.create({
				title: title.trim(),
				...(description.trim() ? { description: description.trim() } : {}),
				...(sourceDocumentId ? { sourceDocumentId } : {}),
				...(dueDate ? { dueDate } : {}),
				...(repeats ? { repeats } : {}),
				...(assignedToTedi
					? { executorReference: executorReference("tedi") }
					: assignee
						? {
								accountableOwnerType: "user" as const,
								accountableOwnerId: assignee,
								executorReference: workExecutorReference("human"),
							}
						: {}),
				...(workspace && !target
					? { workspaceId: workspace.id }
					: { projectId: target }),
			});
		},
		onSuccess: (item) => {
			void queryClient.invalidateQueries({ queryKey: osQuery.workItems.key() });
			onClose();
			if (workspace && projectId) rememberProject(workspace.id, projectId);
			if (openTask) void navigate({ href: `/work/items/${item.id}` });
		},
	});
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !create.isPending) onClose();
			}}
		>
			<DialogContent showCloseButton={!create.isPending}>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (ready && !create.isPending) create.mutate();
					}}
				>
					<DialogHeader>
						<DialogTitle>New task</DialogTitle>
						<DialogDescription>
							{canAssign
								? !openTask
									? "After creating the task, open it to accept it and start work."
									: "You can accept this task on the next page so work can begin."
								: "An owner or admin needs to accept this task before work can begin."}
						</DialogDescription>
					</DialogHeader>
					<Input
						autoFocus
						label="What needs doing?"
						maxLength={500}
						onChange={(event) => setTitle(event.target.value)}
						value={title}
					/>
					<Textarea
						label="Details (optional)"
						maxLength={10_000}
						onChange={(event) => setDescription(event.target.value)}
						placeholder="What the result should look like, and anything to know first."
						value={description}
					/>
					{unavailable ? (
						<div role="alert">
							This assignment is no longer available.{" "}
							<Button
								type="button"
								variant="outline"
								onClick={() => setAssignee("")}
							>
								Clear assignment
							</Button>
						</div>
					) : (
						canAssign && (
							<fieldset
								disabled={create.isPending}
								className="grid min-w-0 gap-1"
							>
								<Text as="span" role="body" weight="medium">
									Assign to (optional)
								</Text>
								<OperationPicker
									label="Choose a person or agent"
									options={[
										{ value: "", label: "Decide later" },
										...(tediDoesTasks()
											? [{ value: tediAssignee, label: "Tedi" }]
											: []),
										...people,
									]}
									status={
										members.isError
											? "error"
											: members.isPending || members.hasNextPage
												? "loading"
												: "ready"
									}
									onRetry={() =>
										void (members.isFetchNextPageError
											? members.fetchNextPage()
											: members.refetch())
									}
									value={assignee}
									onSelect={setAssignee}
								/>
								<Text role="label" tone="secondary">
									{assignedToTedi
										? isLocalSession()
											? (localTediGap() ??
												"You’ll keep ownership. Tedi does it in a chat on this computer once you accept the task.")
											: "You’ll keep ownership. Tedi runs in the cloud once you accept the task."
										: assignee
											? "This person will own the task and can start once it’s accepted."
											: isLocalSession()
												? "You can also choose who does it after you create it."
												: "Choose Tedi or a teammate to do the task, or decide after you create it."}
								</Text>
							</fieldset>
						)
					)}
					<div className="grid gap-1">
						<Label htmlFor="new-task-due-date">Due date (optional)</Label>
						<DateOnlyPicker
							id="new-task-due-date"
							aria-label="Due date"
							value={dueDate}
							onChange={setDueDate}
							disabled={create.isPending}
						/>
					</div>
					{assignedToTedi ? null : (
						<TaskRepeatField
							choice={repeat}
							dueDate={dueDate}
							disabled={create.isPending}
							onChange={setRepeat}
						/>
					)}
					{linked?.length === 1 ? (
						<Text role="label" tone="secondary">
							Project: {linked[0]!.name}
						</Text>
					) : !linked && projects.isPending ? (
						<Skeleton
							aria-label="Loading projects"
							className="h-9"
							role="status"
						/>
					) : !linked && projects.isError ? (
						<LoadError
							error={projects.error}
							onRetry={() => void projects.refetch()}
							retrying={projects.isFetching}
							title="Projects could not be loaded"
						/>
					) : first && !canCreateProject ? (
						<Text role="label" tone="secondary">
							Your organization has no project yet, and a task needs one. Ask an
							owner or admin to add the first.
						</Text>
					) : first ? (
						<Input
							description="A project keeps related tasks together. This is your first one."
							label="Project name (required)"
							required
							maxLength={200}
							onChange={(event) => setProjectName(event.target.value)}
							value={projectName}
						/>
					) : (
						<div className="grid gap-2">
							<Text as="span" role="body" weight="medium">
								Project
							</Text>
							<OperationPicker
								label="Project"
								onSearch={
									projects.data?.pagination.hasMore ? setSearch : undefined
								}
								onSelect={(id) => {
									setPicked(id === "workspace" ? undefined : id);
									setPickedLabel(shown.find((row) => row.id === id)?.name);
								}}
								options={[
									...(canFileInWorkspace
										? [{ value: "workspace", label: "This workspace" }]
										: []),
									...shown.map(({ id, name }) => ({ value: id, label: name })),
								]}
								selectedLabel={
									pickedLabel ??
									listed.find((project) => project.id === projectId)?.name
								}
								value={projectId ?? (canFileInWorkspace ? "workspace" : "")}
							/>
						</div>
					)}
					{create.isError ? (
						<Text role="label" tone="error">
							{errorMessage(
								create.error,
								"The task could not be created. Try again.",
							)}
						</Text>
					) : null}
					<DialogFooter>
						<Button
							disabled={create.isPending}
							onClick={onClose}
							type="button"
							variant="outline"
						>
							Cancel
						</Button>
						<Button disabled={!ready} loading={create.isPending} type="submit">
							Create task
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export function DocTaskDialog({
	workspaceId,
	outputId,
	title,
	onClose,
}: {
	workspaceId: string;
	outputId: string;
	title: string;
	onClose: () => void;
}) {
	return (
		<WorkspaceTaskDialog
			workspaceId={workspaceId}
			initialTitle={title}
			initialDescription={`Source: [Open the document](/outputs/${encodeURIComponent(outputId)})`}
			sourceDocumentId={outputId}
			onClose={onClose}
		/>
	);
}

const TASK_TITLE_MAX = 120;

/** A chat message as a task: its first line names it, the whole text explains it. */
export function ChatTaskDialog({
	workspaceId,
	text,
	onClose,
}: {
	workspaceId: string;
	text: string;
	onClose: () => void;
}) {
	const full = text.trim();
	const line = full.split("\n", 1)[0]!.trim();
	const title =
		line.length > TASK_TITLE_MAX
			? `${line.slice(0, TASK_TITLE_MAX).replace(/\s+\S*$/, "")}…`
			: line;
	return (
		<WorkspaceTaskDialog
			workspaceId={workspaceId}
			initialTitle={title}
			initialDescription={title === full ? "" : full}
			openTask
			onClose={onClose}
		/>
	);
}

/** The new task form for one workspace, once its projects are known. */
function WorkspaceTaskDialog({
	workspaceId,
	onClose,
	...form
}: {
	workspaceId: string;
	initialTitle: string;
	initialDescription: string;
	sourceDocumentId?: string;
	openTask?: boolean;
	onClose: () => void;
}) {
	const { links, linked, projectName } = useWorkspaceWorkProjects(workspaceId);
	if (!links.data)
		return (
			<Dialog open onOpenChange={(open) => !open && onClose()}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>New task</DialogTitle>
					</DialogHeader>
					{links.isError ? (
						<LoadError
							error={links.error}
							onRetry={() => void links.refetch()}
							retrying={links.isFetching}
							title="Workspace projects could not be loaded"
						/>
					) : (
						<Skeleton
							aria-label="Loading workspace projects"
							className="h-9"
							role="status"
						/>
					)}
				</DialogContent>
			</Dialog>
		);
	return (
		<NewTaskDialog
			workspace={{
				id: workspaceId,
				projects: linked.map(({ projectId }) => ({
					id: projectId,
					name: projectName(projectId),
				})),
			}}
			{...form}
			onClose={onClose}
		/>
	);
}
