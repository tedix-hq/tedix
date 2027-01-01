import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	ImportedTaskCommentSchema,
	TASK_IMPORT_COMMENTS_MAX,
	TASK_IMPORT_MAX,
} from "@tedix/api-contract/schemas/work-item-import";
import {
	type DateOrder,
	dateOrderOf,
	groupImportedTasks,
	type ImportColumn,
	type ImportedTask,
	importedTasks,
	importToolName,
	type ImportTable,
	matchMember,
	readPastedTasks,
	readTaskFile,
} from "@tedix/api-contract/utils/task-import";
import { useMemo, useRef, useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { ImportedTaskComment } from "@/components/imported-task-comment";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Radio } from "@/components/kumo/radio";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { OperationPicker } from "@/components/operation-picker";
import { activeMemberOptions } from "@/components/work-form-pickers";
import { createNamedProject } from "@/components/work-home-project-picker";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { sendKeys } from "@/lib/send-key";
import { osApi } from "@/lib/api";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { undoImport, undoneText } from "@/lib/task-import-run";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { absoluteDate } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { workDate } from "@/lib/work-detail";

const NEW_PROJECT = "new";
const PASTED = "Pasted tasks";
const PREVIEW_ROWS = 5;
const FILE_MAX_BYTES = 10 * 1024 * 1024;

const COLUMN_LABELS: Record<ImportColumn, string> = {
	title: "Task",
	description: "Details",
	due: "Due date",
	start: "Start date",
	person: "Person",
	email: "Person’s email",
	priority: "Priority",
	status: "Source list or status",
	labels: "Source labels",
	comments: "Comment history",
	commentAuthor: "Comment author",
	commentDate: "Comment date",
	finished: "Finished when filled or “true”",
	id: "ID in the other tool",
	note: "Add to the details",
	skip: "Leave out",
};
type Priority = NonNullable<ImportedTask["priority"]>;
const LABEL_DESTINATIONS: Record<Priority | "details", string> = {
	details: "Keep in Details",
	urgent: "Urgent priority",
	high: "High priority",
	normal: "Normal priority",
	low: "Low priority",
};
/** Several columns can go to the details, say "finished" or be left out. */
const SHARED_COLUMNS: readonly ImportColumn[] = ["note", "skip", "finished"];

const count = (total: number, one: string, many = `${one}s`) =>
	`${total} ${total === 1 ? one : many}`;

type Source = { name: string; table: ImportTable };

/** Brings tasks in from a file or pasted rows: choose, check, bring in. */
export function TaskImportDialog({
	projectId: initialProjectId,
	onClose,
}: {
	projectId?: string;
	onClose: () => void;
}) {
	const [source, setSource] = useState<Source>();
	const [busy, setBusy] = useState(false);
	const [added, setAdded] = useState(false);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
		>
			<DialogContent size="lg" showCloseButton={!busy}>
				<DialogHeader>
					<DialogTitle>Import tasks</DialogTitle>
					<DialogDescription>
						{source
							? added
								? "The import is finished."
								: "Check what comes in. Nothing is added until you say so."
							: "Bring your tasks from Trello, Asana, Linear, Notion or a spreadsheet. Export them there as a CSV file first."}
					</DialogDescription>
				</DialogHeader>
				{source ? (
					<CheckStep
						key={source.name}
						source={source}
						initialProjectId={initialProjectId}
						onBusy={setBusy}
						onAdded={() => setAdded(true)}
						onBack={() => setSource(undefined)}
						onClose={onClose}
					/>
				) : (
					<ChooseStep onChosen={setSource} onBusy={setBusy} onClose={onClose} />
				)}
			</DialogContent>
		</Dialog>
	);
}

function ChooseStep({
	onChosen,
	onBusy,
	onClose,
}: {
	onChosen: (source: Source) => void;
	onBusy: (busy: boolean) => void;
	onClose: () => void;
}) {
	const input = useRef<HTMLInputElement>(null);
	const [text, setText] = useState("");
	const [failure, setFailure] = useState("");
	function open(name: string, table: ImportTable) {
		if (table.rows.length === 0)
			setFailure("No tasks were found. The first row must name the columns.");
		else if (table.rows.length > TASK_IMPORT_MAX)
			setFailure(
				`This list has more than ${TASK_IMPORT_MAX} rows. Split it into smaller files.`,
			);
		else onChosen({ name, table });
	}
	async function read(file: File) {
		setFailure("");
		try {
			if (file.size > FILE_MAX_BYTES)
				throw new Error("Choose a file up to 10 MB.");
			open(
				file.name,
				await readTaskFile(file.name, new Uint8Array(await file.arrayBuffer())),
			);
		} catch (error) {
			setFailure(errorMessage(error, "This file could not be read."));
		}
	}
	return (
		<>
			<div className="grid justify-items-start gap-1">
				<Button variant="outline" onClick={() => input.current?.click()}>
					Choose a file
				</Button>
				<Text role="label" tone="secondary">
					CSV or Excel. Trello’s free plan exports only JSON, and that works
					too.
				</Text>
				<input
					ref={input}
					type="file"
					accept=".csv,.tsv,.txt,.xlsx,.json,text/csv"
					className="hidden"
					aria-label="File with tasks"
					onChange={(event) => {
						const file = event.currentTarget.files?.[0];
						event.currentTarget.value = "";
						if (file) void read(file);
					}}
				/>
			</div>
			<Textarea
				label="Or paste your tasks"
				description="Rows copied from a spreadsheet with their headings, or one task per line."
				className="max-h-60"
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
			{failure ? (
				<Alert variant="destructive">
					<AlertDescription>{failure}</AlertDescription>
				</Alert>
			) : null}
			<RecentImports onBusy={onBusy} />
			<DialogFooter>
				<Button variant="outline" onClick={onClose}>
					Cancel
				</Button>
				<Button
					disabled={!text.trim()}
					onClick={() => {
						setFailure("");
						open(PASTED, readPastedTasks(text));
					}}
				>
					Continue
				</Button>
			</DialogFooter>
		</>
	);
}

/** Lists change in several places, so everything about tasks reads again. */
function useUndoImport(onBusy: (busy: boolean) => void) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: undoImport,
		onMutate: () => onBusy(true),
		onSettled: () => {
			onBusy(false);
			void client.invalidateQueries({ queryKey: osQueryKeys.projects() });
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});
}

function RecentImports({ onBusy }: { onBusy: (busy: boolean) => void }) {
	const recent = useQuery(osQuery.workItems.listTaskImports.queryOptions({}));
	const undo = useUndoImport(onBusy);
	const [asked, setAsked] = useState<string>();
	const imports = recent.data?.imports ?? [];
	if (!imports.length && !undo.data) return null;
	return (
		<section aria-label="Earlier imports" className="grid gap-1">
			<Text as="h3" role="body" weight="medium" className="m-0">
				Earlier imports
			</Text>
			<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
				{imports.map((entry) => (
					<li
						key={entry.importId}
						className="flex flex-wrap items-center justify-between gap-2 py-2"
					>
						<div className="min-w-0">
							<Text as="p" role="body" className="m-0 wrap-anywhere">
								{plainName(entry.name)}
							</Text>
							<Text as="p" role="label" tone="secondary" className="m-0">
								{count(entry.total, "task")} · {absoluteDate(entry.createdAt)}
							</Text>
						</div>
						{entry.open === 0 ? null : asked === entry.importId ? (
							<Button
								size="sm"
								variant="destructive"
								loading={undo.isPending}
								onClick={() => undo.mutate(entry.importId)}
							>
								Take back {count(entry.open, "task")}
							</Button>
						) : (
							<Button
								size="sm"
								variant="outline"
								disabled={undo.isPending}
								aria-label={`Undo ${plainName(entry.name)}`}
								onClick={() => setAsked(entry.importId)}
							>
								Undo
							</Button>
						)}
					</li>
				))}
			</ul>
			<Text role="label" tone="secondary" aria-live="polite">
				{undo.isError
					? errorMessage(undo.error, "The import could not be undone.")
					: undo.data
						? undoneText(undo.data)
						: null}
			</Text>
		</section>
	);
}

/** The file's name without its ending and the code Notion puts behind it. */
const plainName = (file: string) =>
	file
		.replace(/\.(csv|tsv|txt|json|xlsx?)$/i, "")
		.replace(/[ _-][0-9a-f]{32}(_all)?$/i, "");

function CheckStep({
	source,
	initialProjectId,
	onBusy,
	onAdded,
	onBack,
	onClose,
}: {
	source: Source;
	initialProjectId?: string;
	onBusy: (busy: boolean) => void;
	onAdded: () => void;
	onBack: () => void;
	onClose: () => void;
}) {
	const client = useQueryClient();
	const { authority, organization } = useOsOperationalContext().data ?? {};
	const decides = authority?.role === "owner" || authority?.role === "admin";
	const canCreateProject = useCanManageTedis();
	const [importId] = useState(() => crypto.randomUUID());
	const [projectSends] = useState(sendKeys);
	const [columns, setColumns] = useState(source.table.columns);
	const table = useMemo(
		() => ({ ...source.table, columns }),
		[source.table, columns],
	);

	const dates = useMemo(
		() =>
			dateOrderOf(
				table.rows.flatMap((row) =>
					columns.flatMap((column, index) =>
						column === "due" || column === "start" ? [row[index] ?? ""] : [],
					),
				),
			),
		[table, columns],
	);
	const [chosenOrder, setChosenOrder] = useState<DateOrder>();
	const read = useMemo(
		() => importedTasks(table, dates ?? chosenOrder ?? "day"),
		[table, dates, chosenOrder],
	);
	const groups = useMemo(
		() => groupImportedTasks(table, read.tasks),
		[table, read],
	);
	const repeats = groups.filter(({ rows }) => rows.length > 1);
	const repeatedRows = repeats.reduce(
		(total, { rows, versions }) => total + rows.length - versions.length,
		0,
	);
	const keys = groups
		.filter(({ versions }) => versions.some((task) => !task.finished))
		.map(({ key }) => key);
	const known = useQuery({
		...osQuery.workItems.findImportedTasks.queryOptions({
			input: { importId, keys },
		}),
		enabled: keys.length > 0,
		staleTime: 0,
	});
	const knownKeys = useMemo(() => new Set(known.data?.known), [known.data]);
	const [again, setAgain] = useState(false);
	const [choices, setChoices] = useState<Record<string, string>>({});
	const incoming = groups.filter(({ key }) => again || !knownKeys.has(key));
	const conflicts = incoming.filter(({ versions }) => versions.length > 1);
	const unresolved = conflicts.some(({ key }) => choices[key] === undefined);
	const selected = incoming.flatMap(({ key, versions }) => {
		const task =
			versions.length === 1
				? versions[0]
				: versions.find(({ row }) => String(row) === choices[key]);
		return task ? [{ ...task, key }] : [];
	});
	const selectedOpen = selected.filter((task) => !task.finished);
	const finished = selected.length - selectedOpen.length;

	const memberPages = useInfiniteQuery({
		...memberDirectoryQueryOptions(organization?.id ?? "", "active"),
		enabled: decides && !!organization?.id,
	});
	useLoadRemainingPages({
		...memberPages,
		hasNextPage: decides && memberPages.hasNextPage,
	});
	const members = useMemo(
		() =>
			(memberPages.data?.pages ?? [])
				.flatMap((page) => page.data)
				.filter((member) => !member.kind || member.kind === "human"),
		[memberPages.data],
	);
	const [people, setPeople] = useState<Record<string, string>>({});
	const names = [
		...new Set(selectedOpen.map((task) => task.person).filter(Boolean)),
	];
	const ownerOf = (person: string) =>
		person && decides
			? (people[person] ?? matchMember(person, members)?.userId ?? "")
			: "";

	const projects = useQuery(
		osQuery.projects.list.queryOptions({
			input: { limit: 100, status: "active" as const },
		}),
	);
	const [search, setSearch] = useState("");
	const found = useQuery({
		...osQuery.projects.list.queryOptions({
			input: { limit: 100, status: "active" as const, search: search.trim() },
		}),
		enabled: search.trim() !== "",
	});
	const listed = projects.data?.data ?? [];
	const shownProjects = search.trim() ? (found.data?.data ?? []) : listed;
	const [picked, setPicked] = useState(
		initialProjectId ? { id: initialProjectId, name: "" } : undefined,
	);
	const [projectName, setProjectName] = useState(
		source.name === PASTED
			? ""
			: plainName(source.name).replace(/[_-]+/g, " ").trim(),
	);

	// The same board a second time goes where the first import went.
	const sameName = listed.find(
		({ name }) =>
			name.trim().toLowerCase() === projectName.trim().toLowerCase(),
	);
	const wantsNew =
		projects.isSuccess &&
		canCreateProject &&
		(listed.length === 0 || (source.name !== PASTED && !sameName));
	const project =
		picked?.id ?? (wantsNew ? NEW_PROJECT : (sameName ?? listed[0])?.id);

	const lists = [
		...new Set(selectedOpen.map(({ list }) => list).filter(Boolean)),
	];
	const labels = [...new Set(selectedOpen.flatMap(({ labels }) => labels))];
	const groupsQuery = useInfiniteQuery({
		...osQuery.workItems.listCases.infiniteOptions({
			input: (cursor: { at: string; id: string } | undefined) => ({
				projectId: project,
				stages: ["investigating", "planning", "executing", "monitoring"],
				limit: 100,
				cursor,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextCursor ?? undefined,
		}),
		enabled:
			decides && !!project && project !== NEW_PROJECT && lists.length > 0,
	});
	useLoadRemainingPages(groupsQuery);
	const groupNames = new Map(
		groupsQuery.data?.pages.flatMap(({ data }) =>
			data.map(({ id, title }) => [id, title] as const),
		),
	);
	const [groupChoices, setGroupChoices] = useState(new Map<string, string>());
	const [priorityChoices, setPriorityChoices] = useState(
		new Map<string, Priority>(),
	);
	const groupKey = (list: string) => JSON.stringify([project, list]);
	const listMappings = new Map<string, string>();
	for (const list of lists) {
		const chosen = groupChoices.get(groupKey(list));
		if (chosen && groupNames.has(chosen)) listMappings.set(list, chosen);
	}
	const mappedByRow = new Map(
		importedTasks(table, dates ?? chosenOrder ?? "day", {
			groups: listMappings,
			priorities: priorityChoices,
		}).tasks.map((task) => [task.row, task]),
	);
	const adding = selectedOpen.map(({ row, key }) => ({
		...mappedByRow.get(row)!,
		key,
	}));
	const fieldsInDetails = [
		...new Set(adding.flatMap(({ detailFields }) => detailFields)),
	];
	const commentCount = adding.reduce(
		(total, { comments }) => total + comments.length,
		0,
	);
	const invalidComments = adding.find(
		({ comments }) =>
			comments.length > TASK_IMPORT_COMMENTS_MAX ||
			comments.some(
				(comment) => !ImportedTaskCommentSchema.safeParse(comment).success,
			),
	);

	const [showAll, setShowAll] = useState(false);
	const add = useMutation({
		mutationFn: async () => {
			onBusy(true);
			let target = project!;
			if (target === NEW_PROJECT) {
				const name = projectName.trim();
				target = (await createNamedProject(name, projectSends, importId)).id;
				// A second try after a failure uses the project that now exists.
				setPicked({ id: target, name });
			}
			const { results, accepted } = await osApi.workItems.importTasks({
				importId,
				name: source.name.slice(0, 200),
				projectId: target,
				matchPreview: true,
				tasks: adding.map((task) => ({
					key: again ? `${task.key}@${importId}` : task.key,
					title: task.title,
					...(task.description ? { description: task.description } : {}),
					...(task.dueDate ? { dueDate: task.dueDate } : {}),
					...(task.startDate ? { startDate: task.startDate } : {}),
					...(task.priority ? { priority: task.priority } : {}),
					...(task.groupId ? { groupId: task.groupId } : {}),
					...(task.comments.length ? { comments: task.comments } : {}),
					...(ownerOf(task.person) ? { ownerId: ownerOf(task.person) } : {}),
				})),
			});
			const added = results.filter(({ status }) => status === "added").length;
			return { added, accepted, projectId: target };
		},
		onSuccess: onAdded,
		onSettled: () => {
			onBusy(false);
			void client.invalidateQueries({ queryKey: osQueryKeys.projects() });
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});
	const undo = useUndoImport(onBusy);

	if (add.data)
		return (
			<>
				<div role="status" className="grid gap-2">
					<Text as="p" role="body" className="m-0">
						{undo.data
							? undoneText(undo.data)
							: `${count(add.data.added, "task")} added.`}
					</Text>
					{undo.data ? null : (
						<Text as="p" role="label" tone="secondary" className="m-0">
							{add.data.accepted
								? "They are ready to start. Everyone finds their own under Work; nobody gets a message for each one."
								: "An owner or admin decides on them before work begins."}
						</Text>
					)}
					{undo.isError ? (
						<Text role="label" tone="error">
							{errorMessage(undo.error, "The import could not be undone.")}
						</Text>
					) : null}
				</div>
				<DialogFooter>
					{undo.data || !add.data.added ? null : (
						<Button
							variant="outline"
							loading={undo.isPending}
							onClick={() => undo.mutate(importId)}
						>
							Undo import
						</Button>
					)}
					{undo.data ? null : (
						<Link
							href={`/work?tab=${add.data.accepted ? "in-progress" : "planned"}&project=${add.data.projectId}`}
							onClick={onClose}
						>
							Show the tasks
						</Link>
					)}
					<Button disabled={undo.isPending} onClick={onClose}>
						Done
					</Button>
				</DialogFooter>
			</>
		);

	const hasTitle = columns.includes("title");
	const ready =
		hasTitle &&
		!unresolved &&
		adding.length > 0 &&
		(!known.isFetching || again) &&
		!known.isError &&
		!invalidComments &&
		(dates !== null || chosenOrder !== undefined) &&
		(!decides ||
			!names.length ||
			(memberPages.isSuccess && !memberPages.hasNextPage)) &&
		!!project &&
		(project !== NEW_PROJECT || projectName.trim() !== "");
	const left = [
		finished > 0 && `${count(finished, "finished task")} left out`,
		knownKeys.size > 0 && !again && `${knownKeys.size} already here`,
		read.untitled > 0 && `${count(read.untitled, "row")} without a name`,
	].filter(Boolean);
	const example = (index: number) =>
		table.rows.find((row) => row[index]?.trim())?.[index]?.trim() ?? "";
	const memberOptions = activeMemberOptions(members);
	const shown = showAll ? adding : adding.slice(0, PREVIEW_ROWS);
	return (
		<>
			<div aria-live="polite" className="grid gap-1">
				<Text as="p" role="body" weight="medium" className="m-0">
					{adding.length > 0
						? `${count(adding.length, "task")} to add from ${table.tool === "sheet" ? source.name : importToolName(table.tool)}`
						: known.isFetching
							? "Looking for tasks that are already here…"
							: "No new tasks to add"}
				</Text>
				{left.length ? (
					<Text as="p" role="label" tone="secondary" className="m-0">
						{left.join(" · ")}
					</Text>
				) : null}
			</div>
			{known.isError ? (
				<LoadError
					error={known.error}
					onRetry={() => void known.refetch()}
					retrying={known.isFetching}
					title="Could not check for tasks that are already here"
				/>
			) : null}
			{knownKeys.size > 0 ? (
				<Checkbox
					label={`Add the ${knownKeys.size} that are already here a second time`}
					checked={again}
					disabled={add.isPending}
					onCheckedChange={setAgain}
				/>
			) : null}
			<fieldset disabled={add.isPending} className="grid min-w-0 gap-4">
				{repeats.length ? (
					<Collapsible>
						<CollapsibleDefaultTrigger>
							{repeatedRows
								? `${count(repeatedRows, "repeated row")} left out`
								: "Rows with the same task ID"}
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<ul className="m-0 grid gap-1 ps-5 type-tedix-label">
								{repeats.map(({ key, rows, versions }) => (
									<li key={key} className="wrap-anywhere">
										{versions[0]!.title}: task rows{" "}
										{rows.map((row) => row + 1).join(", ")}
										{versions.length > 1 ? " · different versions" : null}
									</li>
								))}
							</ul>
						</CollapsibleDefaultContent>
					</Collapsible>
				) : null}
				{conflicts.length ? (
					<section aria-label="Conflicting rows" className="grid min-w-0 gap-3">
						<Text as="p" role="body" className="m-0">
							Rows with the same task ID disagree. Choose a version or leave the
							task out.
						</Text>
						{conflicts.map(({ key, versions }) => (
							<Radio.Group<string>
								key={key}
								legend={`Which version of “${versions[0]!.title}” should come in?`}
								value={choices[key] ?? ""}
								disabled={add.isPending}
								onValueChange={(value) =>
									setChoices((current) => ({ ...current, [key]: value }))
								}
							>
								{versions.map((task) => (
									<Radio.Item
										key={task.row}
										value={String(task.row)}
										label={<ConflictVersion task={task} />}
									/>
								))}
								<Radio.Item value="skip" label="Leave this task out" />
							</Radio.Group>
						))}
					</section>
				) : null}
				<div className="grid gap-2">
					<Text as="span" role="body" weight="medium">
						Project
					</Text>
					{projects.isError ? (
						<LoadError
							error={projects.error}
							onRetry={() => void projects.refetch()}
							retrying={projects.isFetching}
							title="Projects could not be loaded"
						/>
					) : (
						<OperationPicker
							label="Project"
							status={projects.isPending ? "loading" : "ready"}
							onSearch={
								projects.data?.pagination.hasMore ? setSearch : undefined
							}
							options={[
								...(canCreateProject
									? [{ value: NEW_PROJECT, label: "New project" }]
									: []),
								...shownProjects.map(({ id, name }) => ({
									value: id,
									label: name,
								})),
							]}
							value={project ?? ""}
							selectedLabel={
								listed.find(({ id }) => id === project)?.name ?? picked?.name
							}
							onSelect={(id) =>
								setPicked({
									id,
									name: shownProjects.find((row) => row.id === id)?.name ?? "",
								})
							}
						/>
					)}
					{project === NEW_PROJECT ? (
						<Input
							label="Project name"
							maxLength={200}
							value={projectName}
							onChange={(event) => setProjectName(event.target.value)}
						/>
					) : null}
					{projects.isSuccess && !listed.length && !canCreateProject ? (
						<Text role="label" tone="secondary">
							Your organization has no project yet. Ask an owner or admin to add
							the first.
						</Text>
					) : null}
				</div>
				{lists.length > 0 ? (
					<section aria-label="Source lists" className="grid min-w-0 gap-2">
						<Text as="h3" role="body" weight="medium" className="m-0">
							Source lists
						</Text>
						<Text role="label" tone="secondary">
							Map lists to existing Work groups in this project. This won’t
							start tasks or send them for review.
						</Text>
						{groupsQuery.isError ? (
							<LoadError
								error={groupsQuery.error}
								title="Work groups could not be loaded"
								onRetry={() => void groupsQuery.refetch()}
								retrying={groupsQuery.isFetching}
							/>
						) : null}
						{groupNames.size ? (
							lists.map((list) => (
								<KumoSelect<string>
									key={list}
									label={`List: ${list}`}
									items={[
										{ value: "details", label: "Keep in Details" },
										...[...groupNames].map(([value, label]) => ({
											value,
											label,
										})),
									]}
									value={listMappings.get(list) ?? "details"}
									onValueChange={(value) =>
										setGroupChoices((current) =>
											new Map(current).set(groupKey(list), value ?? "details"),
										)
									}
								/>
							))
						) : (
							<Text role="label" tone="secondary">
								{groupsQuery.isFetching
									? "Loading Work groups…"
									: "These lists stay in Details unless you choose a project with open Work groups you can use."}
							</Text>
						)}
					</section>
				) : null}
				{labels.length > 0 ? (
					<Collapsible defaultOpen>
						<CollapsibleDefaultTrigger>
							Source labels ({labels.length})
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="grid min-w-0 gap-3">
								<Text role="label" tone="secondary">
									Map labels to Priority or keep them in Details. A Priority
									column takes precedence; otherwise the highest mapped priority
									wins.
								</Text>
								{labels.map((label) => (
									<KumoSelect<Priority | "details">
										key={label}
										label={`Label: ${label}`}
										items={LABEL_DESTINATIONS}
										value={priorityChoices.get(label) ?? "details"}
										onValueChange={(value) =>
											setPriorityChoices((current) => {
												const next = new Map(current);
												if (value && value !== "details")
													next.set(label, value);
												else next.delete(label);
												return next;
											})
										}
									/>
								))}
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>
				) : null}
				{dates === null ? (
					<KumoSelect<DateOrder>
						label="How are the dates written?"
						description="The file’s dates can be read both ways."
						value={chosenOrder ?? null}
						placeholder="Choose one"
						items={[
							{ value: "day", label: "Day first: 03/04 is 3 April" },
							{ value: "month", label: "Month first: 03/04 is 4 March" },
						]}
						onValueChange={(order) => {
							if (!order) return;
							setChoices({});
							setChosenOrder(order);
						}}
					/>
				) : null}
				{names.length > 0 ? (
					decides ? (
						<section aria-label="People" className="grid gap-2">
							<Text as="h3" role="body" weight="medium" className="m-0">
								People
							</Text>
							{names.map((name) => (
								<div
									key={name}
									className="flex flex-wrap items-center justify-between gap-2"
								>
									<Text as="span" role="body" className="min-w-0 wrap-anywhere">
										{name}
									</Text>
									<OperationPicker
										label={`Who is ${name}?`}
										options={[
											{ value: "", label: "Not here yet: give to me" },
											...memberOptions,
										]}
										status={
											memberPages.isError
												? "error"
												: memberPages.isPending || memberPages.hasNextPage
													? "loading"
													: "ready"
										}
										onRetry={() => void memberPages.refetch()}
										value={ownerOf(name)}
										onSelect={(id) =>
											setPeople((current) => ({ ...current, [name]: id }))
										}
									/>
								</div>
							))}
							<Text role="label" tone="secondary">
								The name stays in the task’s details, so you can hand it over
								once that person has joined.
							</Text>
						</section>
					) : (
						<Text role="label" tone="secondary">
							The tasks come in under your name. Who had them before stays in
							the details, and an owner or admin can hand them over.
						</Text>
					)
				) : null}
				<Collapsible defaultOpen={!hasTitle}>
					<CollapsibleDefaultTrigger>
						Columns ({table.headers.length})
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<ul className="m-0 grid list-none gap-3 p-0">
							{table.headers.map((header, index) => (
								<li key={`${index}:${header}`} className="min-w-0">
									<KumoSelect<ImportColumn>
										label={header}
										description={example(index).slice(0, 80) || "Empty"}
										value={columns[index]!}
										items={COLUMN_LABELS}
										onValueChange={(column) => {
											if (!column) return;
											setChoices({});
											setColumns((current) =>
												current.map((other, position) =>
													position === index
														? column
														: other === column &&
															  !SHARED_COLUMNS.includes(column)
															? "note"
															: other,
												),
											);
										}}
									/>
								</li>
							))}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
			</fieldset>
			{!hasTitle ? (
				<Alert variant="destructive">
					<AlertDescription>
						Choose the column that holds the task’s name.
					</AlertDescription>
				</Alert>
			) : null}
			{read.unreadableDates > 0 ? (
				<Text role="label" tone="warning">
					{count(read.unreadableDates, "date")} could not be read. The text
					stays in the task’s details.
				</Text>
			) : null}
			{fieldsInDetails.length > 0 ? (
				<Text
					as="p"
					role="label"
					tone="secondary"
					className="m-0 wrap-anywhere"
				>
					Kept as text in Details: {fieldsInDetails.join(", ")}.
				</Text>
			) : null}
			{commentCount > 0 ? (
				<Text role="label" tone="secondary">
					{count(commentCount, "comment")} will go into task activity with the
					exported author and date when available. No one is notified.
				</Text>
			) : null}
			{invalidComments ? (
				<Alert variant="destructive">
					<AlertDescription>
						The comment history for “{invalidComments.title}” exceeds the import
						limits. Shorten the export or map that column to Details before
						saving.
					</AlertDescription>
				</Alert>
			) : null}
			{shown.length ? (
				<section aria-label="Preview" className="grid gap-1">
					<Text as="h3" role="body" weight="medium" className="m-0">
						Preview
					</Text>
					<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
						{shown.map((task) => {
							const owner = ownerOf(task.person);
							return (
								<li key={task.row} className="min-w-0 py-2">
									<Text as="p" role="body" className="m-0 wrap-anywhere">
										{task.title}
									</Text>
									<Text as="p" role="label" tone="secondary" className="m-0">
										{[
											owner
												? memberOptions.find(({ value }) => value === owner)
														?.label
												: "You",
											task.dueDate && `Due ${workDate(task.dueDate)}`,
											task.priority && LABEL_DESTINATIONS[task.priority],
											task.groupId &&
												`Work group: ${groupNames.get(task.groupId)}`,
										]
											.filter(Boolean)
											.join(" · ")}
									</Text>
									{task.comments.length > 0 ? (
										<Collapsible>
											<CollapsibleDefaultTrigger>
												{count(task.comments.length, "imported comment")}
											</CollapsibleDefaultTrigger>
											<CollapsibleDefaultContent>
												<ol className="m-0 grid list-none gap-3 p-0">
													{task.comments.map((comment, index) => (
														<li key={index}>
															<ImportedTaskComment {...comment} />
														</li>
													))}
												</ol>
											</CollapsibleDefaultContent>
										</Collapsible>
									) : null}
									{task.description ? (
										<Collapsible>
											<CollapsibleDefaultTrigger>
												Task details
												<span className="sr-only"> for {task.title}</span>
											</CollapsibleDefaultTrigger>
											<CollapsibleDefaultContent>
												<Text
													as="p"
													role="body"
													className="m-0 whitespace-pre-wrap wrap-anywhere"
												>
													{task.description}
												</Text>
											</CollapsibleDefaultContent>
										</Collapsible>
									) : null}
								</li>
							);
						})}
					</ul>
					{adding.length > shown.length ? (
						<Button
							size="sm"
							variant="ghost"
							className="justify-self-start"
							onClick={() => setShowAll(true)}
						>
							Show all {adding.length}
						</Button>
					) : null}
				</section>
			) : null}
			{add.isError ? (
				<Alert variant="destructive">
					<AlertDescription>
						{errorMessage(add.error, "The tasks could not be added.")}
						{isConflictError(add.error)
							? null
							: " Try again to finish this import without adding tasks twice."}
					</AlertDescription>
				</Alert>
			) : null}
			<DialogFooter>
				<Button variant="outline" disabled={add.isPending} onClick={onBack}>
					Back
				</Button>
				<Button
					disabled={!ready}
					loading={add.isPending}
					onClick={() => add.mutate()}
				>
					{adding.length > 0 ? `Add ${count(adding.length, "task")}` : "Add"}
				</Button>
			</DialogFooter>
		</>
	);
}

function ConflictVersion({ task }: { task: ImportedTask }) {
	const details = [
		task.finished && "Finished · will be left out",
		task.person && `Person: ${task.person}`,
		task.startDate && `Starts ${workDate(task.startDate)}`,
		task.dueDate && `Due ${workDate(task.dueDate)}`,
		task.priority && `Priority: ${task.priority}`,
	].filter(Boolean);
	return (
		<span className="grid min-w-0 gap-1 wrap-anywhere">
			<span>
				Task row {task.row + 1}: {task.title}
			</span>
			{details.length ? (
				<span className="type-tedix-label text-kumo-subtle">
					{details.join(" · ")}
				</span>
			) : null}
			{task.description ? (
				<span className="whitespace-pre-wrap type-tedix-label text-kumo-subtle">
					{task.description}
				</span>
			) : null}
			{task.comments.map(({ body, author, date }, index) => (
				<span
					key={index}
					className="whitespace-pre-wrap type-tedix-label text-kumo-subtle"
				>
					{["Imported comment", author, date].filter(Boolean).join(" · ")}:{" "}
					{body}
				</span>
			))}
		</span>
	);
}
