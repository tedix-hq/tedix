import {
	useInfiniteQuery,
	useMutation,
	useQueries,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { projectListPagesQueryOptions } from "@/lib/query-options/projects";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	applyBulkChange,
	type Batch,
	type BulkAction,
	type BulkDestination,
	type BulkFailure,
	type BulkTask,
	bulkSkipReason,
	bulkUnchanged,
	taskSize,
	undoBulkChange,
} from "@/lib/work-bulk-change";
import { workCalendarDay } from "@/lib/work-detail";
import { workOwnerName } from "@/lib/work-display";
import { usePrincipalOptions } from "./work-form-pickers";
import { useWorkPrincipalNames } from "./work-operations-hooks";
import { Picker } from "./workspace-work-pickers";
import { dateLabel, label } from "./workspace-work-timeline";

const ACTIONS: {
	value: BulkAction;
	label: string;
	name: string;
	everyone?: boolean;
}[] = [
	{ value: "owner", label: "Assign human owner", name: "Owner" },
	{ value: "due", label: "Set due date", name: "Due date", everyone: true },
	{
		value: "priority",
		label: "Set priority",
		name: "Priority",
		everyone: true,
	},
	{ value: "size", label: "Set size label", name: "Size label" },
	{ value: "project", label: "Move to project", name: "Project" },
	{ value: "group", label: "Move to work group", name: "Work group" },
];
const NEEDED: Record<BulkAction, string> = {
	project: "a destination project",
	owner: "a new owner",
	due: "a new due date",
	priority: "a new priority",
	size: "a new size label",
	group: "a destination work group",
};
const PRIORITIES = ["urgent", "high", "normal", "low"].map((value) => ({
	value,
	label: label(value),
}));
const NO_SIZE = "none";
const SIZES = [
	...["small", "medium", "large"].map((value) => ({
		value,
		label: label(value),
	})),
	{ value: NO_SIZE, label: "No size label" },
];

const tasks = (count: number) => `${count} ${count === 1 ? "task" : "tasks"}`;

function Failures({ name, list }: { name: string; list: BulkFailure[] }) {
	if (!list.length) return null;
	return (
		<ul aria-label={name} className="max-h-40 list-disc overflow-y-auto ps-5">
			{list.map(({ id, title, message }) => (
				<li key={id} className="[overflow-wrap:anywhere]">
					<strong>{title}</strong> · {message}
				</li>
			))}
		</ul>
	);
}

function HumanOwnerPicker({
	value,
	onChange,
}: {
	value: string;
	onChange: BatchPickerProps["onChange"];
}) {
	const { options, status, retry } = usePrincipalOptions("user");
	return (
		<BatchPicker
			name="Human owner"
			value={value}
			options={options}
			onChange={onChange}
			loading={status === "loading"}
			failed={status === "error"}
			retry={retry}
		/>
	);
}

type BatchPickerProps = {
	name: string;
	value: string;
	options: BulkDestination[];
	onChange: (option: BulkDestination | undefined) => void;
	loading: boolean;
	failed: boolean;
	retry: () => void;
	more?: () => void;
};

function BatchPicker({
	name,
	value,
	options,
	onChange,
	loading,
	failed,
	retry,
	more,
}: BatchPickerProps) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Picker
				name={name}
				value={value}
				onChange={(id) =>
					onChange(options.find((option) => option.value === id))
				}
				options={[
					{ value: "", label: `Choose ${name.toLowerCase()}` },
					...options,
				]}
			/>
			{loading ? <Text role="caption">Loading choices…</Text> : null}
			{failed ? (
				<Button type="button" size="sm" variant="outline" onClick={retry}>
					Choices unavailable. Retry
				</Button>
			) : null}
			{more && !failed ? (
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={loading}
					onClick={more}
				>
					Load more
				</Button>
			) : null}
			{!loading && !failed && !more && options.length === 0 ? (
				<Text role="caption" tone="secondary">
					No destinations are available.
				</Text>
			) : null}
		</div>
	);
}

export function WorkspaceWorkBulkDialog({
	open = true,
	items: visibleSelection,
	projectName,
	onClose,
}: {
	open?: boolean;
	items: BulkTask[];
	projectName: (id: string | null) => string;
	onClose: (submitted: boolean) => void;
}) {
	const [items] = useState(visibleSelection);
	const selectionChanged =
		items.length !== visibleSelection.length ||
		items.some((item) => !visibleSelection.some(({ id }) => id === item.id));
	const context = useOsOperationalContext();
	const role = context.data?.authority?.role;
	const canEdit = role === "owner" || role === "admin";
	const [chosenAction, setAction] = useState<BulkAction>();
	const action = chosenAction ?? (canEdit ? "project" : "priority");
	const [destination, setDestination] = useState<BulkDestination>();
	const [source, setSource] = useState("");
	// The server answers, task by task, what a member may edit.
	const needsAccess = !canEdit && !context.isPending;
	const access = useQueries({
		queries: items.map((item) => ({
			...osQuery.workItems.getById.queryOptions({ input: { id: item.id } }),
			enabled: needsAccess,
		})),
	});
	const checkingAccess = needsAccess && access.some((query) => query.isPending);
	const accessFailed = needsAccess && access.some((query) => query.isError);
	const skipped: BulkFailure[] = [];
	const eligible = items.filter((item, index) => {
		const message = bulkSkipReason(item, action, canEdit, access[index]?.data);
		if (message) skipped.push({ id: item.id, title: item.title, message });
		return !message;
	});
	const changing = destination
		? eligible.filter((item) => !bulkUnchanged(item, action, destination.value))
		: eligible;
	const unchanged = eligible.length - changing.length;

	const commonGroups = (eligible[0]?.epics ?? []).filter(({ id }) =>
		eligible.every((item) => item.epics?.some((group) => group.id === id)),
	);
	const simpleMembership = eligible.every(
		(item) => (item.epics?.length ?? 0) <= 1,
	);
	const sourceOptions = [
		...(simpleMembership
			? [{ value: "current", label: "Each task’s current group" }]
			: []),
		...commonGroups.map(({ id, title }) => ({ value: id, label: title })),
	];
	const groupSource = sourceOptions.some(({ value }) => value === source)
		? source
		: simpleMembership
			? "current"
			: "";
	const client = useQueryClient();
	const refresh = () =>
		client.invalidateQueries({ queryKey: osQuery.workItems.key() });
	const save = useMutation({ mutationFn: applyBulkChange, onSuccess: refresh });
	const undo = useMutation({ mutationFn: undoBulkChange, onSuccess: refresh });
	const principalNames = useWorkPrincipalNames(items[0]?.orgId);
	const projects = useInfiniteQuery({
		...projectListPagesQueryOptions(100, { status: "active" }),
		enabled: canEdit && action === "project" && !save.variables,
	});
	const groups = useInfiniteQuery({
		...osQuery.workItems.listCases.infiniteOptions({
			input: (
				cursor:
					| NonNullable<
							Awaited<
								ReturnType<typeof osApi.workItems.listCases>
							>["nextCursor"]
					  >
					| undefined,
			) => ({
				limit: 100,
				stages: ["investigating", "planning", "executing", "monitoring"],
				cursor,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextCursor ?? undefined,
		}),
		enabled: canEdit && action === "group" && !save.variables,
	});

	const batch = save.variables;
	const result = save.data;
	const fieldName = (value: BulkAction) =>
		ACTIONS.find((entry) => entry.value === value)!.name;
	const current = (item: BulkTask) => {
		if (action === "owner")
			return workOwnerName(
				item.accountableOwnerType,
				item.accountableOwnerId,
				principalNames,
			);
		if (action === "due") {
			const day = workCalendarDay(item.dueDate);
			return day ? `due ${dateLabel(day)}` : "no due date";
		}
		if (action === "priority") return label(item.priority);
		if (action === "size")
			return taskSize(item) ? label(taskSize(item)) : "no size label";
		if (action === "group")
			return item.epics?.map((group) => group.title).join(", ") ?? "";
		return "";
	};

	const undoable = result?.changed.length ?? 0;
	const undoButton =
		undoable && !undo.data ? (
			<Button
				variant="outline"
				disabled={undo.isPending}
				onClick={() => undo.mutate(result!.changed)}
			>
				{undo.isPending ? "Undoing…" : `Undo ${tasks(undoable)}`}
			</Button>
		) : null;
	const undoStatus = undo.data ? (
		<>
			<p role="status">
				Earlier values restored on {tasks(undo.data.restored)}.
			</p>
			<Failures name="Tasks Undo left alone" list={undo.data.failures} />
		</>
	) : null;

	// Closing the window keeps the one chance to undo on the task list.
	if (!open) {
		if (!batch || !result || !undoable) return null;
		return (
			<div className="grid gap-2 rounded-lg border border-kumo-line p-3">
				<div className="flex flex-wrap items-center gap-2">
					<Text>
						{fieldName(batch.action)} changed on {tasks(undoable)}.
					</Text>
					{undoButton}
				</div>
				{undoStatus}
			</div>
		);
	}

	const unavailable = context.isPending
		? "Checking permissions…"
		: checkingAccess
			? "Checking which tasks you can edit…"
			: accessFailed
				? "Your access to these tasks could not be checked. Close this window and try again."
				: selectionChanged
					? "The selection changed. Close this window and review the tasks still in this view."
					: !eligible.length
						? "None of the selected tasks can be changed this way."
						: action === "group" && sourceOptions.length === 0
							? "Select tasks that share a source group, or tasks in at most one group each."
							: destination && !changing.length
								? "Every task you can change already has this value."
								: "";
	const count = batch?.items.length ?? items.length;
	const ready =
		!unavailable && !!destination && (action !== "group" || !!groupSource);
	const choose = (value: string, options: BulkDestination[]) =>
		setDestination(options.find((option) => option.value === value));
	return (
		<Dialog
			open
			onOpenChange={(next) => {
				if (!next && !save.isPending && !undo.isPending) onClose(!!batch);
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Change {tasks(count)}</DialogTitle>
					<DialogDescription>
						{batch
							? `${fieldName(batch.action)} · ${batch.destination.label}`
							: "Change one field on all the selected tasks."}
					</DialogDescription>
				</DialogHeader>
				{batch ? (
					<>
						<p role="status">
							{save.isPending
								? `Updating ${tasks(count)}…`
								: `${tasks(result?.applied ?? 0)} changed.`}
						</p>
						<Failures
							name="Task updates that did not finish"
							list={result?.failures ?? []}
						/>
						{skipped.length ? <Text>Skipped:</Text> : null}
						<Failures name="Skipped tasks" list={skipped} />
						{undoStatus}
						<DialogFooter>
							{undoButton}
							<Button
								disabled={save.isPending || undo.isPending}
								onClick={() => onClose(true)}
							>
								Done
							</Button>
						</DialogFooter>
					</>
				) : (
					<form
						className="grid min-w-0 gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							if (!ready || save.isPending) return;
							const value = destination!.value;
							save.mutate({
								action,
								destination: {
									...destination!,
									value: value === NO_SIZE ? "" : value,
								},
								source: groupSource,
								items: changing,
							} satisfies Batch);
						}}
					>
						<Picker
							name="Task action"
							value={action}
							options={ACTIONS.filter((entry) => canEdit || entry.everyone)}
							onChange={(value) => {
								setAction(value as BulkAction);
								setDestination(undefined);
							}}
						/>
						{action === "project" ? (
							<BatchPicker
								name="Destination project"
								options={(projects.data?.pages ?? [])
									.flatMap((page) => page.data)
									.filter((project) =>
										eligible.some((item) => item.projectId !== project.id),
									)
									.map((project) => ({
										value: project.id,
										label: project.name,
									}))}
								value={destination?.value ?? ""}
								onChange={setDestination}
								loading={projects.isFetching}
								failed={projects.isError}
								retry={() =>
									void (projects.isFetchNextPageError
										? projects.fetchNextPage()
										: projects.refetch())
								}
								more={
									projects.hasNextPage
										? () => void projects.fetchNextPage()
										: undefined
								}
							/>
						) : action === "owner" ? (
							<HumanOwnerPicker
								value={destination?.value ?? ""}
								onChange={setDestination}
							/>
						) : action === "due" ? (
							<div className="flex flex-wrap items-center gap-2">
								<DateOnlyPicker
									aria-label="New due date"
									value={destination?.value ?? ""}
									onChange={(value) =>
										setDestination(
											value ? { value, label: dateLabel(value) } : undefined,
										)
									}
								/>
								<Button
									type="button"
									size="sm"
									variant="outline"
									onClick={() =>
										setDestination({ value: "", label: "No due date" })
									}
								>
									Remove due date
								</Button>
							</div>
						) : action === "priority" ? (
							<Picker
								name="New priority"
								value={destination?.value ?? ""}
								options={[
									{ value: "", label: "Choose priority" },
									...PRIORITIES,
								]}
								onChange={(value) => choose(value, PRIORITIES)}
							/>
						) : action === "size" ? (
							<Picker
								name="New size label"
								value={destination?.value ?? ""}
								options={[{ value: "", label: "Choose size" }, ...SIZES]}
								onChange={(value) => choose(value, SIZES)}
							/>
						) : sourceOptions.length ? (
							<>
								<Picker
									name="Source work group"
									value={groupSource}
									options={[
										{ value: "", label: "Choose source work group" },
										...sourceOptions,
									]}
									onChange={(value) => {
										setSource(value);
										setDestination(undefined);
									}}
								/>
								<BatchPicker
									name="Destination work group"
									options={(groups.data?.pages ?? [])
										.flatMap((page) => page.data)
										.filter(
											(group) =>
												group.id !== groupSource &&
												eligible.some(
													(item) =>
														item.epics?.[0]?.id !== group.id ||
														groupSource !== "current",
												),
										)
										.map((group) => ({
											value: group.id,
											label: group.title,
										}))}
									value={destination?.value ?? ""}
									onChange={setDestination}
									loading={groups.isFetching}
									failed={groups.isError}
									retry={() =>
										void (groups.isFetchNextPageError
											? groups.fetchNextPage()
											: groups.refetch())
									}
									more={
										groups.hasNextPage
											? () => void groups.fetchNextPage()
											: undefined
									}
								/>
							</>
						) : null}
						{!canEdit ? (
							<Text role="caption" tone="secondary">
								Owners and admins can also change the owner, size label, project
								or work group.
							</Text>
						) : null}
						<Text role="label" aria-live="polite">
							{destination
								? `${changing.length} of ${tasks(items.length)} will change`
								: `Choose ${NEEDED[action]} to see what will change`}
							{unchanged ? ` · ${unchanged} already set` : ""}
							{skipped.length ? ` · ${skipped.length} skipped` : ""}
						</Text>
						<ul
							aria-label="Selected tasks"
							className="max-h-40 list-disc overflow-y-auto ps-5"
						>
							{changing.map((item) => (
								<li key={item.id} className="[overflow-wrap:anywhere]">
									{[
										item.title,
										projectName(item.projectId),
										item.disposition === "proposed" ? "Proposed" : "",
										current(item),
									]
										.filter(Boolean)
										.join(" · ")}
								</li>
							))}
						</ul>
						{skipped.length ? <Text>Skipped:</Text> : null}
						<Failures name="Skipped tasks" list={skipped} />
						{unavailable ? (
							<Text role="caption" tone="secondary">
								{unavailable}
							</Text>
						) : null}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => onClose(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={!ready}>
								Change {tasks(destination ? changing.length : items.length)}
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
