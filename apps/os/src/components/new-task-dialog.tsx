import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { useNavigate } from "@tanstack/react-router";
import { type RefObject, useMemo, useState } from "react";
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
import { createNamedProject } from "@/components/work-home-project-picker";
import {
	OperationPicker,
	type PickerStatus,
} from "@/components/operation-picker";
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
import {
	TaskTediChoice,
	taskTediLabel,
	useTaskTedis,
} from "@/components/task-tedi-choice";
import { TaskRepeatField } from "@/components/task-repeat-field";
import { chosenRepeat, NO_REPEAT } from "@/lib/task-repeat-words";
import {
	dateOrderOf,
	listLines,
	readImportDate,
} from "@tedix/api-contract/utils/task-import";
import type { DocTaskDraft, DocTaskRow } from "@/lib/doc-task-draft";
import { toast } from "@/components/kumo/toast";
import {
	type ImportRow,
	importTasks,
	undoImport,
	undoneText,
} from "@/lib/task-import-run";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { sendKeys } from "@/lib/send-key";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useWorkspaceWorkProjects } from "./workspace-work-projects";

const lastUsedKey = (workspaceId: string) =>
	`tedix-workspace-task-project:${workspaceId}`;
const TASK_LIST_MAX = 100;
const tediAssignee = "executor:tedi";

const ownerName = (value: string) =>
	value.trim().replace(/\s+/gu, " ").toLowerCase();

function clearOwner(
	name: string,
	members: readonly {
		name?: string | null;
		email?: string | null;
		userId?: string | null;
	}[],
) {
	const wanted = ownerName(name);
	if (!wanted) return "";
	const exact = members.filter((member) =>
		[member.name, member.email].some(
			(value) => value && ownerName(value) === wanted,
		),
	);
	const matches =
		exact.length || /[@ ,;/]/u.test(wanted)
			? exact
			: members.filter(
					(member) => ownerName(member.name ?? "").split(" ")[0] === wanted,
				);
	return matches.length === 1 ? (matches[0]!.userId ?? "") : "";
}

function prepareDocRows(rows: readonly DocTaskRow[]) {
	const order = dateOrderOf(rows.map(({ due }) => due ?? ""));
	return rows.map((row) => {
		const due = row.due ?? "";
		const day = readImportDate(due, order ?? "day", true);
		return {
			...row,
			dueDate:
				day && (order || day === readImportDate(due, "month", true)) ? day : "",
			ownerId: undefined as string | undefined,
		};
	});
}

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
	documentRows,
	openTask = !workspace,
	triggerRef,
	onClose,
}: {
	/** Open the new task's page; a workspace shows it in its Work tab instead. */
	openTask?: boolean;
	triggerRef?: RefObject<HTMLButtonElement | null>;
	/** The project the Work page is filtered to. */
	projectId?: string;
	/** The workspace whose Work tab the task should appear in, and its projects. */
	workspace?: { id: string; projects: { id: string; name: string }[] };
	initialTitle?: string;
	initialDescription?: string;
	sourceDocumentId?: string;
	documentRows?: DocTaskRow[];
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
	const activeMembers = useMemo(
		() =>
			members.data?.pages.flatMap((page) =>
				page.data.filter(
					(member) =>
						member.status === "active" &&
						member.userId &&
						(!member.kind || member.kind === "human"),
				),
			) ?? [],
		[members.data],
	);
	const people = useMemo(
		() => activeMemberOptions(activeMembers),
		[activeMembers],
	);
	const peopleStatus: PickerStatus = members.isError
		? "error"
		: members.isPending || members.hasNextPage
			? "loading"
			: "ready";
	const retryMembers = () =>
		void (members.isFetchNextPageError
			? members.fetchNextPage()
			: members.refetch());
	const [docRows, setDocRows] = useState(
		() => documentRows && prepareDocRows(documentRows),
	);
	const [undoing, setUndoing] = useState(false);
	const [open, setOpen] = useState(true);
	const close = () => setOpen(false);
	const ownerOf = (row: NonNullable<typeof docRows>[number]) => {
		if (!canAssign) return "";
		if (row.ownerId !== undefined)
			return people.some(({ value }) => value === row.ownerId)
				? row.ownerId
				: "";
		return peopleStatus === "ready"
			? clearOwner(row.owner ?? "", activeMembers)
			: "";
	};
	const editRow = (
		index: number,
		patch: Partial<NonNullable<typeof docRows>[number]>,
	) =>
		setDocRows((rows) =>
			rows?.map((row, i) => (i === index ? { ...row, ...patch } : row)),
		);
	const [assignee, setAssignee] = useState("");
	const assignedToTedi = assignee === tediAssignee;
	/** The tedi the person chose; null leaves the task to the default one. */
	const [tediId, setTediId] = useState<string | null>(null);
	const taskTedis = useTaskTedis(canAssign).data;
	const tediName = taskTediLabel(taskTedis, tediId, assignedToTedi);
	const unavailable =
		!!assignee &&
		(!canAssign ||
			(!assignedToTedi && !people.some((person) => person.value === assignee)));
	const [title, setTitle] = useState(initialTitle);
	/** A pasted list: every line becomes a task of its own. */
	const [list, setList] = useState<string>();
	const [importId] = useState(() => crypto.randomUUID());
	const lines = list === undefined ? [] : listLines(list);
	const listCount = docRows?.length ?? lines.length;
	const bulk = !!docRows || list !== undefined;
	const [description, setDescription] = useState(initialDescription);
	const [dueDate, setDueDate] = useState("");
	const [repeat, setRepeat] = useState(NO_REPEAT);
	const repeats = assignedToTedi || bulk ? null : chosenRepeat(repeat, dueDate);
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
		(docRows
			? docRows.every((row) => row.title.trim() !== "") &&
				(!canAssign ||
					peopleStatus !== "loading" ||
					!docRows.some((row) => row.owner))
			: list === undefined
				? title.trim() !== ""
				: lines.length > 0 &&
					lines.length <= TASK_LIST_MAX &&
					!assignedToTedi) &&
		!unavailable &&
		repeats !== undefined &&
		(first
			? canCreateProject && projectName.trim() !== ""
			: !!projectId || canFileInWorkspace);
	const takeBack = async (after?: () => void) => {
		setUndoing(true);
		try {
			toast.message(undoneText(await undoImport(importId)));
			after?.();
		} catch (error) {
			toast.error("The tasks could not be taken back", {
				description: errorMessage(error, "Try again."),
			});
		} finally {
			setUndoing(false);
			void queryClient.invalidateQueries({ queryKey: osQuery.workItems.key() });
		}
	};
	const [sends] = useState(sendKeys);
	const [projectSends] = useState(sendKeys);
	const create = useMutation({
		mutationFn: async (prepared: ImportRow[] | undefined) => {
			let target = projectId;
			if (first) {
				const name = projectName.trim();
				target = (await createNamedProject(name, projectSends)).id;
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
			if (bulk) {
				const { accepted } = await importTasks(
					{
						importId,
						name: prepared ? "Document tasks" : "Pasted list",
						sourceDocumentId: prepared ? sourceDocumentId : undefined,
						target: target
							? { projectId: target }
							: { workspaceId: workspace!.id },
					},
					prepared ??
						lines.map((line, index) => ({
							key: `list:${importId}:${index}`,
							title: line.slice(0, 500),
							...(description.trim()
								? { description: description.trim() }
								: {}),
							...(dueDate ? { dueDate } : {}),
							...(assignee ? { ownerId: assignee } : {}),
						})),
				);
				return { accepted };
			}
			const details = [
				description.trim(),
				sourceDocumentId &&
					`Source: [Open the document](/outputs/${encodeURIComponent(sourceDocumentId)})`,
			]
				.filter(Boolean)
				.join("\n\n");
			return osApi.workItems.create(
				sends.keyed({
					title: title.trim(),
					...(details ? { description: details } : {}),
					...(sourceDocumentId ? { sourceDocumentId } : {}),
					...(dueDate ? { dueDate } : {}),
					...(repeats ? { repeats } : {}),
					...(assignedToTedi
						? { executorReference: executorReference("tedi", tediId) }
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
				}),
			);
		},
		onSuccess: (result) => {
			void queryClient.invalidateQueries({ queryKey: osQuery.workItems.key() });
			close();
			if (workspace && projectId) rememberProject(workspace.id, projectId);
			if (!("accepted" in result)) {
				const open = () => void navigate({ href: `/work/items/${result.id}` });
				if (openTask) open();
				else {
					const id = `task:${result.id}`;
					toast.success("Task created", {
						id,
						actions: [
							{
								children: "Open task",
								onClick: () => {
									toast.dismiss(id);
									open();
								},
							},
						],
					});
				}
				return;
			}
			const id = `task-list:${importId}`;
			toast.success(
				`${listCount} ${listCount === 1 ? "task" : "tasks"} added`,
				{
					id,
					description: result.accepted
						? "They are ready to start."
						: "An owner or admin decides on them before work begins.",
					actions: [
						{
							children: "Undo",
							onClick: () => {
								toast.dismiss(id);
								void takeBack();
							},
						},
					],
				},
			);
		},
	});
	const retryDoc = !!docRows && create.isError;
	const busy = create.isPending || undoing;
	const locked = retryDoc || busy;
	const submitDoc = () =>
		docRows?.map((row, index) => ({
			key: `list:${importId}:${index}`,
			title: row.title.trim(),
			dueDate: row.dueDate || undefined,
			ownerId: ownerOf(row) || null,
		}));

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !locked) close();
			}}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent showCloseButton={!locked} finalFocus={triggerRef}>
				<form
					className="grid min-w-0 gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!busy && (retryDoc || ready))
							create.mutate(retryDoc ? create.variables : submitDoc());
					}}
				>
					<DialogHeader>
						<DialogTitle>
							{docRows ? "Review document tasks" : "New task"}
						</DialogTitle>
						<DialogDescription>
							{docRows
								? "Check each task before creating it. You can decide on any open owner later."
								: list !== undefined && canAssign
									? "The tasks are accepted right away, so work can begin."
									: canAssign
										? !openTask
											? "After creating the task, open it to accept it and start work."
											: "You can accept this task on the next page so work can begin."
										: "An owner or admin needs to accept this task before work can begin."}
						</DialogDescription>
					</DialogHeader>
					<fieldset disabled={locked} className="grid min-w-0 gap-4">
						{docRows ? (
							<div className="grid min-w-0 gap-3">
								{canAssign && peopleStatus !== "ready" && (
									<Text role="caption" tone="secondary">
										{peopleStatus === "loading"
											? "Checking member names…"
											: "Member names could not be checked. Open owners can be assigned later."}
									</Text>
								)}
								{docRows.map((row, index) => {
									const ownerId = ownerOf(row);
									const dueId = `document-task-due-${index}`;
									return (
										<div
											key={index}
											className="grid min-w-0 gap-2 rounded-lg border border-kumo-hairline p-3"
										>
											<Input
												label={`Task ${index + 1}`}
												value={row.title}
												maxLength={500}
												onChange={(event) =>
													editRow(index, { title: event.target.value })
												}
											/>
											<div className="grid min-w-0 gap-2 sm:grid-cols-2">
												<div className="grid min-w-0 content-start gap-1">
													{canAssign ? (
														<OperationPicker
															label={`Owner for task ${index + 1}`}
															options={[
																{ value: "", label: "Decide later" },
																...people,
															]}
															status={peopleStatus}
															onRetry={retryMembers}
															value={ownerId}
															onSelect={(value) =>
																editRow(index, { ownerId: value })
															}
														/>
													) : (
														<Text role="label">Owner · Decide later</Text>
													)}
													{!ownerId && row.owner && (
														<Text
															role="caption"
															tone="secondary"
															className="break-words"
														>
															In the document: {row.owner}
														</Text>
													)}
												</div>
												<div className="grid min-w-0 content-start gap-1">
													<Label htmlFor={dueId}>Due date</Label>
													<DateOnlyPicker
														id={dueId}
														aria-label={`Due date for task ${index + 1}`}
														value={row.dueDate}
														onChange={(value) =>
															editRow(index, { dueDate: value })
														}
														disabled={locked}
													/>
													{!row.dueDate && row.due && (
														<Text
															role="caption"
															tone="secondary"
															className="break-words"
														>
															In the document: {row.due}
														</Text>
													)}
												</div>
											</div>
										</div>
									);
								})}
							</div>
						) : (
							<>
								{list === undefined ? (
									<Input
										autoFocus
										label="What needs doing?"
										maxLength={500}
										onChange={(event) => setTitle(event.target.value)}
										onPaste={(event) => {
											const text = event.clipboardData.getData("text/plain");
											if (
												sourceDocumentId ||
												title ||
												listLines(text).length < 2
											)
												return;
											event.preventDefault();
											setList(text);
											if (assignedToTedi) setAssignee("");
										}}
										value={title}
									/>
								) : (
									<div className="grid gap-1">
										<Textarea
											autoFocus
											label="One task per line"
											className="max-h-60"
											onChange={(event) => setList(event.target.value)}
											value={list}
										/>
										<Text role="label" tone="secondary" aria-live="polite">
											{lines.length > TASK_LIST_MAX
												? `A list can hold ${TASK_LIST_MAX} tasks. Use Import tasks on the Work page for more.`
												: `${lines.length === 1 ? "1 task" : `${lines.length} tasks`}. The details, person and date below go on each.`}
										</Text>
										<Button
											type="button"
											size="sm"
											variant="ghost"
											className="justify-self-start"
											onClick={() => {
												const [first = "", ...rest] = lines;
												setTitle(first.slice(0, 500));
												setDescription((text) =>
													[rest.map((line) => `- ${line}`).join("\n"), text]
														.filter(Boolean)
														.join("\n\n")
														.slice(0, 10_000),
												);
												setList(undefined);
											}}
										>
											Make it one task
										</Button>
									</div>
								)}
								<Textarea
									label="Details (optional)"
									maxLength={10_000}
									onChange={(event) => setDescription(event.target.value)}
									placeholder="What the result should look like, and anything to know first."
									value={description}
								/>
								{sourceDocumentId ? (
									<Text role="caption" tone="secondary">
										The task links back to this document.
									</Text>
								) : null}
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
													...(list === undefined && tediDoesTasks()
														? [{ value: tediAssignee, label: tediName }]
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
														: "You’ll keep ownership. Once you accept the task, the tedi below does it in the cloud. It uses your credits."
													: assignee
														? "This person will own the task and can start once it’s accepted."
														: isLocalSession()
															? "You can also choose who does it after you create it."
															: "Choose a tedi or a teammate to do the task, or decide after you create it."}
											</Text>
											{assignedToTedi && !isLocalSession() ? (
												<TaskTediChoice tediId={tediId} onChange={setTediId} />
											) : null}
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
								{list !== undefined ? null : assignedToTedi ? (
									<Text role="label" tone="secondary">
										{isLocalSession()
											? "Tedi does this task once."
											: `${tediName} does this task once. When it’s done, you can make it repeat from its page.`}
									</Text>
								) : (
									<TaskRepeatField
										choice={repeat}
										dueDate={dueDate}
										disabled={create.isPending}
										onChange={setRepeat}
									/>
								)}
							</>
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
								Your organization has no project yet, and a task needs one. Ask
								an owner or admin to add the first.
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
										...shown.map(({ id, name }) => ({
											value: id,
											label: name,
										})),
									]}
									selectedLabel={
										pickedLabel ??
										listed.find((project) => project.id === projectId)?.name
									}
									value={projectId ?? (canFileInWorkspace ? "workspace" : "")}
								/>
							</div>
						)}
					</fieldset>
					{create.isError ? (
						<div role="alert">
							<Text role="label" tone="error">
								{errorMessage(
									create.error,
									"The task could not be created. Try again.",
								)}
							</Text>
						</div>
					) : null}
					<DialogFooter>
						<Button
							disabled={busy}
							onClick={() => (retryDoc ? void takeBack(close) : close())}
							type="button"
							variant="outline"
						>
							{retryDoc ? "Undo import" : "Cancel"}
						</Button>
						<Button
							disabled={busy || (!ready && !retryDoc)}
							loading={create.isPending}
							type="submit"
						>
							{retryDoc
								? "Retry import"
								: bulk
									? `Create ${listCount} ${listCount === 1 ? "task" : "tasks"}`
									: "Create task"}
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
	draft,
	onClose,
}: {
	workspaceId: string;
	outputId: string;
	draft: DocTaskDraft;
	onClose: () => void;
}) {
	return (
		<WorkspaceTaskDialog
			workspaceId={workspaceId}
			{...("rows" in draft
				? { documentRows: draft.rows }
				: { initialTitle: draft.title })}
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
	initialTitle?: string;
	documentRows?: DocTaskRow[];
	initialDescription?: string;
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
